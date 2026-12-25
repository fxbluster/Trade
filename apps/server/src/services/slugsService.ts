import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ConfluenceSnapshot,
  SlugConfig,
  SlugExecutionMode,
  SlugStats,
  TradeSide,
  YolRegimeId,
} from '@tradeos/shared';
import { clampSlugBounds } from '@tradeos/shared';
import { SlugsRepo } from '../db/sqlite.js';
import { VirtualBroker, type VirtualBbo } from '../exchange/virtualBroker.js';
import type { PaperDepthSnapshot } from '../exchange/localPaperAdapter.js';
import { REGIME_SHADOW_VARIANTS } from './shadowArenaService.js';
import { DEFAULT_SYMBOL_RULES } from '../exchange/binanceClient.js';
import { computeMakerChasePrice } from './chasingExecutionEngine.js';
import {
  SlugExecutionEngine,
  createInitialSlugRuntimeState,
  resetSlugRuntimeCounters,
  type SlugRuntimeState,
} from './slugExecutionEngine.js';

export interface SlugsTickExtra {
  hasRealL2?: boolean;
  openPrice15m?: number;
  clusters?: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>;
  eventBlackoutDecision?: 'HOLD' | 'MOVE_TO_BREAKEVEN' | 'UNWIND' | null;
}

const ALL_REGIMES: YolRegimeId[] = ['YOL_1_BULL', 'YOL_2_BEAR', 'YOL_3_CHOP', 'YOL_4_PANIC'];

export function computeShrinkagePf(
  grossProfit: number,
  grossLoss: number,
  activeAccountSizeUsd: number,
  riskPct: number,
  priorK: number = 6
): number {
  const priorAvgLoss = Math.max(1, activeAccountSizeUsd * (riskPct / 100));
  const num = grossProfit + priorK * priorAvgLoss;
  const den = grossLoss + priorK * priorAvgLoss;
  return den > 0 ? Number((num / den).toFixed(3)) : 1.0;
}

/**
 * Manages the 40-Slug pool (10 per Yol) + 1 silent TWIN for the active CANLI Slug.
 * Shares 1x per-tick pre-computed Confluence/ATR/BBO/Depth across the active Yol's Slugs.
 */
export interface ActiveSymbolExposure {
  hasOpenBuy: boolean;
  hasOpenSell: boolean;
  hasPendingChase: boolean;
  triggerPrices: number[];
}

export class SlugsService {
  public readonly slugsRepo: SlugsRepo;
  public readonly engine = new SlugExecutionEngine();
  private readonly states = new Map<string, SlugRuntimeState>();
  private readonly virtualBrokers = new Map<string, VirtualBroker>();
  private readonly twinBroker: VirtualBroker;
  private twinState: SlugRuntimeState | null = null;
  private activeRegime: YolRegimeId = 'YOL_3_CHOP';
  private canliByRegime = new Map<YolRegimeId, string>();
  private getAccountSizeUsdFn: () => number;
  private nowFn: () => number;
  private shouldDeferEntryFn?: (symbol: string, score: number) => boolean;
  private canOpenPropFirmTradeFn: () => boolean;
  private latestMarkPriceBySymbol = new Map<string, number>();
  private readonly tickChains = new Map<string, Promise<void>>();

  constructor(
    db: DatabaseSync,
    opts?: {
      getAccountSizeUsd?: () => number;
      nowMs?: () => number;
      shouldDeferEntry?: (symbol: string, score: number) => boolean;
      canOpenPropFirmTrade?: () => boolean;
    }
  ) {
    this.slugsRepo = new SlugsRepo(db);
    this.getAccountSizeUsdFn = opts?.getAccountSizeUsd ?? (() => 5000);
    this.nowFn = opts?.nowMs ?? (() => Date.now());
    this.shouldDeferEntryFn = opts?.shouldDeferEntry;
    this.canOpenPropFirmTradeFn = opts?.canOpenPropFirmTrade ?? (() => true);
    this.twinBroker = new VirtualBroker({
      initialBalanceUsd: this.getAccountSizeUsdFn(),
      nowMs: this.nowFn,
    });

    this.initializeAllSlugs(this.nowFn());
  }

