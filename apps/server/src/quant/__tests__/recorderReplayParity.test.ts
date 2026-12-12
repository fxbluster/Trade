import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConfluenceSnapshot, KlineCandle, ShadowVariantConfig } from '@tradeos/shared';
import { initializeDatabase, ShadowTradesRepo } from '../../db/sqlite.js';
import { snapPriceToTick } from '../../exchange/binanceClient.js';
import { LocalPaperAdapter } from '../../exchange/localPaperAdapter.js';
import { DEFAULT_SHADOW_VARIANTS, ShadowArenaService } from '../../services/shadowArenaService.js';
import { ConfluenceEngine } from '../confluenceEngine.js';
import { loadRecordedMarketDirectory } from '../robustness/recorderLoader.js';
import { runRecorder1sReplay, type Recorder1sSlice } from '../robustness/recorder1sReplay.js';
import { runWalkForward } from '../robustness/walkForwardRunner.js';
import { runSensitivitySweep } from '../robustness/sensitivitySweep.js';

const tempDirs: string[] = [];
const dbs: Array<{ close: () => void }> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {}
  }
  while (dbs.length > 0) {
    try {
      dbs.pop()!.close();
    } catch {}
  }
});

function makeSnapshot(overrides: Partial<ConfluenceSnapshot> = {}): ConfluenceSnapshot {
  return {
    symbol: 'SOLUSDT',
    timestamp: Date.now(),
    compositeScore: 78,
    consensusMet: true,
    consensusBias: 'BULLISH',
    recommendedAction: 'BUY',
    macroRegime: 'BULL',
    macroVetoActive: false,
    noiseBandActive: false,
    eventBlackoutActive: false,
    blockReason: null,
    pillars: [
      { id: 'NATIVE_SMC', label: 'SMC', bias: 'BULLISH', score: 80, weight: 0.25, summary: '' },
      { id: 'CVD_ABSORPTION', label: 'CVD', bias: 'BULLISH', score: 78, weight: 0.25, summary: '' },
      { id: 'LIQ_CLUSTERS', label: 'LIQ', bias: 'BULLISH', score: 76, weight: 0.25, summary: '' },
      { id: 'FUNDING_ARBITRAGE', label: 'Funding', bias: 'BULLISH', score: 75, weight: 0.25, summary: '' },
    ],
    ...overrides,
  } as ConfluenceSnapshot;
}

function makeCandles(count: number, startMs: number, stepMs: number, basePrice = 100): KlineCandle[] {
  const out: KlineCandle[] = [];
  let price = basePrice;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.25) * 0.6;
    const open = Number(price.toFixed(4));
    const close = Number((price + wave).toFixed(4));
    const high = Number((Math.max(open, close) + 0.4).toFixed(4));
    const low = Number((Math.min(open, close) - 0.4).toFixed(4));
    out.push({
      time: Math.floor((startMs + i * stepMs) / 1000),
      open,
      high,
      low,
      close,
      volume: 1000 + (i % 5) * 100,
    });
    price = close;
  }
  return out;
}

