import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

export interface RecorderContextSnapshot {
  markPrice?: number | null;
  fundingRate?: number | null;
  bids?: Array<[number, number]>;
  asks?: Array<[number, number]>;
  vpin?: number | null;
  cvd?: number | null;
}

export interface MarketRecorderOptions {
  dir: string;
  sliceMs?: number;
  retentionDays?: number;
  maxTotalBytes?: number;
  depthLevels?: number;
  enabled?: boolean;
  getContextSnapshot?: (symbol: string) => RecorderContextSnapshot | null | undefined;
}

export interface RecordedMarketSliceLine {
  t: number;
  s: string;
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

interface ActiveBucket {
  sliceTs: number;
  pv: number;
  vol: number;
  h: number;
  l: number;
  buyQty: number;
  sellQty: number;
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
  files: RecorderFileInfo[];
}

const VALID_FILENAME_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl(\.gz)?$/;

/**
 * Lightweight 10-second Live Market Snapshot Recorder.
 * Captures real-time aggTrade buckets, top-N orderbook depth, markPrice, fundingRate,
 * VPIN, and CVD into daily JSONL files (auto-gzipped on day rollover) with a strict
 * disk-size ceiling so Railway's 500MB volume is never exhausted.
 */
export class MarketRecorderService {
  private readonly dir: string;
  private readonly sliceMs: number;
  private readonly retentionDays: number;
  private readonly maxTotalBytes: number;
  private readonly depthLevels: number;
  private readonly enabled: boolean;
  private readonly getContextSnapshot?: (symbol: string) => RecorderContextSnapshot | null | undefined;

  private readonly activeBuckets = new Map<string, ActiveBucket>();
  private readonly pendingLinesByDate = new Map<string, string[]>();
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private isFlushing = false;
  private lastMaintainDate = '';
  private totalLinesRecorded = 0;

  constructor(options: MarketRecorderOptions) {
    this.dir = options.dir;
    this.sliceMs = Math.max(1_000, options.sliceMs ?? 10_000);
    this.retentionDays = Math.max(1, options.retentionDays ?? 5);
    this.maxTotalBytes = Math.max(1024 * 1024, options.maxTotalBytes ?? 25 * 1024 * 1024);
    this.depthLevels = Math.max(1, options.depthLevels ?? 10);
    this.enabled = options.enabled ?? true;
    this.getContextSnapshot = options.getContextSnapshot;

    if (this.enabled) {
      try {
        fs.mkdirSync(this.dir, { recursive: true });
      } catch {
        // Tolerate mkdir failure without crashing trading loop
      }
    }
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

  public async stop(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushAll();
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
    const sliceTs = Math.floor(tsMs / this.sliceMs) * this.sliceMs;
    const existing = this.activeBuckets.get(sym);

    if (existing && existing.sliceTs < sliceTs) {
      this.enqueueBucket(sym, existing);
      this.activeBuckets.set(sym, {
        sliceTs,
        pv: price * qty,
        vol: qty,
        h: price,
        l: price,
        buyQty: isBuyerMaker ? 0 : qty,
        sellQty: isBuyerMaker ? qty : 0,
      });
      return;
    }

    if (!existing) {
      this.activeBuckets.set(sym, {
        sliceTs,
        pv: price * qty,
        vol: qty,
        h: price,
        l: price,
        buyQty: isBuyerMaker ? 0 : qty,
        sellQty: isBuyerMaker ? qty : 0,
      });
      return;
    }

    existing.pv += price * qty;
    existing.vol += qty;
    if (price > existing.h) existing.h = price;
    if (price < existing.l) existing.l = price;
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
    const snap = this.getContextSnapshot?.(symbol);
    const vwap = bucket.vol > 0 ? bucket.pv / bucket.vol : bucket.h;
    const lineObj: RecordedMarketSliceLine = {
      t: bucket.sliceTs,
      s: symbol,
      p: Number(vwap.toFixed(6)),
      h: bucket.h,
      l: bucket.l,
      b: Number(bucket.buyQty.toFixed(4)),
      q: Number(bucket.sellQty.toFixed(4)),
    };

    if (snap) {
      if (typeof snap.markPrice === 'number' && Number.isFinite(snap.markPrice) && snap.markPrice > 0) {
        lineObj.m = snap.markPrice;
      }
      if (typeof snap.fundingRate === 'number' && Number.isFinite(snap.fundingRate)) {
        lineObj.f = snap.fundingRate;
      }
      if (Array.isArray(snap.bids) && snap.bids.length > 0) {
        lineObj.bids = snap.bids.slice(0, this.depthLevels);
      }
      if (Array.isArray(snap.asks) && snap.asks.length > 0) {
        lineObj.asks = snap.asks.slice(0, this.depthLevels);
      }
      if (typeof snap.vpin === 'number' && Number.isFinite(snap.vpin)) {
        lineObj.vpin = Number(snap.vpin.toFixed(4));
      }
      if (typeof snap.cvd === 'number' && Number.isFinite(snap.cvd)) {
        lineObj.cvd = Number(snap.cvd.toFixed(4));
      }
    }

    const dateStr = new Date(bucket.sliceTs).toISOString().slice(0, 10);
    let arr = this.pendingLinesByDate.get(dateStr);
    if (!arr) {
      arr = [];
      this.pendingLinesByDate.set(dateStr, arr);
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
            const raw = await fs.promises.readFile(src);
            const gz = await new Promise<Buffer>((resolve, reject) => {
              zlib.gzip(raw, (err, out) => (err ? reject(err) : resolve(out)));
            });
            await fs.promises.writeFile(dst, gz);
          }
          await fs.promises.rm(src, { force: true });
        } catch {
          // Skip on transient file error
        }
      }

      // 2. Enforce retentionDays & maxTotalBytes (oldest-first deletion)
      const files = this.listFilesSync();
      while (files.length > this.retentionDays) {
        const oldest = files.shift()!;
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
      files,
    };
  }

  public resolveDownloadFile(filename: string): string | null {
    if (!VALID_FILENAME_RE.test(filename)) return null;
    const full = path.join(this.dir, filename);
    return fs.existsSync(full) ? full : null;
  }
}