  private initializeAllSlugs(nowMs: number): void {
    const accountSize = this.getAccountSizeUsdFn();
    for (const regimeId of ALL_REGIMES) {
      const presets = REGIME_SHADOW_VARIANTS[regimeId] ?? [];
      if (presets.length > 0 && !this.canliByRegime.has(regimeId)) {
        this.canliByRegime.set(regimeId, presets[0].id);
      }

      for (const preset of presets) {
        const existing = this.slugsRepo.getSlug(preset.id);
        const mappedRiskPct = preset.accountRiskUsd / 500;
        const mappedMarginPct = preset.maxConcurrentPositions >= 3 ? 8 : preset.accountRiskUsd >= 200 ? 14 : 10;
        const mappedDaily = preset.consensusThreshold >= 78 ? 12 : preset.maxConcurrentPositions >= 3 ? 25 : 20;
        const bounds = clampSlugBounds({
          marginAllocationPct: existing?.margin_allocation_pct ?? mappedMarginPct,
          riskPct: existing?.risk_pct ?? mappedRiskPct,
          maxDailyTrades: existing?.max_daily_trades ?? mappedDaily,
        });

        let persistedCfg: Partial<SlugConfig> | null = null;
        if (existing && existing.edited_at !== null && existing.config_json) {
          try {
            persistedCfg = JSON.parse(existing.config_json) as Partial<SlugConfig>;
          } catch {
            persistedCfg = null;
          }
        }

        const cfg: SlugConfig = {
          variantId: preset.id,
          regimeId,
          name: preset.name,
          description: preset.description,
          enabled: existing ? existing.enabled === 1 : preset.enabled,
          consensusThreshold: persistedCfg?.consensusThreshold ?? preset.consensusThreshold,
          leverage: bounds.leverage,
          marginAllocationPct: bounds.marginAllocationPct,
          riskPct: bounds.riskPct,
          maxDailyTrades: bounds.maxDailyTrades,
          slAtrMult: persistedCfg?.slAtrMult ?? preset.slAtrMult ?? 2.0,
          tp1AtrMult: persistedCfg?.tp1AtrMult ?? preset.tp1AtrMult ?? 3.0,
          tp2AtrMult: persistedCfg?.tp2AtrMult ?? preset.tp2AtrMult ?? 5.5,
          tp1CloseRatio: persistedCfg?.tp1CloseRatio ?? preset.tp1CloseRatio ?? 0.5,
          pillarWeights:
            persistedCfg?.pillarWeights !== undefined
              ? { ...persistedCfg.pillarWeights }
              : preset.pillarWeights
              ? { ...preset.pillarWeights }
              : undefined,
          allowedSymbols: preset.allowedSymbols ? [...preset.allowedSymbols] : undefined,
          counterImpulseGuardPct: preset.counterImpulseGuardPct,
          staleRecoveryEnabled: preset.staleRecoveryEnabled,
          staleRecoveryBePct: preset.staleRecoveryBePct,
          timeDecayMs: preset.timeDecayMs,
          beTriggerAtrMult: preset.beTriggerAtrMult,
          beMinPct: preset.beMinPct,
          symbolMinScores: preset.symbolMinScores ? { ...preset.symbolMinScores } : undefined,
          minDirectionalVotes: preset.minDirectionalVotes,
          counterMomentumSellMinScore: preset.counterMomentumSellMinScore,
          macroCounterTrendMinScore: preset.macroCounterTrendMinScore,
          maxConcurrentPositions: preset.maxConcurrentPositions,
          requireProtectedForSlot2: preset.requireProtectedForSlot2 ?? true,
          slot2MinScore: preset.slot2MinScore,
          reentryCooldownMs: preset.reentryCooldownMs ?? 180_000,
          slLockoutMs: preset.slLockoutMs ?? 300_000,
          oppositeExitEnabled: preset.oppositeExitEnabled ?? true,
          trailingGivebackEnabled: preset.trailingGivebackEnabled ?? true,
          trailingGivebackPct: preset.trailingGivebackPct ?? 0.35,
          configEpoch: existing?.config_epoch ?? 1,
          editedAt: existing?.edited_at ?? null,
          accountRiskUsd: preset.accountRiskUsd,
        };

        if (!existing || existing.edited_at === null) {
          this.slugsRepo.upsertSlug({
            id: preset.id,
            regime_id: regimeId,
            name: preset.name,
            config_json: JSON.stringify(cfg),
            enabled: cfg.enabled ? 1 : 0,
            margin_allocation_pct: cfg.marginAllocationPct,
            risk_pct: cfg.riskPct,
            max_daily_trades: cfg.maxDailyTrades,
            config_epoch: cfg.configEpoch,
            edited_at: cfg.editedAt,
            started_at: existing?.started_at ?? nowMs,
            reset_at: existing?.reset_at ?? nowMs,
          });
        }

        const state = createInitialSlugRuntimeState({
          variantId: cfg.variantId,
          regimeId,
          configEpoch: cfg.configEpoch,
          marginAllocationPct: cfg.marginAllocationPct,
          riskPct: cfg.riskPct,
          maxDailyTrades: cfg.maxDailyTrades,
          tp1CloseRatio: cfg.tp1CloseRatio,
          consensusThreshold: cfg.consensusThreshold,
          slAtrMult: cfg.slAtrMult,
          tp1AtrMult: cfg.tp1AtrMult,
          tp2AtrMult: cfg.tp2AtrMult,
          nowMs,
        });
        state.config = cfg;
        this.states.set(cfg.variantId, state);

        const vb = new VirtualBroker({ initialBalanceUsd: accountSize, nowMs: this.nowFn });
        const openRows = this.slugsRepo.listTrades({
          variantId: cfg.variantId,
          executionMode: 'VIRTUAL',
          status: 'OPEN',
        });
        if (openRows.length > 0) {
          vb.rehydrateFromTrades(accountSize, openRows);
          for (const row of openRows) {
            state.openTrades.set(row.id, {
              ...row,
              configEpoch: row.config_epoch ?? cfg.configEpoch,
              tp1CloseRatio: cfg.tp1CloseRatio,
            });
          }
        }
        this.virtualBrokers.set(cfg.variantId, vb);
      }
    }

    const canliId = this.getCanliVariantId(this.activeRegime);
    if (canliId) {
      this.syncTwinToCanli(canliId);
    }
  }

