import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type {
  ConfluenceSnapshot,
  EconomicEvent,
  KlineCandle,
  ShadowLeaderboardResponse,
  ShadowTradeRecord,
  ShadowVariantConfig,
} from '@tradeos/shared';
import type { SymbolPrecisionRule } from '../../exchange/bybitClient.js';
import { initializeDatabase, ShadowTradesRepo } from '../../db/sqlite.js';
import {
  DEFAULT_SHADOW_VARIANTS,
  ShadowArenaService,
} from '../../services/shadowArenaService.js';
import type {
  RecordedKlineCloseLine,
  RecorderStateCheckpoint,
} from '../../services/marketRecorderService.js';
import { SymbolQuantRegistry } from '../symbolQuantRegistry.js';
import { HierarchicalMtfManager, type MtfTimeframe } from '../hierarchicalMtfManager.js';
import { NativeSmcEngine } from '../nativeSmcEngine.js';
import { SentimentHarvester } from '../sentimentHarvester.js';
import { EconomicEventGuard } from '../economicEventGuard.js';
import {
  evaluateSymbolTick,
  tickShadowArenaForEvaluation,
  type EvaluatedSymbolTick,
} from '../tickEvaluationProcessor.js';
import type { RecordedMarketLine } from './recorderLoader.js';

export interface Recorder1sSlice extends RecordedMarketLine {
  c?: number;
  bb?: number;
  ba?: number;
  sp?: number;
  eb?: boolean;
  sent?: number;
  sb?: 'B' | 'S' | 'N';
}

export interface Recorder1sArchive {
  slices: Recorder1sSlice[];
  economicEvents: EconomicEvent[];
  klineCloses: RecordedKlineCloseLine[];
  checkpoints: RecorderStateCheckpoint[];
}

export interface Recorder1sReplayOptions {
  slices: Recorder1sSlice[];
  symbols?: string[];
  warmupEndMs: number;
  endMs?: number;
  variant?: ShadowVariantConfig;
  useMarkPrice?: boolean;
  executionMode?: 'shadow' | 'chasing';
  latencyMs?: number;
  debounceMs?: number;
  maxAmendments?: number;
  realism?: boolean;
  closeOpenAtEnd?: boolean;
  symbolRules?: Record<string, SymbolPrecisionRule>;
  initialEvents?: EconomicEvent[];
  initialCandles?: Record<
    string,
    { c1m: KlineCandle[]; c15m: KlineCandle[]; c1h: KlineCandle[] }
  >;
  klineCloses?: RecordedKlineCloseLine[];
  checkpoints?: RecorderStateCheckpoint[];
  onTickEvaluated?: (evaluated: EvaluatedSymbolTick) => void;
}

export interface Recorder1sReplayResult {
  leaderboard: ShadowLeaderboardResponse;
  trades: ShadowTradeRecord[];
  openPositions: ShadowTradeRecord[];
  evaluatedTicks: number;
}

const TF_CONFIG: Array<{ tf: MtfTimeframe; ms: number }> = [
  { tf: '1m', ms: 60_000 },
  { tf: '15m', ms: 15 * 60_000 },
  { tf: '1h', ms: 60 * 60_000 },
];

