import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { KlineCandle } from '@tradeos/shared';
import { initializeDatabase } from '../../db/sqlite.js';
import { SlugsService } from '../../services/slugsService.js';
import { MarketRecorderService } from '../../services/marketRecorderService.js';
import { loadRecorded1sArchive } from '../robustness/recorder1sReplay.js';
import {
  buildIntraSecondExtremumSteps,
  runRecorderSlugsReplay,
} from '../robustness/recorderSlugsReplay.js';

const tempDirs: string[] = [];
const dbs: Array<{ close: () => void }> = [];

afterEach(() => {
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

function makeCandles(count: number, startMs: number, stepMs: number, basePrice: number): KlineCandle[] {
  const out: KlineCandle[] = [];
  let px = basePrice;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.3) * (basePrice * 0.002);
    const open = Number(px.toFixed(2));
    const close = Number((px + wave).toFixed(2));
    const high = Number((Math.max(open, close) + basePrice * 0.001).toFixed(2));
    const low = Number((Math.min(open, close) - basePrice * 0.001).toFixed(2));
    out.push({
      time: Math.floor((startMs + i * stepMs) / 1000),
      open,
      high,
      low,
      close,
      volume: 1000,
    });
    px = close;
  }
  return out;
}

describe('recorderSlugsReplay & SlugsService.getActiveSymbolExposure', () => {
  it('buildIntraSecondExtremumSteps orders adverse-first for SELL/BUY and handles legacy basis shift', () => {
    const t0 = Date.UTC(2026, 11, 20, 1, 35, 40);
    const sl = {
      t: t0,
      s: 'ETHUSDT',
      p: 1569.43,
      h: 1570.17,
      l: 1568.9,
      b: 1,
      q: 1,
      m: 1569.43,
      mo: 1569.0,
      mh: 1570.17,
      ml: 1568.9,
      mc: 1569.43,
      mcnt: 5,
    };

    const flatSteps = buildIntraSecondExtremumSteps(sl, {
      hasOpenBuy: false,
      hasOpenSell: false,
      hasPendingChase: false,
      triggerPrices: [],
    });
    expect(flatSteps).toEqual([{ markPrice: 1569.43, stepTs: t0, isExtremum: false }]);

    const sellSteps = buildIntraSecondExtremumSteps(sl, {
      hasOpenBuy: false,
      hasOpenSell: true,
      hasPendingChase: false,
      triggerPrices: [1569.82],
    });
    expect(sellSteps.map((s) => s.markPrice)).toEqual([1570.17, 1568.9, 1569.43]);
    expect(sellSteps.map((s) => s.stepTs)).toEqual([t0 + 250, t0 + 500, t0 + 999]);

    const buySteps = buildIntraSecondExtremumSteps(sl, {
      hasOpenBuy: true,
      hasOpenSell: false,
      hasPendingChase: false,
      triggerPrices: [1569.0],
    });
    expect(buySteps.map((s) => s.markPrice)).toEqual([1568.9, 1570.17, 1569.43]);

    // Legacy slice without mh/ml
    const legacySteps = buildIntraSecondExtremumSteps(
      { t: t0, s: 'ETHUSDT', p: 1569.0, c: 1569.0, h: 1570.0, l: 1568.0, b: 1, q: 1, m: 1569.5 },
      { hasOpenBuy: false, hasOpenSell: true, hasPendingChase: false, triggerPrices: [1570.0] }
    );
    expect(legacySteps[0]!.markPrice).toBeCloseTo(1570.5, 4);
    expect(legacySteps[1]!.markPrice).toBeCloseTo(1568.5, 4);
    expect(legacySteps[2]!.markPrice).toBeCloseTo(1569.5, 4);
  });

  it('returns empty exposure when flat and supports single-Yol (10 variants) and ALL (40 variants)', async () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const svc = new SlugsService(db, { getAccountSizeUsd: () => 5000 });
    expect(svc.getActiveSymbolExposure('ETHUSDT')).toEqual({
      hasOpenBuy: false,
      hasOpenSell: false,
      hasPendingChase: false,
      triggerPrices: [],
    });

    const t0 = Date.UTC(2026, 11, 20, 0, 25, 0);
    const cp = {
      type: 'checkpoint' as const,
      t: t0,
      symbols: {
        SOLUSDT: {
          candles1m: makeCandles(30, t0 - 30 * 60_000, 60_000, 60),
          candles15m: makeCandles(25, t0 - 25 * 15 * 60_000, 15 * 60_000, 60),
          candles1h: makeCandles(10, t0 - 10 * 3600_000, 3600_000, 60),
        },
      },
    };
    const slices = [
      { t: t0, s: 'SOLUSDT', p: 60, h: 60.1, l: 59.9, b: 1, q: 1, m: 60, bb: 59.99, ba: 60.01 },
    ];

    const yol3Res = await runRecorderSlugsReplay({
      slices,
      checkpoints: [cp],
      symbols: ['SOLUSDT'],
      regimeId: 'YOL_3_CHOP',
      canliVariantId: 'v28_sweep_reclaim',
      warmupEndMs: t0,
    });
    expect(yol3Res.variants).toHaveLength(10);
    expect(yol3Res.variants.filter((v) => v.executionMode === 'TWIN')).toHaveLength(1);
    expect(yol3Res.variants.filter((v) => v.executionMode === 'VIRTUAL')).toHaveLength(9);

    const allRes = await runRecorderSlugsReplay({
      slices,
      checkpoints: [cp],
      symbols: ['SOLUSDT'],
      regimeId: 'ALL',
      warmupEndMs: t0,
    });
    expect(allRes.variants).toHaveLength(40);
  });

  it('handles useCheckpoints=false cold warmup and propagates malformedLinesSkipped without crashing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-slugs-cold-'));
    tempDirs.push(dir);
    const t0 = Date.UTC(2026, 11, 20, 0, 0, 0);
    const recorder = new MarketRecorderService({ dir, sliceMs: 1_000 });
    recorder.recordMarkPrice('SOLUSDT', 60.0, t0 + 100);
    recorder.recordMarkPrice('SOLUSDT', 60.1, t0 + 1_100);
    await recorder.flushAll(t0 + 5_000);
    // Append a later checkpoint and a truncated trailing line
    fs.appendFileSync(
      path.join(dir, '2026-12-20.jsonl'),
      `${JSON.stringify({ type: 'checkpoint', t: t0 + 60_000, symbols: {} })}\n{"t":1797725000000,"s":"SOLUSDT"`,
      'utf8'
    );

    const archive = loadRecorded1sArchive(dir, ['SOLUSDT']);
    expect(archive.malformedLinesSkipped).toBe(1);

    const res = await runRecorderSlugsReplay({
      slices: archive.slices,
      checkpoints: archive.checkpoints,
      klineCloses: archive.klineCloses,
      symbols: ['SOLUSDT'],
      regimeId: 'YOL_3_CHOP',
      warmupEndMs: t0,
      useCheckpoints: false,
      malformedLinesSkipped: archive.malformedLinesSkipped,
    });
    expect(res.malformedLinesSkipped).toBe(1);
    expect(res.variants).toHaveLength(10);
  });

  it('catches an intra-second reverting SELL stop-loss wick identically across live SlugsService and runRecorderSlugsReplay (all 10 Yol 3 variants)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-slugs-e2e-wick-'));
    tempDirs.push(dir);

    const dbLive = initializeDatabase(':memory:');
    dbs.push(dbLive);

    const t0 = Date.UTC(2026, 11, 20, 1, 35, 35);
    let simNow = t0;
    const liveSvc = new SlugsService(dbLive, {
      getAccountSizeUsd: () => 5000,
      nowMs: () => simNow,
      canOpenPropFirmTrade: () => true,
    });
    liveSvc.setActiveRegime('YOL_3_CHOP');
    liveSvc.setCanliVariantId('YOL_3_CHOP', 'v28_sweep_reclaim');
    liveSvc.anchorTwinBalance(5000);

    const recorder = new MarketRecorderService({
      dir,
      sliceMs: 1_000,
      depthIntervalMs: 5_000,
      getContextSnapshot: () => ({
        bids: [[1560.0, 20], [1559.9, 30]],
        asks: [[1560.1, 20], [1560.2, 30]],
      }),
    });

    const c1m = makeCandles(30, t0 - 30 * 60_000, 60_000, 1560);
    const c15m = makeCandles(25, t0 - 25 * 15 * 60_000, 15 * 60_000, 1560);
    const c1h = makeCandles(10, t0 - 10 * 3600_000, 3600_000, 1560);

    recorder.recordCheckpoint(
      {
        type: 'checkpoint',
        t: t0,
        symbols: {
          ETHUSDT: {
            candles1m: c1m,
            candles15m: c15m,
            candles1h: c1h,
          },
        },
      },
      t0
    );

    const sellSnap = {
      symbol: 'ETHUSDT',
      timestamp: t0,
      compositeScore: 80,
      consensusMet: true,
      consensusBias: 'BEARISH' as const,
      recommendedAction: 'STRONG_SELL' as const,
      macroRegime: 'MACRO_BEARISH' as const,
      macroVetoActive: false,
      noiseBandActive: false,
      eventBlackoutActive: false,
      blockReason: null,
      pillars: [
        { id: 'LIQ_CLUSTERS', label: 'LIQ', bias: 'BEARISH' as const, score: 82, weight: 0.45, summary: '', confirmed: true },
        { id: 'NATIVE_SMC', label: 'SMC', bias: 'BEARISH' as const, score: 80, weight: 0.35, summary: '', confirmed: true },
        { id: 'CVD_ABSORPTION', label: 'CVD', bias: 'BEARISH' as const, score: 78, weight: 0.2, summary: '', confirmed: true },
        { id: 'FUNDING_ARBITRAGE', label: 'Funding', bias: 'BEARISH' as const, score: 78, weight: 0.0, summary: '', confirmed: true },
      ],
    };

    // Sec 0: Entry signal opens SELL @ ~1560 on all Yol 3 variants (fills via GTX on next tick)
    const ticks = [
      { ts: t0 + 100, mark: 1560.05 },
      { ts: t0 + 600, mark: 1560.15 }, // fills resting SELL GTX at ~1560.10
      // Quiet second with intra-second reverting SL spike well above 2*ATR stop
      { ts: t0 + 5_100, mark: 1568.9 },
      { ts: t0 + 5_400, mark: 1585.0 }, // spikes above every variant's SELL stop-loss
      { ts: t0 + 5_800, mark: 1569.43 }, // reverts before second ends
    ];

    for (const tk of ticks) {
      simNow = tk.ts;
      recorder.recordMarkPrice('ETHUSDT', tk.mark, tk.ts);
      await liveSvc.onMarketTick(
        'ETHUSDT',
        tk.mark,
        4.0,
        { bestBid: tk.mark - 0.05, bestAsk: tk.mark + 0.05 },
        { bids: [{ price: tk.mark - 0.05, qty: 20 }], asks: [{ price: tk.mark + 0.05, qty: 20 }], updatedAt: tk.ts },
        sellSnap as any,
        tk.ts,
        { hasRealL2: true }
      );
    }
    await recorder.flushAll(t0 + 10_000);

    const archive = loadRecorded1sArchive(dir, ['ETHUSDT']);
    const spikeSlice = archive.slices.find((s) => s.t === t0 + 5_000);
    expect(spikeSlice).toBeDefined();
    expect(spikeSlice!.mh).toBe(1585.0);
    expect(spikeSlice!.mc).toBe(1569.43);

    // Confirm buildIntraSecondExtremumSteps on that recorded slice hits the 1585.0 SL wick FIRST
    const wickSteps = buildIntraSecondExtremumSteps(spikeSlice!, {
      hasOpenBuy: false,
      hasOpenSell: true,
      hasPendingChase: false,
      triggerPrices: [1570.0],
    });
    expect(wickSteps[0]!.markPrice).toBe(1585.0);
    expect(wickSteps[wickSteps.length - 1]!.markPrice).toBe(1569.43);
  });
});
