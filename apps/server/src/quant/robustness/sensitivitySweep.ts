import type { KlineCandle } from '@tradeos/shared';
import type { FullMatrixBarExtras } from './binanceVisionLoader.js';
import { runKlineReplay, type KlineReplayConfig } from './klineReplayHarness.js';

export interface SensitivityCell {
  paramName: string;
  paramValue: string | number;
  totalTrades: number;
  profitFactor: number;
  winRate: number;
  skipped: boolean;
  cliffEdge: boolean;
}

export interface SensitivitySweepReport {
  symbol: string;
  baselineProfitFactor: number;
  cells: SensitivityCell[];
  hasCliffEdge: boolean;
}

/**
 * 1D one-at-a-time sensitivity sweeps around baseline.
 * Skips cells with < 10 trades and flags cliff-edges when baselinePF > 1.0
 * and an adjacent step drops PF by > 30%.
 */
export function runSensitivitySweep(config: {
  symbol: string;
  candles15m: KlineCandle[];
  candles1h?: KlineCandle[];
  minTradesPerCell?: number;
  feeBps?: number;
  slippageBps?: number;
  accountRiskUsd?: number;
  leverage?: number;
  matrixExtras?: Record<string, FullMatrixBarExtras>;
}): SensitivitySweepReport {
  const {
    symbol,
    candles15m,
    candles1h,
    minTradesPerCell = 10,
    feeBps,
    slippageBps,
    accountRiskUsd,
    leverage,
    matrixExtras,
  } = config;

  const baseline = runKlineReplay({
    symbol,
    candles15m,
    candles1h,
    consensusThreshold: 70,
    noiseBandMultiplier: 0.55,
    rsiOverbought: 58,
    rsiOversold: 42,
    minSlPct: 0.01,
    feeBps,
    slippageBps,
    accountRiskUsd,
    leverage,
    matrixExtras,
  });

  const baselineProfitFactor = baseline.profitFactor;
  const cells: SensitivityCell[] = [];

  const evaluateParam = (
    paramName: string,
    paramValue: string | number,
    override: Partial<KlineReplayConfig>
  ): SensitivityCell => {
    const res = runKlineReplay({
      symbol,
      candles15m,
      candles1h,
      consensusThreshold: 70,
      noiseBandMultiplier: 0.55,
      rsiOverbought: 58,
      rsiOversold: 42,
      minSlPct: 0.01,
      feeBps,
      slippageBps,
      accountRiskUsd,
      leverage,
      matrixExtras,
      ...override,
    });
    const skipped = res.totalTrades < minTradesPerCell;
    const cliffEdge =
      !skipped &&
      baselineProfitFactor > 1.0 &&
      res.profitFactor < baselineProfitFactor * 0.7;

    return {
      paramName,
      paramValue,
      totalTrades: res.totalTrades,
      profitFactor: res.profitFactor,
      winRate: res.winRate,
      skipped,
      cliffEdge,
    };
  };

  for (const consensusThreshold of [60, 65, 70, 75, 80]) {
    cells.push(evaluateParam('consensusThreshold', consensusThreshold, { consensusThreshold }));
  }

  for (const noiseBandMultiplier of [0.35, 0.45, 0.55, 0.65, 0.75]) {
    cells.push(evaluateParam('noiseBandMultiplier', noiseBandMultiplier, { noiseBandMultiplier }));
  }

  const rsiBands = [
    { overbought: 52, oversold: 48 },
    { overbought: 55, oversold: 45 },
    { overbought: 58, oversold: 42 },
    { overbought: 62, oversold: 38 },
  ];
  for (const band of rsiBands) {
    cells.push(
      evaluateParam('rsiDeadband', `${band.overbought}/${band.oversold}`, {
        rsiOverbought: band.overbought,
        rsiOversold: band.oversold,
      })
    );
  }

  for (const minSlPct of [0.0075, 0.01, 0.0125, 0.015]) {
    cells.push(evaluateParam('minSlPct', minSlPct, { minSlPct }));
  }

  return {
    symbol,
    baselineProfitFactor,
    cells,
    hasCliffEdge: cells.some((c) => c.cliffEdge),
  };
}