export function loadRecorded1sArchive(
  dir: string,
  symbols: string[] = ['SOLUSDT', 'BTCUSDT', 'ETHUSDT', 'XRPUSDT'],
  minTsMs: number = 0,
  maxTsMs: number = Infinity
): Recorder1sArchive {
  const symSet = new Set(symbols.map((s) => s.toUpperCase()));
  const slices: Recorder1sSlice[] = [];
  const eventsById = new Map<string, EconomicEvent>();
  const klineCloses: RecordedKlineCloseLine[] = [];
  const checkpoints: RecorderStateCheckpoint[] = [];
  if (!fs.existsSync(dir)) {
    return { slices, economicEvents: [], klineCloses, checkpoints };
  }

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
      const obj = JSON.parse(line) as any;
      if (obj && obj.type === 'events' && Array.isArray(obj.events)) {
        for (const ev of obj.events as EconomicEvent[]) {
          if (ev && ev.id) eventsById.set(ev.id, ev);
        }
        continue;
      }
      if (obj && obj.type === 'kline_close' && typeof obj.s === 'string' && obj.candle) {
        const sym = obj.s.toUpperCase();
        if (symSet.has(sym) && typeof obj.t === 'number' && obj.t <= maxTsMs) {
          klineCloses.push({
            type: 'kline_close',
            t: obj.t,
            s: sym,
            tf: obj.tf,
            candle: obj.candle as KlineCandle,
          });
        }
        continue;
      }
      if (obj && obj.type === 'checkpoint' && typeof obj.t === 'number' && obj.symbols) {
        checkpoints.push(obj as RecorderStateCheckpoint);
        continue;
      }
      if (!obj || typeof obj.s !== 'string' || typeof obj.t !== 'number') continue;
      const sym = obj.s.toUpperCase();
      if (!symSet.has(sym) || obj.t < minTsMs || obj.t > maxTsMs) continue;
      obj.s = sym;
      slices.push(obj as Recorder1sSlice);
    }
  }

  // Merge any duplicate (t, s) buckets from late-arriving trades cleanly
  slices.sort((a, b) => a.t - b.t || a.s.localeCompare(b.s));
  const merged: Recorder1sSlice[] = [];
  for (const sl of slices) {
    const prev = merged.length > 0 ? merged[merged.length - 1] : undefined;
    if (prev && prev.t === sl.t && prev.s === sl.s) {
      const prevVol = prev.b + prev.q;
      const curVol = sl.b + sl.q;
      const totVol = prevVol + curVol;
      if (totVol > 0) {
        prev.p = Number(((prev.p * prevVol + sl.p * curVol) / totVol).toFixed(6));
      }
      if (prev.o === undefined && sl.o !== undefined) prev.o = sl.o;
      prev.h = Math.max(prev.h, sl.h);
      prev.l = Math.min(prev.l, sl.l);
      prev.c = sl.c ?? sl.p;
      prev.b = Number((prev.b + sl.b).toFixed(4));
      prev.q = Number((prev.q + sl.q).toFixed(4));
      if (typeof sl.m === 'number') prev.m = sl.m;
      if (typeof sl.sp === 'number') prev.sp = sl.sp;
      if (typeof sl.f === 'number') prev.f = sl.f;
      if (typeof sl.bb === 'number') prev.bb = sl.bb;
      if (typeof sl.ba === 'number') prev.ba = sl.ba;
      if (sl.bids && sl.bids.length > 0) prev.bids = sl.bids;
      if (sl.asks && sl.asks.length > 0) prev.asks = sl.asks;
      if (typeof sl.vpin === 'number') prev.vpin = sl.vpin;
      if (typeof sl.cvd === 'number') prev.cvd = sl.cvd;
      if (sl.eb) prev.eb = true;
      if (typeof sl.sent === 'number') {
        prev.sent = sl.sent;
        prev.sb = sl.sb;
      }
    } else {
      merged.push(sl);
    }
  }

  klineCloses.sort((a, b) => a.t - b.t);
  checkpoints.sort((a, b) => a.t - b.t);

  return {
    slices: merged,
    economicEvents: Array.from(eventsById.values()).sort((a, b) => a.timestamp - b.timestamp),
    klineCloses,
    checkpoints,
  };
}

export function loadRecorded1sSlices(
  dir: string,
  symbols: string[] = ['SOLUSDT', 'BTCUSDT', 'ETHUSDT', 'XRPUSDT'],
  minTsMs: number = 0,
  maxTsMs: number = Infinity
): Recorder1sSlice[] {
  return loadRecorded1sArchive(dir, symbols, minTsMs, maxTsMs).slices;
}

