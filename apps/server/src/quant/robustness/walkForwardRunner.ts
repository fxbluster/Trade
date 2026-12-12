import type { KlineCandle } from '@tradeos/shared';
import type { FullMatrixBarExtras } from './binanceVisionLoader.js';
import { runKlineReplay } from './klineReplayHarness.js';

export interface WalkForwardWindowResult {
  windowIndex: number;
  isStart: number;
  isEnd: number;
  oosStart: number;
  oosEnd: number;
  isTrades: number;
  oosTrades: number;
  isProfitFactor: number;
  oosProfitFactor: number;
  oosSharpe: number;
  decayRatio: number;
}

export interface WalkForwardConfig {
  symbol: string;
  candles15m: KlineCandle[];
  candles1h?: KlineCandle[];
  isDays?: number;
  oosDays?: number;
  stepDays?: number;
  consensusThreshold?: number;
  noiseBandMultiplier?: number;
  minSlPct?: number;
  feeBps?: number;
  slippageBps?: number;
  accountRiskUsd?: number;
  leverage?: number;
  warmupBars?: number;
  matrixExtras?: Record<string, FullMatrixBarExtras>;
}

export interface WalkForwardReport {
  symbol: string;
  windows: WalkForwardWindowResult[];
  oosProfitFactor: number;
  oosSharpe: number;
  decayRatio: number;
  passed: boolean;
  insufficientHistory: boolean;
}

const BARS_PER_DAY_15M = 96;

/**
 * Rolling Walk-Forward Analysis (14d In-Sample / 7d Out-of-Sample, 7d slide).
 * Requires >= 28d history for full rolling validation; otherwise marks insufficientHistory.
 */
export function runWalkForward(config: WalkForwardConfig): WalkForwardReport {
  const {
    symbol,
    candles15m,
    candles1h,
    isDays = 14,
    oosDays = 7,
    stepDays = 7,
    consensusThreshold = 70,
    noiseBandMultiplier = 0.55,
    minSlPct = 0.01,
    feeBps,
    slippageBps,
    accountRiskUsd,
    leverage,
    warmupBars,
    matrixExtras,
  } = config;

  const isBars = isDays * BARS_PER_DAY_15M;
  const oosBars = oosDays * BARS_PER_DAY_15M;
  const stepBars = stepDays * BARS_PER_DAY_15M;
  const minRequiredBars = Math.max(28 * BARS_PER_DAY_15M, isBars + oosBars);
  const warmupPrefixCount = Math.max(60, warmupBars ?? 60);

  const insufficientHistory = candles15m.length < minRequiredBars;
  const windows: WalkForwardWindowResult[] = [];

  if (candles15m.length >= isBars + oosBars) {
    let windowIndex = 0;
    for (let start = 0; start + isBars + oosBars <= candles15m.length; start += stepBars) {
      const isSlice = candles15m.slice(start, start + isBars);
      const oosSlice = candles15m.slice(start + isBars, start + isBars + oosBars);

      const isPrefixStart = Math.max(0, start - warmupPrefixCount);
      const isInput = candles15m.slice(isPrefixStart, start + isBars);
      const oosPrefixStart = Math.max(0, start + isBars - warmupPrefixCount);
      const oosInput = candles15m.slice(oosPrefixStart, start + isBars + oosBars);

      const isRes = runKlineReplay({
        symbol,
        candles15m: isInput,
        candles1h,
        consensusThreshold,
        noiseBandMultiplier,
        minSlPct,
        feeBps,
        slippageBps,
        accountRiskUsd,
        leverage,
        warmupBars,
        matrixExtras,
      });

      const oosRes = runKlineReplay({
        symbol,
        candles15m: oosInput,
        candles1h,
        consensusThreshold,
        noiseBandMultiplier,
        minSlPct,
        feeBps,
        slippageBps,
        accountRiskUsd,
        leverage,
        warmupBars,
        matrixExtras,
      });

      const decayRatio =
        isRes.profitFactor > 0
          ? Number((oosRes.profitFactor / isRes.profitFactor).toFixed(4))
          : 0;

      const isStart = isSlice[0]!.time;
      const isEnd = isSlice[isSlice.length - 1]!.time;
      const oosStart = oosSlice[0]!.time;
      const oosEnd = oosSlice[oosSlice.length - 1]!.time;

      windows.push({
        windowIndex,
        isStart,
        isEnd,
        oosStart,
        oosEnd,
        isTrades: isRes.totalTrades,
        oosTrades: oosRes.totalTrades,
        isProfitFactor: isRes.profitFactor,
        oosProfitFactor: oosRes.profitFactor,
        oosSharpe: oosRes.sharpe,
        decayRatio,
      });
      windowIndex++;
    }
  }

  const avgOosPf =
    windows.length > 0
      ? Number(
          (windows.reduce((a, w) => a + w.oosProfitFactor, 0) / windows.length).toFixed(4)
        )
      : 0;
  const avgOosSharpe =
    windows.length > 0
      ? Number((windows.reduce((a, w) => a + w.oosSharpe, 0) / windows.length).toFixed(4))
      : 0;
  const avgDecay =
    windows.length > 0
      ? Number((windows.reduce((a, w) => a + w.decayRatio, 0) / windows.length).toFixed(4))
      : 0;

  return {
    symbol,
    windows,
    oosProfitFactor: avgOosPf,
    oosSharpe: avgOosSharpe,
    decayRatio: avgDecay,
    passed: !insufficientHistory && windows.length > 0 && avgOosPf >= 1.0 && avgOosSharpe >= 0,
    insufficientHistory,
  };
}
