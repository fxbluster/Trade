import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import type { KlineCandle } from '@tradeos/shared';
import type { AlphaRegistrySerializedState } from '../quant/alphaRegistry.js';
import type { CvdSerializedState } from '../quant/cvd.js';
import type { OrderFlowSerializedState } from '../quant/orderFlowEngine.js';
import type { SmcState } from '../quant/nativeSmcEngine.js';

export interface RecordedEconomicEvent {
  id: string;
  name: string;
  timestamp: number;
  impact: string;
  currency: string;
}

export interface RecorderContextSnapshot {
  markPrice?: number | null;
  spotPrice?: number | null;
  fundingRate?: number | null;
  bids?: Array<[number, number]>;
  asks?: Array<[number, number]>;
  vpin?: number | null;
  cvd?: number | null;
  eventBlackout?: boolean;
  sentimentScore?: number | null;
  sentimentBias?: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | null;
  compositeScore?: number | null;
  economicEvents?: RecordedEconomicEvent[];
}

export interface RecordedKlineCloseLine {
  type: 'kline_close';
  t: number;
  s: string;
  tf: '1m' | '15m' | '1h';
  candle: KlineCandle;
}

export interface RecorderSymbolCheckpoint {
  candles1m?: KlineCandle[];
  candles15m?: KlineCandle[];
  candles1h?: KlineCandle[];
  last1hUpdate?: number;
  cvd?: CvdSerializedState;
  orderFlow?: OrderFlowSerializedState;
  smc?: SmcState;
  alphaRegistry?: AlphaRegistrySerializedState;
}

export interface RecorderStateCheckpoint {
  type: 'checkpoint';
  t: number;
  symbols: Record<string, RecorderSymbolCheckpoint>;
}

export interface MarketRecorderOptions {
  dir: string;
  sliceMs?: number;
  depthIntervalMs?: number;
  retentionDays?: number;
  maxTotalBytes?: number;
  depthLevels?: number;
  enabled?: boolean;
  cloudUrl?: string;
  cloudKey?: string;
  getContextSnapshot?: (symbol: string) => RecorderContextSnapshot | null | undefined;
  getCheckpointSnapshot?: (tsMs: number) => RecorderStateCheckpoint | null | undefined;
}

export interface RecordedMarketSliceLine {
  t: number;
  s: string;
  o?: number;
  p: number;
  h?: number;
  l?: number;
  c?: number;
  b: number;
  q: number;
  m?: number;
  mo?: number;
  mh?: number;
  ml?: number;
  mc?: number;
  mcnt?: number;
  sp?: number;
  f?: number;
  bb?: number;
  ba?: number;
  bids?: Array<[number, number]>;
  asks?: Array<[number, number]>;
  vpin?: number;
  cvd?: number;
  eb?: boolean;
  sent?: number;
  sb?: 'B' | 'S' | 'N';
  sc?: number;
}

interface ActiveBucket {
  sliceTs: number;
  hasTrades: boolean;
  o: number;
  pv: number;
  vol: number;
  h: number;
  l: number;
  c: number;
  buyQty: number;
  sellQty: number;
  mo: number;
  mh: number;
  ml: number;
  mc: number;
  mcnt: number;
}

export interface RecorderFileInfo {
  name: string;
  sizeBytes: number;
  compressed: boolean;
}

export interface RecorderStatus {
  enabled: boolean;
  dir: string;
  sliceMs: number;
  retentionDays: number;
  maxTotalBytes: number;
  totalBytes: number;
  totalLinesRecorded: number;
  cloudSyncEnabled: boolean;
  cloudUploadedCount: number;
  files: RecorderFileInfo[];
}

const VALID_FILENAME_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl(\.gz)?$/;

/**
 * Lightweight 1-second Smart Live Market Snapshot Recorder with Cloudflare R2 Cloud Archive.
 * Captures real-time aggTrade buckets, L1 bestBid/bestAsk (1s), Top-N orderbook depth (5s),
 * markPrice, spotPrice, fundingRate, VPIN, CVD, and eventBlackout into daily JSONL files
 * (auto-gzipped + uploaded to Cloudflare R2 on day rollover).
 */
