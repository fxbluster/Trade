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
import { computeSlTpLevels as computeQuantSlTpLevels } from '../quant/slTpGeometry.js';
import {
  DEFAULT_SYMBOL_RULES,
  snapPriceToTick,
  snapQuantityToStep,
} from '../exchange/binanceClient.js';
import { computeMakerChasePrice } from './chasingExecutionEngine.js';

export interface SlugEntryGateResult {
  allowed: boolean;
  side: TradeSide | null;
  weightedScore: number;
  slotMarginMultiplier: number;
  blockReason: string | null;
}

export interface SlugRuntimeTrade extends ShadowTradeRecord {
  configEpoch: number;
  tp1CloseRatio?: number;
  beTriggerAtrMult?: number;
  beMinPct?: number;
  slAlgoId?: string;
  oppositeConsensusCount?: number;
  oppositeFirstSeenAt?: number;
}

export interface PendingChaseState {
  symbol: string;
  side: TradeSide;
  orderId: string;
  qty: number;
  limitPrice: number;
  anchorPrice?: number;
  leverage?: number;
  tickSize?: number;
  clusters?: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>;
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
  lastCloseAtBySymbol?: Map<string, number>;
  lastSlAtBySymbol?: Map<string, number>;
}

export interface SlugSizingParams {
  sizingBasisUsd: number;
  accountSizeUsd?: number;
  availableBalanceUsd: number;
  marginAllocationPct: number;
  riskPct: number;
  leverage: number;
  refPrice: number;
  stopLossPrice: number;
  slotMarginMultiplier?: number;
  maxPerTradeRiskUsd?: number;
  stepSize?: number;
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
  hasRealL2?: boolean;
  openPrice15m?: number;
  eventBlackoutDecision?: 'HOLD' | 'MOVE_TO_BREAKEVEN' | 'UNWIND' | null;
  snapshot?: ConfluenceSnapshot | null;
  oppositeExitEnabled?: boolean;
  oppositePersistenceMs?: number;
  nowMs: number;
}

