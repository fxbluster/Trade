import { randomUUID } from 'node:crypto';
import type {
  BrokerMode,
  ConfluenceSnapshot,
  KlineCandle,
  ShadowBaselineStats,
  ShadowLeaderboardResponse,
  ShadowTradeRecord,
  ShadowVariantConfig,
  ShadowVariantStats,
  TradeRecord,
  TradeSide,
  YolRegimeId,
} from '@tradeos/shared';
import type { ShadowTradesRepo, GateBlocksRepo } from '../db/sqlite.js';
import {
  DEFAULT_SYMBOL_RULES,
  getDecimalPrecision,
  snapPriceToTick,
  snapQuantityToStep,
} from '../exchange/binanceClient.js';
import { computeSlTpLevels } from '../quant/slTpGeometry.js';

function computeNetStats(netList: number[]): { profitFactor: number; maxDrawdownUsd: number } {
  let grossWin = 0;
  let grossLoss = 0;
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  for (const net of netList) {
    if (net > 0) grossWin += net;
    else if (net < 0) grossLoss += Math.abs(net);
    equity += net;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
  }
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 999 : 0;
  return {
    profitFactor: Number(profitFactor.toFixed(2)),
    maxDrawdownUsd: Number(maxDd.toFixed(2)),
  };
}

export interface ShadowChasingConfig {
  latencyMs?: number;
  debounceMs?: number;
  maxAmendments?: number;
  timeoutMs?: number;
  iocFallbackMinScore?: number;
  spreadJoinTicks?: number;
  useQueueDepletion?: boolean;
  requireValidBbo?: boolean;
}

export interface ShadowTickContext {
  symbol: string;
  markPrice: number;
  atr: number;
  candle15m?: KlineCandle;
  confluenceSnapshot: ConfluenceSnapshot | null;
  liquidationClusters?: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>;
  depth?: {
    bids: Array<{ price: number; qty: number } | [number, number]>;
    asks: Array<{ price: number; qty: number } | [number, number]>;
  };
  shouldDeferEntry?: (symbol: string, score: number, nowMs?: number) => boolean;
  eventBlackoutActive?: boolean;
  fundingRate?: number;
  entryIsMaker?: boolean;
  tickMicro?: {
    low?: number;
    high?: number;
    buyVol?: number;
    sellVol?: number;
    bestBid?: number;
    bestAsk?: number;
  };
  nowMs?: number;
}