export class MarketRecorderService {
  private readonly dir: string;
  private readonly sliceMs: number;
  private readonly depthIntervalMs: number;
  private readonly retentionDays: number;
  private readonly maxTotalBytes: number;
  private readonly depthLevels: number;
  private readonly enabled: boolean;
  private readonly cloudUrl?: string;
  private readonly cloudKey?: string;
  private readonly getContextSnapshot?: (symbol: string) => RecorderContextSnapshot | null | undefined;
  private readonly getCheckpointSnapshot?: (tsMs: number) => RecorderStateCheckpoint | null | undefined;

  private readonly activeBuckets = new Map<string, ActiveBucket>();
  private readonly pendingLinesByDate = new Map<string, string[]>();
  private readonly uploadedCloudFiles = new Set<string>();
  private readonly lastSentKeyBySym = new Map<string, string>();
  private readonly lastEventsHashByDate = new Map<string, string>();
  private readonly lastEnqueuedSliceBySym = new Map<string, number>();
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private isFlushing = false;
  private lastMaintainDate = '';
  private lastCheckpointDate = '';
  private totalLinesRecorded = 0;

  constructor(options: MarketRecorderOptions) {
    this.dir = options.dir;
    this.sliceMs = Math.max(1_000, options.sliceMs ?? 1_000);
    this.depthIntervalMs = Math.max(this.sliceMs, options.depthIntervalMs ?? 5_000);
    this.retentionDays = Math.max(1, options.retentionDays ?? 14);
    this.maxTotalBytes = Math.max(1024 * 1024, options.maxTotalBytes ?? 100 * 1024 * 1024);
    this.depthLevels = Math.max(1, options.depthLevels ?? 10);
    this.enabled = options.enabled ?? true;
    this.cloudUrl = options.cloudUrl?.replace(/\/+$/, '');
    this.cloudKey = options.cloudKey;
    this.getContextSnapshot = options.getContextSnapshot;
    this.getCheckpointSnapshot = options.getCheckpointSnapshot;

    if (this.enabled) {
      try {
        fs.mkdirSync(this.dir, { recursive: true });
        this.loadUploadedMarker();
      } catch {
        // Tolerate mkdir failure without crashing trading loop
      }
    }
  }

  private get uploadedMarkerPath(): string {
    return path.join(this.dir, '.uploaded.json');
  }

  private loadUploadedMarker(): void {
    try {
      if (fs.existsSync(this.uploadedMarkerPath)) {
        const arr = JSON.parse(fs.readFileSync(this.uploadedMarkerPath, 'utf8'));
        if (Array.isArray(arr)) {
          for (const name of arr) {
            if (typeof name === 'string') this.uploadedCloudFiles.add(name);
          }
        }
      }
    } catch {}
  }

  private saveUploadedMarker(): void {
    try {
      fs.writeFileSync(this.uploadedMarkerPath, JSON.stringify(Array.from(this.uploadedCloudFiles)), 'utf8');
    } catch {}
  }

  public start(): void {
    if (!this.enabled || this.flushTimer) return;
    void this.maintainStorage();
    this.flushTimer = setInterval(() => {
      void this.flushCompleted();
    }, this.sliceMs);
    if (typeof this.flushTimer.unref === 'function') {
      this.flushTimer.unref();
    }
  }

  public recordStartupCheckpoint(tsMs: number = Date.now()): void {
    if (!this.enabled || !this.getCheckpointSnapshot) return;
    const cp = this.getCheckpointSnapshot(tsMs);
    if (!cp || Object.keys(cp.symbols).length === 0) return;
    this.recordCheckpoint(cp, tsMs);
  }

  private getOrCreateDateLines(dateStr: string): string[] {
    let arr = this.pendingLinesByDate.get(dateStr);
    if (!arr) {
      arr = [];
      this.pendingLinesByDate.set(dateStr, arr);
    }
    return arr;
  }

  private maybeRecordDailyCheckpoint(tsMs: number): void {
    if (!this.enabled || !this.getCheckpointSnapshot) return;
    const dateStr = new Date(tsMs).toISOString().slice(0, 10);
    if (this.lastCheckpointDate === dateStr) return;
    const cp = this.getCheckpointSnapshot(tsMs);
    if (!cp || Object.keys(cp.symbols).length === 0) return;
    this.lastCheckpointDate = dateStr;
    this.getOrCreateDateLines(dateStr).push(JSON.stringify(cp));
  }