  public getAllSlugs(): SlugConfig[] {
    return Array.from(this.states.values()).map((s) => ({ ...s.config }));
  }

  public getSlugsForRegime(regimeId: YolRegimeId): SlugConfig[] {
    return Array.from(this.states.values())
      .filter((s) => s.config.regimeId === regimeId)
      .map((s) => ({ ...s.config }));
  }

  public getSlugConfig(variantId: string): SlugConfig | null {
    const st = this.states.get(variantId);
    return st ? { ...st.config } : null;
  }

  public getCanliVariantId(regimeId: YolRegimeId = this.activeRegime): string {
    return this.canliByRegime.get(regimeId) ?? 'v28_sweep_reclaim';
  }

  public setCanliVariantId(regimeId: YolRegimeId, variantId: string): void {
    this.canliByRegime.set(regimeId, variantId);
    if (regimeId === this.activeRegime) {
      this.syncTwinToCanli(variantId);
    }
  }

  public setActiveRegime(regimeId: YolRegimeId): void {
    this.activeRegime = regimeId;
    const canliId = this.getCanliVariantId(regimeId);
    if (canliId) {
      this.syncTwinToCanli(canliId);
    }
  }

  public syncTwinToCanli(canliVariantId: string): void {
    const src = this.states.get(canliVariantId);
    if (!src) return;
    const twinOpen = new Map<string, any>();
    const openRows = this.slugsRepo.listTrades({
      variantId: canliVariantId,
      executionMode: 'TWIN',
      status: 'OPEN',
    });
    if (openRows.length > 0) {
      this.twinBroker.rehydrateFromTrades(this.getAccountSizeUsdFn(), openRows);
      for (const row of openRows) {
        twinOpen.set(row.id, {
          ...row,
          configEpoch: row.config_epoch ?? src.configEpoch,
          tp1CloseRatio: src.config.tp1CloseRatio,
        });
      }
    }
    const now = this.nowFn();
    const freshTwin = createInitialSlugRuntimeState({
      variantId: src.config.variantId,
      regimeId: src.config.regimeId,
      configEpoch: src.configEpoch,
      marginAllocationPct: src.config.marginAllocationPct,
      riskPct: src.config.riskPct,
      maxDailyTrades: src.config.maxDailyTrades,
      tp1CloseRatio: src.config.tp1CloseRatio,
      consensusThreshold: src.config.consensusThreshold,
      slAtrMult: src.config.slAtrMult,
      tp1AtrMult: src.config.tp1AtrMult,
      tp2AtrMult: src.config.tp2AtrMult,
      nowMs: now,
    });
    freshTwin.config = { ...src.config };
    freshTwin.openTrades = twinOpen;
    this.twinState = freshTwin;
  }