export const REGIME_SHADOW_VARIANTS: Record<YolRegimeId, ShadowVariantConfig[]> = {
  YOL_1_BULL: [
    {
      id: 'v29_bull_1_1',
      name: 'Yol 1.1: Trend Runner',
      description: 'Bull trend runner: MACRO 35%, MOM 35%, SMC 30%, macroCounter>=84, XRP>=82, BE 1.8x, staleBe 0.45%',
      enabled: true,
      consensusThreshold: 72,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.012,
      macroCounterTrendMinScore: 84,
      symbolMinScores: { XRPUSDT: 82 },
      pillarWeights: { MACRO_REGIME: 35, MOMENTUM_RVOL: 35, NATIVE_SMC: 30 },
      slAtrMult: 2.2,
      tp1AtrMult: 3.2,
      tp2AtrMult: 7.0,
      tp1CloseRatio: 0.35,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 12 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 74,
      leverage: 10,
      accountRiskUsd: 200,
      feeBps: 2,
    },
    {
      id: 'v29_bull_1_2',
      name: 'Yol 1.2: Momentum Breakout',
      description: 'Momentum + SMC breakout rider: MOM 45%, MACRO 35%, SMC 20%, macroCounter>=84, BE 1.8x',
      enabled: true,
      consensusThreshold: 74,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.014,
      macroCounterTrendMinScore: 84,
      symbolMinScores: { XRPUSDT: 82 },
      pillarWeights: { MOMENTUM_RVOL: 45, MACRO_REGIME: 35, NATIVE_SMC: 20 },
      slAtrMult: 2.2,
      tp1AtrMult: 3.0,
      tp2AtrMult: 6.5,
      tp1CloseRatio: 0.4,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 10 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 75,
      leverage: 10,
      accountRiskUsd: 190,
      feeBps: 2,
    },
    {
      id: 'v29_bull_1_3',
      name: 'Yol 1.3: Macro + SMC Core',
      description: 'Macro-aligned SMC bull entries: MACRO 40%, SMC 40%, LIQ 20%, macroCounter>=84, XRP>=82, BE 1.8x',
      enabled: true,
      consensusThreshold: 72,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.012,
      macroCounterTrendMinScore: 84,
      symbolMinScores: { XRPUSDT: 82 },
      pillarWeights: { MACRO_REGIME: 40, NATIVE_SMC: 40, LIQ_CLUSTERS: 20 },
      slAtrMult: 2.4,
      tp1AtrMult: 3.5,
      tp2AtrMult: 7.5,
      tp1CloseRatio: 0.35,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 12 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 74,
      leverage: 10,
      accountRiskUsd: 200,
      feeBps: 2,
    },
    {
      id: 'v29_bull_1_4',
      name: 'Yol 1.4: Dip Buyer Sweep',
      description: 'Pullback sweep buyer (no XRP): LIQ 45%, SMC 35%, MACRO 20%, macroCounter>=84, BE 1.8x',
      enabled: true,
      consensusThreshold: 72,
      minDirectionalVotes: 2,
      allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
      counterImpulseGuardPct: 0.012,
      macroCounterTrendMinScore: 84,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, MACRO_REGIME: 20 },
      slAtrMult: 2.0,
      tp1AtrMult: 3.0,
      tp2AtrMult: 5.5,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 10 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 74,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v29_bull_1_5',
      name: 'Yol 1.5: BTC Leader',
      description: 'Strict BTCUSDT bull follower: MACRO 40%, MOM 30%, SMC 30%, macroCounter>=84, BE 1.8x',
      enabled: true,
      consensusThreshold: 72,
      minDirectionalVotes: 2,
      allowedSymbols: ['BTCUSDT'],
      counterImpulseGuardPct: 0.012,
      macroCounterTrendMinScore: 84,
      pillarWeights: { MACRO_REGIME: 40, MOMENTUM_RVOL: 30, NATIVE_SMC: 30 },
      slAtrMult: 2.2,
      tp1AtrMult: 3.2,
      tp2AtrMult: 7.0,
      tp1CloseRatio: 0.35,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 12 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 210,
      feeBps: 2,
    },
    {
      id: 'v29_bull_1_6',
      name: 'Yol 1.6: SOL Beta Rider',
      description: 'High-beta SOLUSDT bull runner: LIQ 40%, MOM 35%, SMC 25%, macroCounter>=84, BE 1.8x',
      enabled: true,
      consensusThreshold: 72,
      minDirectionalVotes: 2,
      allowedSymbols: ['SOLUSDT'],
      counterImpulseGuardPct: 0.014,
      macroCounterTrendMinScore: 84,
      pillarWeights: { LIQ_CLUSTERS: 40, MOMENTUM_RVOL: 35, NATIVE_SMC: 25 },
      slAtrMult: 2.4,
      tp1AtrMult: 3.5,
      tp2AtrMult: 7.5,
      tp1CloseRatio: 0.35,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 12 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 185,
      feeBps: 2,
    },
    {
      id: 'v29_bull_1_7',
      name: 'Yol 1.7: Majors Duo (BTC+ETH)',
      description: 'BTCUSDT & ETHUSDT bull portfolio: MACRO 40%, SMC 35%, LIQ 25%, macroCounter>=84, BE 1.8x',
      enabled: true,
      consensusThreshold: 72,
      minDirectionalVotes: 2,
      allowedSymbols: ['BTCUSDT', 'ETHUSDT'],
      counterImpulseGuardPct: 0.012,
      macroCounterTrendMinScore: 84,
      pillarWeights: { MACRO_REGIME: 40, NATIVE_SMC: 35, LIQ_CLUSTERS: 25 },
      slAtrMult: 2.2,
      tp1AtrMult: 3.0,
      tp2AtrMult: 6.0,
      tp1CloseRatio: 0.4,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 10 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 74,
      leverage: 10,
      accountRiskUsd: 190,
      feeBps: 2,
    },
    {
      id: 'v29_bull_1_8',
      name: 'Yol 1.8: Sniper 3-Vote',
      description: 'High-conviction >=76 bull sniper (3 votes): MACRO 40%, MOM 35%, SMC 25%, macroCounter>=86, BE 1.8x',
      enabled: true,
      consensusThreshold: 76,
      minDirectionalVotes: 3,
      counterImpulseGuardPct: 0.012,
      macroCounterTrendMinScore: 86,
      symbolMinScores: { XRPUSDT: 84 },
      pillarWeights: { MACRO_REGIME: 40, MOMENTUM_RVOL: 35, NATIVE_SMC: 25 },
      slAtrMult: 2.3,
      tp1AtrMult: 3.5,
      tp2AtrMult: 7.0,
      tp1CloseRatio: 0.35,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 12 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 210,
      feeBps: 2,
    },
    {
      id: 'v29_bull_1_9',
      name: 'Yol 1.9: Sentiment + Flow',
      description: 'Majors Sentiment + L2 + MACRO (no XRP): MACRO 40%, SENTIMENT 30%, L2 30%, macroCounter>=86, BE 1.8x',
      enabled: true,
      consensusThreshold: 74,
      minDirectionalVotes: 2,
      allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
      counterImpulseGuardPct: 0.012,
      macroCounterTrendMinScore: 86,
      pillarWeights: { MACRO_REGIME: 40, SENTIMENT_MACRO: 30, ORDER_FLOW_L2: 30 },
      slAtrMult: 2.2,
      tp1AtrMult: 3.0,
      tp2AtrMult: 5.8,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 10 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 75,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v29_bull_1_10',
      name: 'Yol 1.10: Active 3-Slot Bull',
      description: 'Protected 3-slot bull (no XRP): MACRO 35%, MOM 35%, LIQ 30%, macroCounter>=84, BE 1.8x',
      enabled: true,
      consensusThreshold: 72,
      minDirectionalVotes: 2,
      allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
      counterImpulseGuardPct: 0.012,
      macroCounterTrendMinScore: 84,
      pillarWeights: { MACRO_REGIME: 35, MOMENTUM_RVOL: 35, LIQ_CLUSTERS: 30 },
      slAtrMult: 2.2,
      tp1AtrMult: 3.0,
      tp2AtrMult: 6.0,
      tp1CloseRatio: 0.4,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 10 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 3,
      requireProtectedForSlot2: true,
      slot2MinScore: 74,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
  ],
  YOL_2_BEAR: [
    {
      id: 'v29_bear_2_1',
      name: 'Yol 2.1: Sweep & Reclaim',
      description: 'Bear liquidity sweeps + SMC (LIQ 45%, SMC 35%, CVD 20%), BTC+SOL+ETH (no XRP), BE 1.8x, staleBe 0.45%',
      enabled: true,
      consensusThreshold: 74,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      allowedSymbols: ['BTCUSDT', 'SOLUSDT', 'ETHUSDT'],
      slAtrMult: 2.3,
      tp1AtrMult: 3.0,
      tp2AtrMult: 5.0,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 76,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v29_bear_2_2',
      name: 'Yol 2.2: OrderFlow + Sentiment',
      description: 'Bear OrderFlow + Sentiment (L2 45%, SENT 35%, SMC 20%), BTC+SOL+ETH, >=74, BE 1.8x',
      enabled: true,
      consensusThreshold: 74,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { ORDER_FLOW_L2: 45, SENTIMENT_MACRO: 35, NATIVE_SMC: 20 },
      allowedSymbols: ['BTCUSDT', 'SOLUSDT', 'ETHUSDT'],
      slAtrMult: 2.3,
      tp1AtrMult: 3.0,
      tp2AtrMult: 5.2,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 76,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v29_bear_2_3',
      name: 'Yol 2.3: BTC Only',
      description: 'Strict BTCUSDT bear trader (L2 40%, LIQ 35%, SENT 25%), BE 1.8x, 1-Slot',
      enabled: true,
      consensusThreshold: 72,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { ORDER_FLOW_L2: 40, LIQ_CLUSTERS: 35, SENTIMENT_MACRO: 25 },
      allowedSymbols: ['BTCUSDT'],
      slAtrMult: 2.2,
      tp1AtrMult: 3.0,
      tp2AtrMult: 5.0,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v29_bear_2_4',
      name: 'Yol 2.4: SOL Only',
      description: 'Strict SOLUSDT bear leader (LIQ 40%, SMC 30%, SENT 30%), BE 1.8x, 1-Slot',
      enabled: true,
      consensusThreshold: 72,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { LIQ_CLUSTERS: 40, NATIVE_SMC: 30, SENTIMENT_MACRO: 30 },
      allowedSymbols: ['SOLUSDT'],
      slAtrMult: 2.3,
      tp1AtrMult: 3.2,
      tp2AtrMult: 5.5,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v29_bear_2_5',
      name: 'Yol 2.5: Rally Fade Wide',
      description: 'Bear rally fader (BTC+SOL+ETH): counterMomentumSell>=82, SL 2.5x, TP2 6.5x, 35% TP1',
      enabled: true,
      consensusThreshold: 76,
      counterMomentumSellMinScore: 82,
      counterImpulseGuardPct: 0.01,
      allowedSymbols: ['BTCUSDT', 'SOLUSDT', 'ETHUSDT'],
      slAtrMult: 2.5,
      tp1AtrMult: 3.5,
      tp2AtrMult: 6.5,
      tp1CloseRatio: 0.35,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 78,
      leverage: 10,
      accountRiskUsd: 150,
      feeBps: 2,
    },
    {
      id: 'v29_bear_2_6',
      name: 'Yol 2.6: Macro Sniper',
      description: 'High-conviction >=78 bear sniper (MACRO 45%, SMC 35%, L2 20%), BTC+SOL+ETH, 3-Vote, 1-Slot',
      enabled: true,
      consensusThreshold: 78,
      minDirectionalVotes: 3,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { MACRO_REGIME: 45, NATIVE_SMC: 35, ORDER_FLOW_L2: 20 },
      allowedSymbols: ['BTCUSDT', 'SOLUSDT', 'ETHUSDT'],
      slAtrMult: 2.4,
      tp1AtrMult: 3.5,
      tp2AtrMult: 6.0,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 150,
      feeBps: 2,
    },
    {
      id: 'v29_bear_2_7',
      name: 'Yol 2.7: Alts Strict (XRP>=82)',
      description: 'Isolated SOL+XRP bear probe: LIQ 45/SMC 35/CVD 20, XRPUSDT >= 82 strict gate, $125 risk',
      enabled: true,
      consensusThreshold: 75,
      minDirectionalVotes: 2,
      symbolMinScores: { XRPUSDT: 82 },
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      counterImpulseGuardPct: 0.01,
      allowedSymbols: ['SOLUSDT', 'XRPUSDT'],
      slAtrMult: 2.3,
      tp1AtrMult: 3.0,
      tp2AtrMult: 5.0,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 78,
      leverage: 10,
      accountRiskUsd: 125,
      feeBps: 2,
    },
    {
      id: 'v29_bear_2_8',
      name: 'Yol 2.8: SMC Pure',
      description: 'Structure-led bear play (SMC 55%, L2 25%, SENT 20%), BTC+SOL+ETH, >=76, BE 1.8x',
      enabled: true,
      consensusThreshold: 76,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { NATIVE_SMC: 55, ORDER_FLOW_L2: 25, SENTIMENT_MACRO: 20 },
      allowedSymbols: ['BTCUSDT', 'SOLUSDT', 'ETHUSDT'],
      slAtrMult: 2.2,
      tp1AtrMult: 2.8,
      tp2AtrMult: 4.8,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 78,
      leverage: 10,
      accountRiskUsd: 150,
      feeBps: 2,
    },
    {
      id: 'v29_bear_2_9',
      name: 'Yol 2.9: ETH Stress Probe',
      description: 'Isolated ETHUSDT bear probe (LIQ 50%, SMC 50%), >=78, 3-Vote, $125 risk',
      enabled: true,
      consensusThreshold: 78,
      minDirectionalVotes: 3,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { LIQ_CLUSTERS: 50, NATIVE_SMC: 50 },
      allowedSymbols: ['ETHUSDT'],
      slAtrMult: 2.6,
      tp1AtrMult: 3.5,
      tp2AtrMult: 6.0,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 125,
      feeBps: 2,
    },
    {
      id: 'v29_bear_2_10',
      name: 'Yol 2.10: Majors Duo (BTC+SOL)',
      description: 'Pure BTC+SOL bear specialist (LIQ 45%, CVD 30%, SMC 25%), >=74, 4h decay, BE 1.8x',
      enabled: true,
      consensusThreshold: 74,
      minDirectionalVotes: 2,
      timeDecayMs: 4 * 3600_000,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { LIQ_CLUSTERS: 45, CVD_ABSORPTION: 30, NATIVE_SMC: 25 },
      allowedSymbols: ['BTCUSDT', 'SOLUSDT'],
      slAtrMult: 2.2,
      tp1AtrMult: 2.8,
      tp2AtrMult: 4.5,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 76,
      leverage: 10,
      accountRiskUsd: 150,
      feeBps: 2,
    },
  ],
  YOL_3_CHOP: [
    {
      id: 'v28_sweep_reclaim',
      name: 'Yol 3.1: Sweep & Reclaim',
      description: 'Focuses on liquidity sweep rejections + SMC (LIQ 45%, SMC 35%, CVD 20%), Protected 2-Slot',
      enabled: true,
      consensusThreshold: 70,
      counterImpulseGuardPct: 0.012,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      staleRecoveryEnabled: true,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 72,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v28_fast_be_xrp',
      name: 'Yol 3.2: Sweep BE + XRP Strict',
      description: 'LIQ 45 / SMC 35 / CVD 20 with fee-safe BE (1.8x ATR, min 0.45%) and XRPUSDT >= 78',
      enabled: true,
      consensusThreshold: 74,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.012,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      beTriggerAtrMult: 1.8,
      beMinPct: 0.0045,
      symbolMinScores: { XRPUSDT: 78 },
      staleRecoveryEnabled: true,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 76,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v28_chop_scalp',
      name: 'Yol 3.3: Chop Scalp (2.4x/3.8x)',
      description: 'Range specialist: LIQ 50 / CVD 30 / SMC 20, >=74, TP1 2.4x, TP2 3.8x, BE 1.6x/0.40%, 4h decay',
      enabled: true,
      consensusThreshold: 74,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.012,
      pillarWeights: { LIQ_CLUSTERS: 50, CVD_ABSORPTION: 30, NATIVE_SMC: 20 },
      slAtrMult: 1.8,
      tp1AtrMult: 2.4,
      tp2AtrMult: 3.8,
      beTriggerAtrMult: 1.6,
      beMinPct: 0.004,
      staleRecoveryEnabled: true,
      timeDecayMs: 4 * 3600_000,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 76,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v28_trend_rider',
      name: 'Yol 3.4: SMC Runner (6.5x)',
      description: 'Breakout runner: SMC 45 / LIQ 35 / CVD 20, >=74, SL 2.3x, TP1 3.5x (35%), TP2 6.5x, 12h decay',
      enabled: true,
      consensusThreshold: 74,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.012,
      pillarWeights: { NATIVE_SMC: 45, LIQ_CLUSTERS: 35, CVD_ABSORPTION: 20 },
      slAtrMult: 2.3,
      tp1AtrMult: 3.5,
      tp2AtrMult: 6.5,
      tp1CloseRatio: 0.35,
      staleRecoveryEnabled: true,
      timeDecayMs: 12 * 3600_000,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 76,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v28_sniper_78',
      name: 'Yol 3.5: Sniper (>=78, 3-Vote)',
      description: 'High-conviction 1-slot sniper: score >= 78, >= 3 votes, LIQ 45 / SMC 35 / CVD 20',
      enabled: true,
      consensusThreshold: 78,
      minDirectionalVotes: 3,
      counterImpulseGuardPct: 0.012,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      staleRecoveryEnabled: true,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 210,
      feeBps: 2,
    },
    {
      id: 'v28_majors_only',
      name: 'Yol 3.6: Majors Only (BTC+ETH)',
      description: 'BTCUSDT & ETHUSDT only, >=74, 2-vote, LIQ 40 / SMC 40 / CVD 20',
      enabled: true,
      consensusThreshold: 74,
      minDirectionalVotes: 2,
      allowedSymbols: ['BTCUSDT', 'ETHUSDT'],
      counterImpulseGuardPct: 0.012,
      pillarWeights: { LIQ_CLUSTERS: 40, NATIVE_SMC: 40, CVD_ABSORPTION: 20 },
      staleRecoveryEnabled: true,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 76,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v28_alts_strict',
      name: 'Yol 3.7: Alts Strict (SOL+XRP)',
      description: 'SOLUSDT & XRPUSDT strict: >=76, 2-vote, LIQ 45 / SMC 35 / CVD 20',
      enabled: true,
      consensusThreshold: 76,
      minDirectionalVotes: 2,
      allowedSymbols: ['SOLUSDT', 'XRPUSDT'],
      counterImpulseGuardPct: 0.012,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      staleRecoveryEnabled: true,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 78,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v28_micro_pure',
      name: 'Yol 3.8: Balanced Triad (>=76)',
      description: 'Balanced triad: LIQ 35 / SMC 35 / CVD 30, >=76, >= 2 votes, BE 1.8x, staleBe 0.45%',
      enabled: true,
      consensusThreshold: 76,
      minDirectionalVotes: 2,
      pillarWeights: { LIQ_CLUSTERS: 35, NATIVE_SMC: 35, CVD_ABSORPTION: 30 },
      counterImpulseGuardPct: 0.012,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 78,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
    {
      id: 'v28_tight_defense',
      name: 'Yol 3.9: Tight Defense',
      description: 'Preservation: SMC 40 / LIQ 40 / CVD 20, >=76, SL 1.8x, TP1 2.8x, BE 1.6x/0.40%, $125 risk',
      enabled: true,
      consensusThreshold: 76,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.009,
      pillarWeights: { NATIVE_SMC: 40, LIQ_CLUSTERS: 40, CVD_ABSORPTION: 20 },
      slAtrMult: 1.8,
      tp1AtrMult: 2.8,
      tp2AtrMult: 4.5,
      beTriggerAtrMult: 1.6,
      beMinPct: 0.004,
      staleRecoveryEnabled: true,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 78,
      leverage: 10,
      accountRiskUsd: 125,
      feeBps: 2,
    },
    {
      id: 'v28_multi_slot_3',
      name: 'Yol 3.10: Active 3-Slot',
      description: 'Protected 3-Slot: LIQ 45 / SMC 35 / CVD 20, >=74, Slot 2/3 >=76 once protected',
      enabled: true,
      consensusThreshold: 74,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.012,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      staleRecoveryEnabled: true,
      maxConcurrentPositions: 3,
      requireProtectedForSlot2: true,
      slot2MinScore: 76,
      leverage: 10,
      accountRiskUsd: 175,
      feeBps: 2,
    },
  ],
  YOL_4_PANIC: [
    {
      id: 'v29_panic_4_1',
      name: 'Yol 4.1: Panic Shield',
      description: 'High-vol defense: wide SL 2.8x, TP1 3.6x, BE 1.8x, staleBe 0.45%, LIQ 45/SMC 35/CVD 20, $110 risk',
      enabled: true,
      consensusThreshold: 76,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      slAtrMult: 2.8,
      tp1AtrMult: 3.6,
      tp2AtrMult: 5.8,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 110,
      feeBps: 2,
    },
    {
      id: 'v29_panic_4_2',
      name: 'Yol 4.2: Macro Fortress',
      description: 'Macro-gated panic sniper: >=78, 3-Vote, SL 3.0x, TP1 4.0x, BE 1.8x, staleBe 0.45%, $100 risk',
      enabled: true,
      consensusThreshold: 78,
      minDirectionalVotes: 3,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { MACRO_REGIME: 45, NATIVE_SMC: 35, ORDER_FLOW_L2: 20 },
      slAtrMult: 3.0,
      tp1AtrMult: 4.0,
      tp2AtrMult: 6.5,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 100,
      feeBps: 2,
    },
    {
      id: 'v29_panic_4_3',
      name: 'Yol 4.3: BTC Safe Haven',
      description: 'BTCUSDT only in high-vol panic: SL 2.6x, TP1 3.5x, BE 1.8x, staleBe 0.45%, $125 risk',
      enabled: true,
      consensusThreshold: 76,
      minDirectionalVotes: 2,
      allowedSymbols: ['BTCUSDT'],
      counterImpulseGuardPct: 0.01,
      pillarWeights: { LIQ_CLUSTERS: 40, NATIVE_SMC: 35, CVD_ABSORPTION: 25 },
      slAtrMult: 2.6,
      tp1AtrMult: 3.5,
      tp2AtrMult: 5.5,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 125,
      feeBps: 2,
    },
    {
      id: 'v29_panic_4_4',
      name: 'Yol 4.4: Cascade Reversal',
      description: 'Liquidation cascade fade: LIQ 50/CVD 30/SMC 20, >=80, SL 2.8x, TP1 3.8x, BE 1.8x, $100 risk',
      enabled: true,
      consensusThreshold: 80,
      minDirectionalVotes: 3,
      counterImpulseGuardPct: 0.009,
      pillarWeights: { LIQ_CLUSTERS: 50, CVD_ABSORPTION: 30, NATIVE_SMC: 20 },
      slAtrMult: 2.8,
      tp1AtrMult: 3.8,
      tp2AtrMult: 6.0,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 100,
      feeBps: 2,
    },
    {
      id: 'v29_panic_4_5',
      name: 'Yol 4.5: Panic Bounce (1.5:1)',
      description: 'Fixed R:R panic bounce: SL 2.2x, TP1 3.3x, TP2 5.0x, BE 1.8x, 4h decay, LIQ 45/SMC 35/CVD 20',
      enabled: true,
      consensusThreshold: 76,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      slAtrMult: 2.2,
      tp1AtrMult: 3.3,
      tp2AtrMult: 5.0,
      beTriggerAtrMult: 1.8,
      timeDecayMs: 4 * 3600_000,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 115,
      feeBps: 2,
    },
    {
      id: 'v29_panic_4_6',
      name: 'Yol 4.6: Majors Defensive',
      description: 'BTC+ETH panic defensive 2-slot: LIQ 40/SMC 40/CVD 20, SL 2.7x, TP1 3.8x, BE 1.8x, $110 risk',
      enabled: true,
      consensusThreshold: 77,
      minDirectionalVotes: 2,
      allowedSymbols: ['BTCUSDT', 'ETHUSDT'],
      counterImpulseGuardPct: 0.01,
      pillarWeights: { LIQ_CLUSTERS: 40, NATIVE_SMC: 40, CVD_ABSORPTION: 20 },
      slAtrMult: 2.7,
      tp1AtrMult: 3.8,
      tp2AtrMult: 5.8,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 2,
      requireProtectedForSlot2: true,
      slot2MinScore: 80,
      leverage: 10,
      accountRiskUsd: 110,
      feeBps: 2,
    },
    {
      id: 'v29_panic_4_7',
      name: 'Yol 4.7: OrderFlow Guard',
      description: 'L2 OrderFlow + Sentiment panic guard (L2 45/SENT 35/MACRO 20), SL 2.7x, TP1 3.8x, BE 1.8x',
      enabled: true,
      consensusThreshold: 78,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { ORDER_FLOW_L2: 45, SENTIMENT_MACRO: 35, MACRO_REGIME: 20 },
      slAtrMult: 2.7,
      tp1AtrMult: 3.8,
      tp2AtrMult: 5.6,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 115,
      feeBps: 2,
    },
    {
      id: 'v29_panic_4_8',
      name: 'Yol 4.8: Funding Extreme',
      description: 'Extreme funding + CVD panic contrarian: FUNDING 40/CVD 40/LIQ 20, SL 2.8x, TP1 3.8x, BE 1.8x',
      enabled: true,
      consensusThreshold: 78,
      minDirectionalVotes: 2,
      counterImpulseGuardPct: 0.01,
      pillarWeights: { FUNDING_ARBITRAGE: 40, CVD_ABSORPTION: 40, LIQ_CLUSTERS: 20 },
      slAtrMult: 2.8,
      tp1AtrMult: 3.8,
      tp2AtrMult: 5.8,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 100,
      feeBps: 2,
    },
    {
      id: 'v29_panic_4_9',
      name: 'Yol 4.9: Ultra Sniper 82',
      description: 'Ultra-high conviction >=82, 3-Vote, LIQ 45/SMC 35/CVD 20, SL 3.0x, TP1 4.2x, BE 1.9x, $125 risk',
      enabled: true,
      consensusThreshold: 82,
      minDirectionalVotes: 3,
      counterImpulseGuardPct: 0.009,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      slAtrMult: 3.0,
      tp1AtrMult: 4.2,
      tp2AtrMult: 7.0,
      tp1CloseRatio: 0.4,
      beTriggerAtrMult: 1.9,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 125,
      feeBps: 2,
    },
    {
      id: 'v29_panic_4_10',
      name: 'Yol 4.10: SOL High-Vol Probe',
      description: 'SOLUSDT high-vol probe: >=78, LIQ 45/SMC 35/CVD 20, SL 2.8x, TP1 4.0x, BE 1.8x, $100 risk',
      enabled: true,
      consensusThreshold: 78,
      minDirectionalVotes: 2,
      allowedSymbols: ['SOLUSDT'],
      counterImpulseGuardPct: 0.01,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      slAtrMult: 2.8,
      tp1AtrMult: 4.0,
      tp2AtrMult: 6.2,
      beTriggerAtrMult: 1.8,
      staleRecoveryEnabled: true,
      staleRecoveryBePct: 0.0045,
      maxConcurrentPositions: 1,
      requireProtectedForSlot2: false,
      leverage: 10,
      accountRiskUsd: 100,
      feeBps: 2,
    },
  ],
};

export function getShadowPresetsForRegime(regimeId: YolRegimeId): ShadowVariantConfig[] {
  return REGIME_SHADOW_VARIANTS[regimeId] ?? REGIME_SHADOW_VARIANTS.YOL_3_CHOP;
}

export const DEFAULT_SHADOW_VARIANTS: ShadowVariantConfig[] = REGIME_SHADOW_VARIANTS.YOL_3_CHOP;

export interface ShadowVariantSnapshot {
  variantId: string;
  config: ShadowVariantConfig;
  enabled: boolean;
  startedAt: number;
  resetAt: number;
  consecutiveLosses: number;
  cooldownUntil: number;
  lastCloseAt: number;
  lastSlCloseAtBySym: Record<string, number>;
  rejectionCounts?: Record<string, number>;
}

type RegimeAwareShadowTradesRepo = ShadowTradesRepo & {
  insertTrade(trade: ShadowTradeRecord, regimeId?: string): void;
  listOpenTrades(regimeId?: string, variantId?: string): ShadowTradeRecord[];
  listClosedTrades(variantId?: string, limit?: number, regimeId?: string): ShadowTradeRecord[];
  listRecentTrades(variantId?: string, limit?: number, regimeId?: string): ShadowTradeRecord[];
};

interface DrainingShadowPosition {
  regimeId: YolRegimeId;
  variantId: string;
  trade: ShadowTradeRecord;
  state: VariantRuntimeState;
}

interface PendingShadowChase {
  symbol: string;
  side: TradeSide;
  score: number;
  limitPrice: number;
  anchorPrice: number;
  atr: number;
  startedAt: number;
  placedAt: number;
  lastAmendAt: number;
  amendCount: number;
  queueAhead: number;
  slotMarginMultiplier: number;
  ctx: ShadowTickContext;
}

interface VariantRuntimeState {
  config: ShadowVariantConfig;
  startedAt: number;
  resetAt: number;
  consecutiveLosses: number;
  cooldownUntil: number;
  lastCloseAt: number;
  lastSlCloseAtBySym: Map<string, number>;
  openPositions: Map<string, ShadowTradeRecord>;
  pendingChases: Map<string, PendingShadowChase>;
  lastMarkPriceBySym: Map<string, number>;
  lastPeakFlushByTradeId: Map<string, number>;
  dirtyOpenTradeIds: Set<string>;
  oppositeSignalStreak: Map<string, { firstSeenAt: number; ticks: number }>;
  rejectionCounts: Map<string, number>;
  lastFundingEpochByTradeId: Map<string, number>;
}

const CIRCUIT_BREAKER_LOSSES = 2;
const CIRCUIT_BREAKER_COOLDOWN_MS = 60 * 60_000;
const REENTRY_LOCKOUT_MS = 180_000;
const SL_LOCKOUT_MS = 300_000;
const PEAK_FLUSH_INTERVAL_MS = 5_000;
const EIGHT_HOURS_MS = 8 * 3600_000;
const TAKER_EXIT_REASONS = new Set([
  'STOP_LOSS',
  'EVENT_BLACKOUT_UNWIND',
  'OPPOSITE_CONFLUENCE_REVERSAL',
  'TIME_DECAY_EXIT',
  'STALE_RECOVERY_EXIT',
  'TRAILING_GIVEBACK_HALF',
]);

/**
 * Evaluates entry eligibility for a shadow variant from the shared ConfluenceSnapshot
 * without creating extra ConfluenceEngine or AlphaRegistry instances.
 */
export function evaluateShadowSignalOverrides(
  ctx: ShadowTickContext,
  variant: ShadowVariantConfig
): { eligible: boolean; side: TradeSide | null; score: number; blockReason: string | null } {
  const snap = ctx.confluenceSnapshot;
  if (!snap) return { eligible: false, side: null, score: 0, blockReason: null };

  let side: TradeSide | null = null;
  if (snap.recommendedAction === 'BUY' || snap.recommendedAction === 'STRONG_BUY') {
    side = 'BUY';
  } else if (snap.recommendedAction === 'SELL' || snap.recommendedAction === 'STRONG_SELL') {
    side = 'SELL';
  }
  if (!side) return { eligible: false, side: null, score: snap.compositeScore ?? 0, blockReason: null };

  let score = snap.compositeScore ?? 0;
  if (variant.pillarWeights && snap.pillars.length > 0) {
    let wSum = 0;
    let totalW = 0;
    for (const p of snap.pillars) {
      const w = variant.pillarWeights[p.id] ?? 0;
      if (w > 0) {
        wSum += p.score * w;
        totalW += w;
      }
    }
    if (totalW > 0) {
      score = Number((wSum / totalW).toFixed(1));
    }
  }

  let blockReason: string | null = snap.blockReason ?? null;
  const openPrice = ctx.candle15m?.open ?? 0;
  const impulsePct = openPrice > 0 ? (ctx.markPrice - openPrice) / openPrice : 0;
  const isCounterImpulse =
    (side === 'SELL' && impulsePct >= variant.counterImpulseGuardPct) ||
    (side === 'BUY' && impulsePct <= -variant.counterImpulseGuardPct);

  if (blockReason === 'COUNTER_IMPULSE_GUARD' && !isCounterImpulse) {
    blockReason = null;
  } else if (!blockReason && isCounterImpulse) {
    blockReason = 'COUNTER_IMPULSE_GUARD';
  }

  if (!blockReason && variant.allowedSymbols && variant.allowedSymbols.length > 0) {
    if (!variant.allowedSymbols.includes(ctx.symbol.toUpperCase())) {
      blockReason = 'SYMBOL_NOT_ALLOWED';
    }
  }

  if (!blockReason && variant.minDirectionalVotes && variant.minDirectionalVotes > 1) {
    const targetBias = side === 'BUY' ? 'BULLISH' : 'BEARISH';
    const matchingVotes = snap.pillars.filter((p) => p.bias === targetBias && p.score >= 60).length;
    if (matchingVotes < variant.minDirectionalVotes) {
      blockReason = 'MIN_DIRECTIONAL_VOTES';
    }
  }

  let minThreshold = variant.symbolMinScores?.[ctx.symbol.toUpperCase()] ?? variant.consensusThreshold;
  let antiImpulseBlocked = false;
  if (variant.counterMomentumSellMinScore && side === 'SELL') {
    const momPillar = snap.pillars.find((p) => p.id === 'MOMENTUM_RVOL');
    const cvdPillar = snap.pillars.find((p) => p.id === 'CVD_ABSORPTION');
    if (momPillar?.bias === 'BULLISH' && cvdPillar?.bias !== 'BEARISH') {
      minThreshold = Math.max(minThreshold, variant.counterMomentumSellMinScore);
      if (score < minThreshold) antiImpulseBlocked = true;
    }
  }
  if (!blockReason && antiImpulseBlocked) {
    blockReason = 'ANTI_IMPULSE_SELL_BLOCKED';
  }
  let macroCounterBlocked = false;
  if (variant.macroCounterTrendMinScore) {
    const macroPillar = snap.pillars.find((p) => p.id === 'MACRO_REGIME');
    const isMacroOpposite =
      macroPillar &&
      macroPillar.score >= 70 &&
      ((side === 'BUY' && macroPillar.bias === 'BEARISH') ||
        (side === 'SELL' && macroPillar.bias === 'BULLISH'));
    if (isMacroOpposite) {
      minThreshold = Math.max(minThreshold, variant.macroCounterTrendMinScore);
      if (score < minThreshold) macroCounterBlocked = true;
    }
  }
  if (!blockReason && macroCounterBlocked) {
    blockReason = 'MACRO_COUNTER_TREND_BLOCKED';
  }
  const eligible = !blockReason && snap.consensusMet && score >= minThreshold;
  return { eligible, side, score, blockReason };
}

const CHASE_DEBOUNCE_MS = 250;
const CHASE_MAX_AMENDMENTS = 15;
const CHASE_TIMEOUT_MS = 25_000;
const CHASE_MAX_DEVIATION_PCT = 0.002;

function extractBbo(
  depth: ShadowTickContext['depth'],
  tickMicro?: ShadowTickContext['tickMicro']
): { bestBid: number; bestAsk: number } | null {
  if (
    tickMicro?.bestBid &&
    tickMicro.bestBid > 0 &&
    tickMicro?.bestAsk &&
    tickMicro.bestAsk > 0
  ) {
    return { bestBid: tickMicro.bestBid, bestAsk: tickMicro.bestAsk };
  }
  if (!depth || !depth.bids?.length || !depth.asks?.length) return null;
  const b0 = depth.bids[0]!;
  const a0 = depth.asks[0]!;
  const bestBid = Array.isArray(b0) ? b0[0] : b0.price;
  const bestAsk = Array.isArray(a0) ? a0[0] : a0.price;
  if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk) || bestBid <= 0 || bestAsk <= 0) return null;
  return { bestBid, bestAsk };
}

