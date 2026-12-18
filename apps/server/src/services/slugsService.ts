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
import {
  SlugExecutionEngine,
  createInitialSlugRuntimeState,
  type SlugRuntimeState,
} from './slugExecutionEngine.js';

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
  private latestMarkPriceBySymbol = new Map<string, number>();

  constructor(
    db: DatabaseSync,
    opts?: {
      getAccountSizeUsd?: () => number;
      nowMs?: () => number;
      shouldDeferEntry?: (symbol: string, score: number) => boolean;
    }
  ) {
    this.slugsRepo = new SlugsRepo(db);
    this.getAccountSizeUsdFn = opts?.getAccountSizeUsd ?? (() => 5000);
    this.nowFn = opts?.nowMs ?? (() => Date.now());
    this.shouldDeferEntryFn = opts?.shouldDeferEntry;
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

        const cfg: SlugConfig = {
          variantId: preset.id,
          regimeId,
          name: preset.name,
          description: preset.description,
          enabled: existing ? existing.enabled === 1 : preset.enabled,
          consensusThreshold: preset.consensusThreshold,
          leverage: bounds.leverage,
          marginAllocationPct: bounds.marginAllocationPct,
          riskPct: bounds.riskPct,
          maxDailyTrades: bounds.maxDailyTrades,
          slAtrMult: preset.slAtrMult ?? 2.0,
          tp1AtrMult: preset.tp1AtrMult ?? 3.0,
          tp2AtrMult: preset.tp2AtrMult ?? 5.5,
          tp1CloseRatio: preset.tp1CloseRatio ?? 0.5,
          pillarWeights: preset.pillarWeights ?? { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
          allowedSymbols: preset.allowedSymbols,
          maxConcurrentPositions: preset.maxConcurrentPositions,
          requireProtectedForSlot2: preset.requireProtectedForSlot2 ?? true,
          slot2MinScore: preset.slot2MinScore,
          minDirectionalVotes: preset.minDirectionalVotes,
          configEpoch: existing?.config_epoch ?? 1,
          editedAt: existing?.edited_at ?? null,
          accountRiskUsd: preset.accountRiskUsd,
        };

        if (!existing) {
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
            started_at: nowMs,
            reset_at: nowMs,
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
    this.twinState = {
      ...src,
      config: { ...src.config },
      openTrades: twinOpen,
      pendingChase: null,
    };
  }

  public discardTwin(): void {
    this.twinBroker.forceDiscardAll();
    if (this.twinState) {
      this.twinState.openTrades.clear();
      this.twinState.pendingChase = null;
    }
  }

  public resetAll(): number {
    const now = this.nowFn();
    const accountSize = this.getAccountSizeUsdFn();
    this.slugsRepo.clearAllTrades();
    for (const st of this.states.values()) {
      st.openTrades.clear();
      st.pendingChase = null;
      st.dailyTradeCount = 0;
      st.consecutiveLosses = 0;
      st.cooldownUntil = 0;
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
    nowMs: number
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
        { symbol, markPrice, atr, bbo, snapshot, nowMs },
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
      const chaseRes = await this.engine.stepChase(st, nowMs, bbo, vb);
      if (chaseRes.status === 'FILLED' && chaseRes.fillPrice && chaseRes.qty) {
        await this.recordFilledVirtualEntry(st, vb, mode, {
          symbol: prevChase.symbol,
          side: prevChase.side,
          fillPrice: chaseRes.fillPrice,
          qty: chaseRes.qty,
          atr: prevChase.atr,
          score: prevChase.score,
          isMaker: true,
          nowMs,
        });
      }
      return;
    }

    if (st.pendingChase) return;
    if (!snapshot || st.openTrades.size >= (st.config.maxConcurrentPositions ?? 2)) return;
    if (Array.from(st.openTrades.values()).some((t) => t.symbol === symbol)) return;
    if (!this.engine.canEvaluateEntry(st, snapshot, nowMs)) return;
    if (this.shouldDeferEntryFn?.(symbol, snapshot.compositeScore ?? 0)) return;

    const rawAct = (snapshot as any).action ?? snapshot.recommendedAction ?? snapshot.consensusBias;
    const side: TradeSide | null =
      rawAct === 'BUY' || rawAct === 'STRONG_BUY' || rawAct === 'BULLISH'
        ? 'BUY'
        : rawAct === 'SELL' || rawAct === 'STRONG_SELL' || rawAct === 'BEARISH'
        ? 'SELL'
        : null;
    if (!side) return;

    const acct = await vb.getAccount();
    const limitPrice =
      side === 'BUY'
        ? Math.min(bbo.bestBid, bbo.bestAsk - Math.max(0.0001, bbo.bestAsk * 0.0001))
        : Math.max(bbo.bestAsk, bbo.bestBid + Math.max(0.0001, bbo.bestBid * 0.0001));

    const { stopLoss } = this.engine.computeSlTpLevels(limitPrice, side, atr, st.config);
    const sizing = this.engine.computeSizing({
      sizingBasisUsd: acct.equity > 0 ? acct.equity : this.getAccountSizeUsdFn(),
      availableBalanceUsd: acct.availableBalance,
      marginAllocationPct: st.config.marginAllocationPct,
      riskPct: st.config.riskPct,
      leverage: st.config.leverage,
      refPrice: limitPrice,
      stopLossPrice: stopLoss,
      slotMarginMultiplier: this.engine.getSlotMarginMultiplier(st),
    });
    if (sizing.qty <= 0) return;

    try {
      const ord = await vb.openOrder({
        symbol,
        side,
        orderType: 'LIMIT',
        timeInForce: 'GTX',
        limitPrice,
        marginUsd: sizing.marginUsd,
        leverage: st.config.leverage,
        quantity: sizing.qty,
      });

      if (ord.status === 'FILLED' && ord.executedQty > 0) {
        await this.recordFilledVirtualEntry(st, vb, mode, {
          symbol,
          side,
          fillPrice: ord.avgPrice,
          qty: ord.executedQty,
          atr,
          score: snapshot.compositeScore ?? 0,
          isMaker: true,
          nowMs,
        });
      } else if (ord.status === 'NEW') {
        st.pendingChase = {
          symbol,
          side,
          orderId: ord.orderId,
          qty: sizing.qty,
          limitPrice,
          placedAt: nowMs,
          repriceCount: 0,
          maxReprices: 3,
          timeoutMs: 12_000,
          score: snapshot.compositeScore ?? 0,
          atr,
          slAtrMult: st.config.slAtrMult,
          tp1AtrMult: st.config.tp1AtrMult,
          tp2AtrMult: st.config.tp2AtrMult,
          tp1CloseRatio: st.config.tp1CloseRatio,
        };
      }
    } catch {
      // PostOnlyRejectedError if BBO crossed mid-tick; skip entry cleanly just like Bybit GTX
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
      nowMs: number;
    }
  ): Promise<void> {
    const { stopLoss, tp1, tp2 } = this.engine.computeSlTpLevels(
      fill.fillPrice,
      fill.side,
      fill.atr,
      st.config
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

  public async onMarketTick(
    symbol: string,
    markPrice: number,
    atr: number,
    bbo: VirtualBbo,
    depth: PaperDepthSnapshot | null,
    snapshot: ConfluenceSnapshot | null,
    nowMs: number = Date.now()
  ): Promise<void> {
    this.latestMarkPriceBySymbol.set(symbol.toUpperCase(), markPrice);
    const canliId = this.getCanliVariantId(this.activeRegime);
    for (const st of this.states.values()) {
      if (st.config.regimeId !== this.activeRegime) continue;
      if (st.config.variantId === canliId) continue;

      const vb = this.virtualBrokers.get(st.config.variantId);
      if (!vb) continue;
      await this.tickSlugInstance(st, vb, 'VIRTUAL', symbol, markPrice, atr, bbo, depth, snapshot, nowMs);
    }

    if (this.twinState) {
      await this.tickSlugInstance(
        this.twinState,
        this.twinBroker,
        'TWIN',
        symbol,
        markPrice,
        atr,
        bbo,
        depth,
        snapshot,
        nowMs
      );
    }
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
}
