import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { MarketRecorderService, type RecordedMarketSliceLine } from '../marketRecorderService.js';
import { loadRecorded1sArchive } from '../../quant/robustness/recorder1sReplay.js';
import { AlphaRegistry } from '../../quant/alphaRegistry.js';
import { CvdAbsorptionFactor } from '../../quant/factors/cvdAbsorptionFactor.js';
import { MacroRegimeFactor } from '../../quant/factors/macroRegimeFactor.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradeos-recorder-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('MarketRecorderService', () => {
  it('buckets live aggTrades into 10s slices and writes context snapshot fields to daily JSONL', async () => {
    const dir = makeTempDir();
    const recorder = new MarketRecorderService({
      dir,
      sliceMs: 10_000,
      depthLevels: 2,
      getContextSnapshot: () => ({
        markPrice: 62.55,
        fundingRate: 0.00012,
        bids: [[62.54, 100], [62.53, 200], [62.52, 300]],
        asks: [[62.56, 150], [62.57, 250], [62.58, 350]],
        vpin: 0.31234,
        cvd: -42.5,
      }),
    });

    const baseTs = Date.UTC(2026, 11, 7, 10, 0, 0);
    recorder.recordAggTrade('SOLUSDT', 62.50, 2, false, baseTs + 1000);
    recorder.recordAggTrade('SOLUSDT', 62.60, 3, true, baseTs + 4000);

    // Not flushed before 10s window ends
    expect(await recorder.flushCompleted(baseTs + 9000)).toBe(0);

    // Flushed after 10s window completes
    expect(await recorder.flushCompleted(baseTs + 10_000)).toBe(1);

    const status = recorder.getStatus();
    expect(status.totalLinesRecorded).toBe(1);
    expect(status.files.length).toBe(1);
    expect(status.files[0]!.name).toBe('2026-12-07.jsonl');

    const raw = fs.readFileSync(path.join(dir, '2026-12-07.jsonl'), 'utf8').trim();
    const parsed = JSON.parse(raw) as RecordedMarketSliceLine;
    expect(parsed.t).toBe(baseTs);
    expect(parsed.s).toBe('SOLUSDT');
    expect(parsed.p).toBe(62.56); // (62.5*2 + 62.6*3) / 5
    expect(parsed.h).toBe(62.6);
    expect(parsed.l).toBe(62.5);
    expect(parsed.b).toBe(2);
    expect(parsed.q).toBe(3);
    expect(parsed.m).toBe(62.55);
    expect(parsed.f).toBe(0.00012);
    expect(parsed.bids).toHaveLength(2);
    expect(parsed.asks).toHaveLength(2);
    expect(parsed.vpin).toBe(0.3123);
    expect(parsed.cvd).toBe(-42.5);
  });

  it('gzips previous-day JSONL files, prunes old days, and rejects path traversal on download', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, '2026-12-04.jsonl'), '{"t":1}\n');
    fs.writeFileSync(path.join(dir, '2026-12-05.jsonl'), '{"t":2}\n');
    fs.writeFileSync(path.join(dir, '2026-12-06.jsonl'), '{"t":3}\n');
    fs.writeFileSync(path.join(dir, '2026-12-07.jsonl'), '{"t":4}\n');

    const recorder = new MarketRecorderService({
      dir,
      retentionDays: 3,
      maxTotalBytes: 25 * 1024 * 1024,
    });

    await recorder.maintainStorage(Date.UTC(2026, 11, 7, 12, 0, 0));

    const status = recorder.getStatus();
    expect(status.files.map((f) => f.name)).toEqual([
      '2026-12-05.jsonl.gz',
      '2026-12-06.jsonl.gz',
      '2026-12-07.jsonl',
    ]);

    const gzBuf = fs.readFileSync(path.join(dir, '2026-12-06.jsonl.gz'));
    expect(zlib.gunzipSync(gzBuf).toString('utf8')).toBe('{"t":3}\n');

    expect(recorder.resolveDownloadFile('../tradeos.db')).toBeNull();
    expect(recorder.resolveDownloadFile('2026-12-06.jsonl.gz')).toBe(path.join(dir, '2026-12-06.jsonl.gz'));
  });

  it('records eventBlackout, sentiment, and economicEvents meta lines and restores them via loadRecorded1sArchive', async () => {
    const dir = makeTempDir();
    const baseTs = Date.UTC(2026, 11, 12, 10, 0, 0);
    const recorder = new MarketRecorderService({
      dir,
      sliceMs: 1_000,
      getContextSnapshot: () => ({
        markPrice: 60.1,
        bids: [[60.09, 50]],
        asks: [[60.11, 50]],
        eventBlackout: true,
        sentimentScore: 74,
        sentimentBias: 'BULLISH',
        economicEvents: [
          {
            id: 'ff_cpi_1',
            name: 'CPI m/m',
            timestamp: baseTs + 300_000,
            impact: 'HIGH',
            currency: 'USD',
          },
        ],
      }),
    });

    recorder.recordAggTrade('SOLUSDT', 60.1, 10, false, baseTs + 100);
    await recorder.flushCompleted(baseTs + 1_000);

    const archive = loadRecorded1sArchive(dir, ['SOLUSDT']);
    expect(archive.economicEvents).toHaveLength(1);
    expect(archive.economicEvents[0]!.id).toBe('ff_cpi_1');
    expect(archive.slices).toHaveLength(1);
    expect(archive.slices[0]!.eb).toBe(true);
    expect(archive.slices[0]!.sent).toBe(74);
    expect(archive.slices[0]!.sb).toBe('B');
  });
});