function computePassiveLimitPrice(
  side: TradeSide,
  bbo: { bestBid: number; bestAsk: number },
  tickSize: number,
  spreadJoinTicks?: number
): number {
  let offset = tickSize;
  if (spreadJoinTicks !== undefined && spreadJoinTicks > 0 && tickSize > 0) {
    const spreadTicks = Math.round((bbo.bestAsk - bbo.bestBid) / tickSize);
    offset = spreadTicks >= spreadJoinTicks ? 0 : tickSize;
  }
  const raw =
    side === 'BUY'
      ? Math.max(tickSize, Math.min(bbo.bestBid - offset, bbo.bestAsk - offset))
      : Math.max(bbo.bestAsk + offset, bbo.bestBid + offset);
  return snapPriceToTick(raw, tickSize);
}

function getQueueSizeAtBboPrice(
  levels: Array<{ price: number; qty: number } | [number, number]> | undefined,
  targetPrice: number,
  tickSize: number,
  side: TradeSide,
  bbo: { bestBid: number; bestAsk: number }
): number {
  if (!levels || levels.length === 0) return 0;
  if (side === 'BUY' && targetPrice > bbo.bestBid + tickSize * 0.5) return 0;
  if (side === 'SELL' && targetPrice < bbo.bestAsk - tickSize * 0.5) return 0;
  for (const lvl of levels) {
    const p = Array.isArray(lvl) ? lvl[0] : lvl.price;
    const q = Array.isArray(lvl) ? lvl[1] : lvl.qty;
    if (Math.abs(p - targetPrice) <= tickSize * 0.5) return q;
  }
  const first = levels[0]!;
  return Array.isArray(first) ? first[1] : first.qty;
}

