/**
 * TradeOS v2 — Quantitative Engine & Risk Control Types
 * Shared domain contracts for volatility noise bands, economic calendar blackouts,
 * giveback trailing stops, and execution risk gates.
 */

import type { BrokerMode, ConfluencePillarId, TradeSide, TradeStatus } from './contracts.js';

export type ExitReason =
  | 'STOP_LOSS'
  | 'TAKE_PROFIT_1'
  | 'TAKE_PROFIT_2'
  | 'BREAKEVEN'
  | 'TRAILING_GIVEBACK_HALF'
  | 'OPPOSITE_CONFLUENCE_REVERSAL'
  | 'MANUAL_CLOSE'
  | 'EVENT_BLACKOUT_UNWIND'
  | 'SL_PLACEMENT_FAILED_EMERGENCY_UNWIND'
  | 'WATCHDOG_STOP_LOSS'
  | 'BREAKEVEN_STOP'
  | 'UPCOMERS_DAILY_HALT'
  | 'UPCOMERS_TRAILING_HALT'
  | 'PROPFIRM_TARGET_REACHED';

export type BlockReason =
  | 'BLOCKED_NOISE_BAND'
  | 'BLOCKED_EVENT_BLACKOUT'
  | 'BLOCKED_SESSION_TRADE_CAP'
  | 'BLOCKED_DAILY_MAX_LOSS'
  | 'BLOCKED_MACRO_VETO'
  | 'BLOCKED_CHASING_TIMEOUT'
  | 'BLOCKED_AIRBAG_VIOLATION'
  | 'UPCOMERS_DAILY_HALT'
  | 'UPCOMERS_TRAILING_HALT'
  | 'COUNTER_ORDER_FLOW_VETO'
  | 'BLOCKED_MACRO_DEGRADED'
  | 'BLOCKED_TOXIC_FLOW'
  | 'INSUFFICIENT_FACTOR_CONFLUENCE'
  | 'COUNTER_IMPULSE_GUARD'
  | 'CYCLE_TERMINAL';

export type AutoPilotState =
  | 'IDLE'
  | 'EVALUATING'
  | 'PLACING_ORDER'
  | 'LIMIT_CHASING'
  | 'POSITION_OPEN'
  | 'CLOSING'
  | 'COOLDOWN_ACTIVE'
  | 'BLOCKED_SESSION_TRADE_CAP';

export interface TrailingStopState {
  enabled: boolean;
  active: boolean;
  peakPrice: number;
  peakMfe: number;
  activationMfeThreshold: number; // 2.0 * ATR
  givebackFloorPrice: number;
}

export interface NoiseBandSnapshot {
  hourOfDay: number;
  noiseThreshold: number;
  currentRange: number;
  isNoise: boolean;
  timestamp: number;
}

export interface EconomicEvent {
  id: string;
  name: string;
  timestamp: number;
  impact: 'HIGH' | 'CRITICAL';
  currency: string;
}

export type ExtendedTradeStatus =
  | 'OPEN'
  | 'PARTIALLY_CLOSED'
  | 'CLOSING_IN_PROGRESS'
  | 'CLOSING'
  | 'CLOSED';

export interface TradeRecord {
  id: string; // UUID v4
  symbol: string;
  broker_mode: BrokerMode;
  side: TradeSide;
  status: TradeStatus;
  entry_price: number;
  exit_price: number | null;
  quantity: number;
  remaining_qty: number;
  leverage: number;
  margin_usd: number;
  stop_loss: number | null;
  initial_stop_loss?: number | null;
  tp1: number | null;
  tp2: number | null;
  be_price: number | null;
  is_breakeven: number;
  peak_price?: number | null;
  peak_mfe?: number | null;
  worst_price?: number | null;
  score?: number | null;
  trailing_stop_active?: number;
  client_order_id: string | null;
  client_sl_id: string | null;
  client_tp1_id: string | null;
  client_tp2_id: string | null;
  entry_order_id: string | null;
  sl_algo_id: string | null;
  tp1_algo_id: string | null;
  tp2_algo_id: string | null;
  realized_pnl: number;
  fees_usd: number;
  exit_reason: ExitReason | string | null;
  opened_at: number;
  closed_at: number | null;
}

