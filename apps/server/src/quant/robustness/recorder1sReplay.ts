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
import { DEFAULT_SYMBOL_RULES } from '../../exchange/binanceClient.js';
import { initializeDatabase, ShadowTradesRepo } from '../../db/sqlite.js';
import {
  DEFAULT_SHADOW_VARIANTS,
  ShadowArenaService,
} from '../../services/shadowArenaService.js';
import { calculateIndicators } from '../indicators.js';
import { SymbolQuantRegistry } from '../symbolQuantRegistry.js';
import { HierarchicalMtfManager, type MtfTimeframe } from '../hierarchicalMtfManager.js';
import { NativeSmcEngine } from '../nativeSmcEngine.js';
import { SentimentHarvester } from '../sentimentHarvester.js';
import { EconomicEventGuard } from '../economicEventGuard.js';
import type { RecordedMarketLine } from './recorderLoader.js';

export interface Recorder1sSlice extends RecordedMarketLine {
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
}

export interface Recorder1sReplayOptions {
  slices: Recorder1sSlice[];
  symbols?: string[];
  warmupEndMs: number;
  endMs?: number;
  variant?: ShadowVariantConfig;
  useMarkPrice?: boolean;
  executionMode?: 'shadow' | 'chasing';
  initialEvents?: EconomicEvent[];
  initialCandles?: Record<
    string,
    { c1m: KlineCandle[]; c15m: KlineCandle[]; c1h: KlineCandle[] }
  >;
}

