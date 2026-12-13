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
import { DEFAULT_SYMBOL_RULES, snapPriceToTick } from '../../exchange/binanceClient.js';
import type { SymbolPrecisionRule } from '../../exchange/bybitClient.js';
import { initializeDatabase, ShadowTradesRepo } from '../../db/sqlite.js';
import {
  DEFAULT_SHADOW_VARIANTS,
  evaluateShadowSignalOverrides,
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
}

export interface Recorder1sReplayResult {
  leaderboard: ShadowLeaderboardResponse;
  trades: ShadowTradeRecord[];
  openPositions: ShadowTradeRecord[];
  evaluatedTicks: number;
}

function computeChaseTarget(
  side: 'BUY' | 'SELL',
  bestBid: number,
  bestAsk: number,
  tickSize: number
): number {
  const spreadTicks = tickSize > 0 ? Math.round((bestAsk - bestBid) / tickSize) : 0;
  const offset = spreadTicks >= 3 ? 0 : tickSize;
  const raw =
    side === 'BUY'
      ? Math.max(tickSize, Math.min(bestBid - offset, bestAsk - offset))
      : Math.max(bestAsk + offset, bestBid + offset);
  return snapPriceToTick(raw, tickSize);
}

function getQueueSizeAtPrice(
  levels: Array<{ price: number; qty: number }>,
  targetPrice: number,
  tickSize: number,
  side: 'BUY' | 'SELL',
  bestBid: number,
  bestAsk: number
): number {
  if (side === 'BUY' && targetPrice > bestBid + tickSize * 0.5) return 0;
  if (side === 'SELL' && targetPrice < bestAsk - tickSize * 0.5) return 0;
  const match = levels.find((l) => Math.abs(l.price - targetPrice) <= tickSize * 0.5);
  if (match) return match.qty;
  return levels[0]?.qty ?? 0;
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

  return {
    slices: merged,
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
  const arena = new ShadowArenaService(shadowRepo, [{ ...variant, enabled: true }], true);

  const mtfManager = new HierarchicalMtfManager();
  const smcEngine = new NativeSmcEngine();
  const sentimentHarvester = new SentimentHarvester();
  const economicEventGuard = new EconomicEventGuard(undefined, options.initialEvents);
  const pendingChaseMap = new Map<
    string,
    {
      side: 'BUY' | 'SELL';
      anchorPrice: number;
      limitPrice: number;
      startedAt: number;
      placedAt: number;
      lastAmendAt: number;
      amendCount: number;
      queueAhead: number;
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

  // Per-symbol progressive candle builders and latest states
  const activeBar = new Map<string, Record<MtfTimeframe, KlineCandle | null>>();
  const vwap15mMap = new Map<string, number>();
  const latestFundingMap = new Map<string, number>();
  const latestSnapMap = new Map<string, ConfluenceSnapshot>();
  const latestSnapAtMap = new Map<string, number>();

  // Preload initial historical klines if provided
  for (const sym of symbols) {
    const ctx = registry.getOrCreate(sym);
    const init = options.initialCandles?.[sym];
    if (init) {
      if (init.c1m.length > 0) {
        mtfManager.setInitialCandles(sym, '1m', init.c1m);
        for (const c of init.c1m) ctx.alphaRegistry.onCandleClosed(c, '1m');
      }
      if (init.c15m.length > 0) {
        mtfManager.setInitialCandles(sym, '15m', init.c15m);
        ctx.noiseBandEngine.loadKlines(init.c15m);
        vwap15mMap.set(sym, ctx.noiseBandEngine.calculateVWAP(init.c15m));
        smcEngine.onCandleClosed(sym, '15m', init.c15m);
        for (const c of init.c15m) ctx.alphaRegistry.onCandleClosed(c, '15m');
      }
      if (init.c1h.length > 0) {
        mtfManager.setInitialCandles(sym, '1h', init.c1h);
        smcEngine.onCandleClosed(sym, '1h', init.c1h);
        for (const c of init.c1h) ctx.alphaRegistry.onCandleClosed(c, '1h');
      }
    }
  }

  for (const sym of symbols) {
    activeBar.set(sym, { '1m': null, '15m': null, '1h': null });
  }

  let evaluatedTicks = 0;
  let lastTsMs = 0;

  for (const sl of options.slices) {
    if (sl.t > endMs) break;
    lastTsMs = sl.t;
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

    // 4. Confluence Evaluation + ShadowArena tick
    const c1m = mtfManager.getCandles(sym, '1m');
    const c15m = mtfManager.getCandles(sym, '15m');
    if (c1m.length < 20 || c15m.length < 15) continue;

    const evalPrice = options.useMarkPrice ? (sl.m && sl.m > 0 ? sl.m : closePx) : closePx;
    const tickSize =
      options.symbolRules?.[sym]?.tickSize ?? DEFAULT_SYMBOL_RULES[sym]?.tickSize ?? 0.01;
    const ind1m = calculateIndicators(c1m, tickSize);
    const ind15m = calculateIndicators(c15m, tickSize);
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
      candles: c15m,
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
    let entryIsMaker: boolean | undefined = undefined;

    if (executionMode === 'chasing') {
      const hasOpen = arena.hasOpenPosition(variant.id, sym);
      if (hasOpen) {
        pendingChaseMap.delete(sym);
      } else {
        const bestBid = sl.bb && sl.bb > 0 ? sl.bb : 0;
        const bestAsk = sl.ba && sl.ba > 0 ? sl.ba : 0;
        const bboValid =
          bestBid > 0 &&
          bestAsk > 0 &&
          bestAsk >= bestBid &&
          Math.abs(bestBid - evalPrice) / evalPrice <= 0.0015 &&
          Math.abs(bestAsk - evalPrice) / evalPrice <= 0.0015;

        let chase = pendingChaseMap.get(sym);

        if (chase) {
          if (sl.eb || snapshot.eventBlackoutActive) {
            tickSnapshot = null;
            pendingChaseMap.delete(sym);
          } else {
            const latencyElapsed = sl.t - chase.placedAt >= latencyMs;
            let passiveFilled = false;
            if (latencyElapsed) {
              if (chase.side === 'BUY') {
                if (sl.l < chase.limitPrice) {
                  passiveFilled = true;
                } else if (sl.l <= chase.limitPrice) {
                  chase.queueAhead -= sl.q;
                  if (chase.queueAhead <= 0) passiveFilled = true;
                }
              } else {
                if (sl.h > chase.limitPrice) {
                  passiveFilled = true;
                } else if (sl.h >= chase.limitPrice) {
                  chase.queueAhead -= sl.b;
                  if (chase.queueAhead <= 0) passiveFilled = true;
                }
              }
            }

            if (passiveFilled) {
              tickPrice = chase.limitPrice;
              tickSnapshot = chase.snapshot;
              entryIsMaker = true;
              pendingChaseMap.delete(sym);
            } else if (sl.t - chase.startedAt >= 15_000) {
              if (chase.score >= 75) {
                tickPrice =
                  chase.side === 'BUY'
                    ? (bestAsk > 0 ? snapPriceToTick(bestAsk * 1.0010, tickSize) : evalPrice)
                    : (bestBid > 0 ? snapPriceToTick(bestBid * 0.9990, tickSize) : evalPrice);
                tickSnapshot = chase.snapshot;
                entryIsMaker = false;
              } else {
                tickSnapshot = null;
              }
              pendingChaseMap.delete(sym);
            } else if (Math.abs(evalPrice - chase.anchorPrice) / chase.anchorPrice > 0.002) {
              tickSnapshot = null;
              pendingChaseMap.delete(sym);
            } else {
              if (bboValid && sl.t - chase.lastAmendAt >= debounceMs) {
                const newTarget = computeChaseTarget(chase.side, bestBid, bestAsk, tickSize);
                if (newTarget !== chase.limitPrice) {
                  if (chase.amendCount >= maxAmendments) {
                    tickSnapshot = null;
                    pendingChaseMap.delete(sym);
                  } else {
                    chase.limitPrice = newTarget;
                    chase.placedAt = sl.t;
                    chase.lastAmendAt = sl.t;
                    chase.amendCount += 1;
                    chase.queueAhead = getQueueSizeAtPrice(
                      chase.side === 'BUY' ? depth.bids : depth.asks,
                      newTarget,
                      tickSize,
                      chase.side,
                      bestBid,
                      bestAsk
                    );
                    tickSnapshot = null;
                  }
                } else {
                  tickSnapshot = null;
                }
              } else {
                tickSnapshot = null;
              }
            }
          }
        } else {
          const evalRes = evaluateShadowSignalOverrides(
            { symbol: sym, markPrice: evalPrice, atr, candle15m, confluenceSnapshot: snapshot },
            variant
          );
          if (evalRes.eligible && evalRes.side && !sl.eb && !snapshot.eventBlackoutActive) {
            if (bboValid) {
              const side = evalRes.side;
              const limitPrice = computeChaseTarget(side, bestBid, bestAsk, tickSize);
              const queueAhead = getQueueSizeAtPrice(
                side === 'BUY' ? depth.bids : depth.asks,
                limitPrice,
                tickSize,
                side,
                bestBid,
                bestAsk
              );
              pendingChaseMap.set(sym, {
                side,
                anchorPrice: evalPrice,
                limitPrice,
                startedAt: sl.t,
                placedAt: sl.t,
                lastAmendAt: sl.t,
                amendCount: 0,
                queueAhead,
                score: evalRes.score,
                snapshot,
              });
            }
            // Do not enter unguarded in chasing mode when starting chase or when BBO is stale/missing
            tickSnapshot = null;
          }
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
      depth: entryIsMaker !== undefined ? undefined : depth,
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
      fundingRate: latestFundingMap.get(sym),
      entryIsMaker,
      nowMs: sl.t,
    });

    evaluatedTicks++;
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
