import type { EconomicEvent, KlineCandle, YolRegimeId } from '@tradeos/shared';
import type { SymbolPrecisionRule } from '../../exchange/bybitClient.js';
import type { PaperDepthSnapshot } from '../../exchange/localPaperAdapter.js';
import { initializeDatabase, type SlugTradeDbRow } from '../../db/sqlite.js';
import {
  SlugsService,
  type ActiveSymbolExposure,
} from '../../services/slugsService.js';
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
  resolveSymbolTickSize,
  type EvaluatedSymbolTick,
} from '../tickEvaluationProcessor.js';
import {
  buildCanonicalCloseSet,
  patchTopOfBookDepth,
  sliceArchiveAtCheckpoint,
  type Recorder1sSlice,
} from './recorder1sReplay.js';

export interface RecorderSlugsReplayOptions {
  slices: Recorder1sSlice[];
  klineCloses?: RecordedKlineCloseLine[];
  checkpoints?: RecorderStateCheckpoint[];
  initialEvents?: EconomicEvent[];
  symbols?: string[];
  regimeId?: YolRegimeId | 'ALL';
  canliVariantId?: string;
  accountSizeUsd?: number;
  warmupEndMs: number;
  endMs?: number;
  useCheckpoints?: boolean;
  closeOpenAtEnd?: boolean;
  symbolRules?: Record<string, SymbolPrecisionRule>;
  malformedLinesSkipped?: number;
}

export interface RecorderSlugsVariantSummary {
  variantId: string;
  name: string;
  regimeId: YolRegimeId;
  executionMode: 'TWIN' | 'VIRTUAL';
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  profitFactor: number;
  maxDrawdownUsd: number;
  netPnlUsd: number;
  openCount: number;
}

export interface RecorderSlugsReplayResult {
  variants: RecorderSlugsVariantSummary[];
  tradesByVariant: Record<string, SlugTradeDbRow[]>;
  evaluatedSlices: number;
  evaluatedSubTicks: number;
  malformedLinesSkipped: number;
}

const ALL_REGIMES: YolRegimeId[] = [
  'YOL_1_BULL',
  'YOL_2_BEAR',
  'YOL_3_CHOP',
  'YOL_4_PANIC',
];

const TF_CONFIG: Array<{ tf: MtfTimeframe; ms: number }> = [
  { tf: '1m', ms: 60_000 },
  { tf: '15m', ms: 15 * 60_000 },
  { tf: '1h', ms: 60 * 60_000 },
];

export function buildIntraSecondExtremumSteps(
  sl: Recorder1sSlice,
  exposure: ActiveSymbolExposure
): Array<{ markPrice: number; stepTs: number; isExtremum: boolean }> {
  const closePx = sl.c && sl.c > 0 ? sl.c : sl.p;
  const effMc =
    typeof sl.mc === 'number' && sl.mc > 0
      ? sl.mc
      : typeof sl.m === 'number' && sl.m > 0
        ? sl.m
        : closePx;
  const effMo = typeof sl.mo === 'number' && sl.mo > 0 ? sl.mo : effMc;

  let effMh: number;
  let effMl: number;
  if (typeof sl.mh === 'number' && typeof sl.ml === 'number' && sl.mh > 0 && sl.ml > 0) {
    effMh = sl.mh;
    effMl = sl.ml;
  } else {
    const basis = (typeof sl.m === 'number' && sl.m > 0 ? sl.m : closePx) - closePx;
    const rawH = typeof sl.h === 'number' && sl.h > 0 ? sl.h : closePx;
    const rawL = typeof sl.l === 'number' && sl.l > 0 ? sl.l : closePx;
    effMh = Math.max(effMc, rawH + basis);
    effMl = Math.min(effMc, rawL + basis);
  }

  const hasExposure =
    exposure.hasOpenBuy || exposure.hasOpenSell || exposure.hasPendingChase;
  if (!hasExposure || effMh <= effMl) {
    return [{ markPrice: effMc, stepTs: sl.t, isExtremum: false }];
  }

  if (exposure.hasOpenSell && !exposure.hasOpenBuy) {
    return [
      { markPrice: effMh, stepTs: sl.t + 250, isExtremum: true },
      { markPrice: effMl, stepTs: sl.t + 500, isExtremum: true },
      { markPrice: effMc, stepTs: sl.t + 999, isExtremum: false },
    ];
  }
  if (exposure.hasOpenBuy && !exposure.hasOpenSell) {
    return [
      { markPrice: effMl, stepTs: sl.t + 250, isExtremum: true },
      { markPrice: effMh, stepTs: sl.t + 500, isExtremum: true },
      { markPrice: effMc, stepTs: sl.t + 999, isExtremum: false },
    ];
  }

  const first = effMo <= effMc ? effMl : effMh;
  const second = effMo <= effMc ? effMh : effMl;
  return [
    { markPrice: first, stepTs: sl.t + 250, isExtremum: true },
    { markPrice: second, stepTs: sl.t + 500, isExtremum: true },
    { markPrice: effMc, stepTs: sl.t + 999, isExtremum: false },
  ];
}