  public recordCheckpoint(checkpoint: RecorderStateCheckpoint, tsMs: number = checkpoint.t): void {
    if (!this.enabled) return;
    const dateStr = new Date(tsMs).toISOString().slice(0, 10);
    this.lastCheckpointDate = dateStr;
    this.getOrCreateDateLines(dateStr).push(JSON.stringify(checkpoint));
  }

  public recordKlineClose(
    symbol: string,
    tf: '1m' | '15m' | '1h',
    candle: KlineCandle,
    tsMs: number = Date.now()
  ): void {
    if (!this.enabled || !candle || !Number.isFinite(tsMs)) return;
    const sym = symbol.toUpperCase();
    const dateStr = new Date(tsMs).toISOString().slice(0, 10);
    this.maybeRecordDailyCheckpoint(tsMs);
    const line: RecordedKlineCloseLine = {
      type: 'kline_close',
      t: tsMs,
      s: sym,
      tf,
      candle,
    };
    this.getOrCreateDateLines(dateStr).push(JSON.stringify(line));
  }

  public async stop(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushAll();
  }

  public recordMarkPrice(symbol: string, markPrice: number, tsMs: number = Date.now()): void {
    if (!this.enabled || !Number.isFinite(markPrice) || markPrice <= 0 || !Number.isFinite(tsMs)) {
      return;
    }

    const sym = symbol.toUpperCase();
    const rawSliceTs = Math.floor(tsMs / this.sliceMs) * this.sliceMs;
    const lastFlushed = this.lastEnqueuedSliceBySym.get(sym);
    const sliceTs =
      lastFlushed !== undefined && rawSliceTs <= lastFlushed
        ? lastFlushed + this.sliceMs
        : rawSliceTs;
    const existing = this.activeBuckets.get(sym);

    if (existing && existing.sliceTs < sliceTs) {
      this.enqueueBucket(sym, existing);
      this.activeBuckets.set(sym, {
        sliceTs,
        hasTrades: false,
        o: markPrice,
        pv: 0,
        vol: 0,
        h: markPrice,
        l: markPrice,
        c: markPrice,
        buyQty: 0,
        sellQty: 0,
        mo: markPrice,
        mh: markPrice,
        ml: markPrice,
        mc: markPrice,
        mcnt: 1,
      });
      return;
    }

    if (!existing) {
      this.activeBuckets.set(sym, {
        sliceTs,
        hasTrades: false,
        o: markPrice,
        pv: 0,
        vol: 0,
        h: markPrice,
        l: markPrice,
        c: markPrice,
        buyQty: 0,
        sellQty: 0,
        mo: markPrice,
        mh: markPrice,
        ml: markPrice,
        mc: markPrice,
        mcnt: 1,
      });
      return;
    }

    if (existing.mcnt === 0) {
      existing.mo = markPrice;
      existing.mh = markPrice;
      existing.ml = markPrice;
      existing.mc = markPrice;
      existing.mcnt = 1;
    } else {
      if (markPrice > existing.mh) existing.mh = markPrice;
      if (markPrice < existing.ml) existing.ml = markPrice;
      existing.mc = markPrice;
      existing.mcnt += 1;
    }
  }