export interface ShadowVariantConfig {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  consensusThreshold: number;
  counterImpulseGuardPct: number;
  pillarWeights?: Partial<Record<ConfluencePillarId, number>>;
  slAtrMult?: number;
  tp1AtrMult?: number;
  tp2AtrMult?: number;
  staleRecoveryEnabled: boolean;
  staleRecoveryBePct?: number;
  timeDecayMs?: number;
  beTriggerAtrMult?: number;
  beMinPct?: number;
  symbolMinScores?: Record<string, number>;
  allowedSymbols?: string[];
  minDirectionalVotes?: number;
  tp1CloseRatio?: number;
  counterMomentumSellMinScore?: number;
  macroCounterTrendMinScore?: number;
  maxConcurrentPositions: number;
  requireProtectedForSlot2?: boolean;
  slot2MinScore?: number;
  leverage: number;
  accountRiskUsd: number;
  feeBps: number;
  takerFeeBps?: number;
  stopLossSlippageBps?: number;
  useSymbolRules?: boolean;
  fundingEnabled?: boolean;
  reentryCooldownMs?: number;
  slLockoutMs?: number;
  oppositeExitEnabled?: boolean;
  trailingGivebackEnabled?: boolean;
  trailingGivebackPct?: number;
}

export interface ShadowTradeRecord {
  id: string;
  variant_id: string;
  regime_id?: string | null;
  symbol: string;
  side: TradeSide;
  status: 'OPEN' | 'PARTIALLY_CLOSED' | 'CLOSED';
  entry_price: number;
  exit_price: number | null;
  initial_stop_loss: number;
  stop_loss: number;
  tp1: number;
  tp2: number;
  qty: number;
  remaining_qty: number;
  atr: number;
  tp1_hit: number;
  tp1_hit_at?: number | null;
  is_breakeven: number;
  be_triggered_at?: number | null;
  trailing_stop_active: number;
  peak_price: number;
  peak_mfe: number;
  worst_price: number;
  partial_realized_pnl_usd: number;
  funding_pnl_usd?: number;
  realized_pnl_usd: number;
  fees_usd: number;
  exit_reason: string | null;
  score: number;
  pillars_json?: string | null;
  factor_telemetry_json?: string | null;
  sizing_breakdown_json?: string | null;
  opened_at: number;
  closed_at: number | null;
}

export interface ShadowVariantStats {
  variantId: string;
  name: string;
  description: string;
  enabled: boolean;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  profitFactor: number;
  maxDrawdownUsd: number;
  netPnlUsd: number;
  openCount: number;
  unrealizedPnlUsd: number;
  cooldownActive: boolean;
  cooldownUntil: number;
  startedAt: number;
  resetAt: number;
  rejectionCounts?: Record<string, number>;
}

export interface ShadowBaselineStats {
  label: string;
  brokerMode: BrokerMode;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  profitFactor: number;
  maxDrawdownUsd: number;
  netPnlUsd: number;
  openCount: number;
}

export interface ShadowLeaderboardResponse {
  startedAt: number;
  liveBaseline: ShadowBaselineStats;
  variants: ShadowVariantStats[];
}

export type YolRegimeId = 'YOL_1_BULL' | 'YOL_2_BEAR' | 'YOL_3_CHOP' | 'YOL_4_PANIC';

export interface RegimeSummary {
  regimeId: YolRegimeId;
  label: string;
  initialized: boolean;
  championVariantId: string;
  championName: string;
  trades: number;
  profitFactor: number;
  maxDrawdownUsd: number;
  netPnlUsd: number;
}

export interface RegimePromotionEvent {
  id: number;
  regimeId: YolRegimeId;
  fromVariantId: string;
  toVariantId: string;
  candidatePf: number;
  baselinePf: number;
  candidateMdd: number;
  tradesCount: number;
  promotedAt: number;
  transitionType?: 'NORMAL_PROMOTION' | 'EMERGENCY_RESCUE' | 'AUTO_DEMOTION';
}

export interface RegimeStatusResponse {
  activeYol: YolRegimeId;
  pendingYol: YolRegimeId | null;
  pinnedYol: YolRegimeId | null;
  consecutiveBars: number;
  requiredBars: number;
  indicators: {
    adx: number | null;
    ema50: number | null;
    ema200: number | null;
    yzPercentile: number | null;
  };
  regimes: RegimeSummary[];
  recentPromotions?: RegimePromotionEvent[];
  updatedAt: number;
}