  public discardTwin(): void {
    this.twinBroker.forceDiscardAll();
    this.slugsRepo.clearOpenTwinTrades();
    if (this.twinState) {
      resetSlugRuntimeCounters(this.twinState, this.nowFn());
    }
  }

  public syncTwinCooldown(untilMs: number): void {
    if (this.twinState && Number.isFinite(untilMs) && untilMs > 0) {
      this.twinState.cooldownUntil = untilMs;
    }
  }

  public resetAll(): number {
    const now = this.nowFn();
    const accountSize = this.getAccountSizeUsdFn();
    this.slugsRepo.clearAllTrades();
    for (const st of this.states.values()) {
      resetSlugRuntimeCounters(st, now);
      this.virtualBrokers.get(st.config.variantId)?.forceDiscardAll();
      this.virtualBrokers.get(st.config.variantId)?.setBalance(accountSize);
    }
    this.discardTwin();
    this.twinBroker.setBalance(accountSize);
    return now;
  }

  public anchorTwinBalance(balanceUsd: number): void {
    this.twinBroker.setBalance(balanceUsd);
  }

  public getTwinBroker(): VirtualBroker {
    return this.twinBroker;
  }

  public toggleSlug(variantId: string, enabled: boolean): boolean {
    const st = this.states.get(variantId);
    if (!st) return false;
    st.config.enabled = enabled;
    return this.slugsRepo.setSlugEnabled(variantId, enabled);
  }

  public updateSlugConfig(
    variantId: string,
    patch: Partial<Pick<SlugConfig, 'marginAllocationPct' | 'riskPct' | 'maxDailyTrades' | 'consensusThreshold' | 'slAtrMult' | 'tp1AtrMult' | 'tp2AtrMult' | 'tp1CloseRatio'>>,
    nowMs: number = Date.now()
  ): SlugConfig | null {
    const st = this.states.get(variantId);
    if (!st) return null;

    const bounds = clampSlugBounds({
      marginAllocationPct: patch.marginAllocationPct ?? st.config.marginAllocationPct,
      riskPct: patch.riskPct ?? st.config.riskPct,
      maxDailyTrades: patch.maxDailyTrades ?? st.config.maxDailyTrades,
    });

    const nextCfg: SlugConfig = {
      ...st.config,
      ...bounds,
      consensusThreshold: patch.consensusThreshold ?? st.config.consensusThreshold,
      slAtrMult: patch.slAtrMult ?? st.config.slAtrMult,
      tp1AtrMult: patch.tp1AtrMult ?? st.config.tp1AtrMult,
      tp2AtrMult: patch.tp2AtrMult ?? st.config.tp2AtrMult,
      tp1CloseRatio: patch.tp1CloseRatio ?? st.config.tp1CloseRatio,
      configEpoch: st.configEpoch + 1,
      editedAt: nowMs,
    };

    const newEpoch = this.slugsRepo.bumpSlugEpoch(variantId, {
      config_json: JSON.stringify(nextCfg),
      margin_allocation_pct: nextCfg.marginAllocationPct,
      risk_pct: nextCfg.riskPct,
      max_daily_trades: nextCfg.maxDailyTrades,
      edited_at: nowMs,
    });
    nextCfg.configEpoch = newEpoch;
    this.engine.bumpRuntimeEpoch(st, { ...nextCfg, configEpoch: newEpoch }, nowMs);
    st.config = nextCfg;

    if (variantId === this.getCanliVariantId(this.activeRegime) && this.twinState) {
      this.engine.bumpRuntimeEpoch(this.twinState, { ...nextCfg, configEpoch: newEpoch }, nowMs);
    }
    return { ...nextCfg };
  }

