import type { DatabaseSync } from 'node:sqlite';
import type {
  ConfluenceSnapshot,
  SlugConfig,
  SlugStats,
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

  constructor(
    db: DatabaseSync,
    opts?: {
      getAccountSizeUsd?: () => number;
      nowMs?: () => number;
    }
  ) {
    this.slugsRepo = new SlugsRepo(db);
    this.getAccountSizeUsdFn = opts?.getAccountSizeUsd ?? (() => 5000);
    const nowFn = opts?.nowMs ?? (() => Date.now());
    this.twinBroker = new VirtualBroker({
      initialBalanceUsd: this.getAccountSizeUsdFn(),
      nowMs: nowFn,
    });

    this.initializeAllSlugs(nowFn());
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

        const vb = new VirtualBroker({ initialBalanceUsd: accountSize });
        const openRows = this.slugsRepo.listTrades({
          variantId: cfg.variantId,
          executionMode: 'VIRTUAL',
          status: 'OPEN',
        });
        if (openRows.length > 0) {
          vb.rehydrateFromTrades(accountSize, openRows);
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
    this.twinState = {
      ...src,
      config: { ...src.config },
      openTrades: new Map(),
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

  public async onMarketTick(
    symbol: string,
    markPrice: number,
    atr: number,
    bbo: VirtualBbo,
    depth: PaperDepthSnapshot | null,
    _snapshot: ConfluenceSnapshot | null,
    nowMs: number = Date.now()
  ): Promise<void> {
    const canliId = this.getCanliVariantId(this.activeRegime);
    for (const st of this.states.values()) {
      if (st.config.regimeId !== this.activeRegime) continue;
      if (st.config.variantId === canliId) continue;

      const vb = this.virtualBrokers.get(st.config.variantId);
      if (!vb) continue;
      vb.onMarketTick(symbol, markPrice, bbo, depth, nowMs);
      for (const trade of st.openTrades.values()) {
        if (trade.symbol === symbol) {
          await this.engine.manageOpenPosition(st, trade, { symbol, markPrice, atr, bbo, nowMs }, vb);
        }
      }
      if (st.pendingChase?.symbol === symbol) {
        await this.engine.stepChase(st, nowMs, bbo, vb);
      }
    }

    if (this.twinState) {
      this.twinBroker.onMarketTick(symbol, markPrice, bbo, depth, nowMs);
      for (const trade of this.twinState.openTrades.values()) {
        if (trade.symbol === symbol) {
          await this.engine.manageOpenPosition(this.twinState, trade, { symbol, markPrice, atr, bbo, nowMs }, this.twinBroker);
        }
      }
      if (this.twinState.pendingChase?.symbol === symbol) {
        await this.engine.stepChase(this.twinState, nowMs, bbo, this.twinBroker);
      }
    }
  }

  public getLeaderboardStats(regimeId: YolRegimeId = this.activeRegime): SlugStats[] {
    const canliId = this.getCanliVariantId(regimeId);
    const accountSize = this.getAccountSizeUsdFn();
    const out: SlugStats[] = [];

    for (const st of this.states.values()) {
      if (st.config.regimeId !== regimeId) continue;
      const isLive = st.config.variantId === canliId;
      const mode = isLive ? 'LIVE' : 'VIRTUAL';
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

      const openRows = isLive
        ? this.slugsRepo.listTrades({
            variantId: st.config.variantId,
            executionMode: 'LIVE',
            configEpoch: st.configEpoch,
            status: 'OPEN',
            limit: 20,
          })
        : [];
      const openCount = isLive ? openRows.length : st.openTrades.size;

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
        unrealizedPnlUsd: 0,
        editedAt: st.config.editedAt,
      });
    }

    return out.sort((a, b) => b.shrinkagePf - a.shrinkagePf || b.netPnlUsd - a.netPnlUsd);
  }
}