function shiftDepthByDelta(
  depthSnap: PaperDepthSnapshot | null,
  delta: number,
  tickSize: number,
  stepTs: number
): PaperDepthSnapshot | null {
  if (!depthSnap || delta === 0) return depthSnap;
  const toLv = (l: PaperDepthSnapshot['bids'][number]) =>
    Array.isArray(l)
      ? { price: Number(l[0]), qty: Number(l[1]) }
      : { price: Number(l.price), qty: Number((l as { qty?: number }).qty ?? 0) };
  return {
    bids: depthSnap.bids.map((l) => {
      const lv = toLv(l);
      return { price: Math.max(tickSize, Number((lv.price + delta).toFixed(8))), qty: lv.qty };
    }),
    asks: depthSnap.asks.map((l) => {
      const lv = toLv(l);
      return { price: Math.max(tickSize, Number((lv.price + delta).toFixed(8))), qty: lv.qty };
    }),
    updatedAt: stepTs,
  };
}

export async function runRecorderSlugsReplay(
  options: RecorderSlugsReplayOptions
): Promise<RecorderSlugsReplayResult> {
  const symbols = (options.symbols ?? ['SOLUSDT', 'BTCUSDT', 'ETHUSDT', 'XRPUSDT']).map((s) =>
    s.toUpperCase()
  );
  const regimeOpt = options.regimeId ?? 'YOL_3_CHOP';
  const targetRegimes: YolRegimeId[] = regimeOpt === 'ALL' ? ALL_REGIMES : [regimeOpt];
  const accountSizeUsd = options.accountSizeUsd ?? 5000;
  const endMs = options.endMs ?? Infinity;
  const useCheckpoints = options.useCheckpoints ?? true;

  const sliced = sliceArchiveAtCheckpoint(
    {
      slices: options.slices,
      klineCloses: options.klineCloses,
      checkpoints: options.checkpoints,
    },
    options.warmupEndMs,
    useCheckpoints
  );
  const activeCheckpoint = sliced.activeCheckpoint;
  const firstSliceTs = sliced.firstSliceTs;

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

  const activeBar = new Map<string, Record<MtfTimeframe, KlineCandle | null>>();
  const closedBarTime = new Map<string, Record<MtfTimeframe, number>>();
  const vwap15mMap = new Map<string, number>();
  const latestFundingMap = new Map<string, number>();
  const cachedDepthMap = new Map<string, PaperDepthSnapshot>();
  const latestSnapMap = new Map<string, EvaluatedSymbolTick['snapshot']>();
  const latestSnapAtMap = new Map<string, number>();

  let currentStepTs = firstSliceTs;
  const shouldDeferEntry = (sym: string, myScore: number): boolean => {
    for (const peer of symbols) {
      if (peer === sym) continue;
      const pSnap = latestSnapMap.get(peer);
      const pTs = latestSnapAtMap.get(peer) ?? 0;
      if (!pSnap || currentStepTs - pTs > 2_500) continue;
      if (!pSnap.consensusMet || pSnap.blockReason) continue;
      const pScore = pSnap.compositeScore ?? 0;
      if (pScore > myScore || (pScore === myScore && peer < sym)) return true;
    }
    return false;
  };

  const dbs: Array<ReturnType<typeof initializeDatabase>> = [];
  const runners: Array<{ regimeId: YolRegimeId; service: SlugsService }> = [];

  try {
    for (const yol of targetRegimes) {
      const db = initializeDatabase(':memory:');
      dbs.push(db);
      const service = new SlugsService(db, {
        getAccountSizeUsd: () => accountSizeUsd,
        nowMs: () => currentStepTs,
        shouldDeferEntry,
        canOpenPropFirmTrade: () => true,
      });
      service.setActiveRegime(yol);
      if (options.canliVariantId && targetRegimes.length === 1) {
        service.setCanliVariantId(yol, options.canliVariantId);
      }
      service.anchorTwinBalance(accountSizeUsd);
      runners.push({ regimeId: yol, service });
    }

    for (const sym of symbols) {
      const ctx = registry.getOrCreate(sym);
      const cpSym = activeCheckpoint?.symbols?.[sym];
      if (cpSym) {
        if (cpSym.candles1m?.length) {
          mtfManager.setInitialCandles(sym, '1m', cpSym.candles1m, activeCheckpoint!.t);
        }
        if (cpSym.candles15m?.length) {
          mtfManager.setInitialCandles(sym, '15m', cpSym.candles15m, activeCheckpoint!.t);
          ctx.noiseBandEngine.loadKlines(cpSym.candles15m);
          vwap15mMap.set(sym, ctx.noiseBandEngine.calculateVWAP(cpSym.candles15m));
        }
        if (cpSym.candles1h?.length) {
          mtfManager.setInitialCandles(
            sym,
            '1h',
            cpSym.candles1h,
            cpSym.last1hUpdate ?? activeCheckpoint!.t
          );
        }
        if (cpSym.alphaRegistry) {
          ctx.alphaRegistry.restoreState(cpSym.alphaRegistry);
        } else {
          if (cpSym.candles1m?.length) ctx.alphaRegistry.warmup(cpSym.candles1m);
          if (cpSym.candles15m?.length) ctx.alphaRegistry.warmup(cpSym.candles15m);
          if (cpSym.candles1h?.length) ctx.alphaRegistry.warmup(cpSym.candles1h);
        }
        if (cpSym.smc) {
          smcEngine.restoreState(sym, cpSym.smc);
        } else if (cpSym.candles15m?.length) {
          smcEngine.onCandleClosed(sym, '15m', cpSym.candles15m, activeCheckpoint!.t);
        }
        if (cpSym.cvd) {
          ctx.cvdEngine.restoreState(cpSym.cvd);
        }
        if (cpSym.orderFlow) {
          ctx.confluenceEngine.orderFlowEngine.restoreState(cpSym.orderFlow);
        }
      }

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
          if (last.time === firstBucketSec) bars[tf] = { ...last };
          else closed[tf] = last.time;
        }
      }
      activeBar.set(sym, bars);
      closedBarTime.set(sym, closed);
    }

    const klineCloses = sliced.klineCloses.slice().sort((a, b) => a.t - b.t);
    const canonicalCloseMap = new Map<string, RecordedKlineCloseLine>();
    for (const kc of klineCloses) {
      canonicalCloseMap.set(`${kc.s.toUpperCase()}:${kc.tf}:${kc.candle.time}`, kc);
    }
    const canonicalCloses = buildCanonicalCloseSet(klineCloses);
    const firedCloses = new Set<string>();
    let klineCloseIdx = 0;

    let evaluatedSlices = 0;
    let evaluatedSubTicks = 0;

    const slices = sliced.slices;
    let i = 0;
    while (i < slices.length) {
      const t = slices[i]!.t;
      if (t > endMs) break;
      currentStepTs = t;

      // Apply canonical exchange kline_close events up to end of second t
      while (klineCloseIdx < klineCloses.length && klineCloses[klineCloseIdx]!.t < t + 1_000) {
        const kc = klineCloses[klineCloseIdx++]!;
        const closeKey = `${kc.s.toUpperCase()}:${kc.tf}:${kc.candle.time}`;
        if (firedCloses.has(closeKey)) continue;
        const kCtx = registry.get(kc.s);
        if (kCtx) {
          firedCloses.add(closeKey);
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

      const evaluatedAtT: Array<{
        sl: Recorder1sSlice;
        evalRes: EvaluatedSymbolTick;
        depthSnap: PaperDepthSnapshot | null;
        hasRealL2: boolean;
        effMc: number;
      }> = [];

      // Pass 1: Feed market data + evaluate all symbols at timestamp t once (1Hz)
      while (i < slices.length && slices[i]!.t === t) {
        const sl = slices[i++]!;
        const sym = sl.s;
        const ctx = registry.get(sym);
        if (!ctx) continue;

        const closePx = sl.c && sl.c > 0 ? sl.c : sl.p;
        if (sl.b > 0) {
          ctx.cvdEngine.processTrade({ p: closePx, q: sl.b, m: false, T: sl.t });
          ctx.confluenceEngine.orderFlowEngine.processTrade(sl.b, false, sl.t, closePx);
        }
        if (sl.q > 0) {
          ctx.cvdEngine.processTrade({ p: closePx, q: sl.q, m: true, T: sl.t });
          ctx.confluenceEngine.orderFlowEngine.processTrade(sl.q, true, sl.t, closePx);
        }

        if (sl.bids && sl.asks && (sl.bids.length > 0 || sl.asks.length > 0)) {
          ctx.confluenceEngine.orderFlowEngine.updateDepth(sl.bids, sl.asks, sl.t);
          cachedDepthMap.set(sym, {
            bids: sl.bids.slice(0, 10).map(([price, qty]) => ({ price, qty })),
            asks: sl.asks.slice(0, 10).map(([price, qty]) => ({ price, qty })),
            updatedAt: sl.t,
          });
        }
        const depthSnap = patchTopOfBookDepth(cachedDepthMap.get(sym), sl.bb, sl.ba, sl.t);
        const hasRealL2 = Boolean(
          depthSnap && depthSnap.bids.length > 0 && depthSnap.asks.length > 0
        );

        if (typeof sl.f === 'number') {
          latestFundingMap.set(sym, sl.f);
        }

        const bars = activeBar.get(sym)!;
        const closedMap = closedBarTime.get(sym)!;
        const vol = sl.b + sl.q;
        const openPx = sl.o && sl.o > 0 ? sl.o : sl.p;
        const rawH = typeof sl.h === 'number' && sl.h > 0 ? sl.h : closePx;
        const rawL = typeof sl.l === 'number' && sl.l > 0 ? sl.l : closePx;

        for (const { tf, ms } of TF_CONFIG) {
          const bucketSec = Math.floor(sl.t / ms) * Math.floor(ms / 1000);
          if (bucketSec <= closedMap[tf]) continue;
          const cur = bars[tf];
          if (!cur || cur.time !== bucketSec) {
            if (cur && cur.time > closedMap[tf]) {
              const curKey = `${sym}:${tf}:${cur.time}`;
              if (!firedCloses.has(curKey)) {
                const canon = canonicalCloseMap.get(curKey);
                if (canon && canon.t <= sl.t + 2_000) {
                  firedCloses.add(curKey);
                  closedMap[tf] = canon.candle.time;
                  mtfManager.updateCandle(sym, tf, canon.candle, true, canon.t);
                  ctx.alphaRegistry.onCandleClosed(canon.candle, tf);
                  if (tf === '15m' || tf === '1h') {
                    const allTf = mtfManager.getCandles(sym, tf);
                    smcEngine.onCandleClosed(sym, tf, allTf, canon.t);
                    if (tf === '15m') {
                      ctx.noiseBandEngine.loadKlines(allTf);
                      vwap15mMap.set(sym, ctx.noiseBandEngine.calculateVWAP(allTf));
                    }
                  }
                } else if (!canonicalCloses.has(curKey)) {
                  firedCloses.add(curKey);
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
              }
            }
            const nextBar: KlineCandle = {
              time: bucketSec,
              open: openPx,
              high: rawH,
              low: rawL,
              close: closePx,
              volume: vol,
            };
            bars[tf] = nextBar;
            mtfManager.updateCandle(sym, tf, nextBar, false, sl.t);
          } else {
            if (rawH > cur.high) cur.high = rawH;
            if (rawL < cur.low) cur.low = rawL;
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

        const effMc =
          typeof sl.mc === 'number' && sl.mc > 0
            ? sl.mc
            : typeof sl.m === 'number' && sl.m > 0
              ? sl.m
              : closePx;

        const evalRes = evaluateSymbolTick({
          symbol: sym,
          evalPrice: effMc,
          nowMs: sl.t,
          ctx,
          mtfManager,
          vwap: vwap15mMap.get(sym) ?? effMc,
          fundingRate: latestFundingMap.get(sym),
          spotPrice: typeof sl.sp === 'number' ? sl.sp : undefined,
          depth: depthSnap
            ? {
                bids: depthSnap.bids.map((l) => ({
                  price: Array.isArray(l) ? Number(l[0]) : l.price,
                  qty: Array.isArray(l) ? Number(l[1]) : l.qty,
                })),
                asks: depthSnap.asks.map((l) => ({
                  price: Array.isArray(l) ? Number(l[0]) : l.price,
                  qty: Array.isArray(l) ? Number(l[1]) : l.qty,
                })),
              }
            : undefined,
          symbolRules: options.symbolRules,
          requireWarmCandles: true,
        });

        if (!evalRes) continue;
        latestSnapMap.set(sym, evalRes.snapshot);
        latestSnapAtMap.set(sym, sl.t);
        evaluatedSlices++;
        evaluatedAtT.push({ sl, evalRes, depthSnap, hasRealL2, effMc });
      }

      // Pass 2: Dispatch to SlugsService with adverse-first intra-second extremum steps
      for (const { sl, evalRes, depthSnap, hasRealL2, effMc } of evaluatedAtT) {
        const sym = sl.s;
        const tickSize = resolveSymbolTickSize(sym, options.symbolRules);
        const baseBid =
          depthSnap && depthSnap.bids.length > 0
            ? Array.isArray(depthSnap.bids[0])
              ? Number(depthSnap.bids[0][0])
              : depthSnap.bids[0].price
            : typeof sl.bb === 'number' && sl.bb > 0
              ? sl.bb
              : Math.max(tickSize, effMc - tickSize);
        const baseAsk =
          depthSnap && depthSnap.asks.length > 0
            ? Array.isArray(depthSnap.asks[0])
              ? Number(depthSnap.asks[0][0])
              : depthSnap.asks[0].price
            : typeof sl.ba === 'number' && sl.ba > 0
              ? sl.ba
              : effMc + tickSize;
        const eventBlackoutDecision = Boolean(sl.eb || evalRes.snapshot.eventBlackoutActive)
          ? 'UNWIND'
          : null;

        for (const { service } of runners) {
          const exposure = service.getActiveSymbolExposure(sym);
          const steps = buildIntraSecondExtremumSteps(sl, exposure);
          for (const step of steps) {
            currentStepTs = step.stepTs;
            const delta = step.isExtremum ? step.markPrice - effMc : 0;
            const stepBid = Math.max(tickSize, baseBid + delta);
            const stepAsk = Math.max(stepBid + tickSize, baseAsk + delta);
            const stepDepth = step.isExtremum
              ? shiftDepthByDelta(depthSnap, delta, tickSize, step.stepTs)
              : depthSnap;
            const c15 = mtfManager.getCandles(sym, '15m');
            const latest15m = c15.length > 0 ? c15[c15.length - 1] : undefined;
            const bucket15mSec = Math.floor(step.stepTs / 900_000) * 900;
            const openPrice15m =
              latest15m && latest15m.time === bucket15mSec ? latest15m.open : 0;

            await service.onMarketTick(
              sym,
              step.markPrice,
              evalRes.atr ?? 0,
              { bestBid: stepBid, bestAsk: stepAsk },
              stepDepth,
              evalRes.snapshot,
              step.stepTs,
              {
                hasRealL2,
                openPrice15m,
                clusters: evalRes.liquidationClusters,
                eventBlackoutDecision,
              }
            );
            evaluatedSubTicks++;
          }
        }
      }
    }

    const variants: RecorderSlugsVariantSummary[] = [];
    const tradesByVariant: Record<string, SlugTradeDbRow[]> = {};

    for (const { regimeId, service } of runners) {
      const stats = service.getLeaderboardStats(regimeId);
      for (const s of stats) {
        const mode: 'TWIN' | 'VIRTUAL' = s.isLive ? 'TWIN' : 'VIRTUAL';
        const rows = service.slugsRepo.listTrades({
          variantId: s.variantId,
          executionMode: mode,
          regimeId,
          limit: 10_000,
        });
        tradesByVariant[s.variantId] = rows;
        variants.push({
          variantId: s.variantId,
          name: s.name,
          regimeId,
          executionMode: mode,
          trades: s.trades,
          wins: s.wins,
          losses: s.losses,
          winRate: s.winRate,
          profitFactor: s.profitFactor,
          maxDrawdownUsd: s.maxDrawdownUsd,
          netPnlUsd: s.netPnlUsd,
          openCount: s.openCount,
        });
      }
    }

    return {
      variants,
      tradesByVariant,
      evaluatedSlices,
      evaluatedSubTicks,
      malformedLinesSkipped: options.malformedLinesSkipped ?? 0,
    };
  } finally {
    for (const db of dbs) {
      try {
        db.close();
      } catch {}
    }
  }
}
