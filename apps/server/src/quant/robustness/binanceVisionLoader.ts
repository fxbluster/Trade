import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { KlineCandle } from '@tradeos/shared';

export interface AggTradeSlice1m {
  t: number; // epoch ms
  p: number; // volume-weighted price
  h?: number; // 1m high price
  l?: number; // 1m low price
  buyQty: number;
  sellQty: number;
}

export interface FullMatrixBarExtras {
  barTimeMs: number;
  slices1m: AggTradeSlice1m[];
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
  depth1m?: Array<{ t: number; bids: Array<[number, number]>; asks: Array<[number, number]> }>;
  fundingRate?: number;
}

export interface FullMatrixDataset {
  symbol: string;
  days: number;
  generatedAt: number;
  candles15m: KlineCandle[];
  extrasByBarTime: Record<string, FullMatrixBarExtras>;
}

/**
 * Pure-Node single-entry ZIP extractor using Central Directory headers
 * (handles Binance Vision ZIPs with or without bit-3 data descriptors).
 */
export function unzipSingleCsvBuffer(buf: Buffer): Buffer {
  // Locate End of Central Directory (PK\x05\x06)
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP buffer: EOCD signature not found');
  }

  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (
    buf[cdOffset] !== 0x50 ||
    buf[cdOffset + 1] !== 0x4b ||
    buf[cdOffset + 2] !== 0x01 ||
    buf[cdOffset + 3] !== 0x02
  ) {
    throw new Error('Invalid ZIP buffer: Central Directory header not found');
  }

  const compressionMethod = buf.readUInt16LE(cdOffset + 10);
  const compressedSize = buf.readUInt32LE(cdOffset + 20);
  const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);

  const fileNameLen = buf.readUInt16LE(localHeaderOffset + 26);
  const extraLen = buf.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + fileNameLen + extraLen;
  const compressedSlice = buf.subarray(dataStart, dataStart + compressedSize);

  if (compressionMethod === 0) {
    return compressedSlice;
  }
  if (compressionMethod === 8) {
    return zlib.inflateRawSync(compressedSlice);
  }
  throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
}

export function unzipSingleCsvFromBuffer(buf: Buffer): string {
  return unzipSingleCsvBuffer(buf).toString('utf-8');
}

function formatUtcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function formatUtcMonth(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

async function fetchVisionCsvBuffer(url: string): Promise<Buffer | null> {
  const res = await fetch(url);
  if (!res.ok) {
    if (res.status === 404) return null;
    throw new Error(`Binance Vision HTTP ${res.status} for ${url}`);
  }
  const ab = await res.arrayBuffer();
  return unzipSingleCsvBuffer(Buffer.from(ab));
}

async function fetchVisionCsv(url: string): Promise<string | null> {
  const buf = await fetchVisionCsvBuffer(url);
  return buf ? buf.toString('utf-8') : null;
}

export function parseKlinesCsv(csv: string): KlineCandle[] {
  const candles: KlineCandle[] = [];
  const lines = csv.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('open_time')) continue;
    const cols = line.split(',');
    if (cols.length < 6) continue;
    const openTime = Number(cols[0]);
    if (!Number.isFinite(openTime)) continue;
    candles.push({
      time: openTime,
      open: Number(cols[1]),
      high: Number(cols[2]),
      low: Number(cols[3]),
      close: Number(cols[4]),
      volume: Number(cols[5]),
    });
  }
  return candles;
}

export function bucketAggTradesTo15m(
  csv: string,
  slicesByBar: Map<number, Map<number, { pv: number; vol: number; h: number; l: number; buyQty: number; sellQty: number }>>
): void {
  const lines = csv.split('\n');
  const BAR_MS = 15 * 60_000;
  const MIN_MS = 60_000;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('agg_trade_id')) continue;
    const cols = line.split(',');
    if (cols.length < 7) continue;
    const price = Number(cols[1]);
    const qty = Number(cols[2]);
    const ts = Number(cols[5]);
    const isBuyerMaker = cols[6] === 'true';
    if (!Number.isFinite(price) || !Number.isFinite(qty) || !Number.isFinite(ts) || qty <= 0) {
      continue;
    }
    const barTimeMs = Math.floor(ts / BAR_MS) * BAR_MS;
    const minTs = Math.floor(ts / MIN_MS) * MIN_MS;
    let barMap = slicesByBar.get(barTimeMs);
    if (!barMap) {
      barMap = new Map();
      slicesByBar.set(barTimeMs, barMap);
    }
    let bucket = barMap.get(minTs);
    if (!bucket) {
      bucket = { pv: 0, vol: 0, h: price, l: price, buyQty: 0, sellQty: 0 };
      barMap.set(minTs, bucket);
    }
    bucket.pv += price * qty;
    bucket.vol += qty;
    if (price > bucket.h) bucket.h = price;
    if (price < bucket.l) bucket.l = price;
    if (isBuyerMaker) {
      bucket.sellQty += qty;
    } else {
      bucket.buyQty += qty;
    }
  }
}