  public recordAggTrade(
    symbol: string,
    price: number,
    qty: number,
    isBuyerMaker: boolean,
    tsMs: number
  ): void {
    if (!this.enabled) return;
    if (!Number.isFinite(price) || !Number.isFinite(qty) || !Number.isFinite(tsMs) || price <= 0 || qty <= 0) {
      return;
    }

    const sym = symbol.toUpperCase();
    const rawSliceTs = Math.floor(tsMs / this.sliceMs) * this.sliceMs;
    const lastFlushed = this.lastEnqueuedSliceBySym.get(sym);
    const sliceTs =
      lastFlushed !== undefined && rawSliceTs <= lastFlushed
        ? lastFlushed + this.sliceMs
        : rawSliceTs;
    const existing = this.activeBuckets.get(sym);

    if (existing && existing.sliceTs < sliceTs) {
      this.enqueueBucket(sym, existing);
      this.activeBuckets.set(sym, {
        sliceTs,
        hasTrades: true,
        o: price,
        pv: price * qty,
        vol: qty,
        h: price,
        l: price,
        c: price,
        buyQty: isBuyerMaker ? 0 : qty,
        sellQty: isBuyerMaker ? qty : 0,
        mo: 0,
        mh: 0,
        ml: 0,
        mc: 0,
        mcnt: 0,
      });
      return;
    }

    if (!existing) {
      this.activeBuckets.set(sym, {
        sliceTs,
        hasTrades: true,
        o: price,
        pv: price * qty,
        vol: qty,
        h: price,
        l: price,
        c: price,
        buyQty: isBuyerMaker ? 0 : qty,
        sellQty: isBuyerMaker ? qty : 0,
        mo: 0,
        mh: 0,
        ml: 0,
        mc: 0,
        mcnt: 0,
      });
      return;
    }

    if (!existing.hasTrades) {
      existing.hasTrades = true;
      existing.o = price;
      existing.pv = price * qty;
      existing.vol = qty;
      existing.h = price;
      existing.l = price;
      existing.c = price;
      existing.buyQty = isBuyerMaker ? 0 : qty;
      existing.sellQty = isBuyerMaker ? qty : 0;
      return;
    }

    existing.pv += price * qty;
    existing.vol += qty;
    if (price > existing.h) existing.h = price;
    if (price < existing.l) existing.l = price;
    existing.c = price;
    if (isBuyerMaker) existing.sellQty += qty;
    else existing.buyQty += qty;
  }

  public async flushCompleted(nowMs: number = Date.now()): Promise<number> {
    if (!this.enabled) return 0;
    for (const [sym, bucket] of Array.from(this.activeBuckets.entries())) {
      if (bucket.sliceTs + this.sliceMs <= nowMs) {
        this.activeBuckets.delete(sym);
        this.enqueueBucket(sym, bucket);
      }
    }
    return this.drainPendingLines(nowMs);
  }

  public async flushAll(nowMs: number = Date.now()): Promise<number> {
    if (!this.enabled) return 0;
    for (const [sym, bucket] of Array.from(this.activeBuckets.entries())) {
      this.activeBuckets.delete(sym);
      this.enqueueBucket(sym, bucket);
    }
    return this.drainPendingLines(nowMs);
  }

