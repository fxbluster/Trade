import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConfluenceSnapshot, KlineCandle, ShadowVariantConfig } from '@tradeos/shared';
import { initializeDatabase, ShadowTradesRepo } from '../../db/sqlite.js';
import { MarketRecorderService } from '../../services/marketRecorderService.js';
import { DEFAULT_SHADOW_VARIANTS, ShadowArenaService } from '../../services/shadowArenaService.js';
import { ConfluenceEngine } from '../confluenceEngine.js';
import { EconomicEventGuard } from '../economicEventGuard.js';
import { HierarchicalMtfManager } from '../hierarchicalMtfManager.js';
import { NativeSmcEngine } from '../nativeSmcEngine.js';
import { SentimentHarvester } from '../sentimentHarvester.js';
import { SymbolQuantRegistry } from '../symbolQuantRegistry.js';
import { evaluateAndTickShadowArena } from '../tickEvaluationProcessor.js';
import { loadRecorded1sArchive, runRecorder1sReplay } from '../robustness/recorder1sReplay.js';
import { loadRecordedMarketDirectory } from '../robustness/recorderLoader.js';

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

function makeCandles(
  count: number,
  startMs: number,
  stepMs: number,
  basePrice: number,
  decimals: number = 4
): KlineCandle[] {
  const out: KlineCandle[] = [];
  let price = basePrice;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.3) * (basePrice * 0.002);
    const open = Number(price.toFixed(decimals));
    const close = Number((price + wave).toFixed(decimals));
    const high = Number((Math.max(open, close) + basePrice * 0.001).toFixed(decimals));
    const low = Number((Math.min(open, close) - basePrice * 0.001).toFixed(decimals));
    out.push({
      time: Math.floor((startMs + i * stepMs) / 1000),
      open,
      high,
      low,
      close,
      volume: 1000 + (i % 7) * 50,
    });
    price = close;
  }
  return out;
}

