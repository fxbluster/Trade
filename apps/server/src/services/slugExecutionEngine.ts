import type {
  ConfluenceSnapshot,
  ShadowTradeRecord,
  SlugConfig,
  TradeSide,
  YolRegimeId,
} from '@tradeos/shared';
import { clampSlugBounds } from '@tradeos/shared';
import type { BrokerAdapter } from '../exchange/broker.js';
import type { VirtualBbo } from '../exchange/virtualBroker.js';
import { evaluateSlugConsensus } from '../quant/confluenceEngine.js';

export interface SlugRuntimeTrade extends ShadowTradeRecord {
  configEpoch: number;
  tp1CloseRatio?: number;
  beTriggerAtrMult?: number;
  beMinPct?: number;
  slAlgoId?: string;
}

export interface PendingChaseState {
  symbol: string;
  side: TradeSide;
  orderId: string;
  qty: number;
  limitPrice: number;
  placedAt: number;
  repriceCount: number;
  maxReprices: number;
  timeoutMs: number;
  score: number;
  atr: number;
  slAtrMult: number;
  tp1AtrMult: number;
  tp2AtrMult: number;
  tp1CloseRatio: number;
}

export interface SlugRuntimeState {
  config: SlugConfig;
  configEpoch: number;
  openTrades: Map<string, SlugRuntimeTrade>;
  pendingChase: PendingChaseState | null;
  dailyTradeCount: number;
  dailyUtcDate: string;
  consecutiveLosses: number;
  cooldownUntil: number;
  lastCloseAt: number;
}

export interface SlugSizingParams {
  sizingBasisUsd: number;
  availableBalanceUsd: number;
  marginAllocationPct: number;
  riskPct: number;
  leverage: number;
  refPrice: number;
  stopLossPrice: number;
  slotMarginMultiplier?: number;
}

export interface SlugSizingResult {
  qty: number;
  marginUsd: number;
  notionalUsd: number;
  marginAllocationPct: number;
  blockedReason: string | null;
}

export interface SlugMarketTick {
  symbol: string;
  markPrice: number;
  atr: number;
  bbo?: VirtualBbo;
  nowMs: number;
}