  private async tickSlugInstance(
    st: SlugRuntimeState,
    vb: VirtualBroker,
    mode: SlugExecutionMode,
    symbol: string,
    markPrice: number,
    atr: number,
    bbo: VirtualBbo,
    depth: PaperDepthSnapshot | null,
    snapshot: ConfluenceSnapshot | null,
    nowMs: number,
    extra?: SlugsTickExtra,
    allowNewEntries: boolean = true
  ): Promise<void> {
    vb.onMarketTick(symbol, markPrice, bbo, depth, nowMs);

    for (const trade of Array.from(st.openTrades.values())) {
      if (trade.symbol !== symbol) continue;
      const prevStatus = trade.status;
      const prevBe = trade.is_breakeven;
      const prevTrail = trade.trailing_stop_active;
      const prevSl = trade.stop_loss;
      const res = await this.engine.manageOpenPosition(
        st,
        trade,
        {
          symbol,
          markPrice,
          atr,
          bbo,
          hasRealL2: extra?.hasRealL2,
          openPrice15m: extra?.openPrice15m,
          eventBlackoutDecision: extra?.eventBlackoutDecision,
          snapshot,
          nowMs,
        },
        vb
      );
      if (
        res.closed ||
        trade.status !== prevStatus ||
        trade.is_breakeven !== prevBe ||
        trade.trailing_stop_active !== prevTrail ||
        trade.stop_loss !== prevSl
      ) {
        this.slugsRepo.upsertLiveProjectionTrade(trade, st.config.regimeId, trade.configEpoch);
      }
    }

    if (st.pendingChase?.symbol === symbol) {
      const prevChase = st.pendingChase;
      const chaseRes = await this.engine.stepChase(st, nowMs, markPrice, bbo, vb);
      if (chaseRes.status === 'FILLED' && chaseRes.fillPrice && chaseRes.qty) {
        await this.recordFilledVirtualEntry(st, vb, mode, {
          symbol: prevChase.symbol,
          side: prevChase.side,
          fillPrice: chaseRes.fillPrice,
          qty: chaseRes.qty,
          atr: prevChase.atr,
          score: prevChase.score,
          isMaker: chaseRes.isMaker ?? true,
          clusters: extra?.clusters ?? prevChase.clusters,
          useClusterTp1: Boolean(snapshot?.macroRegime),
          pillarsJson: snapshot?.pillars ? JSON.stringify(snapshot.pillars) : null,
          factorTelemetryJson: snapshot?.telemetryEvent?.activeFactors
            ? JSON.stringify(snapshot.telemetryEvent.activeFactors)
            : null,
          nowMs,
        });
      }
      return;
    }

    if (!allowNewEntries) return;
    if (st.pendingChase) return;
    if (!snapshot || st.openTrades.size >= (st.config.maxConcurrentPositions ?? 2)) return;
    if (Array.from(st.openTrades.values()).some((t) => t.symbol === symbol)) return;

    const gate = this.engine.evaluateEntryGate(st, snapshot, nowMs, {
      markPrice,
      openPrice15m: extra?.openPrice15m,
      propFirmAllowed: mode === 'TWIN' ? this.canOpenPropFirmTradeFn() : true,
    });
    if (!gate.allowed || !gate.side) return;
    if (this.shouldDeferEntryFn?.(symbol, gate.weightedScore)) return;
    if (this.engine.isL2BookStale(markPrice, bbo, extra?.hasRealL2)) return;

    const side = gate.side;
    const symUpper = symbol.toUpperCase();
    const tickSize = DEFAULT_SYMBOL_RULES[symUpper]?.tickSize ?? 0.01;
    const stepSize = DEFAULT_SYMBOL_RULES[symUpper]?.stepSize ?? 0.001;

    const acct = await vb.getAccount();
    const limitPrice = computeMakerChasePrice(side, bbo, tickSize);
    const useClusterTp1 = Boolean(snapshot.macroRegime);
    const { stopLoss } = this.engine.computeSlTpLevels(markPrice, side, atr, st.config, {
      clusters: extra?.clusters,
      useClusterTp1,
    });
    const accountSizeUsd = this.getAccountSizeUsdFn();
    const walletBal = acct.walletBalance > 0 ? acct.walletBalance : accountSizeUsd;
    const sizingBasisUsd =
      accountSizeUsd < 25_000 ? Math.min(walletBal, accountSizeUsd) : walletBal;
    const sizing = this.engine.computeSizing({
      sizingBasisUsd,
      accountSizeUsd,
      availableBalanceUsd: acct.availableBalance,
      marginAllocationPct: st.config.marginAllocationPct,
      riskPct: st.config.riskPct,
      leverage: st.config.leverage,
      refPrice: markPrice,
      stopLossPrice: stopLoss,
      slotMarginMultiplier: gate.slotMarginMultiplier,
      stepSize,
    });
    if (sizing.qty <= 0) return;

    const placeVirtualEntry = async (px: number) =>
      vb.openOrder({
        symbol,
        side,
        orderType: 'LIMIT',
        timeInForce: 'GTX',
        limitPrice: px,
        marginUsd: sizing.marginUsd,
        leverage: st.config.leverage,
        quantity: sizing.qty,
      });

    try {
      let placedLimitPrice = limitPrice;
      let ord;
      try {
        ord = await placeVirtualEntry(placedLimitPrice);
      } catch {
        // Mirror ChasingExecutionEngine: step back 2 passive ticks on PostOnly rejection instead of dropping the entry
        placedLimitPrice = computeMakerChasePrice(side, bbo, tickSize, 2, true);
        ord = await placeVirtualEntry(placedLimitPrice);
      }

      if (ord.status === 'FILLED' && ord.executedQty > 0) {
        await this.recordFilledVirtualEntry(st, vb, mode, {
          symbol,
          side,
          fillPrice: ord.avgPrice,
          qty: ord.executedQty,
          atr,
          score: gate.weightedScore,
          isMaker: true,
          clusters: extra?.clusters,
          useClusterTp1,
          pillarsJson: snapshot?.pillars ? JSON.stringify(snapshot.pillars) : null,
          factorTelemetryJson: snapshot?.telemetryEvent?.activeFactors
            ? JSON.stringify(snapshot.telemetryEvent.activeFactors)
            : null,
          nowMs,
        });
      } else if (ord.status === 'NEW') {
        st.pendingChase = {
          symbol,
          side,
          orderId: ord.orderId,
          qty: sizing.qty,
          limitPrice: placedLimitPrice,
          anchorPrice: markPrice,
          leverage: st.config.leverage,
          tickSize,
          clusters: extra?.clusters,
          placedAt: nowMs,
          repriceCount: 0,
          maxReprices: 15,
          timeoutMs: 12_000,
          score: gate.weightedScore,
          atr,
          slAtrMult: st.config.slAtrMult,
          tp1AtrMult: st.config.tp1AtrMult,
          tp2AtrMult: st.config.tp2AtrMult,
          tp1CloseRatio: st.config.tp1CloseRatio,
        };
      }
    } catch {
      // PostOnlyRejectedError persisted even after passive backoff; skip entry cleanly
    }
  }