function isBboValidForMark(
  bbo: { bestBid: number; bestAsk: number } | null,
  markPrice: number
): bbo is { bestBid: number; bestAsk: number } {
  if (!bbo || markPrice <= 0) return false;
  return (
    bbo.bestBid > 0 &&
    bbo.bestAsk > 0 &&
    bbo.bestAsk >= bbo.bestBid &&
    Math.abs(bbo.bestBid - markPrice) / markPrice <= 0.0015 &&
    Math.abs(bbo.bestAsk - markPrice) / markPrice <= 0.0015
  );
}

/**
 * Isolated multi-variant paper execution runner fed by live WebSocket ticks.
 */
export class ShadowArenaService {
  private readonly variants = new Map<string, VariantRuntimeState>();
  private readonly drainingPositions = new Map<string, DrainingShadowPosition>();
  private readonly enabled: boolean;
  private readonly lastGateBlockLogAt = new Map<string, number>();
  private readonly initialPresets: ShadowVariantConfig[];
  private readonly usePerRegimePresets: boolean;
  private activeRegimeId: YolRegimeId = 'YOL_3_CHOP';
  private chasingConfig: ShadowChasingConfig = {};

  constructor(
    private readonly repo: ShadowTradesRepo,
    presets: ShadowVariantConfig[] = DEFAULT_SHADOW_VARIANTS,
    enabled: boolean = process.env.SHADOW_ARENA_ENABLED !== 'false',
    private readonly gateBlocksRepo?: GateBlocksRepo,
    private getPropFirmAccountSizeUsd?: () => number,
    private canPropFirmTrade?: () => boolean,
    chasingConfig?: ShadowChasingConfig
  ) {
    this.enabled = enabled;
    this.chasingConfig = chasingConfig ?? {};
    this.usePerRegimePresets = presets === DEFAULT_SHADOW_VARIANTS;
    this.initialPresets = presets.slice(0, 12).map((p) => ({ ...p }));
    this.initializeVariants(this.initialPresets);
  }

  public setChasingConfig(config: ShadowChasingConfig): void {
    this.chasingConfig = { ...config };
  }

  public getActiveRegimeId(): YolRegimeId {
    return this.activeRegimeId;
  }

  public getDrainingCount(regimeId?: YolRegimeId): number {
    if (!regimeId) return this.drainingPositions.size;
    let count = 0;
    for (const d of this.drainingPositions.values()) {
      if (d.regimeId === regimeId) count += 1;
    }
    return count;
  }

  public exportVariantSnapshots(): ShadowVariantSnapshot[] {
    return Array.from(this.variants.values()).map((state) => ({
      variantId: state.config.id,
      config: {
        ...state.config,
        ...(state.config.symbolMinScores ? { symbolMinScores: { ...state.config.symbolMinScores } } : {}),
        ...(state.config.pillarWeights ? { pillarWeights: { ...state.config.pillarWeights } } : {}),
      },
      enabled: state.config.enabled,
      startedAt: state.startedAt,
      resetAt: state.resetAt,
      consecutiveLosses: state.consecutiveLosses,
      cooldownUntil: state.cooldownUntil,
      lastCloseAt: state.lastCloseAt,
      lastSlCloseAtBySym: Object.fromEntries(state.lastSlCloseAtBySym),
      rejectionCounts: Object.fromEntries(state.rejectionCounts),
    }));
  }

  public loadRegimeState(regimeId: YolRegimeId, snapshots?: ShadowVariantSnapshot[]): void {
    const outgoingRegimeId = this.activeRegimeId;
    if (outgoingRegimeId !== regimeId) {
      for (const state of this.variants.values()) {
        state.pendingChases.clear();
        for (const trade of state.openPositions.values()) {
          // Do not drain trades that already belong to the target regimeId (e.g. boot hydrate -> loadRegimeState)
          if (trade.regime_id === regimeId) continue;
          const drainState: VariantRuntimeState = {
            config: { ...state.config },
            startedAt: state.startedAt,
            resetAt: state.resetAt,
            consecutiveLosses: 0,
            cooldownUntil: 0,
            lastCloseAt: 0,
            lastSlCloseAtBySym: new Map(),
            openPositions: new Map([[trade.symbol, trade]]),
            pendingChases: new Map(),
            lastMarkPriceBySym: new Map(state.lastMarkPriceBySym),
            lastPeakFlushByTradeId: new Map(
              state.lastPeakFlushByTradeId.has(trade.id)
                ? [[trade.id, state.lastPeakFlushByTradeId.get(trade.id)!]]
                : []
            ),
            dirtyOpenTradeIds: new Set(state.dirtyOpenTradeIds.has(trade.id) ? [trade.id] : []),
            oppositeSignalStreak: new Map(
              state.oppositeSignalStreak.has(trade.id)
                ? [[trade.id, { ...state.oppositeSignalStreak.get(trade.id)! }]]
                : []
            ),
            rejectionCounts: new Map(),
            lastFundingEpochByTradeId: new Map(
              state.lastFundingEpochByTradeId.has(trade.id)
                ? [[trade.id, state.lastFundingEpochByTradeId.get(trade.id)!]]
                : []
            ),
          };
          this.drainingPositions.set(trade.id, {
            regimeId: outgoingRegimeId,
            variantId: state.config.id,
            trade,
            state: drainState,
          });
        }
        state.openPositions.clear();
      }
    }

    this.activeRegimeId = regimeId;
    const targetPresets = this.usePerRegimePresets
      ? getShadowPresetsForRegime(regimeId)
      : this.initialPresets;
    const nowMs = Date.now();

    if (this.usePerRegimePresets) {
      for (const preset of targetPresets) {
        this.repo.upsertVariant({
          id: preset.id,
          name: preset.name,
          config_json: JSON.stringify(preset),
          enabled: preset.enabled ? 1 : 0,
          started_at: nowMs,
          reset_at: nowMs,
        });
      }
      this.variants.clear();
      for (const preset of targetPresets) {
        this.variants.set(preset.id, {
          config: {
            ...preset,
            ...(preset.symbolMinScores ? { symbolMinScores: { ...preset.symbolMinScores } } : {}),
            ...(preset.pillarWeights ? { pillarWeights: { ...preset.pillarWeights } } : {}),
          },
          startedAt: nowMs,
          resetAt: nowMs,
          consecutiveLosses: 0,
          cooldownUntil: 0,
          lastCloseAt: 0,
          lastSlCloseAtBySym: new Map(),
          openPositions: new Map(),
          pendingChases: new Map(),
          lastMarkPriceBySym: new Map(),
          lastPeakFlushByTradeId: new Map(),
          dirtyOpenTradeIds: new Set(),
          oppositeSignalStreak: new Map(),
          rejectionCounts: new Map(),
          lastFundingEpochByTradeId: new Map(),
        });
      }
    }

    const snapshotById = new Map((snapshots ?? []).map((s) => [s.variantId, s]));
    const dbVariantsById = new Map(this.repo.listVariants().map((r) => [r.id, r]));
    const openTradesForRegime = this.repo
      .listOpenTrades()
      .filter((t) => (t.regime_id ?? regimeId) === regimeId);

    for (const [variantId, state] of this.variants.entries()) {
      state.openPositions.clear();
      for (const t of openTradesForRegime) {
        if (t.variant_id === variantId && !this.drainingPositions.has(t.id)) {
          state.openPositions.set(t.symbol.toUpperCase(), t);
        }
      }
      state.pendingChases.clear();
      state.dirtyOpenTradeIds.clear();
      state.lastPeakFlushByTradeId.clear();
      state.oppositeSignalStreak.clear();
      state.rejectionCounts.clear();
      state.lastFundingEpochByTradeId.clear();

      const snap = snapshotById.get(variantId);
      const dbRow = dbVariantsById.get(variantId);
      const preset = targetPresets.find((p) => p.id === variantId);
      if (snap) {
        const syncedConfig: ShadowVariantConfig = {
          ...snap.config,
          ...(preset ? { name: preset.name, description: preset.description } : {}),
          enabled: snap.enabled,
          ...(snap.config.symbolMinScores ? { symbolMinScores: { ...snap.config.symbolMinScores } } : {}),
          ...(snap.config.pillarWeights ? { pillarWeights: { ...snap.config.pillarWeights } } : {}),
          ...(regimeId === 'YOL_3_CHOP' &&
          variantId === 'v28_fast_be_xrp' &&
          snap.config.beTriggerAtrMult === 1.25
            ? { beTriggerAtrMult: 1.5 }
            : {}),
        };
        if (preset?.macroCounterTrendMinScore === undefined) {
          delete syncedConfig.macroCounterTrendMinScore;
        }
        if (preset?.counterMomentumSellMinScore === undefined) {
          delete syncedConfig.counterMomentumSellMinScore;
        }
        state.config = syncedConfig;
        state.startedAt = snap.startedAt;
        state.resetAt = snap.resetAt;
        state.consecutiveLosses = Math.max(snap.consecutiveLosses, dbRow?.consecutive_losses ?? 0);
        state.cooldownUntil = Math.max(snap.cooldownUntil, dbRow?.cooldown_until ?? 0);
        state.lastCloseAt = Math.max(snap.lastCloseAt, dbRow?.last_close_at ?? 0);
        state.lastSlCloseAtBySym = new Map(
          Object.entries(snap.lastSlCloseAtBySym ?? {}).map(([k, v]) => [k, Number(v) || 0])
        );
        state.rejectionCounts = new Map(
          Object.entries(snap.rejectionCounts ?? {}).map(([k, v]) => [k, Number(v) || 0])
        );
      } else {
        const fallbackPreset = preset ?? state.config;
        state.config = {
          ...fallbackPreset,
          ...(fallbackPreset.symbolMinScores ? { symbolMinScores: { ...fallbackPreset.symbolMinScores } } : {}),
          ...(fallbackPreset.pillarWeights ? { pillarWeights: { ...fallbackPreset.pillarWeights } } : {}),
        };
        state.startedAt = nowMs;
        state.resetAt = nowMs;
        state.consecutiveLosses = 0;
        state.cooldownUntil = 0;
        state.lastCloseAt = 0;
        state.lastSlCloseAtBySym = new Map();
      }
    }
  }