  private enqueueBucket(symbol: string, bucket: ActiveBucket): void {
    const prevFlushed = this.lastEnqueuedSliceBySym.get(symbol) ?? -Infinity;
    if (bucket.sliceTs > prevFlushed) {
      this.lastEnqueuedSliceBySym.set(symbol, bucket.sliceTs);
    }
    const snap = this.getContextSnapshot?.(symbol);
    let lineObj: RecordedMarketSliceLine;
    if (bucket.hasTrades) {
      const vwap = bucket.vol > 0 ? bucket.pv / bucket.vol : bucket.h;
      const roundedVwap = Number(vwap.toFixed(6));
      lineObj = {
        t: bucket.sliceTs,
        s: symbol,
        o: bucket.o,
        p: roundedVwap,
        h: bucket.h,
        l: bucket.l,
        ...(bucket.c !== roundedVwap ? { c: bucket.c } : {}),
        b: Number(bucket.buyQty.toFixed(4)),
        q: Number(bucket.sellQty.toFixed(4)),
      };
    } else {
      lineObj = {
        t: bucket.sliceTs,
        s: symbol,
        p: bucket.mc,
        b: 0,
        q: 0,
      };
    }

    if (bucket.mcnt > 0) {
      lineObj.m = bucket.mc;
      lineObj.mcnt = bucket.mcnt;
      if (bucket.mh !== bucket.ml || bucket.mo !== bucket.mc) {
        lineObj.mo = bucket.mo;
        lineObj.mh = bucket.mh;
        lineObj.ml = bucket.ml;
        lineObj.mc = bucket.mc;
      }
    }

    if (snap) {
      if (
        bucket.mcnt === 0 &&
        typeof snap.markPrice === 'number' &&
        Number.isFinite(snap.markPrice) &&
        snap.markPrice > 0
      ) {
        lineObj.m = snap.markPrice;
      }
      if (typeof snap.spotPrice === 'number' && Number.isFinite(snap.spotPrice) && snap.spotPrice > 0) {
        lineObj.sp = snap.spotPrice;
      }
      if (typeof snap.fundingRate === 'number' && Number.isFinite(snap.fundingRate)) {
        lineObj.f = snap.fundingRate;
      }
      const isNearSignal =
        typeof snap.compositeScore === 'number' &&
        Number.isFinite(snap.compositeScore) &&
        snap.compositeScore >= 65;
      if (isNearSignal) {
        lineObj.sc = Number(snap.compositeScore!.toFixed(1));
      }
      if (Array.isArray(snap.bids) && snap.bids.length > 0) {
        lineObj.bb = snap.bids[0]![0];
        if (bucket.sliceTs % this.depthIntervalMs === 0 || isNearSignal) {
          lineObj.bids = snap.bids.slice(0, this.depthLevels);
        }
      }
      if (Array.isArray(snap.asks) && snap.asks.length > 0) {
        lineObj.ba = snap.asks[0]![0];
        if (bucket.sliceTs % this.depthIntervalMs === 0 || isNearSignal) {
          lineObj.asks = snap.asks.slice(0, this.depthLevels);
        }
      }
      if (typeof snap.vpin === 'number' && Number.isFinite(snap.vpin)) {
        lineObj.vpin = Number(snap.vpin.toFixed(4));
      }
      if (typeof snap.cvd === 'number' && Number.isFinite(snap.cvd)) {
        lineObj.cvd = Number(snap.cvd.toFixed(4));
      }
      if (snap.eventBlackout) {
        lineObj.eb = true;
      }
      if (typeof snap.sentimentScore === 'number' && Number.isFinite(snap.sentimentScore)) {
        const sb: 'B' | 'S' | 'N' =
          snap.sentimentBias === 'BULLISH' ? 'B' : snap.sentimentBias === 'BEARISH' ? 'S' : 'N';
        const key = `${Math.round(snap.sentimentScore)}:${sb}`;
        if (this.lastSentKeyBySym.get(symbol) !== key || bucket.sliceTs % 60_000 === 0) {
          this.lastSentKeyBySym.set(symbol, key);
          lineObj.sent = Math.round(snap.sentimentScore);
          lineObj.sb = sb;
        }
      }
    }

    this.maybeRecordDailyCheckpoint(bucket.sliceTs);
    const dateStr = new Date(bucket.sliceTs).toISOString().slice(0, 10);
    const arr = this.getOrCreateDateLines(dateStr);

    if (snap?.economicEvents && snap.economicEvents.length > 0) {
      const evHash = snap.economicEvents.map((e) => `${e.id}:${e.timestamp}`).join('|');
      if (this.lastEventsHashByDate.get(dateStr) !== evHash) {
        this.lastEventsHashByDate.set(dateStr, evHash);
        arr.push(JSON.stringify({ type: 'events', t: bucket.sliceTs, events: snap.economicEvents }));
      }
    }

    arr.push(JSON.stringify(lineObj));
  }

  private async drainPendingLines(nowMs: number): Promise<number> {
    if (this.isFlushing || this.pendingLinesByDate.size === 0) return 0;
    this.isFlushing = true;
    let written = 0;

    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      const entries = Array.from(this.pendingLinesByDate.entries());
      this.pendingLinesByDate.clear();

      for (const [dateStr, lines] of entries) {
        if (lines.length === 0) continue;
        const filePath = path.join(this.dir, `${dateStr}.jsonl`);
        await fs.promises.appendFile(filePath, `${lines.join('\n')}\n`, 'utf8');
        written += lines.length;
        this.totalLinesRecorded += lines.length;
      }

      const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
      if (todayUtc !== this.lastMaintainDate) {
        this.lastMaintainDate = todayUtc;
        await this.maintainStorage(nowMs);
      }
    } catch {
      // Recorder disk error must never disrupt live trading
    } finally {
      this.isFlushing = false;
    }

