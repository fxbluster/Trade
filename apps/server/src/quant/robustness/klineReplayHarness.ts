import {
  calculateLiquidationPrice,
  type ConfluenceSnapshot,
  type KlineCandle,
  type TradeSide,
} from '@tradeos/shared';
import { ConfluenceEngine } from '../confluenceEngine.js';
import { calculateIndicators } from '../indicators.js';
import { NoiseBandEngine } from '../noiseBandEngine.js';
import { CvdEngine } from '../cvd.js';
import { FundingArbitrageFactor } from '../factors/fundingArbitrageFactor.js';
import type { FullMatrixBarExtras } from './binanceVisionLoader.js';

export interface ReplayTrade {
  id: string;
  symbol: string;
  side: TradeSide;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  qty: number;
  pnlUsd: number;
  feesUsd: number;
  exitReason:
    | 'STOP_LOSS'
    | 'TP1'
    | 'TP2'
    | 'TRAILING_GIVEBACK_HALF'
    | 'TIME_DECAY_EXIT'
    | 'STALE_RECOVERY_EXIT'
    | 'END_OF_DATA';
  telemetry?: {
    compositeScore: number;
    macroRegime: string;
    vpin?: number;
    fundingRate?: number;
    pillars: Array<{ id: string; bias: string; score: number }>;
    mgsTopFactors: Array<{ id: string; bias: string; effectiveWeight: number }>;
  };
}

export interface KronosPillarScorecard {
  pillarId: string;
  activeVotes: number;
  truePositives: number;
  falsePositives: number;
  hitRatePct: number;
  avgForward1hPct: number;
}

export interface KronosBlockedCounterfactual {
  totalBlockedSetups: number;
  savedFromSlCount: number;
  missedTp1Count: number;
  capitalSavedUsd: number;
  missedProfitUsd: number;
}

export interface KronosBarLogEntry {
  timestamp: number;
  price: number;
  compositeScore: number;
  bias: string;
  blockReason: string | null;
  noiseBandActive: boolean;
  macroVetoActive: boolean;
  vpin?: number;
  fundingRate?: number;
  forward1hPct?: number;
  pillars: Array<{ id: string; bias: string; score: number }>;
  mgsActive: Array<{ id: string; bias: string; effectiveWeight: number }>;
  mgsCollinear: string[];
}

export interface KronosAuditSummary {
  totalBarsEvaluated: number;
  blockedCounts: Record<string, number>;
  pillarScorecard: KronosPillarScorecard[];
  blockedCounterfactual: KronosBlockedCounterfactual;
  missedBigMoves: KronosBarLogEntry[];
  detailedBarLogs?: KronosBarLogEntry[];
}

export interface KlineReplayConfig {
  symbol: string;
  candles15m: KlineCandle[];
  candles1h?: KlineCandle[];
  consensusThreshold?: number;
  noiseBandMultiplier?: number;
  rsiOverbought?: number;
  rsiOversold?: number;
  minSlPct?: number;
  feeBps?: number;
  slippageBps?: number;
  accountRiskUsd?: number;
  leverage?: number;
  warmupBars?: number;
  matrixExtras?: Record<string, FullMatrixBarExtras>;
  includeDetailedBarLogs?: boolean;
}

export interface KlineReplayResult {
  symbol: string;
  trades: ReplayTrade[];
  totalTrades: number;
  winRate: number;
  profitFactor: number;
  sharpe: number;
  maxDrawdownUsd: number;
  netPnlUsd: number;
  vpinBypassed: boolean;
  fullMatrixActive: boolean;
  slFirstTieBreakEnforced: boolean;
  auditSummary: KronosAuditSummary;
}

export interface SlTpGeometryParams {
  anchorPrice: number;
  side: TradeSide;
  atr: number;
  leverage?: number;
  minSlPct?: number;
  snapshot?: ConfluenceSnapshot | null;
  clusters?: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>;
}

/**
 * Pure SL/TP geometry helper matching AutoPilotManager.computeSlTpLevels.
 */
export function computeReplaySlTpLevels(params: SlTpGeometryParams): {
  stopLoss: number;
  tp1: number;
  tp2: number;
} {
  const {
    anchorPrice,
    side,
    atr,
    leverage = 10,
    minSlPct = 0.008,
    snapshot = null,
    clusters = [],
  } = params;

  const priceDecimals = anchorPrice < 10 ? 4 : 2;
  const estLiq = calculateLiquidationPrice(side, anchorPrice, leverage, 0.005);
  const effectiveAtr = Math.max(atr, (anchorPrice * minSlPct) / 2.0);
  const minSlDist = Math.max(2.0 * effectiveAtr, anchorPrice * minSlPct);
  const rawSl = side === 'BUY' ? anchorPrice - minSlDist : anchorPrice + minSlDist;
  const stopLoss = Number(
    (side === 'BUY' ? Math.max(rawSl, estLiq * 1.005) : Math.min(rawSl, estLiq * 0.995)).toFixed(
      priceDecimals
    )
  );

  const minTp1Dist = Math.max(3.0 * effectiveAtr, anchorPrice * 0.012);
  const maxTp1Dist = Math.max(4.0 * effectiveAtr, anchorPrice * 0.02);

  let clusterTp1: number | null = null;
  if (snapshot?.macroRegime && clusters.length > 0) {
    if (side === 'BUY') {
      const shortClusters = clusters
        .filter((c) => c.side === 'SHORT_LIQ' && c.price > anchorPrice)
        .sort((a, b) => a.price - b.price);
      for (const sc of shortClusters) {
        const reward = sc.price - anchorPrice;
        if (reward >= minTp1Dist && reward <= maxTp1Dist) {
          clusterTp1 = sc.price;
          break;
        }
      }
    } else {
      const longClusters = clusters
        .filter((c) => c.side === 'LONG_LIQ' && c.price < anchorPrice)
        .sort((a, b) => b.price - a.price);
      for (const lc of longClusters) {
        const reward = anchorPrice - lc.price;
        if (reward >= minTp1Dist && reward <= maxTp1Dist) {
          clusterTp1 = lc.price;
          break;
        }
      }
    }
  }

  let tp1: number;
  if (clusterTp1 !== null) {
    tp1 = Number(clusterTp1.toFixed(priceDecimals));
  } else {
    const atrTp1Reward = minTp1Dist;
    tp1 = Number(
      (side === 'BUY' ? anchorPrice + atrTp1Reward : anchorPrice - atrTp1Reward).toFixed(
        priceDecimals
      )
    );
  }

  const tp2Reward = Math.max(
    4.5 * effectiveAtr,
    Math.abs(tp1 - anchorPrice) * 1.5,
    anchorPrice * 0.024
  );
  const tp2 = Number(
    (side === 'BUY' ? anchorPrice + tp2Reward : anchorPrice - tp2Reward).toFixed(priceDecimals)
  );

  return { stopLoss, tp1, tp2 };
}

/**
 * Conservative intra-bar exit resolution: always checks STOP_LOSS before TP1/TP2.
 */
export function resolveIntraBarExit(params: {
  side: TradeSide;
  bar: KlineCandle;
  stopLoss: number;
  tp1: number;
  tp2: number;
}): { hit: boolean; exitReason?: 'STOP_LOSS' | 'TP1' | 'TP2'; exitPrice?: number } {
  const { side, bar, stopLoss, tp1, tp2 } = params;
  if (side === 'BUY') {
    if (bar.low <= stopLoss) {
      return { hit: true, exitReason: 'STOP_LOSS', exitPrice: stopLoss };
    }
    if (bar.high >= tp2) {
      return { hit: true, exitReason: 'TP2', exitPrice: tp2 };
    }
    if (bar.high >= tp1) {
      return { hit: true, exitReason: 'TP1', exitPrice: tp1 };
    }
  } else {
    if (bar.high >= stopLoss) {
      return { hit: true, exitReason: 'STOP_LOSS', exitPrice: stopLoss };
    }
    if (bar.low <= tp2) {
      return { hit: true, exitReason: 'TP2', exitPrice: tp2 };
    }
    if (bar.low <= tp1) {
      return { hit: true, exitReason: 'TP1', exitPrice: tp1 };
    }
  }
  return { hit: false };
}

