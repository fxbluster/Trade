import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { KlineCandle } from '@tradeos/shared';
import type {
  AggTradeSlice1m,
  FullMatrixBarExtras,
} from './binanceVisionLoader.js';

export interface RecordedMarketLine {
  t: number;
  s: string;
  o?: number;
  p: number;
  h: number;
  l: number;
  b: number;
  q: number;
  m?: number;
  f?: number;
  bids?: Array<[number, number]>;
  asks?: Array<[number, number]>;
  vpin?: number;
  cvd?: number;
}

export interface RecorderReplayDataset {
  symbol: string;
  candles15m: KlineCandle[];
  matrixExtras: Record<string, FullMatrixBarExtras>;
}

const BAR_MS = 15 * 60_000;

/**
 * Loads daily `.jsonl` / `.jsonl.gz` files produced by MarketRecorderService
 * and converts them into Kronos `runMultiSymbolPortfolioReplay` datasets.
 */
export function loadRecordedMarketDirectory(
  dir: string,
  symbols: string[] = ['SOLUSDT', 'BTCUSDT', 'ETHUSDT', 'XRPUSDT'],
  minTsMs: number = 0
): Map<string, RecorderReplayDataset> {
  const bySym = new Map<string, RecordedMarketLine[]>();
  const symSet = new Set(symbols.map((s) => s.toUpperCase()));

  if (fs.existsSync(dir)) {
    const files = fs
      .readdirSync(dir)
      .filter((n) => /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl(\.gz)?$/.test(n))
      .sort();

    for (const name of files) {
      const buf = fs.readFileSync(path.join(dir, name));
      const text = name.endsWith('.gz')
        ? zlib.gunzipSync(buf).toString('utf8')
        : buf.toString('utf8');

      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const obj = JSON.parse(line) as Partial<RecordedMarketLine> & { type?: string };
        if (
          !obj ||
          obj.type === 'events' ||
          obj.type === 'kline_close' ||
          obj.type === 'checkpoint' ||
          typeof obj.s !== 'string' ||
          typeof obj.t !== 'number'
        ) {
          continue;
        }
        const sym = obj.s.toUpperCase();
        if (!symSet.has(sym) || obj.t < minTsMs) continue;
        let arr = bySym.get(sym);
        if (!arr) {
          arr = [];
          bySym.set(sym, arr);
        }
        arr.push(obj as RecordedMarketLine);
      }
    }
  }

  const out = new Map<string, RecorderReplayDataset>();
  for (const sym of symbols.map((s) => s.toUpperCase())) {
    const rec = (bySym.get(sym) ?? []).sort((a, b) => a.t - b.t);
    const barMap = new Map<number, RecordedMarketLine[]>();
    for (const r of rec) {
      const bMs = Math.floor(r.t / BAR_MS) * BAR_MS;
      let list = barMap.get(bMs);
      if (!list) {
        list = [];
        barMap.set(bMs, list);
      }
      list.push(r);
    }

    const candles15m: KlineCandle[] = [];
    const matrixExtras: Record<string, FullMatrixBarExtras> = {};

    for (const [bMs, list] of Array.from(barMap.entries()).sort((a, b) => a[0] - b[0])) {
      list.sort((a, b) => a.t - b.t);
      const open = list[0]!.o && list[0]!.o > 0 ? list[0]!.o : list[0]!.p;
      let high = list[0]!.h;
      let low = list[0]!.l;
      let vol = 0;
      const slices1m: AggTradeSlice1m[] = [];
      const depth1m: NonNullable<FullMatrixBarExtras['depth1m']> = [];
      let lastFr: number | undefined;
      let lastBids: Array<[number, number]> = [];
      let lastAsks: Array<[number, number]> = [];

      for (const r of list) {
        if (r.h > high) high = r.h;
        if (r.l < low) low = r.l;
        vol += r.b + r.q;
        slices1m.push({
          t: r.t,
          p: r.m && r.m > 0 ? r.m : r.p,
          h: r.h,
          l: r.l,
          buyQty: r.b,
          sellQty: r.q,
        });
        if (r.bids && r.asks && (r.bids.length > 0 || r.asks.length > 0)) {
          lastBids = r.bids;
          lastAsks = r.asks;
          depth1m.push({ t: r.t, bids: r.bids, asks: r.asks });
        }
        if (typeof r.f === 'number') lastFr = r.f;
      }

      const last = list[list.length - 1]!;
      const close = last.m && last.m > 0 ? last.m : last.p;
      candles15m.push({
        time: bMs,
        open,
        high,
        low,
        close,
        volume: Number(vol.toFixed(4)),
      });
      matrixExtras[String(bMs)] = {
        barTimeMs: bMs,
        fundingRate: lastFr,
        bids: lastBids,
        asks: lastAsks,
        slices1m,
        depth1m,
      };
    }

    out.set(sym, { symbol: sym, candles15m, matrixExtras });
  }

  return out;
}