  public setPropFirmAccountSizeProvider(provider: () => number): void {
    this.getPropFirmAccountSizeUsd = provider;
  }

  public setPropFirmCanTradeProvider(provider: () => boolean): void {
    this.canPropFirmTrade = provider;
  }

  private initializeVariants(presets: ShadowVariantConfig[]): void {
    const now = Date.now();
    for (const preset of presets) {
      this.repo.upsertVariant({
        id: preset.id,
        name: preset.name,
        config_json: JSON.stringify(preset),
        enabled: preset.enabled ? 1 : 0,
        started_at: now,
        reset_at: now,
      });
    }

    const rows = this.repo.listVariants();
    const openTrades = this.repo.listOpenTrades();

    for (const row of rows) {
      const preset = presets.find((p) => p.id === row.id);
      if (!preset) continue;

      let slMap = new Map<string, number>();
      try {
        const parsed = JSON.parse(row.last_sl_close_by_sym_json || '{}') as Record<string, number>;
        slMap = new Map(Object.entries(parsed).map(([k, v]) => [k, Number(v) || 0]));
      } catch {
        slMap = new Map();
      }

      const openPositions = new Map<string, ShadowTradeRecord>();
      for (const t of openTrades) {
        if (t.variant_id === row.id) {
          openPositions.set(t.symbol.toUpperCase(), t);
        }
      }

      this.variants.set(row.id, {
        config: { ...preset, enabled: row.enabled === 1 },
        startedAt: row.started_at,
        resetAt: row.reset_at,
        consecutiveLosses: row.consecutive_losses,
        cooldownUntil: row.cooldown_until,
        lastCloseAt: row.last_close_at,
        lastSlCloseAtBySym: slMap,
        openPositions,
        pendingChases: new Map(),
        lastMarkPriceBySym: new Map(),
        lastPeakFlushByTradeId: new Map(),
        dirtyOpenTradeIds: new Set(),
        oppositeSignalStreak: new Map(),
        rejectionCounts: new Map(),
        lastFundingEpochByTradeId: new Map(),
      });
    }
  }

  public onTick(ctx: ShadowTickContext): void {
    if (!this.enabled) return;
    const sym = ctx.symbol.toUpperCase();
    const markPrice = ctx.markPrice;
    if (!Number.isFinite(markPrice) || markPrice <= 0) return;

    const nowMs = ctx.nowMs ?? Date.now();
    const atr = ctx.atr > 0 ? ctx.atr : markPrice * 0.005;

    for (const draining of Array.from(this.drainingPositions.values())) {
      if (draining.trade.symbol !== sym) continue;
      try {
        draining.state.lastMarkPriceBySym.set(sym, markPrice);
        this.manageOpenPosition(draining.state, draining.trade, markPrice, atr, ctx, nowMs, true);
      } catch {
        // Never allow shadow variant errors to affect production AutoPilot
      }
    }

    for (const state of this.variants.values()) {
      try {
        state.lastMarkPriceBySym.set(sym, markPrice);
        const existing = state.openPositions.get(sym);
        if (existing) {
          state.pendingChases.delete(sym);
          this.manageOpenPosition(state, existing, markPrice, atr, ctx, nowMs);
          continue;
        }
        if (!state.config.enabled) {
          state.pendingChases.delete(sym);
          continue;
        }
        if (this.canPropFirmTrade && !this.canPropFirmTrade()) {
          state.pendingChases.delete(sym);
          const snap = ctx.confluenceSnapshot;
          if (snap && snap.consensusMet) {
            const side =
              snap.recommendedAction === 'BUY' || snap.recommendedAction === 'STRONG_BUY'
                ? 'BUY'
                : snap.recommendedAction === 'SELL' || snap.recommendedAction === 'STRONG_SELL'
                  ? 'SELL'
                  : null;
            if (side) {
              this.recordRejection(state, 'PROP_FIRM_HALTED', sym, side, snap.compositeScore ?? 0, markPrice, nowMs);
            }
          }
          continue;
        }
        const pendingChase = state.pendingChases.get(sym);
        if (pendingChase) {
          this.processPendingChase(state, pendingChase, markPrice, ctx, nowMs);
          continue;
        }
        this.evaluateEntry(state, sym, markPrice, atr, ctx, nowMs);
      } catch {
        // Never allow shadow variant errors to affect production AutoPilot
      }
    }
  }

  private recordRejection(
    state: VariantRuntimeState,
    reason: string,
    sym: string,
    side: TradeSide,
    score: number,
    markPrice: number,
    nowMs: number
  ): void {
    state.rejectionCounts.set(reason, (state.rejectionCounts.get(reason) ?? 0) + 1);
    if (!this.gateBlocksRepo) return;
    const key = `${state.config.id}:${sym}:${reason}`;
    if (nowMs - (this.lastGateBlockLogAt.get(key) ?? 0) < 60_000) return;
    this.lastGateBlockLogAt.set(key, nowMs);
    try {
      const blockers = Array.from(state.openPositions.keys()).join(',') || null;
      this.gateBlocksRepo.insert({
        source: state.config.id,
        symbol: sym,
        side,
        score,
        gate_reason: reason,
        blocking_symbols: blockers,
        price: markPrice,
        timestamp: nowMs,
      });
    } catch {
      // Non-fatal telemetry write
    }
  }

  private evaluateEntry(
    state: VariantRuntimeState,
    sym: string,
    markPrice: number,
    atr: number,
    ctx: ShadowTickContext,
    nowMs: number
  ): void {
    const cfg = state.config;
    const { eligible, side, score, blockReason } = evaluateShadowSignalOverrides(ctx, cfg);
    if (!eligible || !side) {
      if (side) {
        this.recordRejection(state, blockReason ?? 'SUB_THRESHOLD', sym, side, score, markPrice, nowMs);
      }
      return;
    }

    if (state.openPositions.size >= cfg.maxConcurrentPositions) {
      const blockers = Array.from(state.openPositions.keys()).join(',');
      this.recordRejection(state, blockers ? `LOCKED_BY_${blockers}` : 'SLOT_FULL', sym, side, score, markPrice, nowMs);
      return;
    }
    if (nowMs < state.cooldownUntil) {
      this.recordRejection(state, 'COOLDOWN_ACTIVE', sym, side, score, markPrice, nowMs);
      return;
    }

    const symLastSl = state.lastSlCloseAtBySym.get(sym) ?? 0;
    if (nowMs - symLastSl < SL_LOCKOUT_MS) {
      this.recordRejection(state, 'SL_LOCKOUT', sym, side, score, markPrice, nowMs);
      return;
    }

    if (state.openPositions.size === 0) {
      if (nowMs - state.lastCloseAt < REENTRY_LOCKOUT_MS) {
        this.recordRejection(state, 'REENTRY_LOCKOUT', sym, side, score, markPrice, nowMs);
        return;
      }
    } else {
      const symLastClose = state.lastSlCloseAtBySym.get(`${sym}:any`) ?? 0;
      if (nowMs - symLastClose < REENTRY_LOCKOUT_MS) {
        this.recordRejection(state, 'REENTRY_LOCKOUT', sym, side, score, markPrice, nowMs);
        return;
      }
    }

    if (ctx.shouldDeferEntry?.(sym, score, nowMs)) {
      this.recordRejection(state, 'DEFERRED_TO_PEER', sym, side, score, markPrice, nowMs);
      return;
    }

    // Tiered Multi-Slot Concurrency Gate (with optional Protected-Slot-2 guard)
    let slotMarginMultiplier = 1.0;
    const activeCount = state.openPositions.size;
    if (activeCount === 1) {
      const slot2MinScore = cfg.slot2MinScore ?? Math.max(cfg.consensusThreshold + 12, 72);
      if (score < slot2MinScore) {
        this.recordRejection(state, 'SLOT2_SCORE', sym, side, score, markPrice, nowMs);
        return;
      }
      const hasProtected = Array.from(state.openPositions.values()).some(
        (t) => t.is_breakeven === 1 || t.trailing_stop_active === 1
      );
      if (cfg.requireProtectedForSlot2 && !hasProtected) {
        this.recordRejection(state, 'WAIT_SLOT1_PROTECTED', sym, side, score, markPrice, nowMs);
        return;
      }
      slotMarginMultiplier = hasProtected ? 0.75 : 0.5;
    } else if (activeCount === 2) {
      const slot3MinScore = Math.max(cfg.consensusThreshold + 20, 80);
      if (score < slot3MinScore) {
        this.recordRejection(state, 'SLOT3_SCORE', sym, side, score, markPrice, nowMs);
        return;
      }
      const hasProtected = Array.from(state.openPositions.values()).some(
        (t) => t.is_breakeven === 1 || t.trailing_stop_active === 1
      );
      if (!hasProtected) {
        this.recordRejection(state, 'WAIT_SLOT3_PROTECTED', sym, side, score, markPrice, nowMs);
        return;
      }
      slotMarginMultiplier = 0.35;
    }

    const symRules = cfg.useSymbolRules ? DEFAULT_SYMBOL_RULES[sym] : undefined;
    const bbo = extractBbo(ctx.depth, ctx.tickMicro);

    // 1:1 Maker Limit Chasing (Post-Only GTX) when L2 BBO depth is available
    if (bbo && ctx.entryIsMaker === undefined) {
      if (this.chasingConfig.requireValidBbo && !isBboValidForMark(bbo, markPrice)) {
        return;
      }
      const tickSize = symRules?.tickSize ?? (markPrice < 10 ? 0.0001 : 0.01);
      const limitPrice = computePassiveLimitPrice(
        side,
        bbo,
        tickSize,
        this.chasingConfig.spreadJoinTicks
      );
      const queueAhead = this.chasingConfig.useQueueDepletion
        ? getQueueSizeAtBboPrice(
            side === 'BUY' ? ctx.depth?.bids : ctx.depth?.asks,
            limitPrice,
            tickSize,
            side,
            bbo
          )
        : 0;
      state.pendingChases.set(sym, {
        symbol: sym,
        side,
        score,
        limitPrice,
        anchorPrice: markPrice,
        atr,
        startedAt: nowMs,
        placedAt: nowMs,
        lastAmendAt: nowMs,
        amendCount: 0,
        queueAhead,
        slotMarginMultiplier,
        ctx,
      });
      return;
    }

    if (this.chasingConfig.requireValidBbo && ctx.entryIsMaker === undefined) {
      return;
    }

    this.executeEntryFill(state, sym, side, score, markPrice, atr, slotMarginMultiplier, ctx, nowMs);
  }