function aggregate15mTo1h(candles15m: KlineCandle[]): KlineCandle[] {
  const buckets = new Map<number, KlineCandle>();
  const hourMs = 3_600_000;
  for (const c of candles15m) {
    const tMs = c.time > 1e11 ? c.time : c.time * 1000;
    const bucketTime = Math.floor(tMs / hourMs) * hourMs;
    const existing = buckets.get(bucketTime);
    if (!existing) {
      buckets.set(bucketTime, {
        time: bucketTime,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      });
    } else {
      existing.high = Math.max(existing.high, c.high);
      existing.low = Math.min(existing.low, c.low);
      existing.close = c.close;
      existing.volume += c.volume;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

export function computeReplayMetrics(trades: ReplayTrade[]): {
  totalTrades: number;
  winRate: number;
  profitFactor: number;
  sharpe: number;
  maxDrawdownUsd: number;
  netPnlUsd: number;
} {
  const totalTrades = trades.length;
  if (totalTrades === 0) {
    return {
      totalTrades: 0,
      winRate: 0,
      profitFactor: 0,
      sharpe: 0,
      maxDrawdownUsd: 0,
      netPnlUsd: 0,
    };
  }

  let wins = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let netPnlUsd = 0;
  let equity = 0;
  let peak = 0;
  let maxDrawdownUsd = 0;

  for (const t of trades) {
    netPnlUsd += t.pnlUsd;
    equity += t.pnlUsd;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDrawdownUsd) maxDrawdownUsd = dd;
    if (t.pnlUsd > 0) {
      wins++;
      grossProfit += t.pnlUsd;
    } else if (t.pnlUsd < 0) {
      grossLoss += Math.abs(t.pnlUsd);
    }
  }

  const winRate = wins / totalTrades;
  const profitFactor =
    grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? grossProfit : 0;

  const mean = netPnlUsd / totalTrades;
  const variance =
    trades.reduce((acc, t) => acc + (t.pnlUsd - mean) ** 2, 0) / totalTrades;
  const std = Math.sqrt(variance);
  const sharpe = std > 0 ? (mean / std) * Math.sqrt(totalTrades) : 0;

  return {
    totalTrades,
    winRate: Number(winRate.toFixed(4)),
    profitFactor: Number(profitFactor.toFixed(4)),
    sharpe: Number(sharpe.toFixed(4)),
    maxDrawdownUsd: Number(maxDrawdownUsd.toFixed(2)),
    netPnlUsd: Number(netPnlUsd.toFixed(2)),
  };
}

/**
 * Replays 15m + 1h kline candles bar-by-bar through ConfluenceEngine & NoiseBandEngine.
 * Neutralizes non-kline fields (orderFlow/depth, fundingRate, spotPrice) and bypasses VPIN gating.
 */
export function runKlineReplay(config: KlineReplayConfig): KlineReplayResult {
  const {
    symbol,
    candles15m,
    candles1h: provided1h,
    consensusThreshold = 70,
    noiseBandMultiplier = 0.55,
    rsiOverbought = 58,
    rsiOversold = 42,
    minSlPct = 0.01,
    feeBps = 5,
    slippageBps = 5,
    accountRiskUsd = 175,
    leverage = 10,
    warmupBars = 60,
    matrixExtras,
    includeDetailedBarLogs = false,
  } = config;

  const fullMatrixActive = Boolean(matrixExtras && Object.keys(matrixExtras).length > 0);
  const prevVpinGate = process.env.ENABLE_VPIN_GATE;
  if (!fullMatrixActive) {
    process.env.ENABLE_VPIN_GATE = 'false';
  }

  try {
    const candles1h =
      provided1h && provided1h.length > 0 ? provided1h : aggregate15mTo1h(candles15m);

    const noiseEngine = new NoiseBandEngine(
      candles15m.slice(0, Math.min(candles15m.length, 1920)),
      noiseBandMultiplier
    );
    const engine = new ConfluenceEngine({ noiseBandEngine: noiseEngine });
    if (fullMatrixActive && engine.alphaRegistry && process.env.ENABLE_FUNDING_ARBITRAGE !== 'false') {
      engine.alphaRegistry.registerFactor(new FundingArbitrageFactor());
    }
    engine.setConsensusThreshold(consensusThreshold);
    const cvdEngine = fullMatrixActive ? new CvdEngine(symbol) : null;

    const trades: ReplayTrade[] = [];
    const blockedCounts: Record<string, number> = {};
    const pillarStats = new Map<
      string,
      { activeVotes: number; truePositives: number; falsePositives: number; sumFwdPct: number }
    >();
    const blockedCounterfactual: KronosBlockedCounterfactual = {
      totalBlockedSetups: 0,
      savedFromSlCount: 0,
      missedTp1Count: 0,
      capitalSavedUsd: 0,
      missedProfitUsd: 0,
    };
    let totalBarsEvaluated = 0;
    const missedBigMoves: KronosBarLogEntry[] = [];
    const detailedBarLogs: KronosBarLogEntry[] = [];

    let openTrade: {
      id: string;
      side: TradeSide;
      entryTime: number;
      entryPrice: number;
      stopLoss: number;
      tp1: number;
      tp2: number;
      qty: number;
      atr: number;
      worstPrice: number;
      peakPrice: number;
      peakMfe: number;
      trailingActive: boolean;
      telemetry?: ReplayTrade['telemetry'];
    } | null = null;

    const costRatePerSide = (feeBps + slippageBps) / 10_000;
    const lookback = Math.max(60, warmupBars);

    let h1Idx = 0;
    for (let i = 0; i < candles15m.length; i++) {
      const bar = candles15m[i]!;
      const barTimeMs = bar.time > 1e11 ? bar.time : bar.time * 1000;

      while (h1Idx < candles1h.length) {
        const c1h = candles1h[h1Idx]!;
        const c1hMs = c1h.time > 1e11 ? c1h.time : c1h.time * 1000;
        if (c1hMs <= barTimeMs) {
          engine.mtfManager.updateCandle(symbol, '1h', c1h);
          h1Idx++;
        } else {
          break;
        }
      }

      engine.mtfManager.updateCandle(symbol, '15m', bar);
      if (i >= 20) {
        engine.smcEngine.onCandleClosed(symbol, '15m', candles15m.slice(Math.max(0, i - 100), i + 1));
      }

      const barExtra = fullMatrixActive ? matrixExtras![String(barTimeMs)] : undefined;
      if (barExtra && cvdEngine) {
        for (const s of barExtra.slices1m) {
          if (s.buyQty > 0) {
            cvdEngine.processTrade({ p: s.p, q: s.buyQty, m: false, T: s.t });
            engine.orderFlowEngine.processTrade(s.buyQty, false, s.t, s.p);
          }
          if (s.sellQty > 0) {
            cvdEngine.processTrade({ p: s.p, q: s.sellQty, m: true, T: s.t });
            engine.orderFlowEngine.processTrade(s.sellQty, true, s.t, s.p);
          }
        }
        if (barExtra.bids.length > 0 || barExtra.asks.length > 0) {
          engine.orderFlowEngine.updateDepth(barExtra.bids, barExtra.asks);
        }
      }

      if (openTrade) {
        const prevWorst = openTrade.worstPrice;
        openTrade.worstPrice =
          openTrade.side === 'BUY'
            ? Math.min(openTrade.worstPrice, bar.low)
            : Math.max(openTrade.worstPrice, bar.high);

        // Conservative SL-first check against current SL (including any prior Dynamic Trailing SL)
        const exitCheck = resolveIntraBarExit({
          side: openTrade.side,
          bar,
          stopLoss: openTrade.stopLoss,
          tp1: openTrade.tp1,
          tp2: openTrade.tp2,
        });

        let rawExit: number | undefined = exitCheck.exitPrice;
        let resolvedReason: ReplayTrade['exitReason'] | undefined = exitCheck.exitReason;

        // Update Peak Price / MFE (matching autoPilotManager.ts lines 2021-2082)
        if (!exitCheck.hit) {
          const barExtreme = openTrade.side === 'BUY' ? bar.high : bar.low;
          const barMfe =
            openTrade.side === 'BUY'
              ? barExtreme - openTrade.entryPrice
              : openTrade.entryPrice - barExtreme;
          if (barMfe > openTrade.peakMfe) {
            openTrade.peakPrice = barExtreme;
            openTrade.peakMfe = barMfe;
          }
          const minTrailActivationMfe = Math.max(
            2.5 * openTrade.atr,
            openTrade.entryPrice * 0.011
          );
          if (!openTrade.trailingActive && openTrade.peakMfe >= minTrailActivationMfe) {
            openTrade.trailingActive = true;
          }

          if (openTrade.trailingActive && openTrade.peakMfe >= minTrailActivationMfe) {
            const givebackThreshold = 0.35 * openTrade.peakMfe;
            const triggerPrice =
              openTrade.side === 'BUY'
                ? openTrade.peakPrice - givebackThreshold
                : openTrade.peakPrice + givebackThreshold;
            const isGivebackTriggered =
              openTrade.side === 'BUY' ? bar.low <= triggerPrice : bar.high >= triggerPrice;
            if (isGivebackTriggered) {
              rawExit = triggerPrice;
              resolvedReason = 'TRAILING_GIVEBACK_HALF';
            }
          }

          // Dynamic Trailing Stop / Breakeven lock at >= 2.0x ATR (autoPilotManager.ts lines 2100-2144)
          if (!resolvedReason && !openTrade.trailingActive && openTrade.peakMfe >= 2.0 * openTrade.atr) {
            const minNetProfitSl =
              openTrade.side === 'BUY'
                ? openTrade.entryPrice * 1.0035
                : openTrade.entryPrice * 0.9965;
            const trailDist = 1.0 * openTrade.atr;
            if (openTrade.side === 'BUY') {
              const candidateSl = Number((openTrade.peakPrice - trailDist).toFixed(4));
              if (
                candidateSl >= minNetProfitSl &&
                candidateSl > openTrade.stopLoss + 0.1 * openTrade.atr &&
                candidateSl < bar.close - 0.2 * openTrade.atr
              ) {
                openTrade.stopLoss = candidateSl;
              } else if (minNetProfitSl > openTrade.stopLoss && bar.close > minNetProfitSl + 0.2 * openTrade.atr) {
                openTrade.stopLoss = Number(minNetProfitSl.toFixed(4));
              }
            } else {
              const candidateSl = Number((openTrade.peakPrice + trailDist).toFixed(4));
              if (
                candidateSl <= minNetProfitSl &&
                candidateSl < openTrade.stopLoss - 0.1 * openTrade.atr &&
                candidateSl > bar.close + 0.2 * openTrade.atr
              ) {
                openTrade.stopLoss = candidateSl;
              } else if (minNetProfitSl < openTrade.stopLoss && bar.close < minNetProfitSl - 0.2 * openTrade.atr) {
                openTrade.stopLoss = Number(minNetProfitSl.toFixed(4));
              }
            }
          }
        }

        const tradeAgeMs = barTimeMs - openTrade.entryTime;
        if (!resolvedReason && tradeAgeMs >= 20 * 60_000) {
          const slDist = Math.abs(openTrade.entryPrice - openTrade.stopLoss);
          const maxAdverseDist =
            openTrade.side === 'BUY'
              ? Math.max(0, openTrade.entryPrice - prevWorst)
              : Math.max(0, prevWorst - openTrade.entryPrice);
          const feeSafeBePrice =
            openTrade.side === 'BUY'
              ? openTrade.entryPrice * 1.0012
              : openTrade.entryPrice * 0.9988;
          const recoveredToFeeSafeBe =
            openTrade.side === 'BUY' ? bar.high >= feeSafeBePrice : bar.low <= feeSafeBePrice;
          if (
            maxAdverseDist >= Math.max(slDist * 0.5, openTrade.entryPrice * 0.0015) &&
            recoveredToFeeSafeBe
          ) {
            rawExit = bar.close;
            resolvedReason = 'STALE_RECOVERY_EXIT';
          }
        }

        if (!resolvedReason && tradeAgeMs >= 8 * 60 * 60_000) {
          const profitPerUnit =
            openTrade.side === 'BUY'
              ? bar.close - openTrade.entryPrice
              : openTrade.entryPrice - bar.close;
          if (profitPerUnit >= -openTrade.entryPrice * 0.0025) {
            const windowSlice = candles15m.slice(Math.max(0, i - 100), i + 1);
            const tickSize = bar.close < 10 ? 0.0001 : 0.01;
            const ind15m = calculateIndicators(windowSlice, tickSize);
            const prevBar = candles15m[i - 1] ?? bar;
            let rHigh = bar.high;
            let rLow = bar.low;
            let vNum = 0;
            let vDen = 0;
            for (const c of windowSlice.slice(-20)) {
              if (c.high > rHigh) rHigh = c.high;
              if (c.low < rLow) rLow = c.low;
              const tp = (c.high + c.low + c.close) / 3;
              vNum += tp * c.volume;
              vDen += c.volume;
            }
            const evalTs = fullMatrixActive ? barTimeMs + 15 * 60_000 - 1_000 : barTimeMs;
            const snap = engine.evaluate({
              symbol,
              currentPrice: bar.close,
              indicators: ind15m,
              indicators15m: ind15m,
              cvd: cvdEngine ? cvdEngine.getSnapshot() : null,
              recentHigh: rHigh,
              recentLow: rLow,
              candle15m: bar,
              prevCandle15m: prevBar,
              candles: windowSlice,
              vwap: vDen > 0 ? vNum / vDen : bar.close,
              timestamp: evalTs,
              depth: fullMatrixActive ? engine.orderFlowEngine.getDepth() : undefined,
              fundingRate: barExtra?.fundingRate,
              spotPrice: fullMatrixActive ? bar.close : undefined,
            });
            const thesisLost =
              !snap.consensusMet ||
              snap.compositeScore < 55 ||
              (openTrade.side === 'BUY' && snap.consensusBias !== 'BULLISH') ||
              (openTrade.side === 'SELL' && snap.consensusBias !== 'BEARISH');
            if (thesisLost) {
              rawExit = bar.close;
              resolvedReason = 'TIME_DECAY_EXIT';
            }
          }
        }

        if (resolvedReason && rawExit !== undefined) {
          const adjExit =
            openTrade.side === 'BUY'
              ? rawExit * (1 - slippageBps / 10_000)
              : rawExit * (1 + slippageBps / 10_000);
          const grossPnl =
            openTrade.side === 'BUY'
              ? (adjExit - openTrade.entryPrice) * openTrade.qty
              : (openTrade.entryPrice - adjExit) * openTrade.qty;
          const feesUsd =
            (openTrade.entryPrice + adjExit) * openTrade.qty * (feeBps / 10_000);
          const pnlUsd = Number((grossPnl - feesUsd).toFixed(2));

          trades.push({
            id: openTrade.id,
            symbol,
            side: openTrade.side,
            entryTime: openTrade.entryTime,
            exitTime: barTimeMs,
            entryPrice: openTrade.entryPrice,
            exitPrice: Number(adjExit.toFixed(4)),
            stopLoss: openTrade.stopLoss,
            tp1: openTrade.tp1,
            tp2: openTrade.tp2,
            qty: openTrade.qty,
            pnlUsd,
            feesUsd: Number(feesUsd.toFixed(2)),
            exitReason: resolvedReason,
            ...(openTrade.telemetry ? { telemetry: openTrade.telemetry } : {}),
          });
          openTrade = null;
        }
        continue;
      }

      if (i < lookback) continue;

      const windowSlice = candles15m.slice(Math.max(0, i - 100), i + 1);
      const tickSize = bar.close < 10 ? 0.0001 : 0.01;
      const ind15m = calculateIndicators(windowSlice, tickSize);
      const prevBar = candles15m[i - 1]!;

      let recentHigh = bar.high;
      let recentLow = bar.low;
      let vwapNum = 0;
      let vwapDen = 0;
      for (const c of windowSlice.slice(-20)) {
        if (c.high > recentHigh) recentHigh = c.high;
        if (c.low < recentLow) recentLow = c.low;
        const tp = (c.high + c.low + c.close) / 3;
        vwapNum += tp * c.volume;
        vwapDen += c.volume;
      }
      const vwap = vwapDen > 0 ? vwapNum / vwapDen : bar.close;

      const evalTimestampMs = fullMatrixActive ? barTimeMs + 15 * 60_000 - 1_000 : barTimeMs;
      const snapshot = engine.evaluate({
        symbol,
        currentPrice: bar.close,
        indicators: ind15m,
        indicators15m: ind15m,
        cvd: cvdEngine ? cvdEngine.getSnapshot() : null,
        recentHigh,
        recentLow,
        candle15m: bar,
        prevCandle15m: prevBar,
        candles: windowSlice,
        vwap,
        timestamp: evalTimestampMs,
        depth: fullMatrixActive ? engine.orderFlowEngine.getDepth() : undefined,
        fundingRate: barExtra?.fundingRate,
        spotPrice: fullMatrixActive ? bar.close : undefined,
      });

      const rsi = ind15m.rsi14;
      const rsiAllowsBuy = rsi === null || rsi >= rsiOverbought || snapshot.compositeScore >= consensusThreshold;
      const rsiAllowsSell = rsi === null || rsi <= rsiOversold || snapshot.compositeScore >= consensusThreshold;

      const isBlocked = Boolean(
        snapshot.blockReason ||
          (snapshot.macroVetoActive && snapshot.consensusBias === 'BULLISH') ||
          snapshot.noiseBandActive ||
          snapshot.eventBlackoutActive
      );

      totalBarsEvaluated++;
      // Track 4-bar (1h) forward pillar hit-rates
      const fwdBar = candles15m[Math.min(candles15m.length - 1, i + 4)];
      const fwdPct =
        fwdBar && i + 4 < candles15m.length && bar.close > 0
          ? ((fwdBar.close - bar.close) / bar.close) * 100
          : undefined;
      if (fwdPct !== undefined) {
        for (const p of snapshot.pillars) {
          if (p.bias === 'NEUTRAL') continue;
          let st = pillarStats.get(p.id);
          if (!st) {
            st = { activeVotes: 0, truePositives: 0, falsePositives: 0, sumFwdPct: 0 };
            pillarStats.set(p.id, st);
          }
          st.activeVotes++;
          const aligned = p.bias === 'BULLISH' ? fwdPct > 0 : fwdPct < 0;
          if (aligned) st.truePositives++;
          else st.falsePositives++;
          st.sumFwdPct += p.bias === 'BULLISH' ? fwdPct : -fwdPct;
        }
      }

      const willEnter = !isBlocked && snapshot.compositeScore >= consensusThreshold;
      const barLogEntry: KronosBarLogEntry | null =
        includeDetailedBarLogs || (!willEnter && fwdPct !== undefined && Math.abs(fwdPct) >= 1.2)
          ? {
              timestamp: evalTimestampMs,
              price: bar.close,
              compositeScore: snapshot.compositeScore,
              bias: snapshot.consensusBias,
              blockReason: snapshot.blockReason ?? null,
              noiseBandActive: Boolean(snapshot.noiseBandActive),
              macroVetoActive: Boolean(snapshot.macroVetoActive),
              ...(fullMatrixActive ? { vpin: Number(engine.orderFlowEngine.getMicrostructureMetrics().vpin.toFixed(3)) } : {}),
              ...(barExtra?.fundingRate !== undefined ? { fundingRate: barExtra.fundingRate } : {}),
              ...(fwdPct !== undefined ? { forward1hPct: Number(fwdPct.toFixed(2)) } : {}),
              pillars: snapshot.pillars.map((p) => ({ id: p.id, bias: p.bias, score: p.score })),
              mgsActive: (snapshot.telemetryEvent?.activeFactors ?? []).map((f) => ({
                id: f.factorId,
                bias: f.bias,
                effectiveWeight: Number(f.effectiveWeight.toFixed(3)),
              })),
              mgsCollinear: snapshot.telemetryEvent?.collinearFactors ?? [],
            }
          : null;

      if (includeDetailedBarLogs && barLogEntry) {
        detailedBarLogs.push(barLogEntry);
      }
      if (!willEnter && barLogEntry && fwdPct !== undefined && Math.abs(fwdPct) >= 1.2 && missedBigMoves.length < 30) {
        missedBigMoves.push(barLogEntry);
      }

      if (isBlocked) {
        const reasonKey = snapshot.blockReason
          ?? (snapshot.noiseBandActive ? 'BLOCKED_NOISE_BAND' : snapshot.macroVetoActive ? 'MACRO_VETO' : 'BLOCKED_EVENT');
        blockedCounts[reasonKey] = (blockedCounts[reasonKey] ?? 0) + 1;

        const cfBias =
          snapshot.consensusBias !== 'NEUTRAL'
            ? snapshot.consensusBias
            : snapshot.recommendedAction === 'BUY' || snapshot.recommendedAction === 'STRONG_BUY'
              ? 'BULLISH'
              : snapshot.recommendedAction === 'SELL' || snapshot.recommendedAction === 'STRONG_SELL'
                ? 'BEARISH'
                : 'NEUTRAL';
        if (snapshot.compositeScore >= 55 && cfBias !== 'NEUTRAL') {
          blockedCounterfactual.totalBlockedSetups++;
          const cfSide: TradeSide = cfBias === 'BULLISH' ? 'BUY' : 'SELL';
          const cfAtr = ind15m.atr14 ?? bar.close * minSlPct;
          const cfLevels = computeReplaySlTpLevels({
            anchorPrice: bar.close,
            side: cfSide,
            atr: cfAtr,
            leverage,
            minSlPct,
            snapshot,
          });
          const cfQty = (accountRiskUsd * leverage) / Math.max(1e-8, bar.close);
          for (let k = i + 1; k <= Math.min(candles15m.length - 1, i + 8); k++) {
            const cfExit = resolveIntraBarExit({
              side: cfSide,
              bar: candles15m[k]!,
              stopLoss: cfLevels.stopLoss,
              tp1: cfLevels.tp1,
              tp2: cfLevels.tp2,
            });
            if (cfExit.hit && cfExit.exitReason) {
              if (cfExit.exitReason === 'STOP_LOSS') {
                blockedCounterfactual.savedFromSlCount++;
                blockedCounterfactual.capitalSavedUsd += Number(
                  (Math.abs(bar.close - cfLevels.stopLoss) * cfQty).toFixed(2)
                );
              } else {
                blockedCounterfactual.missedTp1Count++;
                blockedCounterfactual.missedProfitUsd += Number(
                  (Math.abs(cfLevels.tp1 - bar.close) * cfQty).toFixed(2)
                );
              }
              break;
            }
          }
        }
      } else if (snapshot.compositeScore < consensusThreshold) {
        blockedCounts['SUB_THRESHOLD'] = (blockedCounts['SUB_THRESHOLD'] ?? 0) + 1;
      }

      let side: TradeSide | null = null;
      if (!isBlocked && snapshot.compositeScore >= consensusThreshold) {
        if (snapshot.consensusBias === 'BULLISH' && rsiAllowsBuy) {
          side = 'BUY';
        } else if (snapshot.consensusBias === 'BEARISH' && rsiAllowsSell) {
          side = 'SELL';
        }
      }

      if (side) {
        const entryPrice =
          side === 'BUY'
            ? bar.close * (1 + slippageBps / 10_000)
            : bar.close * (1 - slippageBps / 10_000);
        const atr = ind15m.atr14 ?? bar.close * minSlPct;
        const clusters = engine.liquidationEngine.projectClusters(entryPrice, 100_000_000);
        const { stopLoss, tp1, tp2 } = computeReplaySlTpLevels({
          anchorPrice: entryPrice,
          side,
          atr,
          leverage,
          minSlPct,
          snapshot,
          clusters,
        });

        const stopDist = Math.abs(entryPrice - stopLoss);
        if (stopDist <= 0) continue;
        // Include round-trip cost buffer so risk stays bounded
        const qty = Number((accountRiskUsd / (stopDist + entryPrice * costRatePerSide * 2)).toFixed(4));
        if (qty <= 0) continue;

        openTrade = {
          id: `replay-${symbol}-${i}`,
          side,
          entryTime: barTimeMs,
          entryPrice: Number(entryPrice.toFixed(4)),
          stopLoss,
          tp1,
          tp2,
          qty,
          atr,
          worstPrice: Number(entryPrice.toFixed(4)),
          peakPrice: Number(entryPrice.toFixed(4)),
          peakMfe: 0,
          trailingActive: false,
          telemetry: {
            compositeScore: snapshot.compositeScore,
            macroRegime: snapshot.macroRegime,
            ...(fullMatrixActive ? { vpin: engine.orderFlowEngine.getMicrostructureMetrics().vpin } : {}),
            ...(barExtra?.fundingRate !== undefined ? { fundingRate: barExtra.fundingRate } : {}),
            pillars: snapshot.pillars.map((p) => ({ id: p.id, bias: p.bias, score: p.score })),
            mgsTopFactors: (snapshot.telemetryEvent?.activeFactors ?? [])
              .slice()
              .sort((a, b) => b.effectiveWeight - a.effectiveWeight)
              .slice(0, 4)
              .map((f) => ({
                id: f.factorId,
                bias: f.bias,
                effectiveWeight: Number(f.effectiveWeight.toFixed(3)),
              })),
          },
        };
      }
    }

    if (openTrade && candles15m.length > 0) {
      const lastBar = candles15m[candles15m.length - 1]!;
      const lastTimeMs = lastBar.time > 1e11 ? lastBar.time : lastBar.time * 1000;
      const adjExit =
        openTrade.side === 'BUY'
          ? lastBar.close * (1 - slippageBps / 10_000)
          : lastBar.close * (1 + slippageBps / 10_000);
      const grossPnl =
        openTrade.side === 'BUY'
          ? (adjExit - openTrade.entryPrice) * openTrade.qty
          : (openTrade.entryPrice - adjExit) * openTrade.qty;
      const feesUsd = (openTrade.entryPrice + adjExit) * openTrade.qty * (feeBps / 10_000);
      trades.push({
        id: openTrade.id,
        symbol,
        side: openTrade.side,
        entryTime: openTrade.entryTime,
        exitTime: lastTimeMs,
        entryPrice: openTrade.entryPrice,
        exitPrice: Number(adjExit.toFixed(4)),
        stopLoss: openTrade.stopLoss,
        tp1: openTrade.tp1,
        tp2: openTrade.tp2,
        qty: openTrade.qty,
        pnlUsd: Number((grossPnl - feesUsd).toFixed(2)),
        feesUsd: Number(feesUsd.toFixed(2)),
        exitReason: 'END_OF_DATA',
      });
    }

    const pillarScorecard: KronosPillarScorecard[] = Array.from(pillarStats.entries()).map(
      ([pillarId, st]) => ({
        pillarId,
        activeVotes: st.activeVotes,
        truePositives: st.truePositives,
        falsePositives: st.falsePositives,
        hitRatePct: st.activeVotes > 0 ? Number(((st.truePositives / st.activeVotes) * 100).toFixed(1)) : 0,
        avgForward1hPct: st.activeVotes > 0 ? Number((st.sumFwdPct / st.activeVotes).toFixed(3)) : 0,
      })
    );

    const metrics = computeReplayMetrics(trades);
    return {
      symbol,
      trades,
      ...metrics,
      vpinBypassed: !fullMatrixActive,
      fullMatrixActive,
      slFirstTieBreakEnforced: true,
      auditSummary: {
        totalBarsEvaluated,
        blockedCounts,
        pillarScorecard,
        blockedCounterfactual: {
          ...blockedCounterfactual,
          capitalSavedUsd: Number(blockedCounterfactual.capitalSavedUsd.toFixed(2)),
          missedProfitUsd: Number(blockedCounterfactual.missedProfitUsd.toFixed(2)),
        },
        missedBigMoves,
        ...(includeDetailedBarLogs ? { detailedBarLogs } : {}),
      },
    };
  } finally {
    if (prevVpinGate === undefined) {
      delete process.env.ENABLE_VPIN_GATE;
    } else {
      process.env.ENABLE_VPIN_GATE = prevVpinGate;
    }
  }
}

export interface PortfolioSymbolInput {
  symbol: string;
  candles15m: KlineCandle[];
  candles1h?: KlineCandle[];
  matrixExtras?: Record<string, FullMatrixBarExtras>;
}

export interface MultiSymbolPortfolioConfig {
  datasets: PortfolioSymbolInput[];
  consensusThreshold?: number;
  feeBps?: number;
  slippageBps?: number;
  accountRiskUsd?: number;
  leverage?: number;
  minSlPct?: number;
  warmupBars?: number;
  maxConcurrentPositions?: number;
  circuitBreakerConsecutiveLosses?: number;
  circuitBreakerCooldownMs?: number;
  reentryLockoutMs?: number;
}

/**
 * 1:1 Live-Parity Multi-Symbol Portfolio Replay:
 * - 1m intra-bar slices (`slices1m`) for both entry and exit
 * - Global maxConcurrentPositions (default 1 across all symbols)
 * - Live exit suite: STOP_LOSS, TRAILING_GIVEBACK_HALF, DYNAMIC_TRAILING_STOP, STALE_RECOVERY_EXIT, TP1/TP2, TIME_DECAY_EXIT (thesisLost)
 * - 2-consecutive-loss 60m circuit breaker + 180s re-entry lockout
 */
export function runMultiSymbolPortfolioReplay(config: MultiSymbolPortfolioConfig): {
  trades: ReplayTrade[];
  totalTrades: number;
  winRate: number;
  profitFactor: number;
  sharpe: number;
  maxDrawdownUsd: number;
  netPnlUsd: number;
} {
  const {
    datasets,
    consensusThreshold = 70,
    feeBps = 2,
    slippageBps = 0,
    accountRiskUsd = 175,
    leverage = 10,
    minSlPct = 0.008,
    warmupBars = 60,
    maxConcurrentPositions = 1,
    circuitBreakerConsecutiveLosses = 2,
    circuitBreakerCooldownMs = 60 * 60_000,
    reentryLockoutMs = 180_000,
  } = config;

  const prevVpinGate = process.env.ENABLE_VPIN_GATE;
  const fullMatrixActive = datasets.some((d) => d.matrixExtras && Object.keys(d.matrixExtras).length > 0);
  if (fullMatrixActive) process.env.ENABLE_VPIN_GATE = 'true';

  try {
    const costRatePerSide = (feeBps + slippageBps) / 10_000;
    const lookback = Math.max(60, warmupBars);

    interface SymState {
      symbol: string;
      candles15m: KlineCandle[];
      candles1h: KlineCandle[];
      matrixExtras: Record<string, FullMatrixBarExtras>;
      engine: ConfluenceEngine;
      cvdEngine: CvdEngine;
      h1Idx: number;
    }

    const states = new Map<string, SymState>();
    interface EventItem {
      ts: number;
      symbol: string;
      barIdx: number;
      price: number;
      high: number;
      low: number;
      buyQty: number;
      sellQty: number;
      isBarEnd: boolean;
      barHigh: number;
      barLow: number;
      barVolume: number;
      depth?: { bids: Array<[number, number]>; asks: Array<[number, number]> };
    }
    const timeline: EventItem[] = [];

    for (const d of datasets) {
      const sym = d.symbol.toUpperCase();
      const c1h = d.candles1h && d.candles1h.length > 0 ? d.candles1h : aggregate15mTo1h(d.candles15m);
      const engine = new ConfluenceEngine();
      const cvdEngine = new CvdEngine();
      const extras = d.matrixExtras ?? {};
      states.set(sym, {
        symbol: sym,
        candles15m: d.candles15m,
        candles1h: c1h,
        matrixExtras: extras,
        engine,
        cvdEngine,
        h1Idx: 0,
      });

      for (let i = 0; i < d.candles15m.length; i++) {
        const bar = d.candles15m[i]!;
        const barMs = bar.time > 1e11 ? bar.time : bar.time * 1000;
        const ex = extras[String(barMs)];
        if (ex && ex.slices1m.length > 0) {
          const depthByMin = new Map<number, { bids: Array<[number, number]>; asks: Array<[number, number]> }>();
          if (ex.depth1m) {
            for (const d1 of ex.depth1m) depthByMin.set(d1.t, { bids: d1.bids, asks: d1.asks });
          }
          let rHigh = bar.open;
          let rLow = bar.open;
          let rVol = 0;
          for (let s = 0; s < ex.slices1m.length; s++) {
            const sl = ex.slices1m[s]!;
            const slHigh = sl.h ?? sl.p;
            const slLow = sl.l ?? sl.p;
            if (slHigh > rHigh) rHigh = slHigh;
            if (slLow < rLow) rLow = slLow;
            rVol += sl.buyQty + sl.sellQty;
            timeline.push({
              ts: sl.t,
              symbol: sym,
              barIdx: i,
              price: sl.p,
              high: slHigh,
              low: slLow,
              buyQty: sl.buyQty,
              sellQty: sl.sellQty,
              isBarEnd: s === ex.slices1m.length - 1,
              barHigh: s === ex.slices1m.length - 1 ? bar.high : rHigh,
              barLow: s === ex.slices1m.length - 1 ? bar.low : rLow,
              barVolume: s === ex.slices1m.length - 1 ? bar.volume : rVol,
              ...(depthByMin.has(sl.t) ? { depth: depthByMin.get(sl.t) } : {}),
            });
          }
        } else {
          timeline.push({
            ts: barMs,
            symbol: sym,
            barIdx: i,
            price: bar.close,
            high: bar.high,
            low: bar.low,
            buyQty: bar.volume * 0.5,
            sellQty: bar.volume * 0.5,
            isBarEnd: true,
            barHigh: bar.high,
            barLow: bar.low,
            barVolume: bar.volume,
          });
        }
      }
    }

    timeline.sort((a, b) => a.ts - b.ts);

    const openTrades = new Map<
      string,
      {
        id: string;
        symbol: string;
        side: TradeSide;
        entryTime: number;
        entryPrice: number;
        stopLoss: number;
        tp1: number;
        tp2: number;
        qty: number;
        initialQty: number;
        partiallyClosed: boolean;
        partialRealizedPnl: number;
        partialFeesUsd: number;
        atr: number;
        worstPrice: number;
        peakPrice: number;
        peakMfe: number;
        isBreakeven: boolean;
        trailingActive: boolean;
        telemetry?: ReplayTrade['telemetry'];
      }
    >();

    const trades: ReplayTrade[] = [];
    let consecutiveLosses = 0;
    let cooldownUntil = 0;
    const lastSlCloseAtBySym = new Map<string, number>();
    const lastCloseAtBySym = new Map<string, number>();
    let lastCloseAt = 0;

    const computeDepthFillPrice = (
      side: TradeSide,
      targetQty: number,
      fallbackPrice: number,
      depth?: {
        bids: Array<{ price: number; qty: number } | [number, number]>;
        asks: Array<{ price: number; qty: number } | [number, number]>;
      }
    ): number => {
      if (!depth) return fallbackPrice;
      const levels = side === 'BUY' ? depth.asks : depth.bids;
      if (!levels || levels.length === 0) return fallbackPrice;
      let rem = targetQty;
      let cost = 0;
      let filled = 0;
      for (const lvl of levels) {
        const lvlPrice = Array.isArray(lvl) ? lvl[0] : lvl.price;
        const lvlQty = Array.isArray(lvl) ? lvl[1] : lvl.qty;
        if (lvlPrice <= 0 || lvlQty <= 0) continue;
        const take = Math.min(rem, lvlQty);
        cost += take * lvlPrice;
        filled += take;
        rem -= take;
        if (rem <= 1e-9) break;
      }
      if (filled <= 0) return fallbackPrice;
      if (rem > 1e-9) {
        cost += rem * fallbackPrice;
        filled += rem;
      }
      return cost / filled;
    };

    let idx = 0;
    while (idx < timeline.length) {
      const batchTs = timeline[idx]!.ts;
      const batch: EventItem[] = [];
      while (idx < timeline.length && timeline[idx]!.ts === batchTs) {
        batch.push(timeline[idx]!);
        idx++;
      }

      // Phase A: Update market feeds & manage existing open positions for this timestamp
      const entryPool: EventItem[] = [];
      for (const ev of batch) {
        const st = states.get(ev.symbol)!;
        const bar = st.candles15m[ev.barIdx]!;
        const barMs = bar.time > 1e11 ? bar.time : bar.time * 1000;
        const ex = st.matrixExtras[String(barMs)];

        while (st.h1Idx < st.candles1h.length) {
          const c1h = st.candles1h[st.h1Idx]!;
          const c1hMs = c1h.time > 1e11 ? c1h.time : c1h.time * 1000;
          if (c1hMs + 3_600_000 <= ev.ts) {
            st.engine.mtfManager.updateCandle(st.symbol, '1h', c1h);
            st.h1Idx++;
          } else {
            break;
          }
        }

        if (ev.buyQty > 0) {
          st.cvdEngine.processTrade({ p: ev.price, q: ev.buyQty, m: false, T: ev.ts });
          st.engine.orderFlowEngine.processTrade(ev.buyQty, false, ev.ts, ev.price);
        }
        if (ev.sellQty > 0) {
          st.cvdEngine.processTrade({ p: ev.price, q: ev.sellQty, m: true, T: ev.ts });
          st.engine.orderFlowEngine.processTrade(ev.sellQty, true, ev.ts, ev.price);
        }
        if (ev.depth) {
          st.engine.orderFlowEngine.updateDepth(ev.depth.bids, ev.depth.asks);
        }
        if (ev.isBarEnd) {
          st.engine.mtfManager.updateCandle(st.symbol, '15m', bar);
          if (ev.barIdx >= 20) {
            st.engine.smcEngine.onCandleClosed(st.symbol, '15m', st.candles15m.slice(Math.max(0, ev.barIdx - 100), ev.barIdx + 1));
          }
          if (!ev.depth && ex && (ex.bids.length > 0 || ex.asks.length > 0)) {
            st.engine.orderFlowEngine.updateDepth(ex.bids, ex.asks);
          }
        }

        const open = openTrades.get(st.symbol);
        if (open) {
        const prevWorst = open.worstPrice;
        open.worstPrice =
          open.side === 'BUY'
            ? Math.min(open.worstPrice, ev.low)
            : Math.max(open.worstPrice, ev.high);

        let rawExit: number | undefined;
        let resolvedReason: ReplayTrade['exitReason'] | undefined;

        const hitSl = open.side === 'BUY' ? ev.low <= open.stopLoss : ev.high >= open.stopLoss;
        const hitTp1 = !open.partiallyClosed && (open.side === 'BUY' ? ev.high >= open.tp1 : ev.low <= open.tp1);
        const hitTp2 = open.partiallyClosed && (open.side === 'BUY' ? ev.high >= open.tp2 : ev.low <= open.tp2);
        if (hitSl) {
          rawExit = open.stopLoss;
          resolvedReason = 'STOP_LOSS';
        } else if (hitTp2) {
          rawExit = open.tp2;
          resolvedReason = 'TP2';
        } else {
          if (hitTp1) {
            const halfQty = Number((open.qty * 0.5).toFixed(4));
            if (halfQty > 0) {
              const adjTp1 =
                open.side === 'BUY'
                  ? open.tp1 * (1 - slippageBps / 10_000)
                  : open.tp1 * (1 + slippageBps / 10_000);
              const grossHalf =
                open.side === 'BUY'
                  ? (adjTp1 - open.entryPrice) * halfQty
                  : (open.entryPrice - adjTp1) * halfQty;
              const feeHalf = (open.entryPrice + adjTp1) * halfQty * (feeBps / 10_000);
              open.partialRealizedPnl += grossHalf - feeHalf;
              open.partialFeesUsd += feeHalf;
              open.qty = Number((open.qty - halfQty).toFixed(4));
              open.partiallyClosed = true;
              const postTp1Sl = Number(
                (open.side === 'BUY' ? open.entryPrice * 1.0012 : open.entryPrice * 0.9988).toFixed(4)
              );
              if (open.side === 'BUY' ? postTp1Sl > open.stopLoss : postTp1Sl < open.stopLoss) {
                open.stopLoss = postTp1Sl;
              }
            }
          }
          const barExtreme = open.side === 'BUY' ? ev.high : ev.low;
          const barMfe =
            open.side === 'BUY' ? barExtreme - open.entryPrice : open.entryPrice - barExtreme;
          if (barMfe > open.peakMfe) {
            open.peakPrice = barExtreme;
            open.peakMfe = barMfe;
          }
          const minTrailActivationMfe = Math.max(2.5 * open.atr, open.entryPrice * 0.011);
          if (!open.trailingActive && open.peakMfe >= minTrailActivationMfe) {
            open.trailingActive = true;
          }
          if (open.trailingActive && open.peakMfe >= minTrailActivationMfe) {
            const givebackThreshold = 0.35 * open.peakMfe;
            const triggerPrice =
              open.side === 'BUY'
                ? open.peakPrice - givebackThreshold
                : open.peakPrice + givebackThreshold;
            if (open.side === 'BUY' ? ev.low <= triggerPrice : ev.high >= triggerPrice) {
              rawExit = triggerPrice;
              resolvedReason = 'TRAILING_GIVEBACK_HALF';
            }
          }
          if (!resolvedReason && !open.isBreakeven && barMfe >= Math.max(1.8 * open.atr, open.entryPrice * 0.0085)) {
            open.isBreakeven = true;
            const minNetProfitSl = Number(
              (open.side === 'BUY' ? open.entryPrice * 1.0035 : open.entryPrice * 0.9965).toFixed(4)
            );
            if (open.side === 'BUY') {
              if (minNetProfitSl > open.stopLoss && minNetProfitSl < ev.price) {
                open.stopLoss = minNetProfitSl;
              }
            } else {
              if (minNetProfitSl < open.stopLoss && minNetProfitSl > ev.price) {
                open.stopLoss = minNetProfitSl;
              }
            }
          }
          if (!resolvedReason && !open.trailingActive && open.peakMfe >= 2.0 * open.atr) {
            const minNetProfitSl =
              open.side === 'BUY' ? open.entryPrice * 1.0035 : open.entryPrice * 0.9965;
            const trailDist = 1.0 * open.atr;
            if (open.side === 'BUY') {
              const cand = Number((open.peakPrice - trailDist).toFixed(4));
              if (cand >= minNetProfitSl && cand > open.stopLoss + 0.1 * open.atr && cand < ev.price - 0.2 * open.atr) {
                open.stopLoss = cand;
              } else if (minNetProfitSl > open.stopLoss && ev.price > minNetProfitSl + 0.2 * open.atr) {
                open.stopLoss = Number(minNetProfitSl.toFixed(4));
              }
            } else {
              const cand = Number((open.peakPrice + trailDist).toFixed(4));
              if (cand <= minNetProfitSl && cand < open.stopLoss - 0.1 * open.atr && cand > ev.price + 0.2 * open.atr) {
                open.stopLoss = cand;
              } else if (minNetProfitSl < open.stopLoss && ev.price < minNetProfitSl - 0.2 * open.atr) {
                open.stopLoss = Number(minNetProfitSl.toFixed(4));
              }
            }
          }
        }

        const tradeAgeMs = ev.ts - open.entryTime;
        if (!resolvedReason && tradeAgeMs >= 20 * 60_000) {
          const slDist = Math.abs(open.entryPrice - open.stopLoss);
          const maxAdverseDist =
            open.side === 'BUY'
              ? Math.max(0, open.entryPrice - prevWorst)
              : Math.max(0, prevWorst - open.entryPrice);
          const feeSafeBePrice =
            open.side === 'BUY' ? open.entryPrice * 1.0012 : open.entryPrice * 0.9988;
          if (
            maxAdverseDist >= Math.max(slDist * 0.5, open.entryPrice * 0.0015) &&
            (open.side === 'BUY' ? ev.high >= feeSafeBePrice : ev.low <= feeSafeBePrice)
          ) {
            rawExit =
              open.side === 'BUY'
                ? Math.max(ev.price, feeSafeBePrice)
                : Math.min(ev.price, feeSafeBePrice);
            resolvedReason = 'STALE_RECOVERY_EXIT';
          }
        }

        if (!resolvedReason && ev.isBarEnd && tradeAgeMs >= 8 * 60 * 60_000) {
          const profitPerUnit =
            open.side === 'BUY' ? ev.price - open.entryPrice : open.entryPrice - ev.price;
          if (profitPerUnit >= -open.entryPrice * 0.0025) {
            const windowSlice = st.candles15m.slice(Math.max(0, ev.barIdx - 100), ev.barIdx + 1);
            const tickSize = ev.price < 10 ? 0.0001 : 0.01;
            const ind15m = calculateIndicators(windowSlice, tickSize);
            const prevBar = st.candles15m[ev.barIdx - 1] ?? bar;
            let rHigh = bar.high;
            let rLow = bar.low;
            let vNum = 0;
            let vDen = 0;
            for (const c of windowSlice.slice(-20)) {
              if (c.high > rHigh) rHigh = c.high;
              if (c.low < rLow) rLow = c.low;
              const tp = (c.high + c.low + c.close) / 3;
              vNum += tp * c.volume;
              vDen += c.volume;
            }
            const snap = st.engine.evaluate({
              symbol: st.symbol,
              currentPrice: ev.price,
              indicators: ind15m,
              indicators15m: ind15m,
              cvd: st.cvdEngine.getSnapshot(),
              recentHigh: rHigh,
              recentLow: rLow,
              candle15m: bar,
              prevCandle15m: prevBar,
              candles: windowSlice,
              vwap: vDen > 0 ? vNum / vDen : ev.price,
              timestamp: ev.ts,
              depth: fullMatrixActive ? st.engine.orderFlowEngine.getDepth() : undefined,
              fundingRate: ex?.fundingRate,
              spotPrice: fullMatrixActive ? ev.price : undefined,
            });
            const thesisLost =
              !snap.consensusMet ||
              snap.compositeScore < 55 ||
              (open.side === 'BUY' && snap.consensusBias !== 'BULLISH') ||
              (open.side === 'SELL' && snap.consensusBias !== 'BEARISH');
            if (thesisLost) {
              rawExit = ev.price;
              resolvedReason = 'TIME_DECAY_EXIT';
            }
          }
        }

        if (resolvedReason && rawExit !== undefined) {
          const adjExit =
            open.side === 'BUY'
              ? rawExit * (1 - slippageBps / 10_000)
              : rawExit * (1 + slippageBps / 10_000);
          const grossPnl =
            open.side === 'BUY'
              ? (adjExit - open.entryPrice) * open.qty
              : (open.entryPrice - adjExit) * open.qty;
          const feesUsd = (open.entryPrice + adjExit) * open.qty * (feeBps / 10_000);
          const pnlUsd = Number((open.partialRealizedPnl + grossPnl - feesUsd).toFixed(2));
          const totalFees = Number((open.partialFeesUsd + feesUsd).toFixed(2));
          trades.push({
            id: open.id,
            symbol: st.symbol,
            side: open.side,
            entryTime: open.entryTime,
            exitTime: ev.ts,
            entryPrice: open.entryPrice,
            exitPrice: Number(adjExit.toFixed(4)),
            stopLoss: open.stopLoss,
            tp1: open.tp1,
            tp2: open.tp2,
            qty: open.initialQty,
            pnlUsd,
            feesUsd: totalFees,
            exitReason: resolvedReason,
            ...(open.telemetry ? { telemetry: open.telemetry } : {}),
          });
          openTrades.delete(st.symbol);
          lastCloseAt = ev.ts;
          lastCloseAtBySym.set(st.symbol, ev.ts);
          if (resolvedReason === 'STOP_LOSS') {
            lastSlCloseAtBySym.set(st.symbol, ev.ts);
          }
          if (pnlUsd < 0) {
            consecutiveLosses++;
            if (consecutiveLosses >= circuitBreakerConsecutiveLosses) {
              cooldownUntil = ev.ts + circuitBreakerCooldownMs;
            }
          } else {
            consecutiveLosses = 0;
          }
        }
          continue;
        }
        entryPool.push(ev);
      }

      // Phase B: Evaluate entry candidates across all symbols in this timestamp batch,
      // sorted deterministically by highest compositeScore, then symbol alphabetically.
      if (openTrades.size >= maxConcurrentPositions || batchTs < cooldownUntil) continue;

      interface RankedCandidate {
        ev: EventItem;
        st: SymState;
        ex: FullMatrixBarExtras | undefined;
        ind15m: ReturnType<typeof calculateIndicators>;
        snapshot: ReturnType<ConfluenceEngine['evaluate']>;
        side: TradeSide;
      }
      const candidates: RankedCandidate[] = [];

      for (const ev of entryPool) {
        if (ev.barIdx < lookback) continue;
        const st = states.get(ev.symbol)!;
        const symLastSl = lastSlCloseAtBySym.get(st.symbol) ?? 0;
        if (ev.ts - symLastSl < 300_000) continue;
        if (openTrades.size === 0) {
          if (ev.ts - lastCloseAt < reentryLockoutMs) continue;
        } else {
          const symLastClose = lastCloseAtBySym.get(st.symbol) ?? 0;
          if (ev.ts - symLastClose < reentryLockoutMs) continue;
        }

        const bar = st.candles15m[ev.barIdx]!;
        const barMs = bar.time > 1e11 ? bar.time : bar.time * 1000;
        const ex = st.matrixExtras[String(barMs)];

        const progressiveBar: KlineCandle = {
          ...bar,
          high: ev.barHigh,
          low: ev.barLow,
          close: ev.price,
          volume: ev.barVolume,
        };
        const windowSlice = st.candles15m.slice(Math.max(0, ev.barIdx - 100), ev.barIdx);
        windowSlice.push(progressiveBar);
        const tickSize = ev.price < 10 ? 0.0001 : 0.01;
        const ind15m = calculateIndicators(windowSlice, tickSize);
        const prevBar = st.candles15m[ev.barIdx - 1] ?? bar;

        let rHigh = ev.barHigh;
        let rLow = ev.barLow;
        let vNum = 0;
        let vDen = 0;
        for (const c of windowSlice.slice(-20)) {
          if (c.high > rHigh) rHigh = c.high;
          if (c.low < rLow) rLow = c.low;
          const tp = (c.high + c.low + c.close) / 3;
          vNum += tp * c.volume;
          vDen += c.volume;
        }
        const snapshot = st.engine.evaluate({
          symbol: st.symbol,
          currentPrice: ev.price,
          indicators: ind15m,
          indicators15m: ind15m,
          cvd: st.cvdEngine.getSnapshot(),
          recentHigh: rHigh,
          recentLow: rLow,
          candle15m: progressiveBar,
          prevCandle15m: prevBar,
          candles: windowSlice,
          vwap: vDen > 0 ? vNum / vDen : ev.price,
          timestamp: ev.ts,
          depth: fullMatrixActive ? st.engine.orderFlowEngine.getDepth() : undefined,
          fundingRate: ex?.fundingRate,
          spotPrice: fullMatrixActive ? ev.price : undefined,
        });

        const isBlocked = Boolean(!snapshot.consensusMet || snapshot.blockReason);
        if (isBlocked || snapshot.compositeScore < consensusThreshold) continue;

        const side: TradeSide | null =
          snapshot.consensusBias === 'BULLISH'
            ? 'BUY'
            : snapshot.consensusBias === 'BEARISH'
              ? 'SELL'
              : null;
        if (!side) continue;

        candidates.push({ ev, st, ex, ind15m, snapshot, side });
      }

      candidates.sort(
        (a, b) =>
          b.snapshot.compositeScore - a.snapshot.compositeScore ||
          a.st.symbol.localeCompare(b.st.symbol)
      );

      for (const cand of candidates) {
        if (openTrades.size >= maxConcurrentPositions) break;
        const { ev, st, ex, ind15m, snapshot, side } = cand;

        // [ARCH-09] Tiered 3-Slot Concurrency Gate parity
        let slotMarginMultiplier = 1.0;
        const activeCount = openTrades.size;
        if (activeCount === 1) {
          const slot2MinScore = Math.max(consensusThreshold + 12, 72);
          if (snapshot.compositeScore < slot2MinScore) continue;
          const hasProtected = Array.from(openTrades.values()).some((t) => t.isBreakeven || t.trailingActive);
          slotMarginMultiplier = hasProtected ? 0.75 : 0.5;
        } else if (activeCount === 2) {
          const slot3MinScore = Math.max(consensusThreshold + 20, 80);
          if (snapshot.compositeScore < slot3MinScore) continue;
          const hasProtected = Array.from(openTrades.values()).some((t) => t.isBreakeven || t.trailingActive);
          if (!hasProtected) continue;
          slotMarginMultiplier = 0.35;
        }

        const baseAnchor =
          side === 'BUY'
            ? ev.price * (1 + slippageBps / 10_000)
            : ev.price * (1 - slippageBps / 10_000);
        const atr = ind15m.atr14 ?? ev.price * minSlPct;
        const clusters = st.engine.liquidationEngine.projectClusters(baseAnchor, 100_000_000);
        const { stopLoss, tp1, tp2 } = computeReplaySlTpLevels({
          anchorPrice: baseAnchor,
          side,
          atr,
          leverage,
          minSlPct,
          snapshot,
          clusters,
        });
        const stopDist = Math.abs(baseAnchor - stopLoss);
        if (stopDist <= 0) continue;
        const qty = Number(((accountRiskUsd * slotMarginMultiplier) / (stopDist + baseAnchor * costRatePerSide * 2)).toFixed(4));
        if (qty <= 0) continue;

        const depthSnap = fullMatrixActive ? st.engine.orderFlowEngine.getDepth() : undefined;
        const entryPrice = slippageBps === 0 ? computeDepthFillPrice(side, qty, baseAnchor, depthSnap) : baseAnchor;

        openTrades.set(st.symbol, {
          id: `portfolio-${st.symbol}-${ev.ts}`,
          symbol: st.symbol,
          side,
          entryTime: ev.ts,
          entryPrice: Number(entryPrice.toFixed(4)),
          stopLoss,
          tp1,
          tp2,
          qty,
          initialQty: qty,
          partiallyClosed: false,
          partialRealizedPnl: 0,
          partialFeesUsd: 0,
          atr,
          worstPrice: Number(entryPrice.toFixed(4)),
          peakPrice: Number(entryPrice.toFixed(4)),
          peakMfe: 0,
          isBreakeven: false,
          trailingActive: false,
          telemetry: {
            compositeScore: snapshot.compositeScore,
            macroRegime: snapshot.macroRegime,
            ...(fullMatrixActive ? { vpin: st.engine.orderFlowEngine.getMicrostructureMetrics().vpin } : {}),
            ...(ex?.fundingRate !== undefined ? { fundingRate: ex.fundingRate } : {}),
            pillars: snapshot.pillars.map((p) => ({ id: p.id, bias: p.bias, score: p.score })),
            mgsTopFactors: (snapshot.telemetryEvent?.activeFactors ?? [])
              .slice()
              .sort((a, b) => b.effectiveWeight - a.effectiveWeight)
              .slice(0, 4)
              .map((f) => ({ id: f.factorId, bias: f.bias, effectiveWeight: Number(f.effectiveWeight.toFixed(3)) })),
          },
        });
      }
    }

    const metrics = computeReplayMetrics(trades);
    return { trades, ...metrics };
  } finally {
    if (prevVpinGate === undefined) delete process.env.ENABLE_VPIN_GATE;
    else process.env.ENABLE_VPIN_GATE = prevVpinGate;
  }
}
