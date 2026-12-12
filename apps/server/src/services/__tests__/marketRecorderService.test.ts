import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { MarketRecorderService, type RecordedMarketSliceLine } from '../marketRecorderService.js';
import { loadRecorded1sArchive } from '../../quant/robustness/recorder1sReplay.js';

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