describe('AlphaRegistry & factor passive checkpointing', () => {
  it('round-trips windowStates, calibratedWeights, empiricalMetrics, and factor rolling buffers without serializing MacroRegimeFactor.candles', () => {
    const reg1 = new AlphaRegistry();
    const cvd1 = new CvdAbsorptionFactor();
    const macro1 = new MacroRegimeFactor();
    reg1.registerFactor(cvd1);
    reg1.registerFactor(macro1);

    // Populate factor buffers via warmup + synthetic state
    const candles = Array.from({ length: 30 }, (_, i) => ({
      time: 1700000000 + i * 3600,
      open: 100 + i * 0.1,
      high: 101 + i * 0.1,
      low: 99 + i * 0.1,
      close: 100.5 + i * 0.1,
      volume: 1000 + i * 10,
    }));
    cvd1.warmup(candles);
    macro1.warmup(candles);
    macro1.computeFactor({
      symbol: 'SOLUSDT',
      currentPrice: 103.5,
      candles,
      timestamp: 1700000000,
    } as any);

    reg1.setCalibratedWeight('CVD_ABSORPTION', 0.31);
    reg1.setEmpiricalMetrics({
      CVD_ABSORPTION: { informationCoefficient: 0.18, informationRatio: 1.4, sampleSize: 25 },
    });
    const exp1 = (reg1 as any).exportState();

    expect(exp1.calibratedWeights.CVD_ABSORPTION).toBe(0.31);
    expect(exp1.empiricalMetrics.CVD_ABSORPTION.sampleSize).toBe(25);
    expect(exp1.factorStates.CVD_ABSORPTION.deltaHistory.length).toBe(30);
    expect(exp1.factorStates.MACRO_REGIME).toBeDefined();
    expect('candles' in exp1.factorStates.MACRO_REGIME).toBe(false);

    const reg2 = new AlphaRegistry();
    const cvd2 = new CvdAbsorptionFactor();
    const macro2 = new MacroRegimeFactor();
    reg2.registerFactor(cvd2);
    reg2.registerFactor(macro2);
    (reg2 as any).restoreState(exp1);

    const exp2 = (reg2 as any).exportState();
    expect(exp2).toEqual(exp1);
  });

  it('sanitizes corrupted, NaN/Infinity, oversized, and unknown-factor restoreState payloads', () => {
    const reg = new AlphaRegistry();
    const cvd = new CvdAbsorptionFactor();
    const macro = new MacroRegimeFactor();
    reg.registerFactor(cvd);
    reg.registerFactor(macro);

    const badPayload = {
      windowStates: {
        CVD_ABSORPTION: [...Array.from({ length: 75 }, (_, i) => i * 0.01), NaN, Infinity],
        UNKNOWN_FACTOR: [0.5, 0.6],
      },
      calibratedWeights: {
        UNKNOWN_FACTOR: 0.9,
        CVD_ABSORPTION: 0.001,
      },
      empiricalMetrics: {
        UNKNOWN_FACTOR: { informationCoefficient: 0.5, sampleSize: 10 },
        CVD_ABSORPTION: { informationCoefficient: NaN, informationRatio: 1.2, sampleSize: 12 },
      },
      factorStates: {
        UNKNOWN_FACTOR: { foo: 'bar' },
        CVD_ABSORPTION: {
          deltaHistory: [...Array.from({ length: 80 }, (_, i) => i), NaN, -Infinity],
          lastPrice: -5,
        },
        MACRO_REGIME: {
          yzRingBuffer: [...Array.from({ length: 200 }, (_, i) => i * 0.001), NaN],
          yzHead: 999,
          volatilityRegime: 'INVALID_MODE',
        },
      },
    };

    (reg as any).restoreState(badPayload);
    const out = (reg as any).exportState();

    expect(out.windowStates.UNKNOWN_FACTOR).toBeUndefined();
    expect(out.windowStates.CVD_ABSORPTION.length).toBeLessThanOrEqual(60);
    expect(out.windowStates.CVD_ABSORPTION.every((n: number) => Number.isFinite(n))).toBe(true);

    expect(out.calibratedWeights.UNKNOWN_FACTOR).toBeUndefined();
    expect(out.calibratedWeights.CVD_ABSORPTION).toBeGreaterThanOrEqual(0.05);

    expect(out.factorStates.CVD_ABSORPTION.deltaHistory.length).toBe(60);
    expect(out.factorStates.CVD_ABSORPTION.deltaHistory.every((n: number) => Number.isFinite(n))).toBe(true);
    expect(out.factorStates.CVD_ABSORPTION.lastPrice).toBe(0);

    expect(out.factorStates.MACRO_REGIME.yzRingBuffer.length).toBe(168);
    expect(out.factorStates.MACRO_REGIME.yzHead).toBe(167);
    expect(['LOW_VOL_RANGE', 'HIGH_VOL_TREND']).toContain(out.factorStates.MACRO_REGIME.volatilityRegime);
  });
});

