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
  exitReason: 'STOP_LOSS' | 'TP1' | 'TP2' | 'END_OF_DATA';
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
    minSlPct = 0.01,
    snapshot = null,
    clusters = [],
  } = params;

  const priceDecimals = anchorPrice < 10 ? 4 : 2;
  const estLiq = calculateLiquidationPrice(side, anchorPrice, leverage, 0.005);
  const effectiveAtr = Math.max(atr, (anchorPrice * minSlPct) / 1.5);
  const minSlDist = Math.max(1.5 * effectiveAtr, anchorPrice * minSlPct);
  const rawSl = side === 'BUY' ? anchorPrice - minSlDist : anchorPrice + minSlDist;
  const stopLoss = Number(
    (side === 'BUY' ? Math.max(rawSl, estLiq * 1.005) : Math.min(rawSl, estLiq * 0.995)).toFixed(
      priceDecimals
    )
  );

  const isLowVolRegime = anchorPrice > 0 && atr > 0 && atr / anchorPrice < 0.006;
  const minTp1FloorPct = isLowVolRegime ? 0.0075 : 0.01;
  const minTp1Dist = Math.max(0.8 * effectiveAtr, anchorPrice * minTp1FloorPct);
  const maxTp1Dist = Math.max(1.2 * effectiveAtr, anchorPrice * minSlPct);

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
    const atrTp1Reward = Math.max(1.0 * effectiveAtr, anchorPrice * minTp1FloorPct);
    tp1 = Number(
      (side === 'BUY' ? anchorPrice + atrTp1Reward : anchorPrice - atrTp1Reward).toFixed(
        priceDecimals
      )
    );
  }

  const tp2Reward = Math.max(
    2.5 * effectiveAtr,
    Math.abs(tp1 - anchorPrice) * 2,
    anchorPrice * 0.022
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
    accountRiskUsd = 250,
    leverage = 10,
    warmupBars = 60,
    matrixExtras,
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
    engine.setConsensusThreshold(consensusThreshold);
    const cvdEngine = fullMatrixActive ? new CvdEngine(symbol) : null;

    const trades: ReplayTrade[] = [];
    let openTrade: {
      id: string;
      side: TradeSide;
      entryTime: number;
      entryPrice: number;
      stopLoss: number;
      tp1: number;
      tp2: number;
      qty: number;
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
        const exitCheck = resolveIntraBarExit({
          side: openTrade.side,
          bar,
          stopLoss: openTrade.stopLoss,
          tp1: openTrade.tp1,
          tp2: openTrade.tp2,
        });

        if (exitCheck.hit && exitCheck.exitReason && exitCheck.exitPrice !== undefined) {
          const rawExit = exitCheck.exitPrice;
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
            exitReason: exitCheck.exitReason,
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
        timestamp: barTimeMs,
        depth: fullMatrixActive ? engine.orderFlowEngine.getDepth() : undefined,
        fundingRate: barExtra?.fundingRate,
        spotPrice: fullMatrixActive ? bar.close : undefined,
      });

      const rsi = ind15m.rsi14;
      const rsiAllowsBuy = rsi === null || rsi >= rsiOverbought || snapshot.compositeScore >= consensusThreshold;
      const rsiAllowsSell = rsi === null || rsi <= rsiOversold || snapshot.compositeScore >= consensusThreshold;

      const isBlocked = Boolean(
        snapshot.blockReason || snapshot.macroVetoActive || snapshot.noiseBandActive || snapshot.eventBlackoutActive
      );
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

    const metrics = computeReplayMetrics(trades);
    return {
      symbol,
      trades,
      ...metrics,
      vpinBypassed: !fullMatrixActive,
      fullMatrixActive,
      slFirstTieBreakEnforced: true,
    };
  } finally {
    if (prevVpinGate === undefined) {
      delete process.env.ENABLE_VPIN_GATE;
    } else {
      process.env.ENABLE_VPIN_GATE = prevVpinGate;
    }
  }
}