    return written;
  }

  public async maintainStorage(nowMs: number = Date.now()): Promise<void> {
    if (!this.enabled) return;
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
      const entries = await fs.promises.readdir(this.dir);

      // 1. Gzip closed previous-day .jsonl files
      for (const name of entries) {
        if (!name.endsWith('.jsonl')) continue;
        const datePart = name.slice(0, 10);
        if (datePart >= todayUtc) continue;
        const src = path.join(this.dir, name);
        const dst = `${src}.gz`;
        try {
          if (!fs.existsSync(dst)) {
            await pipeline(
              fs.createReadStream(src),
              zlib.createGzip(),
              fs.createWriteStream(dst)
            );
          }
          await fs.promises.rm(src, { force: true });
        } catch {
          // Skip on transient file error
        }
      }

      // 1b. Upload closed .jsonl.gz archives to Cloudflare R2 (if configured)
      if (this.cloudUrl && this.cloudKey) {
        const gzFiles = this.listFilesSync().filter((f) => f.compressed && !this.uploadedCloudFiles.has(f.name));
        for (const f of gzFiles) {
          try {
            const buf = await fs.promises.readFile(path.join(this.dir, f.name));
            const res = await fetch(`${this.cloudUrl}/files/${f.name}`, {
              method: 'PUT',
              headers: {
                'X-Recorder-Key': this.cloudKey,
                'Content-Type': 'application/gzip',
              },
              body: buf,
              signal: AbortSignal.timeout(20_000),
            });
            if (res.ok) {
              this.uploadedCloudFiles.add(f.name);
              this.saveUploadedMarker();
            }
          } catch {
            // Retry on next maintenance cycle
          }
        }
      }

      // 2. Enforce retentionDays & maxTotalBytes (oldest-first deletion, preserving un-uploaded R2 files unless hard cap exceeded)
      const files = this.listFilesSync();
      const cloudActive = Boolean(this.cloudUrl && this.cloudKey);
      while (files.length > this.retentionDays) {
        const oldest = files[0]!;
        if (cloudActive && oldest.compressed && !this.uploadedCloudFiles.has(oldest.name)) break;
        files.shift();
        await fs.promises.rm(path.join(this.dir, oldest.name), { force: true });
      }
      let totalBytes = files.reduce((acc, f) => acc + f.sizeBytes, 0);
      while (totalBytes > this.maxTotalBytes && files.length > 1) {
        const oldest = files.shift()!;
        totalBytes -= oldest.sizeBytes;
        await fs.promises.rm(path.join(this.dir, oldest.name), { force: true });
      }
    } catch {
      // Tolerate storage maintenance errors
    }
  }

  private listFilesSync(): RecorderFileInfo[] {
    if (!fs.existsSync(this.dir)) return [];
    const names = fs.readdirSync(this.dir).filter((n) => VALID_FILENAME_RE.test(n)).sort();
    const out: RecorderFileInfo[] = [];
    for (const name of names) {
      try {
        const st = fs.statSync(path.join(this.dir, name));
        if (st.isFile()) {
          out.push({
            name,
            sizeBytes: st.size,
            compressed: name.endsWith('.gz'),
          });
        }
      } catch {
        // Ignore transient stat error
      }
    }
    return out;
  }

  public getStatus(): RecorderStatus {
    const files = this.listFilesSync();
    const totalBytes = files.reduce((acc, f) => acc + f.sizeBytes, 0);
    return {
      enabled: this.enabled,
      dir: this.dir,
      sliceMs: this.sliceMs,
      retentionDays: this.retentionDays,
      maxTotalBytes: this.maxTotalBytes,
      totalBytes,
      totalLinesRecorded: this.totalLinesRecorded,
      cloudSyncEnabled: Boolean(this.cloudUrl && this.cloudKey),
      cloudUploadedCount: this.uploadedCloudFiles.size,
      files,
    };
  }

  public resolveDownloadFile(filename: string): string | null {
    if (!VALID_FILENAME_RE.test(filename)) return null;
    const full = path.join(this.dir, filename);
    return fs.existsSync(full) ? full : null;
  }
}