export function runRecorder1sReplay(
  options: Recorder1sReplayOptions
): Recorder1sReplayResult {
  const symbols = (options.symbols ?? ['SOLUSDT', 'BTCUSDT', 'ETHUSDT', 'XRPUSDT']).map((s) =>
    s.toUpperCase()
  );
  const executionMode = options.executionMode ?? 'shadow';
  const realism = options.realism ?? executionMode === 'chasing';
  const latencyMs = Math.max(0, options.latencyMs ?? 75);
  const debounceMs = Math.max(0, options.debounceMs ?? 250);
  const maxAmendments = Math.max(1, options.maxAmendments ?? 10);
  const baseVariant = options.variant ?? DEFAULT_SHADOW_VARIANTS[0]!;
  const variant: ShadowVariantConfig = realism
    ? {
        ...baseVariant,
        takerFeeBps: baseVariant.takerFeeBps ?? 5,
        stopLossSlippageBps: baseVariant.stopLossSlippageBps ?? 5,
        useSymbolRules: baseVariant.useSymbolRules ?? true,
        fundingEnabled: baseVariant.fundingEnabled ?? true,
      }
    : baseVariant;
  const endMs = options.endMs ?? Infinity;

  const db = initializeDatabase(':memory:');
  const shadowRepo = new ShadowTradesRepo(db);
  const arena = new ShadowArenaService(
    shadowRepo,
    [{ ...variant, enabled: true }],
    true,
    undefined,
    undefined,
    undefined,
    executionMode === 'chasing'
      ? {
          latencyMs,
          debounceMs,
          maxAmendments,
          timeoutMs: 15_000,
          iocFallbackMinScore: 75,
          spreadJoinTicks: 3,
          useQueueDepletion: true,
          requireValidBbo: true,
        }
      : undefined
  );

  const mtfManager = new HierarchicalMtfManager();
  const smcEngine = new NativeSmcEngine();
  const sentimentHarvester = new SentimentHarvester();
  const economicEventGuard = new EconomicEventGuard(undefined, options.initialEvents);
  const registry = new SymbolQuantRegistry({
    mtfManager,
    smcEngine,
    sentimentHarvester,
    economicEventGuard,
  });

  // Per-symbol progressive candle builders and latest states
  const activeBar = new Map<string, Record<MtfTimeframe, KlineCandle | null>>();
  const vwap15mMap = new Map<string, number>();
  const latestFundingMap = new Map<string, number>();
  const latestSnapMap = new Map<string, ConfluenceSnapshot>();
  const latestSnapAtMap = new Map<string, number>();

  // Restore latest state checkpoint at or before replay start / warmupEndMs if available
  const firstSliceTs = options.slices.length > 0 ? options.slices[0]!.t : options.warmupEndMs;
  const checkpointCeiling = Math.max(firstSliceTs, options.warmupEndMs);
  const candidateCheckpoints = (options.checkpoints ?? [])
    .filter((cp) => cp.t <= checkpointCeiling)
    .sort((a, b) => a.t - b.t);
  const activeCheckpoint =
    candidateCheckpoints.length > 0
      ? candidateCheckpoints[candidateCheckpoints.length - 1]
      : undefined;

  for (const sym of symbols) {
    const ctx = registry.getOrCreate(sym);
    const cpSym = activeCheckpoint?.symbols?.[sym];
    if (cpSym) {
      if (cpSym.candles1m && cpSym.candles1m.length > 0) {
        mtfManager.setInitialCandles(sym, '1m', cpSym.candles1m, activeCheckpoint!.t);
        for (const c of cpSym.candles1m) ctx.alphaRegistry.onCandleClosed(c, '1m');
      }
      if (cpSym.candles15m && cpSym.candles15m.length > 0) {
        mtfManager.setInitialCandles(sym, '15m', cpSym.candles15m, activeCheckpoint!.t);
        ctx.noiseBandEngine.loadKlines(cpSym.candles15m);
        vwap15mMap.set(sym, ctx.noiseBandEngine.calculateVWAP(cpSym.candles15m));
        for (const c of cpSym.candles15m) ctx.alphaRegistry.onCandleClosed(c, '15m');
      }
      if (cpSym.candles1h && cpSym.candles1h.length > 0) {
        mtfManager.setInitialCandles(
          sym,
          '1h',
          cpSym.candles1h,
          cpSym.last1hUpdate ?? activeCheckpoint!.t
        );
        for (const c of cpSym.candles1h) ctx.alphaRegistry.onCandleClosed(c, '1h');
      }
      if (cpSym.smc) {
        smcEngine.restoreState(sym, cpSym.smc);
      } else if (cpSym.candles15m && cpSym.candles15m.length > 0) {
        smcEngine.onCandleClosed(sym, '15m', cpSym.candles15m, activeCheckpoint!.t);
      }
      if (cpSym.cvd) {
        ctx.cvdEngine.restoreState(cpSym.cvd);
      }
      if (cpSym.orderFlow) {
        ctx.confluenceEngine.orderFlowEngine.restoreState(cpSym.orderFlow);
      }
    }

    // Explicit initialCandles override or supplement if provided
    const init = options.initialCandles?.[sym];
    if (init) {
      if (init.c1m.length > 0) {
        mtfManager.setInitialCandles(sym, '1m', init.c1m, firstSliceTs);
        for (const c of init.c1m) ctx.alphaRegistry.onCandleClosed(c, '1m');
      }
      if (init.c15m.length > 0) {
        mtfManager.setInitialCandles(sym, '15m', init.c15m, firstSliceTs);
        ctx.noiseBandEngine.loadKlines(init.c15m);
        vwap15mMap.set(sym, ctx.noiseBandEngine.calculateVWAP(init.c15m));
        smcEngine.onCandleClosed(sym, '15m', init.c15m, firstSliceTs);
        for (const c of init.c15m) ctx.alphaRegistry.onCandleClosed(c, '15m');
      }
      if (init.c1h.length > 0) {
        mtfManager.setInitialCandles(sym, '1h', init.c1h, firstSliceTs);
        smcEngine.onCandleClosed(sym, '1h', init.c1h, firstSliceTs);
        for (const c of init.c1h) ctx.alphaRegistry.onCandleClosed(c, '1h');
      }
    }
  }

  const closedBarTime = new Map<string, Record<MtfTimeframe, number>>();
  for (const sym of symbols) {
    const bars: Record<MtfTimeframe, KlineCandle | null> = { '1m': null, '15m': null, '1h': null };
    const closed: Record<MtfTimeframe, number> = {
      '1m': -Infinity,
      '15m': -Infinity,
      '1h': -Infinity,
    };
    for (const { tf, ms } of TF_CONFIG) {
      const existing = mtfManager.getCandles(sym, tf);
      const last = existing.length > 0 ? existing[existing.length - 1] : undefined;
      if (last) {
        const firstBucketSec = Math.floor(firstSliceTs / ms) * Math.floor(ms / 1000);
        if (last.time === firstBucketSec) {
          bars[tf] = { ...last };
        } else {
          closed[tf] = last.time;
        }
      }
    }
    activeBar.set(sym, bars);
    closedBarTime.set(sym, closed);
  }

  const klineCloses = (options.klineCloses ?? []).slice().sort((a, b) => a.t - b.t);
  let klineCloseIdx = 0;

  let evaluatedTicks = 0;
  let lastTsMs = 0;

  const slices = options.slices;
  let i = 0;
  while (i < slices.length) {
    const t = slices[i]!.t;
    if (t > endMs) break;
    lastTsMs = t;

    // Apply any canonical exchange kline_close events up to timestamp t
    while (klineCloseIdx < klineCloses.length && klineCloses[klineCloseIdx]!.t <= t) {
      const kc = klineCloses[klineCloseIdx++]!;
      const kCtx = registry.get(kc.s);
      if (kCtx) {
        mtfManager.updateCandle(kc.s, kc.tf, kc.candle, true, kc.t);
        kCtx.alphaRegistry.onCandleClosed(kc.candle, kc.tf);
        if (kc.tf === '15m' || kc.tf === '1h') {
          const allTf = mtfManager.getCandles(kc.s, kc.tf);
          smcEngine.onCandleClosed(kc.s, kc.tf, allTf, kc.t);
          if (kc.tf === '15m') {
            kCtx.noiseBandEngine.loadKlines(allTf);
            vwap15mMap.set(kc.s, kCtx.noiseBandEngine.calculateVWAP(allTf));
          }
        }
        const closedMap = closedBarTime.get(kc.s);
        if (closedMap && kc.candle.time > closedMap[kc.tf]) {
          closedMap[kc.tf] = kc.candle.time;
        }
        const bars = activeBar.get(kc.s);
        if (bars && bars[kc.tf]?.time === kc.candle.time) {
          bars[kc.tf] = null;
        }
      }
    }

    // Collect all slices at identical timestamp t for two-pass evaluation (eliminates alphabetical (t, s) skew)
    const evaluatedAtT: Array<{ sl: Recorder1sSlice; evalRes: EvaluatedSymbolTick }> = [];

    // Pass 1: Feed market data + evaluate all symbols at timestamp t
    while (i < slices.length && slices[i]!.t === t) {
      const sl = slices[i++]!;
      const sym = sl.s;
      const ctx = registry.get(sym);
      if (!ctx) continue;

      // 1. AggTrade feed
      const closePx = sl.c && sl.c > 0 ? sl.c : sl.p;
      if (sl.b > 0) {
        ctx.cvdEngine.processTrade({ p: closePx, q: sl.b, m: false, T: sl.t });
        ctx.confluenceEngine.orderFlowEngine.processTrade(sl.b, false, sl.t, closePx);
      }
      if (sl.q > 0) {
        ctx.cvdEngine.processTrade({ p: closePx, q: sl.q, m: true, T: sl.t });
        ctx.confluenceEngine.orderFlowEngine.processTrade(sl.q, true, sl.t, closePx);
      }

      // 2. L2 Depth feed (only full 5s depth snapshots)
      if (sl.bids && sl.asks && (sl.bids.length > 0 || sl.asks.length > 0)) {
        ctx.confluenceEngine.orderFlowEngine.updateDepth(sl.bids, sl.asks, sl.t);
      }

      if (typeof sl.f === 'number') {
        latestFundingMap.set(sym, sl.f);
      }

      // 3. Progressive 1m, 15m, 1h candles (using true slice open `sl.o` when available)
      const bars = activeBar.get(sym)!;
      const closedMap = closedBarTime.get(sym)!;
      const vol = sl.b + sl.q;
      const openPx = sl.o && sl.o > 0 ? sl.o : sl.p;
      for (const { tf, ms } of TF_CONFIG) {
        const bucketSec = Math.floor(sl.t / ms) * Math.floor(ms / 1000);
        if (bucketSec <= closedMap[tf]) continue;
        const cur = bars[tf];
        if (!cur || cur.time !== bucketSec) {
          if (cur && cur.time > closedMap[tf]) {
            closedMap[tf] = cur.time;
            mtfManager.updateCandle(sym, tf, cur, true, sl.t);
            ctx.alphaRegistry.onCandleClosed(cur, tf);
            if (tf === '15m' || tf === '1h') {
              const allTf = mtfManager.getCandles(sym, tf);
              smcEngine.onCandleClosed(sym, tf, allTf, sl.t);
              if (tf === '15m') {
                ctx.noiseBandEngine.loadKlines(allTf);
                vwap15mMap.set(sym, ctx.noiseBandEngine.calculateVWAP(allTf));
              }
            }
          }
          const nextBar: KlineCandle = {
            time: bucketSec,
            open: openPx,
            high: sl.h,
            low: sl.l,
            close: closePx,
            volume: vol,
          };
          bars[tf] = nextBar;
          mtfManager.updateCandle(sym, tf, nextBar, false, sl.t);
        } else {
          if (sl.h > cur.high) cur.high = sl.h;
          if (sl.l < cur.low) cur.low = sl.l;
          cur.close = closePx;
          cur.volume += vol;
          mtfManager.updateCandle(sym, tf, cur, false, sl.t);
        }
      }

      if (typeof sl.sent === 'number' && Number.isFinite(sl.sent)) {
        const bias = sl.sb === 'B' ? 'BULLISH' : sl.sb === 'S' ? 'BEARISH' : 'NEUTRAL';
        sentimentHarvester.setRecordedEvaluation(sl.sent, bias, sl.t);
      }

      if (sl.t < options.warmupEndMs) continue;

      const evalPrice = options.useMarkPrice ? (sl.m && sl.m > 0 ? sl.m : closePx) : closePx;
      const evalRes = evaluateSymbolTick({
        symbol: sym,
        evalPrice,
        nowMs: sl.t,
        ctx,
        mtfManager,
        vwap: vwap15mMap.get(sym),
        fundingRate: latestFundingMap.get(sym),
        spotPrice: typeof sl.sp === 'number' ? sl.sp : undefined,
        symbolRules: options.symbolRules,
        requireWarmCandles: true,
      });

      if (!evalRes) continue;
      latestSnapMap.set(sym, evalRes.snapshot);
      latestSnapAtMap.set(sym, sl.t);
      options.onTickEvaluated?.(evalRes);
      evaluatedAtT.push({ sl, evalRes });
    }

    // Pass 2: Run ShadowArenaService.onTick for all evaluated symbols at timestamp t
    for (const { sl, evalRes } of evaluatedAtT) {
      tickShadowArenaForEvaluation(evalRes, arena, {
        shouldDeferEntry: (s, myScore, nowMs = t) => {
          for (const peer of symbols) {
            if (peer === s) continue;
            const pSnap = latestSnapMap.get(peer);
            const pTs = latestSnapAtMap.get(peer) ?? 0;
            if (!pSnap || nowMs - pTs > 2_500) continue;
            if (!pSnap.consensusMet || pSnap.blockReason) continue;
            const pScore = pSnap.compositeScore ?? 0;
            if (pScore > myScore || (pScore === myScore && peer < s)) return true;
          }
          return false;
        },
        eventBlackoutActive: Boolean(sl.eb || evalRes.snapshot.eventBlackoutActive),
        tickMicro:
          executionMode === 'chasing'
            ? {
                low: sl.l,
                high: sl.h,
                buyVol: sl.b,
                sellVol: sl.q,
                bestBid: sl.bb,
                bestAsk: sl.ba,
              }
            : undefined,
      });
      evaluatedTicks++;
    }
  }

  if (options.closeOpenAtEnd) {
    arena.closeAllOpenPositions(lastTsMs || Date.now(), 'END_OF_REPLAY');
  }

  const leaderboard = arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [] });
  const trades = arena.listTrades(variant.id, 10_000);
  const openPositions = trades.filter((t) => t.status !== 'CLOSED');
  try {
    db.close();
  } catch {}

  return { leaderboard, trades, openPositions, evaluatedTicks };
}