  private async recordFilledVirtualEntry(
    st: SlugRuntimeState,
    vb: VirtualBroker,
    mode: SlugExecutionMode,
    fill: {
      symbol: string;
      side: TradeSide;
      fillPrice: number;
      qty: number;
      atr: number;
      score: number;
      isMaker: boolean;
      clusters?: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>;
      useClusterTp1?: boolean;
      pillarsJson?: string | null;
      factorTelemetryJson?: string | null;
      nowMs: number;
    }
  ): Promise<void> {
    const { stopLoss, tp1, tp2 } = this.engine.computeSlTpLevels(
      fill.fillPrice,
      fill.side,
      fill.atr,
      st.config,
      { clusters: fill.clusters, useClusterTp1: fill.useClusterTp1 }
    );
    const oppositeSide: TradeSide = fill.side === 'BUY' ? 'SELL' : 'BUY';
    const slAlgo = await vb.createAlgoOrder({
      symbol: fill.symbol,
      side: oppositeSide,
      type: 'STOP_MARKET',
      triggerPrice: stopLoss,
      quantity: fill.qty,
      reduceOnly: true,
    });

    const tradeId = `${mode.toLowerCase()}_${st.config.variantId}_${randomUUID().slice(0, 8)}`;
    const feeRate = fill.isMaker ? 0.0002 : 0.00055;
    const feeUsd = Number((fill.qty * fill.fillPrice * feeRate).toFixed(4));
    const runtimeTrade = {
      id: tradeId,
      variant_id: st.config.variantId,
      regime_id: st.config.regimeId,
      symbol: fill.symbol,
      side: fill.side,
      status: 'OPEN' as const,
      entry_price: fill.fillPrice,
      exit_price: null,
      initial_stop_loss: stopLoss,
      stop_loss: stopLoss,
      tp1,
      tp2,
      qty: fill.qty,
      remaining_qty: fill.qty,
      atr: fill.atr,
      tp1_hit: 0,
      is_breakeven: 0,
      trailing_stop_active: 0,
      peak_price: fill.fillPrice,
      peak_mfe: 0,
      worst_price: fill.fillPrice,
      partial_realized_pnl_usd: 0,
      realized_pnl_usd: 0,
      fees_usd: feeUsd,
      exit_reason: null,
      score: fill.score,
      pillars_json: fill.pillarsJson ?? null,
      factor_telemetry_json: fill.factorTelemetryJson ?? null,
      opened_at: fill.nowMs,
      closed_at: null,
      configEpoch: st.configEpoch,
      tp1CloseRatio: st.config.tp1CloseRatio,
      slAlgoId: slAlgo.algoId,
    };

    st.openTrades.set(tradeId, runtimeTrade);
    st.dailyTradeCount += 1;
    this.slugsRepo.insertTrade(runtimeTrade, st.config.regimeId, mode, st.configEpoch);
  }