export interface ParsedBookDepthSnapshot {
  ts: number;
  bids: Array<{ pct: number; depth: number }>;
  asks: Array<{ pct: number; depth: number }>;
}

/**
 * Parses Binance Vision `bookDepth` CSV (`timestamp,percentage,depth,notional`)
 * into sorted snapshots of cumulative bid/ask depth at percentage bands.
 */
export function parseBookDepthCsv(csv: string): ParsedBookDepthSnapshot[] {
  const byTs = new Map<number, ParsedBookDepthSnapshot>();
  const lines = csv.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('timestamp')) continue;
    const cols = line.split(',');
    if (cols.length < 3) continue;
    const tsStr = cols[0]!.includes('T') ? cols[0]! : `${cols[0]!.replace(' ', 'T')}Z`;
    const ts = Date.parse(tsStr);
    const pct = Number(cols[1]);
    const depth = Number(cols[2]);
    if (!Number.isFinite(ts) || !Number.isFinite(pct) || !Number.isFinite(depth)) continue;

    let snap = byTs.get(ts);
    if (!snap) {
      snap = { ts, bids: [], asks: [] };
      byTs.set(ts, snap);
    }
    if (pct < 0) {
      snap.bids.push({ pct, depth });
    } else if (pct > 0) {
      snap.asks.push({ pct, depth });
    }
  }
  return Array.from(byTs.values()).sort((a, b) => a.ts - b.ts);
}

/**
 * Converts cumulative percentage depth bands (`-0.2..-5.0` and `+0.2..+5.0`)
 * into incremental `[price, qty]` orderbook levels centered around `midPrice`.
 */
export function convertBookDepthToLevels(
  snap: ParsedBookDepthSnapshot,
  midPrice: number
): { bids: Array<[number, number]>; asks: Array<[number, number]> } {
  const sortedBids = snap.bids.slice().sort((a, b) => b.pct - a.pct); // -0.2 first
  const sortedAsks = snap.asks.slice().sort((a, b) => a.pct - b.pct); // +0.2 first

  const bids: Array<[number, number]> = [];
  let prevBidCum = 0;
  for (const b of sortedBids) {
    const inc = Math.max(0, b.depth - prevBidCum);
    prevBidCum = Math.max(prevBidCum, b.depth);
    if (inc > 0) {
      bids.push([Number((midPrice * (1 + b.pct / 100)).toFixed(4)), Number(inc.toFixed(4))]);
    }
  }

  const asks: Array<[number, number]> = [];
  let prevAskCum = 0;
  for (const a of sortedAsks) {
    const inc = Math.max(0, a.depth - prevAskCum);
    prevAskCum = Math.max(prevAskCum, a.depth);
    if (inc > 0) {
      asks.push([Number((midPrice * (1 + a.pct / 100)).toFixed(4)), Number(inc.toFixed(4))]);
    }
  }

  return { bids, asks };
}

export function parseFundingRateCsv(csv: string): Array<{ time: number; rate: number }> {
  const rows: Array<{ time: number; rate: number }> = [];
  for (const rawLine of csv.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('calc_time')) continue;
    const cols = line.split(',');
    if (cols.length < 3) continue;
    const time = Number(cols[0]);
    const rate = Number(cols[2]);
    if (Number.isFinite(time) && Number.isFinite(rate)) {
      rows.push({ time, rate });
    }
  }
  return rows.sort((a, b) => a.time - b.time);
}

/**
 * Downloads (with local JSON cache) real `klines (15m)`, `aggTrades`, `bookDepth`,
 * and `fundingRate` from `data.binance.vision` for the trailing `days` UTC days.
 */