  private processPendingChase(
    state: VariantRuntimeState,
    chase: PendingShadowChase,
    markPrice: number,
    ctx: ShadowTickContext,
    nowMs: number
  ): void {
    const sym = chase.symbol;
    if (ctx.eventBlackoutActive || ctx.confluenceSnapshot?.eventBlackoutActive) {
      state.pendingChases.delete(sym);
      this.recordRejection(state, 'EVENT_BLACKOUT', sym, chase.side, chase.score, markPrice, nowMs);
      return;
    }

    const bbo = extractBbo(ctx.depth, ctx.tickMicro);
    const bboUsable = this.chasingConfig.requireValidBbo ? isBboValidForMark(bbo, markPrice) : bbo !== null;
    const latencyMs = this.chasingConfig.latencyMs ?? 0;
    const latencyElapsed = nowMs - chase.placedAt >= latencyMs;

    // Check if maker limit order filled (price touched or crossed our passive limit)
    let filled = false;
    if (latencyElapsed) {
      if (this.chasingConfig.useQueueDepletion && ctx.tickMicro) {
        const microLow = ctx.tickMicro.low ?? markPrice;
        const microHigh = ctx.tickMicro.high ?? markPrice;
        if (chase.side === 'BUY') {
          if (microLow < chase.limitPrice) {
            filled = true;
          } else if (microLow <= chase.limitPrice) {
            chase.queueAhead -= ctx.tickMicro.sellVol ?? 0;
            if (chase.queueAhead <= 0) filled = true;
          }
        } else {
          if (microHigh > chase.limitPrice) {
            filled = true;
          } else if (microHigh >= chase.limitPrice) {
            chase.queueAhead -= ctx.tickMicro.buyVol ?? 0;
            if (chase.queueAhead <= 0) filled = true;
          }
        }
      } else {
        filled =
          chase.side === 'BUY'
            ? markPrice <= chase.limitPrice || (bbo !== null && bbo.bestAsk <= chase.limitPrice)
            : markPrice >= chase.limitPrice || (bbo !== null && bbo.bestBid >= chase.limitPrice);
      }
    }

    if (filled) {
      state.pendingChases.delete(sym);
      const makerCtx: ShadowTickContext = { ...chase.ctx, entryIsMaker: true };
      this.executeEntryFill(
        state,
        sym,
        chase.side,
        chase.score,
        chase.limitPrice,
        chase.atr,
        chase.slotMarginMultiplier,
        makerCtx,
        nowMs
      );
      return;
    }

    const timeoutMs = this.chasingConfig.timeoutMs ?? CHASE_TIMEOUT_MS;
    if (nowMs - chase.startedAt >= timeoutMs) {
      state.pendingChases.delete(sym);
      if (
        this.chasingConfig.iocFallbackMinScore !== undefined &&
        chase.score >= this.chasingConfig.iocFallbackMinScore
      ) {
        const symRules = state.config.useSymbolRules ? DEFAULT_SYMBOL_RULES[sym] : undefined;
        const tickSize = symRules?.tickSize ?? (markPrice < 10 ? 0.0001 : 0.01);
        const iocPrice =
          chase.side === 'BUY'
            ? (bbo ? snapPriceToTick(bbo.bestAsk * 1.0010, tickSize) : markPrice)
            : (bbo ? snapPriceToTick(bbo.bestBid * 0.9990, tickSize) : markPrice);
        const takerCtx: ShadowTickContext = { ...chase.ctx, depth: undefined, entryIsMaker: false };
        this.executeEntryFill(
          state,
          sym,
          chase.side,
          chase.score,
          iocPrice,
          chase.atr,
          chase.slotMarginMultiplier,
          takerCtx,
          nowMs
        );
        return;
      }
      this.recordRejection(state, 'MAKER_CHASE_TIMEOUT', sym, chase.side, chase.score, markPrice, nowMs);
      return;
    }

    // Max price deviation check (0.20% matching ChasingExecutionEngine)
    const deviationPct = chase.anchorPrice > 0 ? Math.abs(markPrice - chase.anchorPrice) / chase.anchorPrice : 0;
    if (deviationPct > CHASE_MAX_DEVIATION_PCT) {
      state.pendingChases.delete(sym);
      this.recordRejection(state, 'MAKER_CHASE_ABORTED', sym, chase.side, chase.score, markPrice, nowMs);
      return;
    }

    // Amend passive limit price behind BBO
    const debounceMs = this.chasingConfig.debounceMs ?? CHASE_DEBOUNCE_MS;
    const maxAmendments = this.chasingConfig.maxAmendments ?? CHASE_MAX_AMENDMENTS;
    if (bboUsable && bbo && nowMs - chase.lastAmendAt >= debounceMs) {
      const symRules = state.config.useSymbolRules ? DEFAULT_SYMBOL_RULES[sym] : undefined;
      const tickSize = symRules?.tickSize ?? (markPrice < 10 ? 0.0001 : 0.01);
      const nextLimit = computePassiveLimitPrice(
        chase.side,
        bbo,
        tickSize,
        this.chasingConfig.spreadJoinTicks
      );
      if (nextLimit !== chase.limitPrice) {
        if (chase.amendCount >= maxAmendments) {
          state.pendingChases.delete(sym);
          this.recordRejection(state, 'MAKER_CHASE_MAX_AMENDS', sym, chase.side, chase.score, markPrice, nowMs);
          return;
        }
        chase.limitPrice = nextLimit;
        chase.placedAt = nowMs;
        chase.lastAmendAt = nowMs;
        chase.amendCount += 1;
        if (this.chasingConfig.useQueueDepletion) {
          chase.queueAhead = getQueueSizeAtBboPrice(
            chase.side === 'BUY' ? ctx.depth?.bids : ctx.depth?.asks,
            nextLimit,
            tickSize,
            chase.side,
            bbo
          );
        }
      }
    }
  }

  private executeEntryFill(
    state: VariantRuntimeState,
    sym: string,
    side: TradeSide,
    score: number,
    markPrice: number,
    atr: number,
    slotMarginMultiplier: number,
    ctx: ShadowTickContext,
    nowMs: number
  ): void {
    const cfg = state.config;
    const { stopLoss, tp1, tp2 } = computeSlTpLevels({
      anchorPrice: markPrice,
      side,
      atr,
      leverage: cfg.leverage,
      clusters: ctx.liquidationClusters,
      useClusterTp1: Boolean(ctx.confluenceSnapshot?.macroRegime),
      slAtrMult: cfg.slAtrMult,
      tp1AtrMult: cfg.tp1AtrMult,
      tp2AtrMult: cfg.tp2AtrMult,
    });

    const slDistPct = Math.abs(markPrice - stopLoss) / markPrice;
    if (slDistPct <= 0) return;

    const activeAccountSizeUsd = this.getPropFirmAccountSizeUsd?.() ?? 50_000;
    const scaleFactor = activeAccountSizeUsd > 0 ? activeAccountSizeUsd / 50_000 : 1;
    const maxRiskCapUsd = activeAccountSizeUsd * 0.005;
    const targetRiskUsd = Math.min(maxRiskCapUsd, cfg.accountRiskUsd * scaleFactor * slotMarginMultiplier);
    const riskCappedNotional = targetRiskUsd / slDistPct;
    const symRules = cfg.useSymbolRules ? DEFAULT_SYMBOL_RULES[sym] : undefined;
    const qty = symRules
      ? snapQuantityToStep(riskCappedNotional / markPrice, symRules.stepSize)
      : Number((riskCappedNotional / markPrice).toFixed(4));
    if (qty <= 0) return;

    // Depth-walk fill price matching LocalPaperBroker (skipped for passive Maker fills)
    let fillPrice = markPrice;
    if (ctx.entryIsMaker !== true && ctx.depth) {
      const levels = side === 'BUY' ? ctx.depth.asks : ctx.depth.bids;
      if (levels && levels.length > 0) {
        let rem = qty;
        let cost = 0;
        let filled = 0;
        for (const lvl of levels) {
          const lvlP = Array.isArray(lvl) ? lvl[0] : lvl.price;
          const lvlQ = Array.isArray(lvl) ? lvl[1] : lvl.qty;
          if (lvlP <= 0 || lvlQ <= 0) continue;
          const take = Math.min(rem, lvlQ);
          cost += take * lvlP;
          filled += take;
          rem -= take;
          if (rem <= 1e-9) break;
        }
        if (filled > 0) {
          if (rem > 1e-9) {
            cost += rem * markPrice;
            filled += rem;
          }
          const priceDecimals = symRules ? getDecimalPrecision(symRules.tickSize) : (markPrice < 10 ? 4 : 2);
          fillPrice = Number((cost / filled).toFixed(priceDecimals));
        }
      }
    }

    const entryFeeBps =
      ctx.entryIsMaker === false && cfg.takerFeeBps !== undefined ? cfg.takerFeeBps : cfg.feeBps;
    const entryFee = fillPrice * qty * (entryFeeBps / 10_000);
    const tp1Pct = markPrice > 0 ? Number(((Math.abs(tp1 - markPrice) / markPrice) * 100).toFixed(2)) : 0;
    const slPct = Number((slDistPct * 100).toFixed(2));
    const trade: ShadowTradeRecord = {
      id: `sh_${cfg.id}_${randomUUID().slice(0, 8)}`,
      variant_id: cfg.id,
      symbol: sym,
      side,
      status: 'OPEN',
      entry_price: fillPrice,
      exit_price: null,
      initial_stop_loss: stopLoss,
      stop_loss: stopLoss,
      tp1,
      tp2,
      qty,
      remaining_qty: qty,
      atr,
      tp1_hit: 0,
      is_breakeven: 0,
      trailing_stop_active: 0,
      peak_price: fillPrice,
      peak_mfe: 0,
      worst_price: fillPrice,
      partial_realized_pnl_usd: 0,
      realized_pnl_usd: 0,
      fees_usd: Number(entryFee.toFixed(4)),
      exit_reason: null,
      score,
      pillars_json: ctx.confluenceSnapshot?.pillars ? JSON.stringify(ctx.confluenceSnapshot.pillars) : null,
      factor_telemetry_json: ctx.confluenceSnapshot?.factorOutputs
        ? JSON.stringify(ctx.confluenceSnapshot.factorOutputs)
        : null,
      sizing_breakdown_json: JSON.stringify({
        slot: state.openPositions.size + 1,
        slotMarginMultiplier,
        targetRiskUsd,
        slPct,
        tp1Pct,
        markPrice,
        fillPrice,
        horizonMode: 'DUAL_15M_1M',
      }),
      opened_at: nowMs,
      closed_at: null,
    };

    state.openPositions.set(sym, trade);
    state.lastFundingEpochByTradeId.set(trade.id, Math.floor(nowMs / EIGHT_HOURS_MS));
    (this.repo as unknown as RegimeAwareShadowTradesRepo).insertTrade(trade, this.activeRegimeId);
  }