export interface RegimeOverrideRequest {
  regimeId: YolRegimeId | null;
  pin?: boolean;
}

export type SlugExecutionMode = 'LIVE' | 'VIRTUAL' | 'TWIN';

export interface SlugConfig {
  variantId: string;
  regimeId: YolRegimeId;
  name: string;
  description: string;
  enabled: boolean;
  consensusThreshold: number;
  leverage: number; // fixed 10x
  marginAllocationPct: number; // clamped 5.0 .. 15.0
  riskPct: number; // clamped 0.25 .. 0.50
  maxDailyTrades: number; // clamped 10 .. 30
  slAtrMult: number;
  tp1AtrMult: number;
  tp2AtrMult: number;
  tp1CloseRatio: number;
  pillarWeights?: Partial<Record<ConfluencePillarId, number>>;
  allowedSymbols?: string[];
  counterImpulseGuardPct?: number;
  staleRecoveryEnabled?: boolean;
  staleRecoveryBePct?: number;
  timeDecayMs?: number;
  beTriggerAtrMult?: number;
  beMinPct?: number;
  symbolMinScores?: Record<string, number>;
  minDirectionalVotes?: number;
  counterMomentumSellMinScore?: number;
  macroCounterTrendMinScore?: number;
  maxConcurrentPositions?: number;
  requireProtectedForSlot2?: boolean;
  slot2MinScore?: number;
  reentryCooldownMs?: number;
  slLockoutMs?: number;
  oppositeExitEnabled?: boolean;
  trailingGivebackEnabled?: boolean;
  trailingGivebackPct?: number;
  feeBps?: number;
  takerFeeBps?: number;
  stopLossSlippageBps?: number;
  useSymbolRules?: boolean;
  fundingEnabled?: boolean;
  configEpoch: number; // >= 1, bumped on parameter edits
  editedAt: number | null;
  /** @deprecated Retained for migration compatibility only; superseded by riskPct */
  accountRiskUsd?: number;
}

export interface ParityRadarStatus {
  clean: boolean;
  driftDetected: boolean;
  tradeCountDelta: number;
  netPnlDeltaUsd: number;
  lastResyncAt: number;
  lastCheckedAt: number;
  frozenSince: number | null;
  reason: string | null;
}

export interface SlugStats {
  variantId: string;
  name: string;
  description?: string;
  enabled?: boolean;
  configEpoch: number;
  marginAllocationPct: number;
  riskPct: number;
  maxDailyTrades: number;
  isLive: boolean;
  executionModeShown: SlugExecutionMode;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  profitFactor: number;
  shrinkagePf: number;
  maxDrawdownUsd: number;
  netPnlUsd: number;
  openCount: number;
  unrealizedPnlUsd: number;
  cooldownActive?: boolean;
  cooldownUntil?: number;
  startedAt?: number;
  editedAt?: number | null;
}

export interface SlugsLeaderboardResponse {
  activeYol: YolRegimeId;
  canliVariantId: string;
  parityRadar: ParityRadarStatus;
  slugs: SlugStats[];
}

export interface BoundedSlugExecutionParams {
  marginAllocationPct: number;
  riskPct: number;
  maxDailyTrades: number;
  leverage: number;
}

/** Clamp Slug execution parameters to HyroTrader-safe bounds (5..15% margin, 0.25..0.50% risk, 10..30 daily trades, 10x leverage). */
export function clampSlugBounds(input: {
  marginAllocationPct?: number;
  riskPct?: number;
  maxDailyTrades?: number;
  leverage?: number;
}): BoundedSlugExecutionParams {
  const marginRaw = Number.isFinite(input.marginAllocationPct) ? Number(input.marginAllocationPct) : 10;
  const riskRaw = Number.isFinite(input.riskPct) ? Number(input.riskPct) : 0.35;
  const dailyRaw = Number.isFinite(input.maxDailyTrades) ? Math.round(Number(input.maxDailyTrades)) : 20;

  return {
    marginAllocationPct: Math.min(15, Math.max(5, Number(marginRaw.toFixed(2)))),
    riskPct: Math.min(0.5, Math.max(0.25, Number(riskRaw.toFixed(4)))),
    maxDailyTrades: Math.min(30, Math.max(10, dailyRaw)),
    leverage: 10,
  };
}