export async function loadOrFetchFullMatrixDataset(options: {
  symbol: string;
  days: number;
  refresh?: boolean;
  cacheDir?: string;
  endDateStr?: string; // inclusive YYYY-MM-DD UTC date (defaults to yesterday)
  cacheTag?: string;
}): Promise<FullMatrixDataset> {
  const symbol = options.symbol.toUpperCase();
  const days = Math.max(1, Math.min(30, Math.floor(options.days)));
  const cacheDir =
    options.cacheDir ??
    path.resolve(import.meta.dirname, 'fixtures', 'cache');
  const tag = options.cacheTag ?? (options.endDateStr ? `end_${options.endDateStr}` : 'matrix');
  const cachePath = path.join(cacheDir, `${symbol.toLowerCase()}_${days}d_${tag}.json`);

  if (!options.refresh && fs.existsSync(cachePath)) {
    return JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as FullMatrixDataset;
  }

  const base = 'https://data.binance.vision/data/futures/um';
  const todayUtc = options.endDateStr
    ? Date.parse(`${options.endDateStr}T00:00:00Z`) + 86_400_000
    : Date.UTC(
        new Date().getUTCFullYear(),
        new Date().getUTCMonth(),
        new Date().getUTCDate()
      );

  // Vision daily dumps are published for completed UTC days (yesterday back N days)
  const dateList: string[] = [];
  const monthSet = new Set<string>();
  for (let d = days; d >= 1; d--) {
    const ms = todayUtc - d * 86_400_000;
    dateList.push(formatUtcDate(ms));
    monthSet.add(formatUtcMonth(ms));
  }

  const allCandles: KlineCandle[] = [];
  const slicesByBar = new Map<
    number,
    Map<number, { pv: number; vol: number; h: number; l: number; buyQty: number; sellQty: number }>
  >();
  const bookSnapshots: ParsedBookDepthSnapshot[] = [];

  for (const dateStr of dateList) {
    const [kCsv, atBuf, bdCsv] = await Promise.all([
      fetchVisionCsv(`${base}/daily/klines/${symbol}/15m/${symbol}-15m-${dateStr}.zip`),
      fetchVisionCsvBuffer(`${base}/daily/aggTrades/${symbol}/${symbol}-aggTrades-${dateStr}.zip`),
      fetchVisionCsv(`${base}/daily/bookDepth/${symbol}/${symbol}-bookDepth-${dateStr}.zip`),
    ]);

    if (kCsv) allCandles.push(...parseKlinesCsv(kCsv));
    if (atBuf) {
      const CHUNK_BYTES = 64 * 1024 * 1024;
      let offset = 0;
      while (offset < atBuf.length) {
        let end = Math.min(atBuf.length, offset + CHUNK_BYTES);
        if (end < atBuf.length) {
          const nl = atBuf.indexOf(10, end);
          end = nl >= 0 ? nl + 1 : atBuf.length;
        }
        bucketAggTradesTo15m(atBuf.subarray(offset, end).toString('utf-8'), slicesByBar);
        offset = end;
      }
    }
    if (bdCsv) bookSnapshots.push(...parseBookDepthCsv(bdCsv));
  }

  allCandles.sort((a, b) => a.time - b.time);
  bookSnapshots.sort((a, b) => a.ts - b.ts);

  // Fetch funding rates from monthly archives + REST fallback for current month
  const fundingRates: Array<{ time: number; rate: number }> = [];
  for (const ym of monthSet) {
    const frCsv = await fetchVisionCsv(
      `${base}/monthly/fundingRate/${symbol}/${symbol}-fundingRate-${ym}.zip`
    );
    if (frCsv) fundingRates.push(...parseFundingRateCsv(frCsv));
  }
  try {
    const startMs = todayUtc - days * 86_400_000;
    const fRes = await fetch(
      `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&startTime=${startMs}&limit=1000`
    );
    if (fRes.ok) {
      const fJson = (await fRes.json()) as Array<{ fundingTime: number; fundingRate: string }>;
      for (const item of fJson) {
        fundingRates.push({ time: Number(item.fundingTime), rate: Number(item.fundingRate) });
      }
    }
  } catch {
    // Non-fatal fallback
  }
  fundingRates.sort((a, b) => a.time - b.time);

  // Align bookDepth snapshots & funding rates to each 15m bar close
  const extrasByBarTime: Record<string, FullMatrixBarExtras> = {};
  let bdIdx = 0;
  let frIdx = 0;
  let latestFunding: number | undefined;
  let latestBook: ParsedBookDepthSnapshot | undefined;

  for (const bar of allCandles) {
    const barEndMs = bar.time + 15 * 60_000;
    const depth1m: Array<{ t: number; bids: Array<[number, number]>; asks: Array<[number, number]> }> = [];
    while (bdIdx < bookSnapshots.length && bookSnapshots[bdIdx]!.ts <= barEndMs) {
      latestBook = bookSnapshots[bdIdx]!;
      const conv = convertBookDepthToLevels(latestBook, bar.close);
      if (conv.bids.length > 0 || conv.asks.length > 0) {
        depth1m.push({ t: Math.floor(latestBook.ts / 60_000) * 60_000, bids: conv.bids, asks: conv.asks });
      }
      bdIdx++;
    }
    while (frIdx < fundingRates.length && fundingRates[frIdx]!.time <= barEndMs) {
      latestFunding = fundingRates[frIdx]!.rate;
      frIdx++;
    }

    const barMap = slicesByBar.get(bar.time);
    const slices1m: AggTradeSlice1m[] = barMap
      ? Array.from(barMap.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([t, v]) => ({
            t,
            p: v.vol > 0 ? Number((v.pv / v.vol).toFixed(4)) : bar.close,
            h: Number(v.h.toFixed(4)),
            l: Number(v.l.toFixed(4)),
            buyQty: Number(v.buyQty.toFixed(4)),
            sellQty: Number(v.sellQty.toFixed(4)),
          }))
      : [];

    const convertedBook = latestBook
      ? convertBookDepthToLevels(latestBook, bar.close)
      : { bids: [], asks: [] };

    extrasByBarTime[String(bar.time)] = {
      barTimeMs: bar.time,
      slices1m,
      bids: convertedBook.bids,
      asks: convertedBook.asks,
      ...(depth1m.length > 0 ? { depth1m } : {}),
      ...(latestFunding !== undefined ? { fundingRate: latestFunding } : {}),
    };
  }

  const dataset: FullMatrixDataset = {
    symbol,
    days,
    generatedAt: Date.now(),
    candles15m: allCandles,
    extrasByBarTime,
  };

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify(dataset));
  return dataset;
}