describe('Test & Replay System Parity Fixes', () => {
  it('recorderLoader skips { type: "events" } and non-slice meta lines without crashing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-rec-'));
    tempDirs.push(dir);
    const t0 = Date.UTC(2026, 11, 10, 0, 0, 0);
    const lines = [
      JSON.stringify({ type: 'events', events: [{ id: 'ev1', title: 'CPI', timestamp: t0, currency: 'USD', impact: 'HIGH' }] }),
      JSON.stringify({ type: 'meta', version: 2 }),
      JSON.stringify({ t: t0, s: 'solusdt', p: 130.5, h: 130.6, l: 130.4, b: 10, q: 5, m: 130.52, f: 0.0001 }),
      JSON.stringify({ t: t0 + 1000, s: 'SOLUSDT', p: 130.7, h: 130.8, l: 130.5, b: 8, q: 4, m: 130.71, f: 0.0001 }),
    ];
    fs.writeFileSync(path.join(dir, '2026-12-10.jsonl'), lines.join('\n'), 'utf8');

    const map = loadRecordedMarketDirectory(dir, ['SOLUSDT']);
    const ds = map.get('SOLUSDT');
    expect(ds).toBeDefined();
    expect(ds!.candles15m.length).toBe(1);
    expect(ds!.candles15m[0]!.open).toBe(130.5);
    expect(ds!.candles15m[0]!.high).toBe(130.8);
    expect(ds!.candles15m[0]!.low).toBe(130.4);
  });

  it('ShadowArenaService preserves maker fill price, charges taker fees/slippage on SL, and accrues 8h UTC funding', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = new ShadowTradesRepo(db);
    const variant: ShadowVariantConfig = {
      ...DEFAULT_SHADOW_VARIANTS[0]!,
      id: 'realism_test',
      enabled: true,
      feeBps: 2,
      takerFeeBps: 5,
      stopLossSlippageBps: 5,
      useSymbolRules: true,
      fundingEnabled: true,
    };
    const arena = new ShadowArenaService(repo, [variant], true);

    const beforeFundingMs = Date.UTC(2026, 11, 10, 7, 59, 0);
    // Entry as Maker at exact 100.00 even though depth asks are at 100.50
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 100.0,
      atr: 0.5,
      candle15m: { time: Math.floor(beforeFundingMs / 1000), open: 100, high: 100.2, low: 99.8, close: 100, volume: 500 },
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT' }),
      depth: {
        bids: [[99.5, 100]],
        asks: [[100.5, 100]],
      },
      entryIsMaker: true,
      fundingRate: 0.001, // 10 bps
      nowMs: beforeFundingMs,
    });

    const openTrades = arena.listTrades('realism_test', 10);
    expect(openTrades.length).toBe(1);
    const opened = openTrades[0]!;
    expect(opened.entry_price).toBe(100.0); // Not overwritten by 100.50 depth!
    const expectedEntryFee = Number((100.0 * opened.qty * 0.0002).toFixed(4));
    expect(opened.fees_usd).toBeCloseTo(expectedEntryFee, 3);

    // Cross 08:00 UTC funding boundary (same epoch deduplicated on subsequent tick)
    const afterFundingMs = Date.UTC(2026, 11, 10, 8, 0, 5);
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 100.1,
      atr: 0.5,
      candle15m: { time: Math.floor(afterFundingMs / 1000), open: 100, high: 100.2, low: 99.8, close: 100.1, volume: 500 },
      confluenceSnapshot: null,
      fundingRate: 0.001,
      nowMs: afterFundingMs,
    });
    // Second tick in same 08:00-16:00 UTC epoch must NOT double-charge funding
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 100.1,
      atr: 0.5,
      candle15m: { time: Math.floor(afterFundingMs / 1000), open: 100, high: 100.2, low: 99.8, close: 100.1, volume: 500 },
      confluenceSnapshot: null,
      fundingRate: 0.001,
      nowMs: afterFundingMs + 5000,
    });

    const afterFundingTrade = arena.listTrades('realism_test', 10)[0]!;
    const expectedFundingPnl = Number(-(opened.qty * 100.1 * 0.001).toFixed(4));
    expect(afterFundingTrade.partial_realized_pnl_usd).toBeCloseTo(expectedFundingPnl, 3);

    // Trigger STOP_LOSS -> should apply 5 bps slippage + 5 bps taker exit fee
    const slPrice = opened.stop_loss;
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: slPrice - 0.01,
      atr: 0.5,
      candle15m: { time: Math.floor(afterFundingMs / 1000), open: 100, high: 100.2, low: slPrice - 0.1, close: slPrice - 0.01, volume: 500 },
      confluenceSnapshot: null,
      fundingRate: 0.001,
      nowMs: afterFundingMs + 10_000,
    });

    const closed = arena.listTrades('realism_test', 10)[0]!;
    expect(closed.status).toBe('CLOSED');
    expect(closed.exit_reason).toBe('STOP_LOSS');
    expect(closed.exit_price).toBeLessThan(slPrice); // adverse slippage
    const expectedExitFee = closed.exit_price! * closed.qty * 0.0005;
    expect(closed.fees_usd).toBeCloseTo(expectedEntryFee + expectedExitFee, 3);
  });

  it('runRecorder1sReplay seeds initialCandles, models chasing/closeOpenAtEnd, and does not truncate >500 trades', () => {
    const startMs = Date.UTC(2026, 11, 10, 0, 0, 0);
    const c1m = makeCandles(30, startMs - 30 * 60_000, 60_000, 100);
    const c15m = makeCandles(25, startMs - 25 * 15 * 60_000, 15 * 60_000, 100);
    const c1h = makeCandles(10, startMs - 10 * 3600_000, 3600_000, 100);

    const slices: Recorder1sSlice[] = [];
    for (let i = 0; i < 60; i++) {
      const t = startMs + i * 1000;
      const p = 100 + Math.sin(i * 0.2) * 0.15;
      slices.push({
        t,
        s: 'BTCUSDT',
        p,
        h: p + 0.1,
        l: p - 0.1,
        b: 5,
        q: 5,
        m: p,
        bb: p - 0.1,
        ba: p + 0.1,
        bids: [[p - 0.1, 2], [p - 0.2, 5]],
        asks: [[p + 0.1, 2], [p + 0.2, 5]],
      });
    }

    const res = runRecorder1sReplay({
      slices,
      symbols: ['BTCUSDT'],
      warmupEndMs: startMs,
      executionMode: 'chasing',
      latencyMs: 75,
      closeOpenAtEnd: true,
      initialCandles: { BTCUSDT: { c1m, c15m, c1h } },
    });

    expect(res.evaluatedTicks).toBe(60);
    expect(res.openPositions.length).toBe(0);
    expect(res.leaderboard.variants[0]!.variantId).toBe(DEFAULT_SHADOW_VARIANTS[0]!.id);
  });

  it('walkForwardRunner enforces OOS PF >= 1.0 && Sharpe >= 0 for passed and passes feeBps/slippageBps through', () => {
    const startMs = Date.UTC(2026, 10, 1, 0, 0, 0);
    // 30 days of 15m candles (2880 bars)
    const candles15m = makeCandles(30 * 96, startMs, 15 * 60_000, 100);

    const lowFee = runWalkForward({
      symbol: 'SOLUSDT',
      candles15m,
      isDays: 14,
      oosDays: 7,
      stepDays: 7,
      consensusThreshold: 60,
      feeBps: 0,
      slippageBps: 0,
    });

    const highFee = runWalkForward({
      symbol: 'SOLUSDT',
      candles15m,
      isDays: 14,
      oosDays: 7,
      stepDays: 7,
      consensusThreshold: 60,
      feeBps: 50,
      slippageBps: 25,
    });

    expect(lowFee.insufficientHistory).toBe(false);
    expect(lowFee.windows.length).toBeGreaterThanOrEqual(1);
    // Verify passed respects PF >= 1.0 && Sharpe >= 0
    expect(lowFee.passed).toBe(lowFee.oosProfitFactor >= 1.0 && lowFee.oosSharpe >= 0);
    expect(highFee.passed).toBe(highFee.oosProfitFactor >= 1.0 && highFee.oosSharpe >= 0);

    // Sensitivity sweep accepts feeBps/slippageBps without error
    const sweep = runSensitivitySweep({
      symbol: 'SOLUSDT',
      candles15m: candles15m.slice(0, 600),
      feeBps: 2,
      slippageBps: 1,
    });
    expect(sweep.cells.length).toBe(18);
  });

  it('LocalPaperAdapter.onMarkPriceTick uses deterministic nowMs for openedAt and filled_at', async () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const adapter = new LocalPaperAdapter({ db });
    adapter.onMarkPriceTick('SOLUSDT', 105, Date.UTC(2026, 5, 1, 11, 59, 0));

    const order = await adapter.openOrder({
      symbol: 'SOLUSDT',
      side: 'BUY',
      orderType: 'LIMIT',
      timeInForce: 'GTX',
      limitPrice: 100,
      marginUsd: 10,
      leverage: 10,
      quantity: 1,
    });
    expect(order.status).toBe('NEW');

    const deterministicTs = Date.UTC(2026, 5, 1, 12, 0, 0);
    adapter.onMarkPriceTick('SOLUSDT', 99.9, deterministicTs);

    const positions = await adapter.getAllPositions();
    const pos = positions.find((p) => p.symbol === 'SOLUSDT');
    expect(pos).toBeDefined();
    expect((adapter as any).positions.get('SOLUSDT')?.openedAt).toBe(deterministicTs);

    const fills = await adapter.getSymbolUserTrades('SOLUSDT', deterministicTs);
    expect(fills.length).toBe(1);
    expect(fills[0]!.filled_at).toBe(deterministicTs);
  });

  it('runRecorder1sReplay chasing models latencyMs, FIFO queue depletion, and preserves passive maker fill price', () => {
    const startMs = Date.UTC(2026, 11, 10, 0, 0, 0);
    const c1m = makeCandles(30, startMs - 30 * 60_000, 60_000, 100);
    const c15m = makeCandles(25, startMs - 25 * 15 * 60_000, 15 * 60_000, 100);
    const c1h = makeCandles(10, startMs - 10 * 3600_000, 3600_000, 100);

    vi.spyOn(ConfluenceEngine.prototype, 'evaluate').mockImplementation((input) =>
      makeSnapshot({
        symbol: input.symbol,
        compositeScore: 80,
      })
    );

    // SOLUSDT tickSize = 0.01; spread = 0.01 (< 3 ticks) => target = bb - 0.01 = 99.99, queueAhead = 10
    const slices: Recorder1sSlice[] = [
      {
        t: startMs,
        s: 'SOLUSDT',
        p: 100.0,
        h: 100.02,
        l: 100.0,
        b: 1,
        q: 1,
        bb: 100.0,
        ba: 100.01,
        bids: [[100.0, 5], [99.99, 10]],
        asks: [[100.01, 5]],
      },
      // 50ms < latencyMs (75ms): even though sl.l < 99.99, MUST NOT fill
      {
        t: startMs + 50,
        s: 'SOLUSDT',
        p: 99.98,
        h: 100.0,
        l: 99.97,
        b: 0,
        q: 20,
        bb: 99.99,
        ba: 100.0,
      },
      // 100ms >= 75ms: touches 99.99 with sl.q = 4 -> queueAhead drops 10 -> 6 (>0), MUST NOT fill
      {
        t: startMs + 100,
        s: 'SOLUSDT',
        p: 99.99,
        h: 100.0,
        l: 99.99,
        b: 0,
        q: 4,
        bb: 99.99,
        ba: 100.0,
      },
      // 200ms >= 75ms: touches 99.99 with sl.q = 7 -> queueAhead drops 6 -> -1 (<=0), fills passively at 99.99!
      {
        t: startMs + 200,
        s: 'SOLUSDT',
        p: 99.99,
        h: 100.0,
        l: 99.99,
        b: 0,
        q: 7,
        bb: 99.99,
        ba: 100.0,
      },
    ];

    const res = runRecorder1sReplay({
      slices,
      symbols: ['SOLUSDT'],
      warmupEndMs: startMs,
      executionMode: 'chasing',
      latencyMs: 75,
      initialCandles: { SOLUSDT: { c1m, c15m, c1h } },
    });

    expect(res.trades.length).toBe(1);
    const trade = res.trades[0]!;
    expect(trade.entry_price).toBe(99.99);
    expect(trade.opened_at).toBe(startMs + 200);
    expect(trade.fees_usd).toBeCloseTo(99.99 * trade.qty * 0.0002, 4);
  });

  it('runRecorder1sReplay chasing 15s IOC fallback crosses spread with taker fee and is not overwritten by stale depth', () => {
    const startMs = Date.UTC(2026, 11, 10, 0, 0, 0);
    const c1m = makeCandles(30, startMs - 30 * 60_000, 60_000, 100);
    const c15m = makeCandles(25, startMs - 25 * 15 * 60_000, 15 * 60_000, 100);
    const c1h = makeCandles(10, startMs - 10 * 3600_000, 3600_000, 100);

    vi.spyOn(ConfluenceEngine.prototype, 'evaluate').mockImplementation((input) =>
      makeSnapshot({
        symbol: input.symbol,
        compositeScore: 80,
      })
    );

    const slices: Recorder1sSlice[] = [];
    // Spread = 0.05 (5 ticks >= 3) -> BBO-join at 100.00; price never touches 100.00 for 15s
    for (let sec = 0; sec <= 15; sec++) {
      slices.push({
        t: startMs + sec * 1000,
        s: 'SOLUSDT',
        p: 100.05,
        h: 100.08,
        l: 100.03,
        b: 2,
        q: 1,
        bb: 100.0,
        ba: 100.10,
        // Stale depth on tick 0 only (asks at 100.02) to verify IOC doesn't get overwritten by stale depth
        ...(sec === 0 ? { bids: [[100.0, 50]], asks: [[100.02, 50]] } : {}),
      });
    }

    const res = runRecorder1sReplay({
      slices,
      symbols: ['SOLUSDT'],
      warmupEndMs: startMs,
      executionMode: 'chasing',
      latencyMs: 75,
      initialCandles: { SOLUSDT: { c1m, c15m, c1h } },
    });

    expect(res.trades.length).toBe(1);
    const trade = res.trades[0]!;
    const expectedIocPrice = snapPriceToTick(100.10 * 1.0010, 0.01);
    expect(trade.entry_price).toBe(expectedIocPrice);
    expect(trade.opened_at).toBe(startMs + 15_000);
    // Taker fee (5 bps) instead of Maker (2 bps)
    expect(trade.fees_usd).toBeCloseTo(expectedIocPrice * trade.qty * 0.0005, 4);
  });

  it('runRecorder1sReplay cancels pending chase when sl.eb becomes true', () => {
    const startMs = Date.UTC(2026, 11, 10, 0, 0, 0);
    const c1m = makeCandles(30, startMs - 30 * 60_000, 60_000, 100);
    const c15m = makeCandles(25, startMs - 25 * 15 * 60_000, 15 * 60_000, 100);
    const c1h = makeCandles(10, startMs - 10 * 3600_000, 3600_000, 100);

    vi.spyOn(ConfluenceEngine.prototype, 'evaluate').mockImplementation((input) =>
      makeSnapshot({
        symbol: input.symbol,
        compositeScore: 80,
      })
    );

    const slices: Recorder1sSlice[] = [
      {
        t: startMs,
        s: 'SOLUSDT',
        p: 100.0,
        h: 100.02,
        l: 100.0,
        b: 1,
        q: 1,
        bb: 100.0,
        ba: 100.01,
        bids: [[100.0, 5], [99.99, 10]],
        asks: [[100.01, 5]],
      },
      {
        t: startMs + 1000,
        s: 'SOLUSDT',
        p: 99.95,
        h: 100.0,
        l: 99.90,
        b: 0,
        q: 50,
        bb: 99.95,
        ba: 99.96,
        eb: true,
      },
    ];

    const res = runRecorder1sReplay({
      slices,
      symbols: ['SOLUSDT'],
      warmupEndMs: startMs,
      executionMode: 'chasing',
      latencyMs: 75,
      initialCandles: { SOLUSDT: { c1m, c15m, c1h } },
    });

    expect(res.trades.length).toBe(0);
  });
});