export interface Recorder1sReplayResult {
  leaderboard: ShadowLeaderboardResponse;
  trades: ShadowTradeRecord[];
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
  if (!fs.existsSync(dir)) return { slices, economicEvents: [] };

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
      if (!obj || typeof obj.s !== 'string' || typeof obj.t !== 'number') continue;
      const sym = obj.s.toUpperCase();
      if (!symSet.has(sym) || obj.t < minTsMs || obj.t > maxTsMs) continue;
      obj.s = sym;
      slices.push(obj as Recorder1sSlice);
    }
  }

  slices.sort((a, b) => a.t - b.t || a.s.localeCompare(b.s));
  return {
    slices,
    economicEvents: Array.from(eventsById.values()).sort((a, b) => a.timestamp - b.timestamp),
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
  const variant = options.variant ?? DEFAULT_SHADOW_VARIANTS[0]!;
  const endMs = options.endMs ?? Infinity;

  const db = initializeDatabase(':memory:');
  const shadowRepo = new ShadowTradesRepo(db);
  const arena = new ShadowArenaService(shadowRepo, [{ ...variant, enabled: true }], true);

  const mtfManager = new HierarchicalMtfManager();
  const smcEngine = new NativeSmcEngine();
  const sentimentHarvester = new SentimentHarvester();
  const economicEventGuard = new EconomicEventGuard(undefined, options.initialEvents);
  const executionMode = options.executionMode ?? 'shadow';
  const pendingChaseMap = new Map<
    string,
    {
      side: 'BUY' | 'SELL';
      anchorPrice: number;
      limitPrice: number;
      startedAt: number;
      score: number;
      snapshot: ConfluenceSnapshot;
    }
  >();
  const registry = new SymbolQuantRegistry({
    mtfManager,
    smcEngine,
    sentimentHarvester,
    economicEventGuard,
  });

  // Preload initial historical klines if provided
  for (const sym of symbols) {
    const ctx = registry.getOrCreate(sym);
    const init = options.initialCandles?.[sym];
    if (init) {
      if (init.c1m.length > 0) mtfManager.setInitialCandles(sym, '1m', init.c1m);
      if (init.c15m.length > 0) {
        mtfManager.setInitialCandles(sym, '15m', init.c15m);
        ctx.noiseBandEngine.loadKlines(init.c15m);
        smcEngine.onCandleClosed(sym, '15m', init.c15m);
      }
      if (init.c1h.length > 0) {
        mtfManager.setInitialCandles(sym, '1h', init.c1h);
        smcEngine.onCandleClosed(sym, '1h', init.c1h);
      }
    }
  }

  // Per-symbol progressive candle builders and latest states
  const activeBar = new Map<string, Record<MtfTimeframe, KlineCandle | null>>();
  const vwap15mMap = new Map<string, number>();
  const latestFundingMap = new Map<string, number>();
  const latestSnapMap = new Map<string, ConfluenceSnapshot>();
  const latestSnapAtMap = new Map<string, number>();

  for (const sym of symbols) {
    activeBar.set(sym, { '1m': null, '15m': null, '1h': null });
  }

  let evaluatedTicks = 0;

  for (const sl of options.slices) {
    if (sl.t > endMs) break;
    const sym = sl.s;
    const ctx = registry.get(sym);
    if (!ctx) continue;

    // 1. AggTrade feed
    if (sl.b > 0) {
      ctx.cvdEngine.processTrade({ p: sl.p, q: sl.b, m: false, T: sl.t });
      ctx.confluenceEngine.orderFlowEngine.processTrade(sl.b, false, sl.t, sl.p);
    }
    if (sl.q > 0) {
      ctx.cvdEngine.processTrade({ p: sl.p, q: sl.q, m: true, T: sl.t });
      ctx.confluenceEngine.orderFlowEngine.processTrade(sl.q, true, sl.t, sl.p);
    }

    // 2. L2 Depth feed (only full 5s depth snapshots)
    if (sl.bids && sl.asks && (sl.bids.length > 0 || sl.asks.length > 0)) {
      ctx.confluenceEngine.orderFlowEngine.updateDepth(sl.bids, sl.asks, sl.t);
    }

    if (typeof sl.f === 'number') {
      latestFundingMap.set(sym, sl.f);
    }

    // 3. Progressive 1m, 15m, 1h candles
    const bars = activeBar.get(sym)!;
    const vol = sl.b + sl.q;
    for (const { tf, ms } of TF_CONFIG) {
      const bucketSec = Math.floor(sl.t / ms) * Math.floor(ms / 1000);
      const cur = bars[tf];
      if (!cur || cur.time !== bucketSec) {
        if (cur) {
          mtfManager.updateCandle(sym, tf, cur, true, sl.t);
          ctx.alphaRegistry.onCandleClosed(cur, tf);
          if (tf === '15m' || tf === '1h') {
            const allTf = mtfManager.getCandles(sym, tf);
            smcEngine.onCandleClosed(sym, tf, allTf);
            if (tf === '15m') {
              ctx.noiseBandEngine.loadKlines(allTf);
              vwap15mMap.set(sym, ctx.noiseBandEngine.calculateVWAP(allTf));
            }
          }
        }
        const nextBar: KlineCandle = {
          time: bucketSec,
          open: sl.p,
          high: sl.h,
          low: sl.l,
          close: sl.p,
          volume: vol,
        };
        bars[tf] = nextBar;
        mtfManager.updateCandle(sym, tf, nextBar, false, sl.t);
      } else {
        if (sl.h > cur.high) cur.high = sl.h;
        if (sl.l < cur.low) cur.low = sl.l;
        cur.close = sl.p;
        cur.volume += vol;
        mtfManager.updateCandle(sym, tf, cur, false, sl.t);
      }
    }

    if (typeof sl.sent === 'number' && Number.isFinite(sl.sent)) {
      const bias = sl.sb === 'B' ? 'BULLISH' : sl.sb === 'S' ? 'BEARISH' : 'NEUTRAL';
      sentimentHarvester.setRecordedEvaluation(sl.sent, bias, sl.t);
    }

    if (sl.t < options.warmupEndMs) continue;

    // 4. Confluence Evaluation + ShadowArena tick
    const c1m = mtfManager.getCandles(sym, '1m');
    const c15m = mtfManager.getCandles(sym, '15m');
    if (c1m.length < 20 || c15m.length < 15) continue;

    const evalPrice = options.useMarkPrice ? (sl.m && sl.m > 0 ? sl.m : sl.p) : sl.p;
    const ind1m = calculateIndicators(c1m, 0.01);
    const ind15m = calculateIndicators(c15m, 0.01);
    const recent1m = c1m.slice(-20);
    const recentHigh = Math.max(...recent1m.map((c) => c.high));
    const recentLow = Math.min(...recent1m.map((c) => c.low));
    const candle15m = c15m[c15m.length - 1];
    const prevCandle15m = c15m.length >= 2 ? c15m[c15m.length - 2] : undefined;
    const depth = ctx.confluenceEngine.orderFlowEngine.getDepth();

    const snapshot: ConfluenceSnapshot = ctx.confluenceEngine.evaluate({
      symbol: sym,
      currentPrice: evalPrice,
      indicators: ind1m,
      indicators15m: ind15m,
      cvd: ctx.cvdEngine.getSnapshot(),
      recentHigh,
      recentLow,
      candle15m,
      prevCandle15m,
      vwap: vwap15mMap.get(sym),
      fundingRate: latestFundingMap.get(sym),
      spotPrice: typeof sl.sp === 'number' ? sl.sp : undefined,
      depth: depth.bids.length > 0 || depth.asks.length > 0 ? depth : undefined,
      timestamp: sl.t,
    });

    latestSnapMap.set(sym, snapshot);
    latestSnapAtMap.set(sym, sl.t);

    const atr = ind15m.atr14 ?? ind1m.atr14 ?? evalPrice * 0.005;
    let tickPrice = evalPrice;
    let tickSnapshot: ConfluenceSnapshot | null = snapshot;

    if (executionMode === 'chasing') {
      const hasOpen = arena
        .listTrades(variant.id, 20)
        .some((p) => p.symbol === sym && p.status === 'OPEN');
      if (hasOpen) {
        pendingChaseMap.delete(sym);
      } else {
        const tickSize = DEFAULT_SYMBOL_RULES[sym]?.tickSize ?? 0.01;
        let chase = pendingChaseMap.get(sym);

        if (chase) {
          const filled =
            chase.side === 'BUY' ? sl.l <= chase.limitPrice : sl.h >= chase.limitPrice;
          if (filled) {
            tickPrice = chase.limitPrice;
            tickSnapshot = chase.snapshot;
            pendingChaseMap.delete(sym);
          } else if (sl.t - chase.startedAt >= 15_000) {
            if (chase.score >= 75) {
              tickPrice = evalPrice;
              tickSnapshot = chase.snapshot;
            } else {
              tickSnapshot = null;
            }
            pendingChaseMap.delete(sym);
          } else if (Math.abs(evalPrice - chase.anchorPrice) / chase.anchorPrice > 0.002) {
            tickSnapshot = null;
            pendingChaseMap.delete(sym);
          } else {
            chase.limitPrice =
              chase.side === 'BUY'
                ? (sl.bb && sl.bb > 0 ? sl.bb - tickSize : evalPrice)
                : (sl.ba && sl.ba > 0 ? sl.ba + tickSize : evalPrice);
            tickSnapshot = null;
          }
        } else if (
          snapshot.consensusMet &&
          !snapshot.blockReason &&
          !sl.eb &&
          (snapshot.recommendedAction === 'BUY' || snapshot.recommendedAction === 'SELL') &&
          (snapshot.compositeScore ?? 0) >= variant.consensusThreshold
        ) {
          const side = snapshot.recommendedAction;
          const limitPrice =
            side === 'BUY'
              ? (sl.bb && sl.bb > 0 ? sl.bb - tickSize : evalPrice)
              : (sl.ba && sl.ba > 0 ? sl.ba + tickSize : evalPrice);
          pendingChaseMap.set(sym, {
            side,
            anchorPrice: evalPrice,
            limitPrice,
            startedAt: sl.t,
            score: snapshot.compositeScore ?? 0,
            snapshot,
          });
          tickSnapshot = null;
        }
      }
    }

    arena.onTick({
      symbol: sym,
      markPrice: tickPrice,
      atr,
      candle15m,
      confluenceSnapshot: tickSnapshot,
      liquidationClusters: ctx.confluenceEngine.liquidationEngine.projectClusters(
        evalPrice,
        100_000_000
      ),
      depth,
      shouldDeferEntry: (s, myScore) => {
        for (const peer of symbols) {
          if (peer === s) continue;
          const pSnap = latestSnapMap.get(peer);
          const pTs = latestSnapAtMap.get(peer) ?? 0;
          if (!pSnap || sl.t - pTs > 2_500) continue;
          if (!pSnap.consensusMet || pSnap.blockReason) continue;
          const pScore = pSnap.compositeScore ?? 0;
          if (pScore > myScore || (pScore === myScore && peer < s)) return true;
        }
        return false;
      },
      eventBlackoutActive: Boolean(sl.eb || snapshot.eventBlackoutActive),
      nowMs: sl.t,
    });

    evaluatedTicks++;
  }

  const leaderboard = arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [] });
  const trades = arena.listTrades(variant.id, 500);
  try {
    db.close();
  } catch {}

  return { leaderboard, trades, evaluatedTicks };
}