  private enqueueInstanceTick(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.tickChains.get(key) ?? Promise.resolve();
    const next = prev.then(fn).catch(() => {});
    this.tickChains.set(key, next);
    return next;
  }

  public async onMarketTick(
    symbol: string,
    markPrice: number,
    atr: number,
    bbo: VirtualBbo,
    depth: PaperDepthSnapshot | null,
    snapshot: ConfluenceSnapshot | null,
    nowMs: number = Date.now(),
    extra?: SlugsTickExtra
  ): Promise<void> {
    this.latestMarkPriceBySymbol.set(symbol.toUpperCase(), markPrice);
    const canliId = this.getCanliVariantId(this.activeRegime);
    const tasks: Promise<void>[] = [];

    for (const st of this.states.values()) {
      const isActiveRegime = st.config.regimeId === this.activeRegime;
      if (!isActiveRegime && st.openTrades.size === 0 && !st.pendingChase) continue;
      if (isActiveRegime && st.config.variantId === canliId) continue;

      const vb = this.virtualBrokers.get(st.config.variantId);
      if (!vb) continue;
      const key = `VIRTUAL:${st.config.variantId}`;
      tasks.push(
        this.enqueueInstanceTick(key, () =>
          this.tickSlugInstance(st, vb, 'VIRTUAL', symbol, markPrice, atr, bbo, depth, snapshot, nowMs, extra, isActiveRegime)
        )
      );
    }

    if (this.twinState) {
      const twin = this.twinState;
      const key = `TWIN:${twin.config.variantId}`;
      tasks.push(
        this.enqueueInstanceTick(key, () =>
          this.tickSlugInstance(twin, this.twinBroker, 'TWIN', symbol, markPrice, atr, bbo, depth, snapshot, nowMs, extra)
        )
      );
    }

    await Promise.all(tasks);
  }