describe('Golden Live-vs-Replay Parity Suite', () => {
  it('produces 0-point compositeScore / 4-vote diff and identical trades between Live processor and Recorder1sReplay', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-golden-parity-'));
    tempDirs.push(dir);

    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = new ShadowTradesRepo(db);
    const variant: ShadowVariantConfig = {
      ...DEFAULT_SHADOW_VARIANTS[0]!,
      id: 'golden_parity',
      enabled: true,
      consensusThreshold: 70,
      maxConcurrentPositions: 1,
      useSymbolRules: true,
      fundingEnabled: true,
      feeBps: 2,
      takerFeeBps: 5,
      stopLossSlippageBps: 5,
    };

    const arena = new ShadowArenaService(repo, [variant], true);
    const mtfManager = new HierarchicalMtfManager();
    const smcEngine = new NativeSmcEngine();
    const sentimentHarvester = new SentimentHarvester();
    const economicEventGuard = new EconomicEventGuard();
    const registry = new SymbolQuantRegistry({
      mtfManager,
      smcEngine,
      sentimentHarvester,
      economicEventGuard,
    });

    const sym = 'XRPUSDT';
    const ctx = registry.getOrCreate(sym);
    const t0 = Date.UTC(2026, 11, 15, 10, 0, 0);

    // Pre-warm Live engines
    const c1m = makeCandles(30, t0 - 30 * 60_000, 60_000, 2.0, 4);
    const c15m = makeCandles(25, t0 - 25 * 15 * 60_000, 15 * 60_000, 2.0, 4);
    const c1h = makeCandles(10, t0 - 10 * 3600_000, 3600_000, 2.0, 4);

    mtfManager.setInitialCandles(sym, '1m', c1m, t0);
    mtfManager.setInitialCandles(sym, '15m', c15m, t0);
    mtfManager.setInitialCandles(sym, '1h', c1h, t0);
    smcEngine.onCandleClosed(sym, '15m', c15m, t0);
    ctx.noiseBandEngine.loadKlines(c15m);
    let liveVwap = ctx.noiseBandEngine.calculateVWAP(c15m);
    for (const c of c1m) ctx.alphaRegistry.onCandleClosed(c, '1m');
    for (const c of c15m) ctx.alphaRegistry.onCandleClosed(c, '15m');
    for (const c of c1h) ctx.alphaRegistry.onCandleClosed(c, '1h');

    let latestMark = 2.0;
    let latestFunding = -0.0001;
    let latestBids: Array<[number, number]> = [[1.9998, 500], [1.9997, 1000]];
    let latestAsks: Array<[number, number]> = [[2.0002, 500], [2.0003, 1000]];

    const recorder = new MarketRecorderService({
      dir,
      sliceMs: 1_000,
      depthIntervalMs: 5_000,
      getContextSnapshot: () => ({
        markPrice: latestMark,
        fundingRate: latestFunding,
        bids: latestBids,
        asks: latestAsks,
        vpin: ctx.confluenceEngine.orderFlowEngine.getMicrostructureMetrics().vpin,
        cvd: ctx.cvdEngine.getSnapshot(t0).cvd,
      }),
    });

    // Record startup checkpoint before any ticks
    recorder.recordCheckpoint(
      {
        type: 'checkpoint',
        t: t0,
        symbols: {
          [sym]: {
            candles1m: mtfManager.getCandles(sym, '1m'),
            candles15m: mtfManager.getCandles(sym, '15m'),
            candles1h: mtfManager.getCandles(sym, '1h'),
            last1hUpdate: mtfManager.getLast1hUpdate(sym),
            cvd: ctx.cvdEngine.exportState(),
            orderFlow: ctx.confluenceEngine.orderFlowEngine.exportState(),
            smc: smcEngine.exportState(sym) ?? undefined,
          },
        },
      },
      t0
    );

    const liveEvals: Array<{ t: number; snap: ConfluenceSnapshot }> = [];

    // Stream 12 canonical 1s ticks with aggTrades, 5s depth, and a 1m kline_close at tick 5
    for (let sec = 0; sec < 12; sec++) {
      const ts = t0 + sec * 1000;
      const px = Number((2.0 + sec * 0.0002).toFixed(4));
      latestMark = px;

      // Canonical aggTrades inside the 1s bucket
      ctx.cvdEngine.processTrade({ p: px, q: 100, m: false, T: ts });
      ctx.confluenceEngine.orderFlowEngine.processTrade(100, false, ts, px);
      recorder.recordAggTrade(sym, px, 100, false, ts);

      ctx.cvdEngine.processTrade({ p: px, q: 50, m: true, T: ts });
      ctx.confluenceEngine.orderFlowEngine.processTrade(50, true, ts, px);
      recorder.recordAggTrade(sym, px, 50, true, ts);

      if (sec % 5 === 0) {
        latestBids = [[Number((px - 0.0002).toFixed(4)), 500]];
        latestAsks = [[Number((px + 0.0002).toFixed(4)), 500]];
        ctx.confluenceEngine.orderFlowEngine.updateDepth(latestBids, latestAsks, ts);
      }

      if (sec === 5) {
        const closed1m: KlineCandle = {
          time: Math.floor(t0 / 1000),
          open: 2.0,
          high: 2.002,
          low: 1.999,
          close: px,
          volume: 900,
        };
        mtfManager.updateCandle(sym, '1m', closed1m, true, ts);
        ctx.alphaRegistry.onCandleClosed(closed1m, '1m');
        recorder.recordKlineClose(sym, '1m', closed1m, ts);
      }

      // Mirror live streamsManager.onKline in-progress candle updates for 1m, 15m, 1h
      for (const [tf, ms] of [['1m', 60_000], ['15m', 15 * 60_000], ['1h', 3600_000]] as const) {
        const bucketSec = Math.floor(ts / ms) * Math.floor(ms / 1000);
        const existing = mtfManager.getCandles(sym, tf);
        const last = existing[existing.length - 1];
        if (!last || last.time !== bucketSec) {
          mtfManager.updateCandle(
            sym,
            tf,
            { time: bucketSec, open: px, high: px, low: px, close: px, volume: 150 },
            false,
            ts
          );
        } else {
          mtfManager.updateCandle(
            sym,
            tf,
            {
              time: bucketSec,
              open: last.open,
              high: Math.max(last.high, px),
              low: Math.min(last.low, px),
              close: px,
              volume: last.volume + 150,
            },
            false,
            ts
          );
        }
      }

      // Flush bucket before evaluating next
      await recorder.flushCompleted(ts + 1000);

      const evalRes = evaluateAndTickShadowArena(
        {
          symbol: sym,
          evalPrice: latestMark,
          nowMs: ts,
          ctx,
          mtfManager,
          vwap: liveVwap,
          fundingRate: latestFunding,
        },
        arena
      );
      if (evalRes) {
        liveEvals.push({ t: ts, snap: evalRes.snapshot });
      }
    }

    await recorder.flushAll(t0 + 20_000);
    arena.closeAllOpenPositions(t0 + 11_000, 'END_OF_REPLAY');
    const liveTrades = arena.listTrades(variant.id, 100);

    // Replay from the recorded .jsonl archive
    const archive = loadRecorded1sArchive(dir, [sym]);
    expect(archive.checkpoints.length).toBe(1);
    expect(archive.klineCloses.length).toBe(1);
    expect(archive.slices.length).toBe(12);
    expect(archive.slices[0]!.o).toBe(2.0);

    const replayEvals: Array<{ t: number; snap: ConfluenceSnapshot }> = [];
    const replayRes = runRecorder1sReplay({
      slices: archive.slices,
      symbols: [sym],
      warmupEndMs: t0,
      variant,
      useMarkPrice: true,
      executionMode: 'shadow',
      closeOpenAtEnd: true,
      klineCloses: archive.klineCloses,
      checkpoints: archive.checkpoints,
      onTickEvaluated: (ev) => {
        replayEvals.push({ t: ev.nowMs, snap: ev.snapshot });
      },
    });

    expect(replayEvals.length).toBe(liveEvals.length);
    for (let k = 0; k < liveEvals.length; k++) {
      const l = liveEvals[k]!.snap;
      const r = replayEvals[k]!.snap;
      expect(r.compositeScore).toBe(l.compositeScore);
      expect(r.recommendedAction).toBe(l.recommendedAction);
      expect(r.consensusBias).toBe(l.consensusBias);
      expect(r.consensusMet).toBe(l.consensusMet);
      for (const pid of ['NATIVE_SMC', 'CVD_ABSORPTION', 'LIQ_CLUSTERS', 'FUNDING_ARBITRAGE'] as const) {
        const lp = l.pillars.find((p) => p.id === pid);
        const rp = r.pillars.find((p) => p.id === pid);
        expect(rp?.bias).toBe(lp?.bias);
        expect(rp?.score).toBe(lp?.score);
      }
    }

    expect(replayRes.trades.length).toBe(liveTrades.length);
    for (let k = 0; k < liveTrades.length; k++) {
      expect(replayRes.trades[k]!.symbol).toBe(liveTrades[k]!.symbol);
      expect(replayRes.trades[k]!.side).toBe(liveTrades[k]!.side);
      expect(replayRes.trades[k]!.entry_price).toBe(liveTrades[k]!.entry_price);
      expect(replayRes.trades[k]!.exit_price).toBe(liveTrades[k]!.exit_price);
      expect(replayRes.trades[k]!.exit_reason).toBe(liveTrades[k]!.exit_reason);
      expect(replayRes.trades[k]!.realized_pnl_usd).toBe(liveTrades[k]!.realized_pnl_usd);
      expect(replayRes.trades[k]!.fees_usd).toBe(liveTrades[k]!.fees_usd);
    }
  });

  it('loads legacy archives without o, kline_close, or checkpoint backwards-compatibly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-legacy-rec-'));
    tempDirs.push(dir);
    const t0 = Date.UTC(2026, 11, 10, 0, 0, 0);
    const lines = [
      JSON.stringify({ t: t0, s: 'SOLUSDT', p: 130.5, h: 130.6, l: 130.4, b: 10, q: 5, m: 130.52 }),
      JSON.stringify({ t: t0 + 1000, s: 'SOLUSDT', p: 130.7, h: 130.8, l: 130.5, b: 8, q: 4, m: 130.71 }),
    ];
    fs.writeFileSync(path.join(dir, '2026-12-10.jsonl'), lines.join('\n'), 'utf8');

    const archive = loadRecorded1sArchive(dir, ['SOLUSDT']);
    expect(archive.slices).toHaveLength(2);
    expect(archive.klineCloses).toHaveLength(0);
    expect(archive.checkpoints).toHaveLength(0);

    const dirMap = loadRecordedMarketDirectory(dir, ['SOLUSDT']);
    expect(dirMap.get('SOLUSDT')?.candles15m[0]?.open).toBe(130.5);
  });

  it('eliminates alphabetical (t, s) ordering skew in shouldDeferEntry via two-pass per timestamp', () => {
    const startMs = Date.UTC(2026, 11, 15, 12, 0, 0);
    const c1m = makeCandles(30, startMs - 30 * 60_000, 60_000, 100, 2);
    const c15m = makeCandles(25, startMs - 25 * 15 * 60_000, 15 * 60_000, 100, 2);
    const c1h = makeCandles(10, startMs - 10 * 3600_000, 3600_000, 100, 2);

    // Mock ConfluenceEngine.evaluate so BTCUSDT (alphabetically first) has score 75,
    // while SOLUSDT (alphabetically second) has score 88 at the EXACT SAME timestamp startMs.
    vi.spyOn(ConfluenceEngine.prototype, 'evaluate').mockImplementation((input) => ({
      symbol: input.symbol,
      timestamp: input.timestamp ?? startMs,
      compositeScore: input.symbol === 'SOLUSDT' ? 88 : 75,
      consensusMet: true,
      consensusBias: 'BULLISH',
      recommendedAction: 'BUY',
      macroRegime: 'MACRO_BULLISH',
      macroVetoActive: false,
      noiseBandActive: false,
      eventBlackoutActive: false,
      activeFvgs: [],
      activeOrderBlocks: [],
      latestSweep: null,
      blockReason: null,
      threshold: 70,
      bullishCount: 4,
      bearishCount: 0,
      neutralCount: 0,
      pillars: [
        { id: 'NATIVE_SMC', title: 'SMC', bias: 'BULLISH', score: 80, valueText: '', subText: '', confirmed: true, updatedAt: startMs },
        { id: 'CVD_ABSORPTION', title: 'CVD', bias: 'BULLISH', score: 80, valueText: '', subText: '', confirmed: true, updatedAt: startMs },
        { id: 'LIQ_CLUSTERS', title: 'LIQ', bias: 'BULLISH', score: 80, valueText: '', subText: '', confirmed: true, updatedAt: startMs },
        { id: 'FUNDING_ARBITRAGE', title: 'Funding', bias: 'BULLISH', score: 80, valueText: '', subText: '', confirmed: true, updatedAt: startMs },
      ],
    }));

    const variant: ShadowVariantConfig = {
      ...DEFAULT_SHADOW_VARIANTS[0]!,
      id: 'two_pass_test',
      enabled: true,
      maxConcurrentPositions: 1,
      consensusThreshold: 70,
    };

    const res = runRecorder1sReplay({
      slices: [
        { t: startMs, s: 'BTCUSDT', o: 100, p: 100, h: 100.1, l: 99.9, b: 5, q: 5, m: 100 },
        { t: startMs, s: 'SOLUSDT', o: 100, p: 100, h: 100.1, l: 99.9, b: 5, q: 5, m: 100 },
      ],
      symbols: ['BTCUSDT', 'SOLUSDT'],
      warmupEndMs: startMs,
      variant,
      executionMode: 'shadow',
      initialCandles: {
        BTCUSDT: { c1m, c15m, c1h },
        SOLUSDT: { c1m, c15m, c1h },
      },
    });

    // Because Pass 1 evaluates both BTCUSDT and SOLUSDT before Pass 2 runs arena.onTick,
    // BTCUSDT sees SOLUSDT's higher score (88 > 75) and defers, so SOLUSDT wins the 1 slot!
    expect(res.trades).toHaveLength(1);
    expect(res.trades[0]!.symbol).toBe('SOLUSDT');
  });

  it('does not double-close canonical kline_close candles across 1m rollover or record empty startup checkpoints', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-kline-close-'));
    tempDirs.push(dir);
    const startMs = Date.UTC(2026, 11, 15, 13, 0, 0);
    const c1m = makeCandles(30, startMs - 30 * 60_000, 60_000, 100, 2);
    const c15m = makeCandles(25, startMs - 25 * 15 * 60_000, 15 * 60_000, 100, 2);
    const c1h = makeCandles(10, startMs - 10 * 3600_000, 3600_000, 100, 2);

    let hydrated = false;
    const recorder = new MarketRecorderService({
      dir,
      sliceMs: 1_000,
      getCheckpointSnapshot: (tsMs) => ({
        type: 'checkpoint' as const,
        t: tsMs,
        symbols: (hydrated
          ? {
              SOLUSDT: { candles1m: c1m, candles15m: c15m, candles1h: c1h },
            }
          : {}) as Record<string, { candles1m: KlineCandle[]; candles15m: KlineCandle[]; candles1h: KlineCandle[] }>,
      }),
    });
    recorder.start();
    hydrated = true;
    recorder.recordStartupCheckpoint(startMs);
    await recorder.stop();

    const archive = loadRecorded1sArchive(dir, ['SOLUSDT']);
    expect(archive.checkpoints).toHaveLength(1);
    expect(archive.checkpoints[0]!.symbols.SOLUSDT?.candles1m).toHaveLength(30);

    const { AlphaRegistry } = await import('../alphaRegistry.js');
    const onCandleSpy = vi.spyOn(AlphaRegistry.prototype, 'onCandleClosed');

    const canonicalBar: KlineCandle = {
      time: Math.floor(startMs / 1000),
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 500,
    };

    runRecorder1sReplay({
      slices: [
        { t: startMs, s: 'SOLUSDT', o: 100, p: 100, h: 100.2, l: 99.8, b: 5, q: 5, m: 100 },
        { t: startMs + 60_000, s: 'SOLUSDT', o: 100.5, p: 100.6, h: 100.7, l: 100.4, b: 5, q: 5, m: 100.6 },
      ],
      symbols: ['SOLUSDT'],
      warmupEndMs: startMs,
      executionMode: 'shadow',
      initialCandles: { SOLUSDT: { c1m, c15m, c1h } },
      klineCloses: [
        { type: 'kline_close', t: startMs + 60_000, s: 'SOLUSDT', tf: '1m', candle: canonicalBar },
      ],
    });

    const callsForCanonical1m = onCandleSpy.mock.calls.filter(
      ([candle, tf]) => tf === '1m' && candle.time === canonicalBar.time
    );
    expect(callsForCanonical1m).toHaveLength(1);
    expect(callsForCanonical1m[0]![0].close).toBe(100.5);
  });
});