export function getUtcDateString(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function createInitialSlugRuntimeState(opts: {
  variantId: string;
  regimeId: YolRegimeId;
  configEpoch?: number;
  marginAllocationPct?: number;
  riskPct?: number;
  maxDailyTrades?: number;
  tp1CloseRatio?: number;
  consensusThreshold?: number;
  slAtrMult?: number;
  tp1AtrMult?: number;
  tp2AtrMult?: number;
  nowMs?: number;
}): SlugRuntimeState {
  const nowMs = opts.nowMs ?? Date.now();
  const bounds = clampSlugBounds({
    marginAllocationPct: opts.marginAllocationPct,
    riskPct: opts.riskPct,
    maxDailyTrades: opts.maxDailyTrades,
  });
  return {
    config: {
      variantId: opts.variantId,
      regimeId: opts.regimeId,
      name: opts.variantId,
      description: '',
      enabled: true,
      consensusThreshold: opts.consensusThreshold ?? 74,
      leverage: bounds.leverage,
      marginAllocationPct: bounds.marginAllocationPct,
      riskPct: bounds.riskPct,
      maxDailyTrades: bounds.maxDailyTrades,
      slAtrMult: opts.slAtrMult ?? 2.0,
      tp1AtrMult: opts.tp1AtrMult ?? 3.0,
      tp2AtrMult: opts.tp2AtrMult ?? 5.5,
      tp1CloseRatio: opts.tp1CloseRatio ?? 0.5,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      configEpoch: opts.configEpoch ?? 1,
      editedAt: null,
    },
    configEpoch: opts.configEpoch ?? 1,
    openTrades: new Map(),
    pendingChase: null,
    dailyTradeCount: 0,
    dailyUtcDate: getUtcDateString(nowMs),
    consecutiveLosses: 0,
    cooldownUntil: 0,
    lastCloseAt: 0,
  };
}

/**
 * Shared stateless execution brain used by both Live AutoPilotManager and all Virtual Slugs / TWIN.
 */
export class SlugExecutionEngine {
  private readonly watchdogSlBufferPct: number;
  private readonly circuitBreakerLosses: number;
  private readonly circuitBreakerCooldownMs: number;

  constructor(opts?: {
    watchdogSlBufferPct?: number;
    circuitBreakerLosses?: number;
    circuitBreakerCooldownMs?: number;
  }) {
    this.watchdogSlBufferPct = opts?.watchdogSlBufferPct ?? 0.0003;
    this.circuitBreakerLosses = opts?.circuitBreakerLosses ?? 2;
    this.circuitBreakerCooldownMs = opts?.circuitBreakerCooldownMs ?? 3_600_000;
  }

  public canOpenForDailyLimit(state: SlugRuntimeState, nowMs: number): boolean {
    const today = getUtcDateString(nowMs);
    if (state.dailyUtcDate !== today) {
      state.dailyUtcDate = today;
      state.dailyTradeCount = 0;
    }
    return state.dailyTradeCount < state.config.maxDailyTrades;
  }

  public getActivePositionCount(state: SlugRuntimeState): number {
    return state.openTrades.size + (state.pendingChase ? 1 : 0);
  }

  public bumpRuntimeEpoch(
    state: SlugRuntimeState,
    patch: {
      configEpoch: number;
      marginAllocationPct?: number;
      riskPct?: number;
      maxDailyTrades?: number;
      consensusThreshold?: number;
      slAtrMult?: number;
      tp1AtrMult?: number;
      tp2AtrMult?: number;
      tp1CloseRatio?: number;
    },
    nowMs: number
  ): void {
    const bounds = clampSlugBounds({
      marginAllocationPct: patch.marginAllocationPct ?? state.config.marginAllocationPct,
      riskPct: patch.riskPct ?? state.config.riskPct,
      maxDailyTrades: patch.maxDailyTrades ?? state.config.maxDailyTrades,
    });
    state.configEpoch = patch.configEpoch;
    state.config = {
      ...state.config,
      ...bounds,
      consensusThreshold: patch.consensusThreshold ?? state.config.consensusThreshold,
      slAtrMult: patch.slAtrMult ?? state.config.slAtrMult,
      tp1AtrMult: patch.tp1AtrMult ?? state.config.tp1AtrMult,
      tp2AtrMult: patch.tp2AtrMult ?? state.config.tp2AtrMult,
      tp1CloseRatio: patch.tp1CloseRatio ?? state.config.tp1CloseRatio,
      configEpoch: patch.configEpoch,
      editedAt: nowMs,
    };
  }

  public computeSizing(params: SlugSizingParams): SlugSizingResult {
    const {
      sizingBasisUsd,
      availableBalanceUsd,
      marginAllocationPct,
      riskPct,
      leverage,
      refPrice,
      stopLossPrice,
      slotMarginMultiplier = 1,
    } = params;

    if (sizingBasisUsd <= 0 || refPrice <= 0) {
      return { qty: 0, marginUsd: 0, notionalUsd: 0, marginAllocationPct: 0, blockedReason: 'INVALID_INPUT' };
    }

    // 20% wallet reserve airbag
    const spendable = Math.max(0, availableBalanceUsd - sizingBasisUsd * 0.2);
    if (availableBalanceUsd < sizingBasisUsd * 0.2 || spendable < 5) {
      return { qty: 0, marginUsd: 0, notionalUsd: 0, marginAllocationPct: 0, blockedReason: 'AIRBAG_RESERVE' };
    }

    const bounds = clampSlugBounds({ marginAllocationPct, riskPct, leverage });
    const targetMarginUsd = (sizingBasisUsd * (bounds.marginAllocationPct / 100)) * slotMarginMultiplier;
    let marginUsd = Math.min(targetMarginUsd, spendable);

    const slDistPct = Math.abs(refPrice - stopLossPrice) / refPrice;
    if (slDistPct <= 0) {
      return { qty: 0, marginUsd: 0, notionalUsd: 0, marginAllocationPct: 0, blockedReason: 'ZERO_SL_DIST' };
    }

    const targetRiskUsd = Math.max(10, sizingBasisUsd * (bounds.riskPct / 100) * slotMarginMultiplier);
    const riskCappedNotional = targetRiskUsd / slDistPct;
    const notionalUsd = Math.min(marginUsd * bounds.leverage, riskCappedNotional);
    if (notionalUsd < marginUsd * bounds.leverage) {
      marginUsd = Number((notionalUsd / bounds.leverage).toFixed(2));
    }

    const qty = Number((notionalUsd / refPrice).toFixed(4));
    const effectiveMarginPct = Number(((marginUsd / sizingBasisUsd) * 100).toFixed(2));
    return {
      qty,
      marginUsd,
      notionalUsd: Number(notionalUsd.toFixed(2)),
      marginAllocationPct: effectiveMarginPct,
      blockedReason: qty > 0 ? null : 'MIN_QTY',
    };
  }

  public computeSlTpLevels(
    refPrice: number,
    side: TradeSide,
    atr: number,
    cfg: Pick<SlugConfig, 'slAtrMult' | 'tp1AtrMult' | 'tp2AtrMult'>
  ): { stopLoss: number; tp1: number; tp2: number } {
    const safeAtr = Math.max(atr, refPrice * 0.002);
    const rawSlDist = Math.max(safeAtr * (cfg.slAtrMult ?? 2.0), refPrice * 0.01);
    const slDist = Math.min(rawSlDist, refPrice * 0.03);
    const cappedAtr = Math.min(safeAtr, slDist / Math.max(0.5, cfg.slAtrMult ?? 2.0));
    const tp1Dist = Math.max(cappedAtr * (cfg.tp1AtrMult ?? 3.0), slDist * 1.5);
    const tp2Dist = Math.max(cappedAtr * (cfg.tp2AtrMult ?? 5.5), slDist * 2.5);

    if (side === 'BUY') {
      return {
        stopLoss: Number((refPrice - slDist).toFixed(4)),
        tp1: Number((refPrice + tp1Dist).toFixed(4)),
        tp2: Number((refPrice + tp2Dist).toFixed(4)),
      };
    }
    return {
      stopLoss: Number((refPrice + slDist).toFixed(4)),
      tp1: Number((refPrice - tp1Dist).toFixed(4)),
      tp2: Number((refPrice - tp2Dist).toFixed(4)),
    };
  }

  public canEvaluateEntry(
    state: SlugRuntimeState,
    snapshot: ConfluenceSnapshot,
    nowMs: number
  ): boolean {
    if (!state.config.enabled) return false;
    if (nowMs < state.cooldownUntil) return false;
    if (!this.canOpenForDailyLimit(state, nowMs)) return false;

    const maxConcurrent = state.config.maxConcurrentPositions ?? 2;
    const activeCount = this.getActivePositionCount(state);
    if (activeCount >= maxConcurrent) return false;

    if (activeCount >= 1 && (state.config.requireProtectedForSlot2 ?? true)) {
      const hasUnprotected = Array.from(state.openTrades.values()).some(
        (t) => t.is_breakeven !== 1 && t.tp1_hit !== 1
      );
      if (hasUnprotected) return false;
    }

    const threshold =
      activeCount === 1
        ? Math.max(state.config.consensusThreshold + 12, state.config.slot2MinScore ?? 72)
        : state.config.consensusThreshold;

    if (state.config.allowedSymbols && state.config.allowedSymbols.length > 0) {
      if (!state.config.allowedSymbols.includes(snapshot.symbol)) return false;
    }

    return evaluateSlugConsensus(snapshot, threshold, state.config.minDirectionalVotes ?? 0);
  }

  /**
   * Non-blocking tick-driven chasing step shared by Live & Virtual paths.
   */
  public async stepChase(
    state: SlugRuntimeState,
    nowMs: number,
    bbo: VirtualBbo,
    broker: BrokerAdapter
  ): Promise<{ status: 'IDLE' | 'PENDING' | 'FILLED' | 'CANCELED'; fillPrice?: number; qty?: number }> {
    const chase = state.pendingChase;
    if (!chase) return { status: 'IDLE' };

    const ord = await broker.getOrder?.(chase.symbol, chase.orderId);
    if (ord && ord.status === 'FILLED' && ord.executedQty > 0) {
      state.pendingChase = null;
      return { status: 'FILLED', fillPrice: ord.avgPrice, qty: ord.executedQty };
    }

    if (nowMs - chase.placedAt >= chase.timeoutMs) {
      await broker.cancelOrder(chase.symbol, chase.orderId, false).catch(() => false);
      state.pendingChase = null;
      return { status: 'CANCELED' };
    }

    if (chase.repriceCount < chase.maxReprices && broker.modifyOrder) {
      const targetLimit =
        chase.side === 'BUY'
          ? Math.min(bbo.bestBid, bbo.bestAsk - Math.max(0.0001, bbo.bestAsk * 0.0001))
          : Math.max(bbo.bestAsk, bbo.bestBid + Math.max(0.0001, bbo.bestBid * 0.0001));
      const drift = Math.abs(targetLimit - chase.limitPrice) / chase.limitPrice;
      if (drift > 0.0005) {
        try {
          await broker.modifyOrder(chase.symbol, chase.orderId, targetLimit, chase.qty, chase.side);
          chase.limitPrice = targetLimit;
          chase.repriceCount += 1;
        } catch {
          // Ignore transient PostOnly rejection on reprice; keep resting
        }
      }
    }

    return { status: 'PENDING' };
  }

  public async manageOpenPosition(
    state: SlugRuntimeState,
    trade: SlugRuntimeTrade,
    tick: SlugMarketTick,
    broker: BrokerAdapter
  ): Promise<{ closed: boolean; exitReason?: string; realizedPnlUsd?: number }> {
    const isLong = trade.side === 'BUY';
    const markPrice = tick.markPrice;

    if (isLong) {
      if (markPrice > trade.peak_price) trade.peak_price = markPrice;
      if (markPrice < trade.worst_price) trade.worst_price = markPrice;
    } else {
      if (markPrice < trade.peak_price) trade.peak_price = markPrice;
      if (markPrice > trade.worst_price) trade.worst_price = markPrice;
    }

    // 1. Watchdog SL parity (+-0.03% buffer)
    const slHit = isLong
      ? markPrice <= trade.stop_loss * (1 + this.watchdogSlBufferPct)
      : markPrice >= trade.stop_loss * (1 - this.watchdogSlBufferPct);
    if (slHit) {
      await broker.closePosition(trade.symbol, trade.remaining_qty).catch(() => {});
      const pnl = isLong
        ? (markPrice - trade.entry_price) * trade.remaining_qty
        : (trade.entry_price - markPrice) * trade.remaining_qty;
      trade.realized_pnl_usd = (trade.partial_realized_pnl_usd ?? 0) + pnl;
      trade.remaining_qty = 0;
      trade.status = 'CLOSED';
      trade.exit_price = markPrice;
      trade.exit_reason = trade.is_breakeven ? 'BREAKEVEN' : 'STOP_LOSS';
      trade.closed_at = tick.nowMs;
      state.openTrades.delete(trade.id);
      this.recordClosedTradeOutcome(state, trade.realized_pnl_usd, trade.fees_usd, tick.nowMs);
      return { closed: true, exitReason: trade.exit_reason, realizedPnlUsd: trade.realized_pnl_usd };
    }

    // 2. TP1 partial close honoring tp1CloseRatio
    const tp1Hit = isLong ? markPrice >= trade.tp1 : markPrice <= trade.tp1;
    if (!trade.tp1_hit && tp1Hit) {
      const ratio = trade.tp1CloseRatio ?? state.config.tp1CloseRatio ?? 0.5;
      const closeQty = Number((trade.remaining_qty * ratio).toFixed(4));
      if (closeQty > 0) {
        await broker.closePosition(trade.symbol, closeQty).catch(() => {});
        const partialPnl = isLong
          ? (trade.tp1 - trade.entry_price) * closeQty
          : (trade.entry_price - trade.tp1) * closeQty;
        trade.partial_realized_pnl_usd = (trade.partial_realized_pnl_usd ?? 0) + partialPnl;
        trade.remaining_qty = Number((trade.remaining_qty - closeQty).toFixed(4));
        trade.tp1_hit = 1;
        trade.is_breakeven = 1;
        const beOffset = trade.entry_price * 0.001;
        trade.stop_loss = isLong ? trade.entry_price + beOffset : trade.entry_price - beOffset;
        await broker.moveToBreakeven(trade.symbol, trade.stop_loss, trade.slAlgoId).catch(() => {});
        trade.status = 'PARTIALLY_CLOSED';
      }
    }

    // 3. TP2 full close
    const tp2Hit = isLong ? markPrice >= trade.tp2 : markPrice <= trade.tp2;
    if (tp2Hit && trade.remaining_qty > 0) {
      await broker.closePosition(trade.symbol, trade.remaining_qty).catch(() => {});
      const pnl = isLong
        ? (trade.tp2 - trade.entry_price) * trade.remaining_qty
        : (trade.entry_price - trade.tp2) * trade.remaining_qty;
      trade.realized_pnl_usd = (trade.partial_realized_pnl_usd ?? 0) + pnl;
      trade.remaining_qty = 0;
      trade.status = 'CLOSED';
      trade.exit_price = trade.tp2;
      trade.exit_reason = 'TP2';
      trade.closed_at = tick.nowMs;
      state.openTrades.delete(trade.id);
      this.recordClosedTradeOutcome(state, trade.realized_pnl_usd, trade.fees_usd, tick.nowMs);
      return { closed: true, exitReason: 'TP2', realizedPnlUsd: trade.realized_pnl_usd };
    }

    return { closed: false };
  }

  public recordClosedTradeOutcome(
    state: SlugRuntimeState,
    realizedPnlUsd: number,
    feesUsd: number,
    nowMs: number
  ): void {
    state.lastCloseAt = nowMs;
    const netPnl = realizedPnlUsd - feesUsd;
    if (netPnl < 0) {
      state.consecutiveLosses += 1;
      if (state.consecutiveLosses >= this.circuitBreakerLosses) {
        state.cooldownUntil = nowMs + this.circuitBreakerCooldownMs;
      }
    } else {
      state.consecutiveLosses = 0;
    }
  }
}