  private manageOpenPosition(
    state: VariantRuntimeState,
    trade: ShadowTradeRecord,
    markPrice: number,
    atr: number,
    ctx: ShadowTickContext,
    nowMs: number,
    isDraining: boolean = false
  ): void {
    const isBuy = trade.side === 'BUY';
    const symRules = state.config.useSymbolRules ? DEFAULT_SYMBOL_RULES[trade.symbol] : undefined;
    const priceDecimals = symRules
      ? getDecimalPrecision(symRules.tickSize)
      : (trade.entry_price < 10 ? 4 : 2);
    const feeRate = state.config.feeBps / 10_000;
    const tradeAtr = trade.atr > 0 ? trade.atr : atr;
    let criticalChanged = false;

    // 8-hour UTC funding cashflow (00:00, 08:00, 16:00 UTC)
    if (state.config.fundingEnabled) {
      const fundingEpoch = Math.floor(nowMs / EIGHT_HOURS_MS);
      const lastEpoch =
        state.lastFundingEpochByTradeId.get(trade.id) ?? Math.floor(trade.opened_at / EIGHT_HOURS_MS);
      if (fundingEpoch > lastEpoch) {
        state.lastFundingEpochByTradeId.set(trade.id, fundingEpoch);
        const rate = ctx.fundingRate;
        if (rate !== undefined && rate !== null && Number.isFinite(rate) && rate !== 0) {
          const notional = trade.remaining_qty * markPrice;
          const fundingPnl = isBuy ? -(notional * rate) : notional * rate;
          trade.funding_pnl_usd = Number(((trade.funding_pnl_usd ?? 0) + fundingPnl).toFixed(4));
          criticalChanged = true;
        }
      }
    }

    const prevWorst = trade.worst_price;
    const newWorst = isBuy
      ? Math.min(trade.worst_price, markPrice)
      : Math.max(trade.worst_price, markPrice);
    if (newWorst !== trade.worst_price) {
      trade.worst_price = newWorst;
      state.dirtyOpenTradeIds.add(trade.id);
    }

    // 1. Stop Loss Check
    if (isBuy ? markPrice <= trade.stop_loss : markPrice >= trade.stop_loss) {
      this.closeTrade(state, trade, trade.stop_loss, 'STOP_LOSS', nowMs, isDraining);
      return;
    }

    // 2. TP2 Full Runner Check
    if (trade.tp1_hit === 1 && (isBuy ? markPrice >= trade.tp2 : markPrice <= trade.tp2)) {
      this.closeTrade(state, trade, trade.tp2, 'TAKE_PROFIT_2', nowMs, isDraining);
      return;
    }

    const profitPerUnit = isBuy
      ? markPrice - trade.entry_price
      : trade.entry_price - markPrice;

    // 3. Event Blackout Unwind
    if (ctx.eventBlackoutActive && profitPerUnit < 0.5 * tradeAtr) {
      this.closeTrade(state, trade, markPrice, 'EVENT_BLACKOUT_UNWIND', nowMs, isDraining);
      return;
    }

    // 4. TP1 (50% Partial Close + POST_TP1_ENTRY_LOCK +0.12% if tighter)
    if (trade.tp1_hit === 0 && (isBuy ? markPrice >= trade.tp1 : markPrice <= trade.tp1)) {
      const tp1Ratio = state.config.tp1CloseRatio ?? 0.5;
      const halfQty = Number((trade.remaining_qty * tp1Ratio).toFixed(4));
      if (halfQty > 0) {
        const grossHalf = isBuy
          ? (trade.tp1 - trade.entry_price) * halfQty
          : (trade.entry_price - trade.tp1) * halfQty;
        const exitFeeHalf = trade.tp1 * halfQty * feeRate;
        trade.partial_realized_pnl_usd = Number((trade.partial_realized_pnl_usd + grossHalf).toFixed(4));
        trade.fees_usd = Number((trade.fees_usd + exitFeeHalf).toFixed(4));
        trade.remaining_qty = Number((trade.remaining_qty - halfQty).toFixed(4));
        trade.tp1_hit = 1;
        trade.tp1_hit_at = nowMs;
        trade.status = 'PARTIALLY_CLOSED';
        const postTp1Sl = Number(
          (isBuy ? trade.entry_price * 1.0012 : trade.entry_price * 0.9988).toFixed(priceDecimals)
        );
        if (
          isBuy
            ? postTp1Sl > trade.stop_loss && postTp1Sl < markPrice
            : postTp1Sl < trade.stop_loss && postTp1Sl > markPrice
        ) {
          trade.stop_loss = postTp1Sl;
        }
        criticalChanged = true;
      }
    }

    // 5. Breakeven Net Buffer (+0.35% at configurable ATR/pct trigger)
    const beAtrMult = state.config.beTriggerAtrMult ?? 1.8;
    const beMinPct = state.config.beMinPct ?? 0.0085;
    if (trade.is_breakeven === 0 && profitPerUnit >= Math.max(beAtrMult * tradeAtr, trade.entry_price * beMinPct)) {
      trade.is_breakeven = 1;
      trade.be_triggered_at = nowMs;
      const minNetSl = Number(
        (isBuy ? trade.entry_price * 1.0035 : trade.entry_price * 0.9965).toFixed(priceDecimals)
      );
      if (
        isBuy
          ? minNetSl > trade.stop_loss && minNetSl < markPrice
          : minNetSl < trade.stop_loss && minNetSl > markPrice
      ) {
        trade.stop_loss = minNetSl;
      }
      criticalChanged = true;
    }

    // 6. Peak MFE tracking
    if (profitPerUnit > trade.peak_mfe) {
      trade.peak_mfe = profitPerUnit;
      trade.peak_price = markPrice;
      state.dirtyOpenTradeIds.add(trade.id);
    }

    // 7. TRAILING_GIVEBACK_HALF (35% giveback above max(2.5 * atr, 1.10%))
    const minTrailMfe = Math.max(2.5 * tradeAtr, trade.entry_price * 0.011);
    if (trade.trailing_stop_active === 0 && trade.peak_mfe >= minTrailMfe) {
      trade.trailing_stop_active = 1;
      criticalChanged = true;
    }
    if (trade.trailing_stop_active === 1 && trade.peak_mfe >= minTrailMfe) {
      const giveback = 0.35 * trade.peak_mfe;
      const trigger = isBuy ? trade.peak_price - giveback : trade.peak_price + giveback;
      if (isBuy ? markPrice <= trigger : markPrice >= trigger) {
        this.closeTrade(state, trade, markPrice, 'TRAILING_GIVEBACK_HALF', nowMs, isDraining);
        return;
      }
    }

    // 8. DYNAMIC_TRAILING_STOP (1.0 * atr trail when !trailingActive && (PARTIALLY_CLOSED || peakMfe >= 2.0 * atr))
    if (trade.trailing_stop_active === 0 && (trade.tp1_hit === 1 || trade.peak_mfe >= 2.0 * tradeAtr)) {
      const minNetFloor = Number(
        (isBuy ? trade.entry_price * 1.0035 : trade.entry_price * 0.9965).toFixed(priceDecimals)
      );
      const cand = Number(
        (isBuy ? trade.peak_price - tradeAtr : trade.peak_price + tradeAtr).toFixed(priceDecimals)
      );
      if (isBuy) {
        if (cand >= minNetFloor && cand > trade.stop_loss + 0.1 * tradeAtr && cand < markPrice - 0.2 * tradeAtr) {
          trade.stop_loss = cand;
          criticalChanged = true;
        }
      } else {
        if (cand <= minNetFloor && cand < trade.stop_loss - 0.1 * tradeAtr && cand > markPrice + 0.2 * tradeAtr) {
          trade.stop_loss = cand;
          criticalChanged = true;
        }
      }
    }

    const tradeAgeMs = nowMs - trade.opened_at;

    // 9. STALE_RECOVERY_EXIT (status === 'OPEN' only)
    if (state.config.staleRecoveryEnabled && trade.status === 'OPEN' && tradeAgeMs >= 20 * 60_000) {
      const initSlDist = Math.abs(trade.entry_price - trade.initial_stop_loss);
      const maxAdverse = isBuy
        ? Math.max(0, trade.entry_price - prevWorst)
        : Math.max(0, prevWorst - trade.entry_price);
      const bePct = state.config.staleRecoveryBePct ?? 0.0012;
      const feeSafeBe = isBuy ? trade.entry_price * (1 + bePct) : trade.entry_price * (1 - bePct);
      if (
        maxAdverse >= Math.max(initSlDist * 0.5, trade.entry_price * 0.0015) &&
        (isBuy ? markPrice >= feeSafeBe : markPrice <= feeSafeBe)
      ) {
        this.closeTrade(state, trade, markPrice, 'STALE_RECOVERY_EXIT', nowMs, isDraining);
        return;
      }
    }

    // 10. TIME_DECAY_EXIT (status === 'OPEN' only, default 8h or configurable timeDecayMs)
    const snap = ctx.confluenceSnapshot;
    const timeDecayMs = state.config.timeDecayMs ?? 8 * 3600_000;
    if (trade.status === 'OPEN' && tradeAgeMs >= timeDecayMs && profitPerUnit >= -trade.entry_price * 0.0025 && snap) {
      const thesisLost =
        !snap.consensusMet ||
        snap.compositeScore < 55 ||
        (isBuy && snap.consensusBias !== 'BULLISH') ||
        (!isBuy && snap.consensusBias !== 'BEARISH');
      if (thesisLost) {
        this.closeTrade(state, trade, markPrice, 'TIME_DECAY_EXIT', nowMs, isDraining);
        return;
      }
    }

    // 11. OPPOSITE_CONFLUENCE_REVERSAL (age >= 480s, opposite >= 78 sustained 60s & >= 2 ticks, 0.15% deadband unless macro/SMC flipped)
    if (tradeAgeMs >= 480_000 && snap && snap.consensusMet && snap.compositeScore >= 78) {
      const oppositeBias = isBuy ? 'BEARISH' : 'BULLISH';
      const isOpposite = snap.consensusBias === oppositeBias;
      const macroFlipped =
        (isBuy && snap.macroRegime === 'MACRO_BEARISH') ||
        (!isBuy && snap.macroRegime === 'MACRO_BULLISH');
      const smcPillar = snap.pillars?.find((p) => p.id === 'NATIVE_SMC');
      const smcFlipped = Boolean(smcPillar?.confirmed === true && smcPillar.bias === oppositeBias);
      const inDeadbandWithoutFlip =
        Math.abs(markPrice - trade.entry_price) < trade.entry_price * 0.0015 &&
        !macroFlipped &&
        !smcFlipped;
      if (isOpposite && !inDeadbandWithoutFlip) {
        const streak = state.oppositeSignalStreak.get(trade.id) ?? { firstSeenAt: nowMs, ticks: 0 };
        streak.ticks += 1;
        state.oppositeSignalStreak.set(trade.id, streak);
        if (nowMs - streak.firstSeenAt >= 60_000 && streak.ticks >= 2) {
          this.closeTrade(state, trade, markPrice, 'OPPOSITE_CONFLUENCE_REVERSAL', nowMs, isDraining);
          return;
        }
      } else {
        state.oppositeSignalStreak.delete(trade.id);
      }
    } else {
      state.oppositeSignalStreak.delete(trade.id);
    }

    if (criticalChanged) {
      this.repo.updateTrade(trade);
      state.dirtyOpenTradeIds.delete(trade.id);
      state.lastPeakFlushByTradeId.set(trade.id, nowMs);
    } else if (state.dirtyOpenTradeIds.has(trade.id)) {
      const lastFlush = state.lastPeakFlushByTradeId.get(trade.id) ?? 0;
      if (nowMs - lastFlush >= PEAK_FLUSH_INTERVAL_MS) {
        this.repo.updateTrade(trade);
        state.dirtyOpenTradeIds.delete(trade.id);
        state.lastPeakFlushByTradeId.set(trade.id, nowMs);
      }
    }
  }