describe('MarketRecorderService recordMarkPrice & compact buckets', () => {
  it('writes compact quiet-second slices on flat markPrice and tracks intra-second mo/mh/ml/mc/mcnt extremes', async () => {
    const dir = makeTempDir();
    const baseTs = Date.UTC(2026, 11, 20, 1, 35, 40);
    const recorder = new MarketRecorderService({
      dir,
      sliceMs: 1_000,
      getContextSnapshot: () => ({
        markPrice: 1580.0, // deliberately shifted next-second mark to test snap.markPrice guard
        bids: [[1569.4, 10]],
        asks: [[1569.5, 10]],
      }),
    });

    // Quiet second with flat mark price (omits o/h/l/c and mo/mh/ml/mc)
    (recorder as any).recordMarkPrice('ETHUSDT', 1569.43, baseTs + 100);
    (recorder as any).recordMarkPrice('ETHUSDT', 1569.43, baseTs + 400);
    (recorder as any).recordMarkPrice('ETHUSDT', 1569.43, baseTs + 800);
    await recorder.flushCompleted(baseTs + 1_000);

    // Quiet second with intra-second SL wick spike
    (recorder as any).recordMarkPrice('ETHUSDT', 1568.9, baseTs + 1_100);
    (recorder as any).recordMarkPrice('ETHUSDT', 1570.17, baseTs + 1_400);
    (recorder as any).recordMarkPrice('ETHUSDT', 1569.43, baseTs + 1_800);
    await recorder.flushCompleted(baseTs + 2_000);

    const lines = fs
      .readFileSync(path.join(dir, '2026-12-20.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as RecordedMarketSliceLine);

    expect(lines).toHaveLength(2);
    // Flat quiet second
    expect(lines[0]!.p).toBe(1569.43);
    expect(lines[0]!.b).toBe(0);
    expect(lines[0]!.q).toBe(0);
    expect(lines[0]!.m).toBe(1569.43);
    expect((lines[0] as any).mcnt).toBe(3);
    expect(lines[0]!.o).toBeUndefined();
    expect(lines[0]!.h).toBeUndefined();
    expect(lines[0]!.l).toBeUndefined();
    expect(lines[0]!.c).toBeUndefined();
    expect((lines[0] as any).mo).toBeUndefined();
    expect((lines[0] as any).mh).toBeUndefined();

    // Spiked quiet second — snap.markPrice (1580) must NOT overwrite bucket.mc (1569.43)
    expect((lines[1] as any).mo).toBe(1568.9);
    expect((lines[1] as any).mh).toBe(1570.17);
    expect((lines[1] as any).ml).toBe(1568.9);
    expect((lines[1] as any).mc).toBe(1569.43);
    expect(lines[1]!.m).toBe(1569.43);
    expect((lines[1] as any).mcnt).toBe(3);
  });

  it('preserves trade o/h/l/c independently when recordMarkPrice opens a bucket before recordAggTrade', async () => {
    const dir = makeTempDir();
    const baseTs = Date.UTC(2026, 11, 20, 2, 0, 0);
    const recorder = new MarketRecorderService({
      dir,
      sliceMs: 1_000,
    });

    (recorder as any).recordMarkPrice('SOLUSDT', 60.0, baseTs + 50);
    (recorder as any).recordMarkPrice('SOLUSDT', 60.5, baseTs + 150);
    recorder.recordAggTrade('SOLUSDT', 59.9, 2, false, baseTs + 200);
    recorder.recordAggTrade('SOLUSDT', 60.1, 3, true, baseTs + 500);
    await recorder.flushCompleted(baseTs + 1_000);

    const parsed = JSON.parse(
      fs.readFileSync(path.join(dir, '2026-12-20.jsonl'), 'utf8').trim()
    ) as any;

    expect(parsed.o).toBe(59.9);
    expect(parsed.h).toBe(60.1);
    expect(parsed.l).toBe(59.9);
    expect(parsed.c).toBe(60.1);
    expect(parsed.b).toBe(2);
    expect(parsed.q).toBe(3);
    expect(parsed.mo).toBe(60.0);
    expect(parsed.mh).toBe(60.5);
    expect(parsed.ml).toBe(60.0);
    expect(parsed.mc).toBe(60.5);
    expect(parsed.mcnt).toBe(2);
  });
});