  public getLeaderboardStats(regimeId: YolRegimeId = this.activeRegime): SlugStats[] {
    const canliId = this.getCanliVariantId(regimeId);
    const accountSize = this.getAccountSizeUsdFn();
    const out: SlugStats[] = [];

    for (const st of this.states.values()) {
      if (st.config.regimeId !== regimeId) continue;
      const isLive = st.config.variantId === canliId;
      const mode = isLive ? 'TWIN' : 'VIRTUAL';
      const rows = this.slugsRepo.listTrades({
        variantId: st.config.variantId,
        executionMode: mode,
        configEpoch: st.configEpoch,
        status: 'CLOSED',
        limit: 1000,
      });

      let wins = 0;
      let losses = 0;
      let grossProfit = 0;
      let grossLoss = 0;
      let netPnlUsd = 0;
      let equity = 0;
      let peak = 0;
      let maxDd = 0;

      const sorted = [...rows].sort((a, b) => (a.closed_at ?? a.opened_at) - (b.closed_at ?? b.opened_at));
      for (const r of sorted) {
        const net = (r.realized_pnl_usd ?? 0) - (r.fees_usd ?? 0);
        netPnlUsd += net;
        if (net >= 0) {
          wins++;
          grossProfit += net;
        } else {
          losses++;
          grossLoss += Math.abs(net);
        }
        equity += net;
        if (equity > peak) peak = equity;
        const dd = peak - equity;
        if (dd > maxDd) maxDd = dd;
      }

      const pf = grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : grossProfit > 0 ? 999 : 0;
      const shrinkagePf = computeShrinkagePf(grossProfit, grossLoss, accountSize, st.config.riskPct);

      const openTradesList = isLive
        ? Array.from(this.twinState?.openTrades.values() ?? [])
        : Array.from(st.openTrades.values());
      const openCount = openTradesList.length;
      let unrealizedPnlUsd = 0;
      for (const tr of openTradesList) {
        const curMark = this.latestMarkPriceBySymbol.get(tr.symbol.toUpperCase()) ?? tr.entry_price;
        const rawPnl =
          tr.side === 'BUY'
            ? (curMark - tr.entry_price) * tr.remaining_qty
            : (tr.entry_price - curMark) * tr.remaining_qty;
        unrealizedPnlUsd += rawPnl - (tr.fees_usd ?? 0);
      }

      out.push({
        variantId: st.config.variantId,
        name: st.config.name,
        description: st.config.description,
        enabled: st.config.enabled,
        configEpoch: st.configEpoch,
        marginAllocationPct: st.config.marginAllocationPct,
        riskPct: st.config.riskPct,
        maxDailyTrades: st.config.maxDailyTrades,
        isLive,
        executionModeShown: mode,
        trades: rows.length,
        wins,
        losses,
        winRate: rows.length > 0 ? Math.round((wins / rows.length) * 100) : 0,
        profitFactor: pf,
        shrinkagePf,
        maxDrawdownUsd: Number(maxDd.toFixed(2)),
        netPnlUsd: Number(netPnlUsd.toFixed(2)),
        openCount,
        unrealizedPnlUsd: Number(unrealizedPnlUsd.toFixed(2)),
        editedAt: st.config.editedAt,
      });
    }

    return out.sort((a, b) => b.shrinkagePf - a.shrinkagePf || b.netPnlUsd - a.netPnlUsd);
  }

  /**
   * Read-only in-memory exposure summary for offline replay intra-second extremum checks.
   * Never mutates state or queries SQLite.
   */
  public getActiveSymbolExposure(symbol: string): ActiveSymbolExposure {
    const symUpper = symbol.toUpperCase();
    let hasOpenBuy = false;
    let hasOpenSell = false;
    let hasPendingChase = false;
    const triggerPrices: number[] = [];

    const inspect = (st: SlugRuntimeState | null | undefined): void => {
      if (!st) return;
      if (st.pendingChase && st.pendingChase.symbol.toUpperCase() === symUpper) {
        hasPendingChase = true;
        if (st.pendingChase.limitPrice > 0) triggerPrices.push(st.pendingChase.limitPrice);
      }
      for (const tr of st.openTrades.values()) {
        if (tr.symbol.toUpperCase() !== symUpper) continue;
        if (tr.side === 'BUY') hasOpenBuy = true;
        else hasOpenSell = true;
        if (tr.stop_loss > 0) triggerPrices.push(tr.stop_loss);
        if (tr.tp1 > 0) triggerPrices.push(tr.tp1);
        if (tr.tp2 > 0) triggerPrices.push(tr.tp2);
      }
    };

    for (const st of this.states.values()) {
      if (st.config.regimeId === this.activeRegime) {
        inspect(st);
      }
    }
    inspect(this.twinState);

    return { hasOpenBuy, hasOpenSell, hasPendingChase, triggerPrices };
  }
}