export function resetSlugRuntimeCounters(state: SlugRuntimeState, nowMs: number): void {
  state.openTrades.clear();
  state.pendingChase = null;
  state.dailyTradeCount = 0;
  state.dailyUtcDate = getUtcDateString(nowMs);
  state.consecutiveLosses = 0;
  state.cooldownUntil = 0;
  state.lastCloseAt = 0;
  state.lastCloseAtBySymbol = new Map();
  state.lastSlAtBySymbol = new Map();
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
      reentryCooldownMs: 180_000,
      slLockoutMs: 300_000,
      oppositeExitEnabled: true,
      trailingGivebackEnabled: true,
      trailingGivebackPct: 0.35,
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
    lastCloseAtBySymbol: new Map(),
    lastSlAtBySymbol: new Map(),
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
      accountSizeUsd,
      availableBalanceUsd,
      marginAllocationPct,
      riskPct,
      leverage,
      refPrice,
      stopLossPrice,
      slotMarginMultiplier = 1,
      maxPerTradeRiskUsd,
      stepSize,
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

    const slDistAbs = Math.abs(refPrice - stopLossPrice);
    const slDistPct = slDistAbs / refPrice;
    if (slDistPct <= 0) {
      return { qty: 0, marginUsd: 0, notionalUsd: 0, marginAllocationPct: 0, blockedReason: 'ZERO_SL_DIST' };
    }

    const targetRiskUsd = Math.max(10, sizingBasisUsd * (bounds.riskPct / 100) * slotMarginMultiplier);
    const riskCappedNotional = targetRiskUsd / slDistPct;
    let notionalUsd = Math.min(marginUsd * bounds.leverage, riskCappedNotional);
    if (notionalUsd < marginUsd * bounds.leverage) {
      marginUsd = Number((notionalUsd / bounds.leverage).toFixed(2));
    }

    let qty = Number((notionalUsd / refPrice).toFixed(4));

    // Dynamic PropFirm per-trade max risk clamp (0.5% of accountSizeUsd => $25 on $5K, $250 on $50K)
    const effectiveMaxRiskUsd =
      maxPerTradeRiskUsd ?? Number((((accountSizeUsd ?? sizingBasisUsd) * 0.005)).toFixed(2));
    if (effectiveMaxRiskUsd > 0 && qty * slDistAbs > effectiveMaxRiskUsd) {
      qty = Number((effectiveMaxRiskUsd / slDistAbs).toFixed(4));
    }

    if (stepSize && stepSize > 0) {
      qty = snapQuantityToStep(qty, stepSize);
    }

    notionalUsd = Number((qty * refPrice).toFixed(2));
    marginUsd = Number((notionalUsd / bounds.leverage).toFixed(2));
    const effectiveMarginPct = Number(((marginUsd / sizingBasisUsd) * 100).toFixed(2));
    return {
      qty,
      marginUsd,
      notionalUsd,
      marginAllocationPct: effectiveMarginPct,
      blockedReason: qty > 0 ? null : 'MIN_QTY',
    };
  }

  public computeSlTpLevels(
    refPrice: number,
    side: TradeSide,
    atr: number,
    cfg: Pick<SlugConfig, 'slAtrMult' | 'tp1AtrMult' | 'tp2AtrMult'> & { leverage?: number },
    opts?: { clusters?: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>; useClusterTp1?: boolean }
  ): { stopLoss: number; tp1: number; tp2: number } {
    return computeQuantSlTpLevels({
      anchorPrice: refPrice,
      side,
      atr,
      leverage: cfg.leverage ?? 10,
      clusters: opts?.clusters,
      useClusterTp1: opts?.useClusterTp1 ?? false,
      slAtrMult: cfg.slAtrMult,
      tp1AtrMult: cfg.tp1AtrMult,
      tp2AtrMult: cfg.tp2AtrMult,
    });
  }

  public getSlotMarginMultiplier(state: SlugRuntimeState): number {
    const activeCount = this.getActivePositionCount(state);
    if (activeCount === 1) return 0.75;
    if (activeCount === 2) return 0.35;
    return 1.0;
  }

  public isL2BookStale(markPrice: number, bbo?: VirtualBbo, hasRealL2?: boolean): boolean {
    if (!hasRealL2 || !bbo || !(markPrice > 0)) return false;
    if (!(bbo.bestBid > 0) || !(bbo.bestAsk > 0)) return false;
    const midBbo = (bbo.bestBid + bbo.bestAsk) / 2;
    return Math.abs(midBbo - markPrice) / markPrice > 0.0015;
  }

  public evaluateEntryGate(
    state: SlugRuntimeState,
    snapshot: ConfluenceSnapshot,
    nowMs: number,
    opts?: { markPrice?: number; openPrice15m?: number; propFirmAllowed?: boolean }
  ): SlugEntryGateResult {
    const slotMarginMultiplier = this.getSlotMarginMultiplier(state);
    const deny = (blockReason: string, weightedScore: number = snapshot?.compositeScore ?? 0, side: TradeSide | null = null): SlugEntryGateResult => ({
      allowed: false,
      side,
      weightedScore,
      slotMarginMultiplier,
      blockReason,
    });

    if (!state.config.enabled) return deny('DISABLED');
    if (opts?.propFirmAllowed === false) return deny('PROPFIRM_HALT');
    if (nowMs < state.cooldownUntil) return deny('COOLDOWN_ACTIVE');
    if (!this.canOpenForDailyLimit(state, nowMs)) return deny('BLOCKED_SESSION_TRADE_CAP');

    const maxConcurrent = state.config.maxConcurrentPositions ?? 2;
    const activeCount = this.getActivePositionCount(state);
    if (activeCount >= maxConcurrent) return deny('MAX_CONCURRENT_POSITIONS');

    const symUpper = snapshot.symbol.toUpperCase();
    const slLockoutMs = state.config.slLockoutMs ?? 300_000;
    const lastSlAt = state.lastSlAtBySymbol?.get(symUpper) ?? 0;
    if (slLockoutMs > 0 && lastSlAt > 0 && nowMs - lastSlAt < slLockoutMs) {
      return deny('SL_LOCKOUT');
    }

    const reentryMs = state.config.reentryCooldownMs ?? 180_000;
    if (reentryMs > 0) {
      if (activeCount === 0) {
        if (state.lastCloseAt > 0 && nowMs - state.lastCloseAt < reentryMs) {
          return deny('REENTRY_LOCKOUT');
        }
      } else {
        const symLastClose = state.lastCloseAtBySymbol?.get(symUpper) ?? 0;
        if (symLastClose > 0 && nowMs - symLastClose < reentryMs) {
          return deny('REENTRY_LOCKOUT');
        }
      }
    }

    // Direction resolution: strict recommendedAction (or action in test stubs), recovering from consensusBias ONLY when COUNTER_IMPULSE_GUARD forced WAIT
    const rawAct = snapshot.recommendedAction ?? (snapshot as any).action;
    let side: TradeSide | null = null;
    if (rawAct === 'BUY' || rawAct === 'STRONG_BUY') {
      side = 'BUY';
    } else if (rawAct === 'SELL' || rawAct === 'STRONG_SELL') {
      side = 'SELL';
    } else if (snapshot.blockReason === 'COUNTER_IMPULSE_GUARD') {
      if (snapshot.consensusBias === 'BULLISH') side = 'BUY';
      else if (snapshot.consensusBias === 'BEARISH') side = 'SELL';
    }
    if (!side) return deny('NO_ACTIONABLE_SIGNAL');

    let score = snapshot.compositeScore ?? 0;
    if (state.config.pillarWeights && snapshot.pillars?.length > 0) {
      let wSum = 0;
      let totalW = 0;
      for (const p of snapshot.pillars) {
        const w = state.config.pillarWeights[p.id] ?? 0;
        if (w > 0) {
          const isOpposite =
            (side === 'BUY' && p.bias === 'BEARISH') ||
            (side === 'SELL' && p.bias === 'BULLISH');
          const effectivePillarScore = isOpposite
            ? 0
            : p.bias === 'NEUTRAL'
            ? Math.min(p.score, 50)
            : p.score;
          wSum += effectivePillarScore * w;
          totalW += w;
        }
      }
      if (totalW > 0) {
        score = Number((wSum / totalW).toFixed(1));
      }
    }

    if (
      state.config.counterImpulseGuardPct !== undefined &&
      opts?.markPrice &&
      opts.markPrice > 0 &&
      opts.openPrice15m &&
      opts.openPrice15m > 0
    ) {
      const impulsePct = (opts.markPrice - opts.openPrice15m) / opts.openPrice15m;
      const isCounterImpulse =
        (side === 'SELL' && impulsePct >= state.config.counterImpulseGuardPct) ||
        (side === 'BUY' && impulsePct <= -state.config.counterImpulseGuardPct);
      if (isCounterImpulse) {
        return deny('COUNTER_IMPULSE_GUARD', score, side);
      }
    }

    const symMinScore = state.config.symbolMinScores?.[symUpper];
    if (symMinScore !== undefined && score < symMinScore) {
      return deny(`SYMBOL_MIN_SCORE_${symUpper}`, score, side);
    }

    if (state.config.allowedSymbols && state.config.allowedSymbols.length > 0) {
      if (!state.config.allowedSymbols.includes(symUpper)) {
        return deny('SYMBOL_NOT_ALLOWED', score, side);
      }
    }

    if (state.config.counterMomentumSellMinScore !== undefined && side === 'SELL') {
      const pillars = snapshot.pillars ?? [];
      const momPillar = pillars.find((p) => p.id === 'MOMENTUM_RVOL');
      const cvdPillar = pillars.find((p) => p.id === 'CVD_ABSORPTION');
      if (momPillar?.bias === 'BULLISH' && cvdPillar?.bias !== 'BEARISH') {
        if (score < state.config.counterMomentumSellMinScore) {
          return deny('ANTI_IMPULSE_SELL_BLOCKED', score, side);
        }
      }
    }

    if (state.config.macroCounterTrendMinScore !== undefined) {
      const pillars = snapshot.pillars ?? [];
      const macroPillar = pillars.find((p) => p.id === 'MACRO_REGIME');
      const isCounterMacro =
        (side === 'SELL' && macroPillar?.bias === 'BULLISH') ||
        (side === 'BUY' && macroPillar?.bias === 'BEARISH');
      if (isCounterMacro && score < state.config.macroCounterTrendMinScore) {
        return deny('MACRO_COUNTER_TREND_BLOCKED', score, side);
      }
    }

    const baseThreshold = state.config.consensusThreshold;
    const threshold =
      activeCount === 1
        ? Math.max(baseThreshold + 2, state.config.slot2MinScore ?? 72)
        : activeCount === 2
        ? Math.max(baseThreshold + 20, 80)
        : baseThreshold;

    if (activeCount >= 1 && (state.config.requireProtectedForSlot2 ?? true)) {
      const hasProtected = Array.from(state.openTrades.values()).some(
        (t) => t.is_breakeven === 1 || t.trailing_stop_active === 1 || t.tp1_hit === 1
      );
      if (!hasProtected) return deny('WAIT_SLOT1_PROTECTED', score, side);
    }

    const effectiveSnap =
      score !== (snapshot.compositeScore ?? 0)
        ? { ...snapshot, compositeScore: score }
        : snapshot;
    if (!evaluateSlugConsensus(effectiveSnap, threshold, state.config.minDirectionalVotes ?? 0)) {
      if (snapshot.blockReason && snapshot.blockReason !== 'COUNTER_IMPULSE_GUARD') {
        return deny(snapshot.blockReason, score, side);
      }
      if (activeCount === 1 && score < threshold) {
        return deny('SLOT2_SCORE', score, side);
      }
      return deny('CONSENSUS_NOT_MET', score, side);
    }

    return {
      allowed: true,
      side,
      weightedScore: score,
      slotMarginMultiplier,
      blockReason: null,
    };
  }

  public canEvaluateEntry(
    state: SlugRuntimeState,
    snapshot: ConfluenceSnapshot,
    nowMs: number,
    opts?: { markPrice?: number; openPrice15m?: number; propFirmAllowed?: boolean }
  ): boolean {
    return this.evaluateEntryGate(state, snapshot, nowMs, opts).allowed;
  }

  /**
   * Non-blocking tick-driven chasing step shared by Live & Virtual paths.
   */
  public async stepChase(
    state: SlugRuntimeState,
    nowMs: number,
    markPriceOrBbo: number | VirtualBbo,
    bboOrBroker: VirtualBbo | BrokerAdapter,
    brokerArg?: BrokerAdapter
  ): Promise<{
    status: 'IDLE' | 'PENDING' | 'FILLED' | 'CANCELED';
    fillPrice?: number;
    qty?: number;
    isMaker?: boolean;
  }> {
    const chase = state.pendingChase;
    if (!chase) return { status: 'IDLE' };

    // Backward-compatible overload: (state, nowMs, bbo, broker) OR (state, nowMs, markPrice, bbo, broker)
    let markPrice: number;
    let bbo: VirtualBbo;
    let broker: BrokerAdapter;
    if (typeof markPriceOrBbo === 'number') {
      markPrice = markPriceOrBbo;
      bbo = bboOrBroker as VirtualBbo;
      broker = brokerArg!;
    } else {
      bbo = markPriceOrBbo;
      markPrice = (bbo.bestBid + bbo.bestAsk) / 2;
      broker = bboOrBroker as BrokerAdapter;
    }

    const ord = await broker.getOrder?.(chase.symbol, chase.orderId);
    if (ord && ord.status === 'FILLED' && ord.executedQty > 0) {
      state.pendingChase = null;
      return { status: 'FILLED', fillPrice: ord.avgPrice, qty: ord.executedQty, isMaker: true };
    }

    const symUpper = chase.symbol.toUpperCase();
    const tickSize = chase.tickSize ?? DEFAULT_SYMBOL_RULES[symUpper]?.tickSize ?? 0.01;
    const anchorPrice = chase.anchorPrice ?? chase.limitPrice;
    const targetLimit = computeMakerChasePrice(chase.side, bbo, tickSize);

    // 0.20% runaway guard matching ChasingExecutionEngine (cancels before IOC fallback)
    if (anchorPrice > 0 && Math.abs(targetLimit - anchorPrice) / anchorPrice > 0.002) {
      await broker.cancelOrder(chase.symbol, chase.orderId, false).catch(() => false);
      state.pendingChase = null;
      return { status: 'CANCELED' };
    }

    if (nowMs - chase.placedAt >= chase.timeoutMs) {
      await broker.cancelOrder(chase.symbol, chase.orderId, false).catch(() => false);
      state.pendingChase = null;

      // Controlled LIMIT IOC taker fallback matching AutoPilotManager (weighted score >= 75, <= 0.25% anchor slippage)
      if (chase.score >= 75 && markPrice > 0) {
        const refBbo =
          chase.side === 'BUY'
            ? Math.max(bbo.bestAsk, markPrice)
            : Math.min(bbo.bestBid, markPrice);
        const iocLimitPrice = snapPriceToTick(
          chase.side === 'BUY' ? refBbo * 1.001 : refBbo * 0.999,
          tickSize
        );
        const slippageFromAnchor =
          anchorPrice > 0 ? Math.abs(iocLimitPrice - anchorPrice) / anchorPrice : 0;
        if (slippageFromAnchor <= 0.0025 && iocLimitPrice > 0) {
          const leverage = chase.leverage ?? state.config.leverage ?? 10;
          try {
            const iocRes = await broker.openOrder({
              symbol: chase.symbol,
              side: chase.side,
              orderType: 'LIMIT',
              timeInForce: 'IOC',
              limitPrice: iocLimitPrice,
              marginUsd: (chase.qty * iocLimitPrice) / leverage,
              leverage,
              quantity: chase.qty,
            });
            if (iocRes.executedQty > 0) {
              return {
                status: 'FILLED',
                fillPrice: iocRes.avgPrice > 0 ? iocRes.avgPrice : iocLimitPrice,
                qty: iocRes.executedQty,
                isMaker: false,
              };
            }
          } catch {
            // IOC fallback rejected; remain canceled
          }
        }
      }
      return { status: 'CANCELED' };
    }

    if (chase.repriceCount < chase.maxReprices && broker.modifyOrder) {
      const priceMoved = Math.abs(targetLimit - chase.limitPrice) >= tickSize * 0.5;
      if (priceMoved) {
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

  private async closeManagedTrade(
    state: SlugRuntimeState,
    trade: SlugRuntimeTrade,
    exitPrice: number,
    exitReason: string,
    nowMs: number,
    broker: BrokerAdapter
  ): Promise<{ closed: boolean; exitReason: string; realizedPnlUsd: number }> {
    const isLong = trade.side === 'BUY';
    const closeQty = trade.remaining_qty;
    await broker.closePosition(trade.symbol, closeQty).catch(() => {});
    const isMakerExit = exitReason === 'TP2' || exitReason === 'TP1';
    const exitFeeRate = isMakerExit ? 0.0002 : 0.00055;
    const exitFeeUsd = Number((closeQty * exitPrice * exitFeeRate).toFixed(4));
    trade.fees_usd = Number(((trade.fees_usd ?? 0) + exitFeeUsd).toFixed(4));

    const pnl = isLong
      ? (exitPrice - trade.entry_price) * closeQty
      : (trade.entry_price - exitPrice) * closeQty;
    trade.realized_pnl_usd = (trade.partial_realized_pnl_usd ?? 0) + pnl;
    trade.remaining_qty = 0;
    trade.status = 'CLOSED';
    trade.exit_price = exitPrice;
    trade.exit_reason = exitReason;
    trade.closed_at = nowMs;
    state.openTrades.delete(trade.id);
    const symUpper = trade.symbol.toUpperCase();
    if (!state.lastCloseAtBySymbol) state.lastCloseAtBySymbol = new Map();
    state.lastCloseAtBySymbol.set(symUpper, nowMs);
    if (exitReason === 'STOP_LOSS' || exitReason === 'WATCHDOG_STOP_LOSS') {
      if (!state.lastSlAtBySymbol) state.lastSlAtBySymbol = new Map();
      state.lastSlAtBySymbol.set(symUpper, nowMs);
    }
    this.recordClosedTradeOutcome(state, trade.realized_pnl_usd, trade.fees_usd, nowMs);
    return { closed: true, exitReason, realizedPnlUsd: trade.realized_pnl_usd };
  }

  public async manageOpenPosition(
    state: SlugRuntimeState,
    trade: SlugRuntimeTrade,
    tick: SlugMarketTick,
    broker: BrokerAdapter
  ): Promise<{ closed: boolean; exitReason?: string; realizedPnlUsd?: number }> {
    const isLong = trade.side === 'BUY';
    const markPrice = tick.markPrice;
    const atr = tick.atr > 0 ? tick.atr : trade.atr > 0 ? trade.atr : trade.entry_price * 0.005;
    const priceDecimals = trade.entry_price < 10 ? 4 : 2;
    const profitPerUnit = isLong ? markPrice - trade.entry_price : trade.entry_price - markPrice;

    if (isLong) {
      if (markPrice > trade.peak_price) {
        trade.peak_price = markPrice;
        trade.peak_mfe = Math.max(0, markPrice - trade.entry_price);
      }
      if (markPrice < trade.worst_price) trade.worst_price = markPrice;
    } else {
      if (markPrice < trade.peak_price) {
        trade.peak_price = markPrice;
        trade.peak_mfe = Math.max(0, trade.entry_price - markPrice);
      }
      if (markPrice > trade.worst_price) trade.worst_price = markPrice;
    }

    // 1. Watchdog SL parity (+-0.03% buffer beyond SL, matching AutoPilotManager)
    const slHit = isLong
      ? markPrice <= trade.stop_loss * (1 - this.watchdogSlBufferPct)
      : markPrice >= trade.stop_loss * (1 + this.watchdogSlBufferPct);
    if (slHit) {
      const reason = trade.is_breakeven ? 'BREAKEVEN' : 'STOP_LOSS';
      return this.closeManagedTrade(state, trade, markPrice, reason, tick.nowMs, broker);
    }

    // 1b. High-Impact Economic Event Blackout Window Unwind / Breakeven
    const minNetProfitSl = Number(
      (isLong ? trade.entry_price * 1.0035 : trade.entry_price * 0.9965).toFixed(priceDecimals)
    );
    if (tick.eventBlackoutDecision === 'UNWIND') {
      return this.closeManagedTrade(state, trade, markPrice, 'EVENT_BLACKOUT_UNWIND', tick.nowMs, broker);
    }
    if (tick.eventBlackoutDecision === 'MOVE_TO_BREAKEVEN' && trade.is_breakeven === 0) {
      trade.is_breakeven = 1;
      trade.stop_loss = minNetProfitSl;
      await broker.moveToBreakeven(trade.symbol, trade.stop_loss, trade.slAlgoId).catch(() => {});
    }

    // 2. Early Auto-Breakeven + net fee buffer (+-0.35%)
    if (trade.is_breakeven === 0) {
      const beTriggerAtrMult = trade.beTriggerAtrMult ?? state.config.beTriggerAtrMult ?? 1.8;
      const beMinPct = trade.beMinPct ?? state.config.beMinPct ?? 0.0085;
      const triggerThreshold = Math.max(beTriggerAtrMult * atr, trade.entry_price * beMinPct);
      if (profitPerUnit >= triggerThreshold) {
        trade.is_breakeven = 1;
        trade.stop_loss = minNetProfitSl;
        await broker.moveToBreakeven(trade.symbol, trade.stop_loss, trade.slAlgoId).catch(() => {});
      }
    }

    // 3. TP1 partial close honoring tp1CloseRatio + Post-TP1 Entry Lock (+-0.12%)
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
        const postTp1Sl = Number(
          (isLong ? trade.entry_price * 1.0012 : trade.entry_price * 0.9988).toFixed(priceDecimals)
        );
        const improves = isLong ? postTp1Sl > trade.stop_loss : postTp1Sl < trade.stop_loss;
        if (improves) {
          trade.stop_loss = postTp1Sl;
          await broker.moveToBreakeven(trade.symbol, trade.stop_loss, trade.slAlgoId).catch(() => {});
        }
        trade.status = 'PARTIALLY_CLOSED';
      }
    }

    // 4. TP2 full close
    const tp2Hit = isLong ? markPrice >= trade.tp2 : markPrice <= trade.tp2;
    if (tp2Hit && trade.remaining_qty > 0) {
      return this.closeManagedTrade(state, trade, trade.tp2, 'TP2', tick.nowMs, broker);
    }

    // 5. Giveback-Half Trailing Exit (default 35% pullback from peak once MFE >= max(2.5x ATR, 1.10%))
    const givebackEnabled = state.config.trailingGivebackEnabled !== false;
    const givebackPct = state.config.trailingGivebackPct ?? 0.35;
    const minTrailActivationMfe = Math.max(2.5 * atr, trade.entry_price * 0.011);
    if (givebackEnabled && trade.trailing_stop_active !== 1 && trade.peak_mfe >= minTrailActivationMfe) {
      trade.trailing_stop_active = 1;
    }
    if (givebackEnabled && trade.trailing_stop_active === 1 && trade.peak_mfe >= minTrailActivationMfe) {
      const givebackThreshold = givebackPct * trade.peak_mfe;
      const isGivebackTriggered = isLong
        ? markPrice <= trade.peak_price - givebackThreshold
        : markPrice >= trade.peak_price + givebackThreshold;
      if (isGivebackTriggered) {
        return this.closeManagedTrade(
          state,
          trade,
          markPrice,
          'TRAILING_GIVEBACK_HALF',
          tick.nowMs,
          broker
        );
      }
    }

    // 6. Dynamic Trailing Stop (1.0x ATR once PARTIALLY_CLOSED or profit >= 2.0x ATR)
    if (
      trade.trailing_stop_active !== 1 &&
      (trade.status === 'PARTIALLY_CLOSED' || profitPerUnit >= 2.0 * atr)
    ) {
      const trailDist = 1.0 * atr;
      const candidateSl = Number(
        (isLong ? trade.peak_price - trailDist : trade.peak_price + trailDist).toFixed(priceDecimals)
      );
      const validImprove = isLong
        ? candidateSl >= minNetProfitSl &&
          candidateSl > trade.stop_loss + 0.1 * atr &&
          candidateSl < markPrice - 0.2 * atr
        : candidateSl <= minNetProfitSl &&
          candidateSl < trade.stop_loss - 0.1 * atr &&
          candidateSl > markPrice + 0.2 * atr;
      if (validImprove) {
        trade.stop_loss = candidateSl;
        trade.is_breakeven = 1;
        await broker.moveToBreakeven(trade.symbol, trade.stop_loss, trade.slAlgoId).catch(() => {});
      }
    }

    // 7. Opposite-Confluence Reversal (480s hold guard, >= 78 opposite score for 60s, 0.15% deadband)
    const tradeAgeMs = tick.nowMs - (trade.opened_at ?? tick.nowMs);
    const oppositeEnabled =
      tick.oppositeExitEnabled ?? state.config.oppositeExitEnabled ?? true;
    if (oppositeEnabled && tick.snapshot && tradeAgeMs >= 480_000) {
      const snap = tick.snapshot;
      const oppositeBias = isLong ? 'BEARISH' : 'BULLISH';
      const isOpposite =
        snap.consensusMet &&
        (snap.compositeScore ?? 0) >= 78 &&
        snap.consensusBias === oppositeBias;
      const macroFlipped =
        (isLong && snap.macroRegime === 'MACRO_BEARISH') ||
        (!isLong && snap.macroRegime === 'MACRO_BULLISH');
      const smcPillar = snap.pillars?.find((p) => p.id === 'NATIVE_SMC');
      const smcFlipped = Boolean(smcPillar?.confirmed === true && smcPillar.bias === oppositeBias);
      const inDeadbandWithoutFlip =
        Math.abs(profitPerUnit) < trade.entry_price * 0.0015 && !macroFlipped && !smcFlipped;

      if (isOpposite && !inDeadbandWithoutFlip) {
        trade.oppositeConsensusCount = (trade.oppositeConsensusCount ?? 0) + 1;
        trade.oppositeFirstSeenAt = trade.oppositeFirstSeenAt ?? tick.nowMs;
        const persistenceMs = tick.oppositePersistenceMs ?? 60_000;
        if (
          trade.oppositeConsensusCount >= 2 &&
          tick.nowMs - trade.oppositeFirstSeenAt >= persistenceMs
        ) {
          return this.closeManagedTrade(
            state,
            trade,
            markPrice,
            'OPPOSITE_CONFLUENCE_REVERSAL',
            tick.nowMs,
            broker
          );
        }
      } else {
        trade.oppositeConsensusCount = 0;
        trade.oppositeFirstSeenAt = undefined;
      }
    }

    // 8. Stale Recovery (20m+) & Time-Decay Exit (8h+) when TP1 has not hit
    if (trade.status === 'OPEN' && trade.opened_at > 0) {
      const refSl =
        trade.initial_stop_loss && trade.initial_stop_loss > 0
          ? trade.initial_stop_loss
          : trade.stop_loss;
      const slDist = refSl > 0 ? Math.abs(trade.entry_price - refSl) : trade.entry_price * 0.01;
      const maxAdverseDist = isLong
        ? Math.max(0, trade.entry_price - trade.worst_price)
        : Math.max(0, trade.worst_price - trade.entry_price);
      const staleBePct = state.config.staleRecoveryBePct ?? 0.0045;
      const feeSafeBePrice = isLong
        ? trade.entry_price * (1 + staleBePct)
        : trade.entry_price * (1 - staleBePct);
      const recoveredToFeeSafeBe = isLong
        ? markPrice >= feeSafeBePrice
        : markPrice <= feeSafeBePrice;

      if (
        state.config.staleRecoveryEnabled !== false &&
        tradeAgeMs >= 20 * 60_000 &&
        maxAdverseDist >= Math.max(slDist * 0.5, trade.entry_price * 0.0015) &&
        recoveredToFeeSafeBe
      ) {
        return this.closeManagedTrade(
          state,
          trade,
          markPrice,
          'STALE_RECOVERY_EXIT',
          tick.nowMs,
          broker
        );
      }

      const timeDecayMs = state.config.timeDecayMs ?? 8 * 60 * 60_000;
      if (tradeAgeMs >= timeDecayMs && profitPerUnit >= -trade.entry_price * 0.0025 && tick.snapshot) {
        const snap = tick.snapshot;
        const thesisLost =
          !snap.consensusMet ||
          (snap.compositeScore ?? 0) < 55 ||
          (isLong && snap.consensusBias !== 'BULLISH') ||
          (!isLong && snap.consensusBias !== 'BEARISH');
        if (thesisLost) {
          return this.closeManagedTrade(
            state,
            trade,
            markPrice,
            'TIME_DECAY_EXIT',
            tick.nowMs,
            broker
          );
        }
      }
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