  private closeTrade(
    state: VariantRuntimeState,
    trade: ShadowTradeRecord,
    exitPrice: number,
    exitReason: string,
    nowMs: number,
    isDraining: boolean = false
  ): void {
    const isBuy = trade.side === 'BUY';
    const effectiveTakerBps = state.config.takerFeeBps ?? 5.5;
    const useTakerExit = TAKER_EXIT_REASONS.has(exitReason);
    const feeRate = (useTakerExit ? effectiveTakerBps : state.config.feeBps) / 10_000;

    let effectiveExitPrice = exitPrice;
    const effectiveSlSlipBps = state.config.stopLossSlippageBps ?? 3;
    if (exitReason === 'STOP_LOSS' && effectiveSlSlipBps > 0) {
      const slSlipRate = effectiveSlSlipBps / 10_000;
      const rawExit = isBuy ? exitPrice * (1 - slSlipRate) : exitPrice * (1 + slSlipRate);
      const symRules = state.config.useSymbolRules ? DEFAULT_SYMBOL_RULES[trade.symbol] : undefined;
      effectiveExitPrice = symRules ? snapPriceToTick(rawExit, symRules.tickSize) : rawExit;
    }

    const grossRem = isBuy
      ? (effectiveExitPrice - trade.entry_price) * trade.remaining_qty
      : (trade.entry_price - effectiveExitPrice) * trade.remaining_qty;
    const exitFeeRem = effectiveExitPrice * trade.remaining_qty * feeRate;

    const totalRealized = Number(
      (trade.partial_realized_pnl_usd + (trade.funding_pnl_usd ?? 0) + grossRem).toFixed(4)
    );
    const totalFees = Number((trade.fees_usd + exitFeeRem).toFixed(4));
    const netPnl = totalRealized - totalFees;

    trade.status = 'CLOSED';
    trade.exit_price = effectiveExitPrice;
    trade.remaining_qty = 0;
    trade.realized_pnl_usd = totalRealized;
    trade.fees_usd = totalFees;
    trade.exit_reason = exitReason;
    trade.closed_at = nowMs;

    this.repo.updateTrade(trade);
    state.openPositions.delete(trade.symbol);
    state.dirtyOpenTradeIds.delete(trade.id);
    state.lastPeakFlushByTradeId.delete(trade.id);
    state.oppositeSignalStreak.delete(trade.id);
    state.lastFundingEpochByTradeId.delete(trade.id);

    if (isDraining) {
      this.drainingPositions.delete(trade.id);
      return;
    }

    state.lastCloseAt = nowMs;
    state.lastSlCloseAtBySym.set(`${trade.symbol}:any`, nowMs);
    if (exitReason === 'STOP_LOSS') {
      state.lastSlCloseAtBySym.set(trade.symbol, nowMs);
    }

    if (netPnl < 0) {
      state.consecutiveLosses += 1;
      if (state.consecutiveLosses >= CIRCUIT_BREAKER_LOSSES) {
        state.cooldownUntil = nowMs + CIRCUIT_BREAKER_COOLDOWN_MS;
      }
    } else {
      state.consecutiveLosses = 0;
    }

    this.repo.updateVariantCircuitBreaker(
      state.config.id,
      state.consecutiveLosses,
      state.cooldownUntil,
      state.lastCloseAt,
      JSON.stringify(Object.fromEntries(state.lastSlCloseAtBySym))
    );
  }

  public flushPendingState(): void {
    for (const state of this.variants.values()) {
      for (const tradeId of state.dirtyOpenTradeIds) {
        const trade = Array.from(state.openPositions.values()).find((t) => t.id === tradeId);
        if (trade) {
          try {
            this.repo.updateTrade(trade);
          } catch {}
        }
      }
      state.dirtyOpenTradeIds.clear();
    }
    for (const draining of this.drainingPositions.values()) {
      if (draining.state.dirtyOpenTradeIds.has(draining.trade.id)) {
        try {
          this.repo.updateTrade(draining.trade);
        } catch {}
        draining.state.dirtyOpenTradeIds.delete(draining.trade.id);
      }
    }
  }

  public toggleVariant(variantId: string, enabled: boolean): ShadowVariantStats | null {
    const state = this.variants.get(variantId);
    if (!state) return null;
    state.config.enabled = enabled;
    this.repo.setVariantEnabled(variantId, enabled);
    return this.buildVariantStats(state, Date.now());
  }

  public resetAll(nowMs: number = Date.now()): number {
    this.repo.resetAll(nowMs);
    this.drainingPositions.clear();
    for (const state of this.variants.values()) {
      state.startedAt = nowMs;
      state.resetAt = nowMs;
      state.consecutiveLosses = 0;
      state.cooldownUntil = 0;
      state.lastCloseAt = 0;
      state.lastSlCloseAtBySym.clear();
      state.openPositions.clear();
      state.pendingChases.clear();
      state.dirtyOpenTradeIds.clear();
      state.lastPeakFlushByTradeId.clear();
      state.oppositeSignalStreak.clear();
      state.rejectionCounts.clear();
      state.lastFundingEpochByTradeId.clear();
    }
    return nowMs;
  }

  public closeAllOpenPositions(nowMs: number = Date.now(), reason: string = 'END_OF_REPLAY'): void {
    for (const draining of Array.from(this.drainingPositions.values())) {
      const mark = draining.state.lastMarkPriceBySym.get(draining.trade.symbol) ?? draining.trade.entry_price;
      this.closeTrade(draining.state, draining.trade, mark, reason, nowMs, true);
    }
    for (const state of this.variants.values()) {
      for (const [sym, trade] of Array.from(state.openPositions.entries())) {
        const mark = state.lastMarkPriceBySym.get(sym) ?? trade.entry_price;
        this.closeTrade(state, trade, mark, reason, nowMs);
      }
    }
  }

  public listTrades(variantId?: string, limit: number = 50, regimeId: YolRegimeId | 'ALL' = this.activeRegimeId): ShadowTradeRecord[] {
    return (this.repo as unknown as RegimeAwareShadowTradesRepo).listRecentTrades(variantId, limit, regimeId);
  }

  public hasOpenPosition(variantId: string, symbol: string): boolean {
    const state = this.variants.get(variantId);
    if (!state) return false;
    return state.openPositions.has(symbol.toUpperCase());
  }

  public getVariantConfigs(): ShadowVariantConfig[] {
    return Array.from(this.variants.values()).map((s) => ({ ...s.config }));
  }

  public getLeaderboard(liveBaselineParams: {
    brokerMode: BrokerMode;
    liveTrades: TradeRecord[];
    regimeId?: YolRegimeId;
  }): ShadowLeaderboardResponse {
    const nowMs = Date.now();
    const targetRegimeId = liveBaselineParams.regimeId ?? this.activeRegimeId;
    let variantStates: VariantRuntimeState[];
    if (this.usePerRegimePresets && targetRegimeId !== this.activeRegimeId) {
      const dbVariantsById = new Map(this.repo.listVariants().map((r) => [r.id, r]));
      variantStates = getShadowPresetsForRegime(targetRegimeId).map((preset) => {
        const dbRow = dbVariantsById.get(preset.id);
        return {
          config: { ...preset, enabled: dbRow ? dbRow.enabled === 1 : preset.enabled },
          startedAt: dbRow?.started_at ?? nowMs,
          resetAt: dbRow?.reset_at ?? nowMs,
          consecutiveLosses: dbRow?.consecutive_losses ?? 0,
          cooldownUntil: dbRow?.cooldown_until ?? 0,
          lastCloseAt: dbRow?.last_close_at ?? 0,
          lastSlCloseAtBySym: new Map(),
          openPositions: new Map(),
          pendingChases: new Map(),
          lastMarkPriceBySym: new Map(),
          lastPeakFlushByTradeId: new Map(),
          dirtyOpenTradeIds: new Set(),
          oppositeSignalStreak: new Map(),
          rejectionCounts: new Map(),
          lastFundingEpochByTradeId: new Map(),
        };
      });
    } else {
      variantStates = Array.from(this.variants.values());
    }
    const startedAt =
      variantStates.length > 0
        ? Math.min(...variantStates.map((v) => v.startedAt))
        : nowMs;

    const baselineClosed = liveBaselineParams.liveTrades
      .filter(
        (t) =>
          t.status === 'CLOSED' &&
          t.broker_mode === liveBaselineParams.brokerMode &&
          t.opened_at >= startedAt
      )
      .sort((a, b) => (a.closed_at ?? a.opened_at) - (b.closed_at ?? b.opened_at));

    const scale = liveBaselineParams.brokerMode === 'LOCAL_PAPER' ? 10 : 1;
    const baselineNetList = baselineClosed.map((t) => ((t.realized_pnl ?? 0) - (t.fees_usd ?? 0)) * scale);
    const baselineWins = baselineNetList.filter((n) => n > 0).length;
    const baselineLosses = baselineNetList.length - baselineWins;
    const baselineNet = baselineNetList.reduce((acc, n) => acc + n, 0);
    const baselineOpen = liveBaselineParams.liveTrades.filter(
      (t) => t.status !== 'CLOSED' && t.broker_mode === liveBaselineParams.brokerMode
    ).length;

    const baselineStats = computeNetStats(baselineNetList);

    const liveBaseline: ShadowBaselineStats = {
      label: 'v2.7 Live Production',
      brokerMode: liveBaselineParams.brokerMode,
      trades: baselineClosed.length,
      wins: baselineWins,
      losses: baselineLosses,
      winRate: baselineClosed.length > 0 ? Number(((baselineWins / baselineClosed.length) * 100).toFixed(1)) : 0,
      profitFactor: baselineStats.profitFactor,
      maxDrawdownUsd: baselineStats.maxDrawdownUsd,
      netPnlUsd: Number(baselineNet.toFixed(2)),
      openCount: baselineOpen,
    };

    const variants = variantStates.map((s) => this.buildVariantStats(s, nowMs, targetRegimeId));
    return { startedAt, liveBaseline, variants };
  }

  private buildVariantStats(
    state: VariantRuntimeState,
    nowMs: number,
    regimeId: YolRegimeId = this.activeRegimeId
  ): ShadowVariantStats {
    const closed = (this.repo as unknown as RegimeAwareShadowTradesRepo)
      .listClosedTrades(state.config.id, 10_000, regimeId)
      .slice()
      .sort((a, b) => (a.closed_at ?? a.opened_at) - (b.closed_at ?? b.opened_at));

    const netList = closed.map((t) => t.realized_pnl_usd - t.fees_usd);
    const wins = netList.filter((n) => n > 0).length;
    const losses = netList.length - wins;
    const netPnlUsd = netList.reduce((acc, n) => acc + n, 0);

    let openCount = 0;
    let unrealizedPnlUsd = 0;
    if (regimeId === this.activeRegimeId) {
      openCount = state.openPositions.size;
      for (const open of state.openPositions.values()) {
        const mark = state.lastMarkPriceBySym.get(open.symbol) ?? open.entry_price;
        const isBuy = open.side === 'BUY';
        const floating = isBuy
          ? (mark - open.entry_price) * open.remaining_qty
          : (open.entry_price - mark) * open.remaining_qty;
        unrealizedPnlUsd += open.partial_realized_pnl_usd + floating - open.fees_usd;
      }
    } else {
      for (const draining of this.drainingPositions.values()) {
        if (draining.regimeId !== regimeId || draining.variantId !== state.config.id) continue;
        openCount += 1;
        const open = draining.trade;
        const mark = draining.state.lastMarkPriceBySym.get(open.symbol) ?? open.entry_price;
        const isBuy = open.side === 'BUY';
        const floating = isBuy
          ? (mark - open.entry_price) * open.remaining_qty
          : (open.entry_price - mark) * open.remaining_qty;
        unrealizedPnlUsd += open.partial_realized_pnl_usd + floating - open.fees_usd;
      }
    }

    const netStats = computeNetStats(netList);

    return {
      variantId: state.config.id,
      name: state.config.name,
      description: state.config.description,
      enabled: state.config.enabled,
      trades: closed.length,
      wins,
      losses,
      winRate: closed.length > 0 ? Number(((wins / closed.length) * 100).toFixed(1)) : 0,
      profitFactor: netStats.profitFactor,
      maxDrawdownUsd: netStats.maxDrawdownUsd,
      netPnlUsd: Number(netPnlUsd.toFixed(2)),
      openCount,
      unrealizedPnlUsd: Number(unrealizedPnlUsd.toFixed(2)),
      cooldownActive: nowMs < state.cooldownUntil,
      cooldownUntil: state.cooldownUntil,
      startedAt: state.startedAt,
      resetAt: state.resetAt,
      rejectionCounts: Object.fromEntries(state.rejectionCounts),
    };
  }
}
