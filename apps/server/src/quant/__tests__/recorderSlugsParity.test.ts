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
});
