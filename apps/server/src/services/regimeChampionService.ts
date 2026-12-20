import type { DatabaseSync } from 'node:sqlite';
import type {
  AutoPilotConfig,
  KlineCandle,
  RegimeOverrideRequest,
  RegimeStatusResponse,
  RegimeSummary,
  ShadowTradeRecord,
  ShadowVariantConfig,
  SlugConfig,
  YolRegimeId,
} from '@tradeos/shared';
import { clampSlugBounds } from '@tradeos/shared';
import {
  runTransaction,
  type RegimeRepo,
  type RegimeShadowSnapshotRow,
  type SettingsRepo,
  type ShadowTradesRepo,
} from '../db/sqlite.js';
import type { RegimeDetectorService } from '../quant/regimeDetector.js';
import type { AutoPilotManager } from './autoPilotManager.js';
import type { SlugsService } from './slugsService.js';
import type { ParityRadarService } from './parityRadarService.js';
import {
  getShadowPresetsForRegime,
  type ShadowArenaService,
  type ShadowVariantSnapshot,
} from './shadowArenaService.js';

export const ALL_YOL_REGIMES: readonly YolRegimeId[] = [
  'YOL_1_BULL',
  'YOL_2_BEAR',
  'YOL_3_CHOP',
  'YOL_4_PANIC',
];

export const YOL_LABELS: Record<YolRegimeId, string> = {
  YOL_1_BULL: 'Yol 1: Yüksəliş',
  YOL_2_BEAR: 'Yol 2: Eniş',
  YOL_3_CHOP: 'Yol 3: Yan',
  YOL_4_PANIC: 'Yol 4: Panika',
};

const VALID_YOL_SET = new Set<YolRegimeId>(ALL_YOL_REGIMES);
const SETTING_PINNED_YOL = 'pinned_yol';

const PROMOTION_MIN_TRADES = 15;
const PROMOTION_MIN_PF = 1.35;
const PROMOTION_PF_MARGIN = 0.25;
const PROMOTION_MDD_FLOOR = 150;
const RESCUE_LIVE_MIN_TRADES = 4;
const RESCUE_LIVE_MAX_PF = 0.85;
const RESCUE_LIVE_MAX_NET_USD = -20;
const RESCUE_MIN_TRADES = 6;
const RESCUE_MIN_WR_PCT = 65;
const RESCUE_MIN_PF = 1.6;
const RESCUE_MIN_NET_USD = 15;
const DEMOTION_CONSECUTIVE_LOSSES = 3;
const DEMOTION_MIN_TRADES = 5;
const DEMOTION_MIN_PF = 1.0;

export function isValidYolRegimeId(value: unknown): value is YolRegimeId {
  return typeof value === 'string' && VALID_YOL_SET.has(value as YolRegimeId);
}

/**
 * Maps promoted ShadowVariantConfig parameters to AutoPilotConfig fields.
 */
export function mapShadowConfigToAutoPilot(
  config: ShadowVariantConfig
): Partial<AutoPilotConfig> {
  const mapped: Partial<AutoPilotConfig> = {
    consensusThreshold: config.consensusThreshold,
    leverage: config.leverage,
    counterImpulseGuardPct: config.counterImpulseGuardPct,
    maxConcurrentPositions: config.maxConcurrentPositions,
    slAtrMult: config.slAtrMult,
    tp1AtrMult: config.tp1AtrMult,
    tp2AtrMult: config.tp2AtrMult,
    beTriggerAtrMult: config.beTriggerAtrMult,
    beMinPct: config.beMinPct,
    timeDecayMs: config.timeDecayMs,
    counterMomentumSellMinScore: config.counterMomentumSellMinScore,
    requireProtectedForSlot2: config.requireProtectedForSlot2,
    slot2MinScore: config.slot2MinScore,
    symbolMinScores: config.symbolMinScores ? { ...config.symbolMinScores } : undefined,
    allowedSymbols: config.allowedSymbols ? [...config.allowedSymbols] : undefined,
    minDirectionalVotes: config.minDirectionalVotes,
    tp1CloseRatio: config.tp1CloseRatio,
    pillarWeights: config.pillarWeights ? { ...config.pillarWeights } : undefined,
    staleRecoveryEnabled: config.staleRecoveryEnabled,
    staleRecoveryBePct: config.staleRecoveryBePct,
    reentryCooldownMs: config.reentryCooldownMs,
    slLockoutMs: config.slLockoutMs,
    oppositeExitEnabled: config.oppositeExitEnabled,
    trailingGivebackEnabled: config.trailingGivebackEnabled,
    trailingGivebackPct: config.trailingGivebackPct,
  };

  return mapped;
}

/**
 * Maps promoted SlugConfig parameters (including bounded margin, risk, daily cap) to AutoPilotConfig.
 */
export function mapSlugConfigToAutoPilot(config: SlugConfig): Partial<AutoPilotConfig> {
  const bounds = clampSlugBounds({
    marginAllocationPct: config.marginAllocationPct,
    riskPct: config.riskPct,
    maxDailyTrades: config.maxDailyTrades,
    leverage: config.leverage,
  });
  return {
    consensusThreshold: config.consensusThreshold,
    leverage: bounds.leverage,
    marginAllocationPct: bounds.marginAllocationPct,
    riskPct: bounds.riskPct,
    maxDailyTrades: bounds.maxDailyTrades,
    counterImpulseGuardPct: config.counterImpulseGuardPct,
    maxConcurrentPositions: config.maxConcurrentPositions,
    slAtrMult: config.slAtrMult,
    tp1AtrMult: config.tp1AtrMult,
    tp2AtrMult: config.tp2AtrMult,
    beTriggerAtrMult: config.beTriggerAtrMult,
    beMinPct: config.beMinPct,
    timeDecayMs: config.timeDecayMs,
    counterMomentumSellMinScore: config.counterMomentumSellMinScore,
    requireProtectedForSlot2: config.requireProtectedForSlot2,
    slot2MinScore: config.slot2MinScore,
    symbolMinScores: config.symbolMinScores ? { ...config.symbolMinScores } : undefined,
    allowedSymbols: config.allowedSymbols ? [...config.allowedSymbols] : undefined,
    minDirectionalVotes: config.minDirectionalVotes,
    tp1CloseRatio: config.tp1CloseRatio,
    pillarWeights: config.pillarWeights ? { ...config.pillarWeights } : undefined,
    staleRecoveryEnabled: config.staleRecoveryEnabled,
    staleRecoveryBePct: config.staleRecoveryBePct,
    reentryCooldownMs: config.reentryCooldownMs,
    slLockoutMs: config.slLockoutMs,
    oppositeExitEnabled: config.oppositeExitEnabled,
    trailingGivebackEnabled: config.trailingGivebackEnabled,
    trailingGivebackPct: config.trailingGivebackPct,
  };
}

export interface SlugPromotionGateInput {
  canli: {
    variantId: string;
    configEpoch: number;
    trades: number;
    shrinkagePf: number;
    maxDrawdownUsd: number;
    netPnlUsd: number;
    editedAt: number | null;
  };
  challenger: {
    variantId: string;
    enabled: boolean;
    trades: number;
    shrinkagePf: number;
    maxDrawdownUsd: number;
    netPnlUsd: number;
  };
  lastPromotionAt: number;
  parityClean: boolean;
  liveFlat: boolean;
  activeAccountSizeUsd: number;
  nowMs?: number;
}

export function evaluateSlugAutoPromotionGate(input: SlugPromotionGateInput): boolean {
  const now = input.nowMs ?? Date.now();
  const COOLDOWN_MS = 6 * 3600_000;
  if (!input.parityClean || !input.liveFlat) return false;
  if (!input.challenger.enabled || input.challenger.variantId === input.canli.variantId) return false;
  if (now - input.lastPromotionAt < COOLDOWN_MS) return false;

  if (input.canli.configEpoch > 1) {
    const editedAt = input.canli.editedAt ?? 0;
    const graceMet = input.canli.trades >= 10 || (editedAt > 0 && now - editedAt >= COOLDOWN_MS);
    if (!graceMet) return false;
  }

  if (input.challenger.trades < 12) return false;
  if (input.challenger.shrinkagePf < 1.25 || input.challenger.netPnlUsd <= 0) return false;
  if (input.challenger.shrinkagePf < input.canli.shrinkagePf + 0.15) return false;

  const maxDdAllowed = Math.max(input.canli.maxDrawdownUsd * 1.25, input.activeAccountSizeUsd * 0.03);
  if (input.challenger.maxDrawdownUsd > maxDdAllowed) return false;

  return true;
}

function computeClosedTradeStats(trades: ShadowTradeRecord[]): {
  trades: number;
  profitFactor: number;
  maxDrawdownUsd: number;
  netPnlUsd: number;
} {
  if (trades.length === 0) {
    return { trades: 0, profitFactor: 0, maxDrawdownUsd: 0, netPnlUsd: 0 };
  }

  const ordered = trades
    .slice()
    .sort((a, b) => (a.closed_at ?? a.opened_at) - (b.closed_at ?? b.opened_at));

  let grossWin = 0;
  let grossLoss = 0;
  let equity = 0;
  let peak = 0;
  let maxDd = 0;

  for (const t of ordered) {
    const net = (t.realized_pnl_usd ?? 0) - (t.fees_usd ?? 0);
    if (net > 0) grossWin += net;
    else if (net < 0) grossLoss += Math.abs(net);
    equity += net;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
  }

  const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 999 : 0;
  return {
    trades: ordered.length,
    profitFactor: Number(pf.toFixed(2)),
    maxDrawdownUsd: Number(maxDd.toFixed(2)),
    netPnlUsd: Number(equity.toFixed(2)),
  };
}

function toDbSnapshots(
  regimeId: YolRegimeId,
  snapshots: ShadowVariantSnapshot[]
): RegimeShadowSnapshotRow[] {
  return snapshots.map((s) => ({
    regime_id: regimeId,
    variant_id: s.variantId,
    config_json: JSON.stringify(s.config),
    enabled: s.enabled ? 1 : 0,
    started_at: s.startedAt,
    reset_at: s.resetAt,
    consecutive_losses: s.consecutiveLosses,
    cooldown_until: s.cooldownUntil,
    last_close_at: s.lastCloseAt,
    last_sl_close_by_sym_json: JSON.stringify(s.lastSlCloseAtBySym ?? {}),
    rejection_counts_json: JSON.stringify(s.rejectionCounts ?? {}),
  }));
}

function fromDbSnapshots(
  rows: RegimeShadowSnapshotRow[],
  regimeId: YolRegimeId
): ShadowVariantSnapshot[] {
  const regimePresets = getShadowPresetsForRegime(regimeId);
  return rows.map((row) => {
    let parsedConfig: ShadowVariantConfig;
    try {
      parsedConfig = JSON.parse(row.config_json) as ShadowVariantConfig;
    } catch {
      parsedConfig =
        regimePresets.find((v) => v.id === row.variant_id) ??
        regimePresets[0]!;
    }

    let lastSlCloseAtBySym: Record<string, number> = {};
    try {
      lastSlCloseAtBySym = JSON.parse(row.last_sl_close_by_sym_json || '{}') as Record<
        string,
        number
      >;
    } catch {
      lastSlCloseAtBySym = {};
    }

    let rejectionCounts: Record<string, number> = {};
    try {
      rejectionCounts = JSON.parse(row.rejection_counts_json || '{}') as Record<string, number>;
    } catch {
      rejectionCounts = {};
    }

    return {
      variantId: row.variant_id,
      config: parsedConfig,
      enabled: row.enabled === 1,
      startedAt: row.started_at,
      resetAt: row.reset_at,
      consecutiveLosses: row.consecutive_losses,
      cooldownUntil: row.cooldown_until,
      lastCloseAt: row.last_close_at,
      lastSlCloseAtBySym,
      rejectionCounts,
    };
  });
}

export interface RegimeChampionManagerDeps {
  db: DatabaseSync;
  regimeDetector: RegimeDetectorService;
  regimeRepo: RegimeRepo;
  shadowTradesRepo: ShadowTradesRepo;
  shadowArenaService: ShadowArenaService;
  autoPilotManager: Pick<AutoPilotManager, 'isFlatAndIdleForSwitch' | 'updateConfig' | 'getConfig'> & {
    isExchangeAndAutoPilotFlat?: () => Promise<boolean>;
  };
  slugsService?: SlugsService;
  parityRadarService?: ParityRadarService;
  getAccountSizeUsd?: () => number;
  settingsRepo: Pick<SettingsRepo, 'get' | 'set'>;
  onStatusChange?: (status: RegimeStatusResponse) => void;
}

export interface PromotionResult {
  regimeId: YolRegimeId;
  fromVariantId: string;
  toVariantId: string;
  candidatePf: number;
  baselinePf: number;
  candidateMdd: number;
  tradesCount: number;
}

export type OverrideRegimeResult =
  | { ok: true; status: RegimeStatusResponse }
  | { ok: false; statusCode: 409; error: string };

/**
 * Orchestrates 4-Yol regime transitions, SQLite freeze/unfreeze snapshots,
 * pending switch deferral while live positions are open, and within-regime auto-promotion.
 */
export class RegimeChampionManager {
  private activeYol: YolRegimeId;
  private pendingSwitchYol: YolRegimeId | null = null;
  private pinnedYol: YolRegimeId | null = null;

  constructor(private readonly deps: RegimeChampionManagerDeps) {
    const savedPinned = this.deps.settingsRepo.get<unknown>(SETTING_PINNED_YOL);
    this.pinnedYol = isValidYolRegimeId(savedPinned) ? savedPinned : null;

    if (this.pinnedYol) {
      this.activeYol = this.pinnedYol;
      this.deps.regimeDetector.setActiveYol(this.pinnedYol);
    } else {
      this.activeYol = this.deps.regimeDetector.getState().activeYol;
    }

    this.initializeActiveRegime();
  }

  private initializeActiveRegime(): void {
    const existingChamp = this.deps.regimeRepo.getChampion(this.activeYol);
    const existingSnaps = this.deps.regimeRepo.listSnapshots(this.activeYol);
    const regimePresets = getShadowPresetsForRegime(this.activeYol);
    const validIds = new Set(regimePresets.map((p) => p.id));
    const nowMs = Date.now();

    if (
      existingChamp &&
      existingChamp.initialized === 1 &&
      existingSnaps.length > 0 &&
      validIds.has(existingChamp.champion_variant_id)
    ) {
      let champConfig = this.parseChampionConfig(existingChamp.config_json, this.activeYol);
      const presetMatch = regimePresets.find((p) => p.id === champConfig.id);
      if (
        presetMatch &&
        (champConfig.name !== presetMatch.name || champConfig.description !== presetMatch.description)
      ) {
        champConfig = {
          ...champConfig,
          name: presetMatch.name,
          description: presetMatch.description,
        };
      }
      if (
        existingChamp.champion_variant_id !== champConfig.id ||
        existingChamp.champion_name !== champConfig.name
      ) {
        this.deps.regimeRepo.upsertChampion({
          regime_id: this.activeYol,
          champion_variant_id: champConfig.id,
          champion_name: champConfig.name,
          config_json: JSON.stringify(champConfig),
          initialized: 1,
          updated_at: existingChamp.updated_at,
        });
      }
      this.deps.shadowArenaService.loadRegimeState(
        this.activeYol,
        fromDbSnapshots(existingSnaps, this.activeYol)
      );
      if (process.env.SLUGS_ENGINE_ENABLED !== 'false' && this.deps.slugsService) {
        this.deps.slugsService.setCanliVariantId(this.activeYol, champConfig.id);
        const slugCfg = this.deps.slugsService.getSlugConfig(champConfig.id);
        this.deps.autoPilotManager.updateConfig(
          slugCfg ? mapSlugConfigToAutoPilot(slugCfg) : mapShadowConfigToAutoPilot(champConfig)
        );
      } else {
        this.deps.autoPilotManager.updateConfig(mapShadowConfigToAutoPilot(champConfig));
      }
      return;
    }

    if (existingChamp && !validIds.has(existingChamp.champion_variant_id)) {
      this.deps.db
        .prepare('DELETE FROM regime_shadow_snapshots WHERE regime_id = ?')
        .run(this.activeYol);
    }

    const defaultChamp = regimePresets[0]!;
    this.deps.shadowArenaService.loadRegimeState(this.activeYol);
    const seededSnaps = this.deps.shadowArenaService.exportVariantSnapshots();
    this.deps.regimeRepo.upsertChampion({
      regime_id: this.activeYol,
      champion_variant_id: defaultChamp.id,
      champion_name: defaultChamp.name,
      config_json: JSON.stringify(defaultChamp),
      initialized: 1,
      updated_at: nowMs,
    });
    this.deps.regimeRepo.upsertSnapshots(
      this.activeYol,
      toDbSnapshots(this.activeYol, seededSnaps)
    );
    if (process.env.SLUGS_ENGINE_ENABLED !== 'false' && this.deps.slugsService) {
      this.deps.slugsService.setCanliVariantId(this.activeYol, defaultChamp.id);
      const slugCfg = this.deps.slugsService.getSlugConfig(defaultChamp.id);
      this.deps.autoPilotManager.updateConfig(
        slugCfg ? mapSlugConfigToAutoPilot(slugCfg) : mapShadowConfigToAutoPilot(defaultChamp)
      );
    } else {
      this.deps.autoPilotManager.updateConfig(mapShadowConfigToAutoPilot(defaultChamp));
    }
  }

  private parseChampionConfig(configJson: string, regimeId: YolRegimeId): ShadowVariantConfig {
    const regimePresets = getShadowPresetsForRegime(regimeId);
    try {
      return JSON.parse(configJson) as ShadowVariantConfig;
    } catch {
      return regimePresets[0]!;
    }
  }

  private getCurrentChampionConfig(regimeId: YolRegimeId): ShadowVariantConfig {
    const regimePresets = getShadowPresetsForRegime(regimeId);
    const row = this.deps.regimeRepo.getChampion(regimeId);
    if (!row) return regimePresets[0]!;
    return this.parseChampionConfig(row.config_json, regimeId);
  }

  private switchRegime(fromYol: YolRegimeId, toYol: YolRegimeId): void {
    if (fromYol === toYol) return;
    const nowMs = Date.now();
    const outgoingChampConfig = this.getCurrentChampionConfig(fromYol);
    const fromPresets = getShadowPresetsForRegime(fromYol);
    const toPresets = getShadowPresetsForRegime(toYol);
    const validToIds = new Set(toPresets.map((p) => p.id));

    let incomingChampConfig: ShadowVariantConfig = toPresets[0]!;

    // 1. Freeze outgoing Yol snapshots
    const outgoingSnapshots = this.deps.shadowArenaService.exportVariantSnapshots();
    this.deps.regimeRepo.upsertSnapshots(
      fromYol,
      toDbSnapshots(fromYol, outgoingSnapshots)
    );

    if (!this.deps.regimeRepo.getChampion(fromYol)) {
      this.deps.regimeRepo.upsertChampion({
        regime_id: fromYol,
        champion_variant_id: fromPresets[0]!.id,
        champion_name: fromPresets[0]!.name,
        config_json: JSON.stringify(outgoingChampConfig),
        initialized: 1,
        updated_at: nowMs,
      });
    }

    // 2. Unfreeze incoming Yol OR migrate stale champion OR seed fresh 0-trade variants
    const targetChamp = this.deps.regimeRepo.getChampion(toYol);
    const targetSnaps = this.deps.regimeRepo.listSnapshots(toYol);

    if (
      targetChamp &&
      targetChamp.initialized === 1 &&
      targetSnaps.length > 0 &&
      validToIds.has(targetChamp.champion_variant_id)
    ) {
      incomingChampConfig = this.parseChampionConfig(targetChamp.config_json, toYol);
      const presetMatch = toPresets.find((p) => p.id === incomingChampConfig.id);
      if (
        presetMatch &&
        (incomingChampConfig.name !== presetMatch.name ||
          incomingChampConfig.description !== presetMatch.description)
      ) {
        incomingChampConfig = {
          ...incomingChampConfig,
          name: presetMatch.name,
          description: presetMatch.description,
        };
      }
      if (
        targetChamp.champion_variant_id !== incomingChampConfig.id ||
        targetChamp.champion_name !== incomingChampConfig.name
      ) {
        this.deps.regimeRepo.upsertChampion({
          regime_id: toYol,
          champion_variant_id: incomingChampConfig.id,
          champion_name: incomingChampConfig.name,
          config_json: JSON.stringify(incomingChampConfig),
          initialized: 1,
          updated_at: targetChamp.updated_at,
        });
      }
      this.deps.shadowArenaService.loadRegimeState(toYol, fromDbSnapshots(targetSnaps, toYol));
    } else {
      if (targetChamp && !validToIds.has(targetChamp.champion_variant_id)) {
        this.deps.db
          .prepare('DELETE FROM regime_shadow_snapshots WHERE regime_id = ?')
          .run(toYol);
      }
      this.deps.shadowArenaService.loadRegimeState(toYol);
      const seededSnaps = this.deps.shadowArenaService.exportVariantSnapshots();
      const defaultChamp = toPresets[0]!;
      const defaultSnap =
        seededSnaps.find((s) => s.variantId === defaultChamp.id) ?? seededSnaps[0];
      incomingChampConfig = defaultSnap?.config ?? defaultChamp;
      this.deps.regimeRepo.upsertChampion({
        regime_id: toYol,
        champion_variant_id: incomingChampConfig.id,
        champion_name: incomingChampConfig.name,
        config_json: JSON.stringify(incomingChampConfig),
        initialized: 1,
        updated_at: nowMs,
      });
      this.deps.regimeRepo.upsertSnapshots(toYol, toDbSnapshots(toYol, seededSnaps));
    }

    // 3. Apply incoming champion config to AutoPilotManager & sync detector + SlugsService
    this.activeYol = toYol;
    this.pendingSwitchYol = null;
    this.deps.regimeDetector.setActiveYol(toYol);
    if (process.env.SLUGS_ENGINE_ENABLED !== 'false' && this.deps.slugsService) {
      this.deps.slugsService.setActiveRegime(toYol);
      this.deps.slugsService.setCanliVariantId(toYol, incomingChampConfig.id);
      const slugCfg = this.deps.slugsService.getSlugConfig(incomingChampConfig.id);
      this.deps.autoPilotManager.updateConfig(
        slugCfg ? mapSlugConfigToAutoPilot(slugCfg) : mapShadowConfigToAutoPilot(incomingChampConfig)
      );
    } else {
      this.deps.autoPilotManager.updateConfig(mapShadowConfigToAutoPilot(incomingChampConfig));
      this.deps.slugsService?.setActiveRegime(toYol);
    }
    this.deps.parityRadarService?.onPromotionOrYolSwitch();

    this.deps.onStatusChange?.(this.getStatus());
  }

  /**
   * Processes a closed 1h BTCUSDT anchor candle, applying or deferring any confirmed regime shift.
   */
  public onClosed1hCandle(candle1h: KlineCandle, candles1h: KlineCandle[]): void {
    const result = this.deps.regimeDetector.onClosedCandle(candle1h, candles1h);

    if (this.pinnedYol) {
      if (this.deps.regimeDetector.getState().activeYol !== this.pinnedYol) {
        this.deps.regimeDetector.setActiveYol(this.pinnedYol);
      }
      this.pendingSwitchYol = null;
      this.deps.onStatusChange?.(this.getStatus());
      return;
    }

    if (result.transitioned && result.toYol !== this.activeYol) {
      if (this.deps.autoPilotManager.isFlatAndIdleForSwitch()) {
        this.switchRegime(this.activeYol, result.toYol);
        return;
      }

      // Defer switch while AutoPilot has an open position or active order
      this.pendingSwitchYol = result.toYol;
      this.deps.regimeDetector.setActiveYol(this.activeYol);
      this.deps.onStatusChange?.(this.getStatus());
      return;
    }

    // If a switch was deferred and 1h candles reverted to activeYol before flat, clear pendingSwitchYol
    if (this.pendingSwitchYol && !result.transitioned && result.pendingYol === null) {
      this.pendingSwitchYol = null;
    }

    this.deps.onStatusChange?.(this.getStatus());
  }

  /**
   * Called when AutoPilot transitions to a flat state (IDLE / COOLDOWN_ACTIVE / BLOCKED_SESSION_TRADE_CAP).
   */
  public async onAutoPilotFlat(): Promise<void> {
    const slugsEnabled = process.env.SLUGS_ENGINE_ENABLED !== 'false';
    if (slugsEnabled && this.deps.slugsService) {
      const flat = this.deps.autoPilotManager.isExchangeAndAutoPilotFlat
        ? await this.deps.autoPilotManager.isExchangeAndAutoPilotFlat()
        : this.deps.autoPilotManager.isFlatAndIdleForSwitch();
      if (!flat) return;
      if (this.pendingSwitchYol && this.pendingSwitchYol !== this.activeYol && !this.pinnedYol) {
        this.switchRegime(this.activeYol, this.pendingSwitchYol);
      }
      await this.evaluateSlugsAutoPromotion();
      return;
    }

    if (!this.deps.autoPilotManager.isFlatAndIdleForSwitch()) return;

    if (this.pendingSwitchYol && this.pendingSwitchYol !== this.activeYol && !this.pinnedYol) {
      this.switchRegime(this.activeYol, this.pendingSwitchYol);
    }

    const demoted = this.evaluateChampionDemotion();
    if (!demoted) {
      this.evaluateAutoPromotion();
    }
  }

  public async evaluateSlugsAutoPromotion(nowMs: number = Date.now()): Promise<PromotionResult | null> {
    if (!this.deps.slugsService) return null;
    const liveFlat = this.deps.autoPilotManager.isExchangeAndAutoPilotFlat
      ? await this.deps.autoPilotManager.isExchangeAndAutoPilotFlat()
      : this.deps.autoPilotManager.isFlatAndIdleForSwitch();
    const parityClean = this.deps.parityRadarService?.getStatus().clean ?? true;
    if (!liveFlat || !parityClean) return null;

    const regimeId = this.activeYol;
    const canliId = this.deps.slugsService.getCanliVariantId(regimeId);
    const stats = this.deps.slugsService.getLeaderboardStats(regimeId);
    const canliRow = stats.find((s) => s.variantId === canliId);
    if (!canliRow) return null;

    const recentPromos = this.deps.regimeRepo.listPromotions(regimeId, 1);
    const lastPromotionAt = recentPromos[0]?.promoted_at ?? 0;
    const activeAccountSizeUsd = this.deps.getAccountSizeUsd?.() ?? 5000;

    const eligible = stats.filter((challenger) =>
      evaluateSlugAutoPromotionGate({
        canli: {
          variantId: canliRow.variantId,
          configEpoch: canliRow.configEpoch,
          trades: canliRow.trades,
          shrinkagePf: canliRow.shrinkagePf,
          maxDrawdownUsd: canliRow.maxDrawdownUsd,
          netPnlUsd: canliRow.netPnlUsd,
          editedAt: canliRow.editedAt ?? null,
        },
        challenger: {
          variantId: challenger.variantId,
          enabled: challenger.enabled ?? true,
          trades: challenger.trades,
          shrinkagePf: challenger.shrinkagePf,
          maxDrawdownUsd: challenger.maxDrawdownUsd,
          netPnlUsd: challenger.netPnlUsd,
        },
        lastPromotionAt,
        parityClean,
        liveFlat,
        activeAccountSizeUsd,
        nowMs,
      })
    );

    if (eligible.length === 0) return null;
    const winner = eligible[0]!;
    const winnerCfg = this.deps.slugsService.getSlugConfig(winner.variantId);
    if (!winnerCfg) return null;

    runTransaction(this.deps.db, () => {
      this.deps.autoPilotManager.updateConfig(mapSlugConfigToAutoPilot(winnerCfg));
      this.deps.slugsService!.setCanliVariantId(regimeId, winner.variantId);
      this.deps.regimeRepo.upsertChampion({
        regime_id: regimeId,
        champion_variant_id: winner.variantId,
        champion_name: winner.name,
        config_json: JSON.stringify(winnerCfg),
        initialized: 1,
        updated_at: nowMs,
      });
      this.deps.regimeRepo.insertPromotion({
        regime_id: regimeId,
        from_variant_id: canliId,
        to_variant_id: winner.variantId,
        candidate_pf: winner.shrinkagePf,
        baseline_pf: canliRow.shrinkagePf,
        candidate_mdd: winner.maxDrawdownUsd,
        trades_count: winner.trades,
        promoted_at: nowMs,
        transition_type: 'NORMAL_PROMOTION',
      });
    });

    this.deps.parityRadarService?.onPromotionOrYolSwitch();
    this.deps.onStatusChange?.(this.getStatus());

    return {
      regimeId,
      fromVariantId: canliId,
      toVariantId: winner.variantId,
      candidatePf: winner.shrinkagePf,
      baselinePf: canliRow.shrinkagePf,
      candidateMdd: winner.maxDrawdownUsd,
      tradesCount: winner.trades,
    };
  }

  private getLiveChampionStats(sinceMs: number): {
    count: number;
    consecutiveLosses: number;
    livePf: number;
    liveNetUsd: number;
  } {
    const rows = this.deps.db
      .prepare(
        `SELECT realized_pnl, fees_usd FROM trades
         WHERE status = 'CLOSED' AND closed_at IS NOT NULL AND closed_at >= ?
         ORDER BY closed_at DESC`
      )
      .all(sinceMs) as Array<{ realized_pnl: number; fees_usd: number }>;

    let consecutiveLosses = 0;
    for (const r of rows) {
      const net = (Number(r.realized_pnl) || 0) - (Number(r.fees_usd) || 0);
      if (net < 0) consecutiveLosses += 1;
      else break;
    }

    let grossWin = 0;
    let grossLoss = 0;
    let liveNetUsd = 0;
    for (const r of rows) {
      const net = (Number(r.realized_pnl) || 0) - (Number(r.fees_usd) || 0);
      liveNetUsd += net;
      if (net > 0) grossWin += net;
      else if (net < 0) grossLoss += Math.abs(net);
    }
    const livePf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 999 : 0;
    return { count: rows.length, consecutiveLosses, livePf, liveNetUsd };
  }

  /**
   * Auto-Demotion / Rollback Insurance: if a promoted champion suffers >= 3 consecutive
   * live losses or PF < 1.0 over >= 5 live trades since promotion, roll back to the best
   * eligible alternative shadow variant (or base config if currently on another variant).
   */
  public evaluateChampionDemotion(nowMs: number = Date.now()): PromotionResult | null {
    if (!this.deps.autoPilotManager.isFlatAndIdleForSwitch()) return null;

    const regimeId = this.activeYol;
    const regimePresets = getShadowPresetsForRegime(regimeId);
    const champRow = this.deps.regimeRepo.getChampion(regimeId);
    const baseVariantId = regimePresets[0]!.id;
    const currentChampionId = champRow?.champion_variant_id ?? baseVariantId;
    if (!champRow) return null;

    const liveStats = this.getLiveChampionStats(champRow.updated_at);
    if (liveStats.count === 0) return null;

    const shouldDemote =
      liveStats.consecutiveLosses >= DEMOTION_CONSECUTIVE_LOSSES ||
      (liveStats.count >= DEMOTION_MIN_TRADES && liveStats.livePf < DEMOTION_MIN_PF);
    if (!shouldDemote) return null;

    const leaderboard = this.deps.shadowArenaService.getLeaderboard({
      brokerMode: 'LOCAL_PAPER',
      liveTrades: [],
      regimeId,
    });
    const fallbackCandidates = leaderboard.variants
      .filter(
        (v) =>
          v.enabled &&
          v.variantId !== currentChampionId &&
          v.trades >= RESCUE_MIN_TRADES &&
          v.profitFactor >= PROMOTION_MIN_PF &&
          v.netPnlUsd > 0
      )
      .sort((a, b) => b.profitFactor - a.profitFactor || a.maxDrawdownUsd - b.maxDrawdownUsd);

    if (fallbackCandidates.length === 0 && currentChampionId === baseVariantId) {
      return null;
    }

    const targetId = fallbackCandidates[0]?.variantId ?? baseVariantId;
    const variantConfigs = this.deps.shadowArenaService.getVariantConfigs();
    const targetConfig =
      variantConfigs.find((c) => c.id === targetId) ??
      regimePresets.find((c) => c.id === targetId) ??
      regimePresets[0]!;
    const targetPf = fallbackCandidates[0]?.profitFactor ?? 0;
    const targetMdd = fallbackCandidates[0]?.maxDrawdownUsd ?? 0;

    runTransaction(this.deps.db, () => {
      this.deps.autoPilotManager.updateConfig(mapShadowConfigToAutoPilot(targetConfig));
      this.deps.regimeRepo.upsertChampion({
        regime_id: regimeId,
        champion_variant_id: targetConfig.id,
        champion_name: targetConfig.name,
        config_json: JSON.stringify(targetConfig),
        initialized: 1,
        updated_at: nowMs,
      });
      this.deps.regimeRepo.insertPromotion({
        regime_id: regimeId,
        from_variant_id: currentChampionId,
        to_variant_id: targetConfig.id,
        candidate_pf: targetPf,
        baseline_pf: Number(liveStats.livePf.toFixed(2)),
        candidate_mdd: targetMdd,
        trades_count: liveStats.count,
        promoted_at: nowMs,
        transition_type: 'AUTO_DEMOTION',
      });
    });

    this.deps.onStatusChange?.(this.getStatus());

    return {
      regimeId,
      fromVariantId: currentChampionId,
      toVariantId: targetConfig.id,
      candidatePf: targetPf,
      baselinePf: Number(liveStats.livePf.toFixed(2)),
      candidateMdd: targetMdd,
      tradesCount: liveStats.count,
    };
  }

  /**
   * Evaluates whether a shadow variant in the active Yol qualifies for automatic promotion.
   * Supports 2-tier gating: Normal (15 trades) and Emergency Rescue (6 trades, >=65% WR,
   * >=1.60 PF, >=$15 net) when the live champion is bleeding.
   */
  public evaluateAutoPromotion(nowMs: number = Date.now()): PromotionResult | null {
    if (!this.deps.autoPilotManager.isFlatAndIdleForSwitch()) return null;

    const regimeId = this.activeYol;
    const regimePresets = getShadowPresetsForRegime(regimeId);
    const champRow = this.deps.regimeRepo.getChampion(regimeId);
    const currentChampionId =
      champRow?.champion_variant_id ?? regimePresets[0]!.id;

    const leaderboard = this.deps.shadowArenaService.getLeaderboard({
      brokerMode: 'LOCAL_PAPER',
      liveTrades: [],
      regimeId,
    });

    const baselineStats = leaderboard.variants.find(
      (v) => v.variantId === currentChampionId
    );
    const baselinePf = baselineStats?.profitFactor ?? 0;
    const baselineMdd = baselineStats?.maxDrawdownUsd ?? 0;
    const baselineTotalNet = (baselineStats?.netPnlUsd ?? 0) + (baselineStats?.unrealizedPnlUsd ?? 0);

    const minPfRequired = Math.max(PROMOTION_MIN_PF, baselinePf + PROMOTION_PF_MARGIN);
    const maxMddAllowed = Math.max(baselineMdd, PROMOTION_MDD_FLOOR);

    const liveStats = champRow ? this.getLiveChampionStats(champRow.updated_at) : null;
    const isEmergencyRescue = Boolean(
      liveStats &&
        ((liveStats.count >= RESCUE_LIVE_MIN_TRADES && liveStats.livePf < RESCUE_LIVE_MAX_PF) ||
          liveStats.liveNetUsd <= RESCUE_LIVE_MAX_NET_USD)
    );

    const eligible = leaderboard.variants.filter((v) => {
      if (!v.enabled || v.variantId === currentChampionId) return false;
      if (v.maxDrawdownUsd > maxMddAllowed) return false;
      const totalNet = v.netPnlUsd + v.unrealizedPnlUsd;
      if (totalNet <= baselineTotalNet) return false;

      if (isEmergencyRescue) {
        return (
          v.trades >= RESCUE_MIN_TRADES &&
          v.winRate >= RESCUE_MIN_WR_PCT &&
          v.profitFactor >= RESCUE_MIN_PF &&
          totalNet >= RESCUE_MIN_NET_USD
        );
      }
      return v.trades >= PROMOTION_MIN_TRADES && v.profitFactor >= minPfRequired;
    });

    if (eligible.length === 0) return null;

    eligible.sort((a, b) => {
      if (b.profitFactor !== a.profitFactor) return b.profitFactor - a.profitFactor;
      if (a.maxDrawdownUsd !== b.maxDrawdownUsd) return a.maxDrawdownUsd - b.maxDrawdownUsd;
      if (b.netPnlUsd !== a.netPnlUsd) return b.netPnlUsd - a.netPnlUsd;
      return a.variantId.localeCompare(b.variantId);
    });

    const winner = eligible[0]!;
    const variantConfigs = this.deps.shadowArenaService.getVariantConfigs();
    const winnerConfig =
      variantConfigs.find((c) => c.id === winner.variantId) ??
      regimePresets.find((c) => c.id === winner.variantId);
    if (!winnerConfig) return null;

    runTransaction(this.deps.db, () => {
      this.deps.autoPilotManager.updateConfig(mapShadowConfigToAutoPilot(winnerConfig));
      this.deps.regimeRepo.upsertChampion({
        regime_id: regimeId,
        champion_variant_id: winner.variantId,
        champion_name: winner.name,
        config_json: JSON.stringify(winnerConfig),
        initialized: 1,
        updated_at: nowMs,
      });
      this.deps.regimeRepo.insertPromotion({
        regime_id: regimeId,
        from_variant_id: currentChampionId,
        to_variant_id: winner.variantId,
        candidate_pf: winner.profitFactor,
        baseline_pf: baselinePf,
        candidate_mdd: winner.maxDrawdownUsd,
        trades_count: winner.trades,
        promoted_at: nowMs,
        transition_type: isEmergencyRescue ? 'EMERGENCY_RESCUE' : 'NORMAL_PROMOTION',
      });
    });

    this.deps.onStatusChange?.(this.getStatus());

    return {
      regimeId,
      fromVariantId: currentChampionId,
      toVariantId: winner.variantId,
      candidatePf: winner.profitFactor,
      baselinePf,
      candidateMdd: winner.maxDrawdownUsd,
      tradesCount: winner.trades,
    };
  }

  /**
   * Manually switches and/or pins/unpins the active regime when AutoPilot is flat.
   */
  public overrideRegime(req: RegimeOverrideRequest): OverrideRegimeResult {
    if (req.regimeId === null) {
      this.pinnedYol = null;
      this.deps.settingsRepo.set(SETTING_PINNED_YOL, null);
      const detectedYol = this.deps.regimeDetector.getState().activeYol;
      if (detectedYol !== this.activeYol) {
        if (this.deps.autoPilotManager.isFlatAndIdleForSwitch()) {
          this.switchRegime(this.activeYol, detectedYol);
        } else {
          this.pendingSwitchYol = detectedYol;
        }
      }
      const status = this.getStatus();
      this.deps.onStatusChange?.(status);
      return { ok: true, status };
    }

    if (!this.deps.autoPilotManager.isFlatAndIdleForSwitch()) {
      return {
        ok: false,
        statusCode: 409,
        error: 'Cannot override regime while AutoPilot has an open position or active order',
      };
    }

    this.pinnedYol = req.pin === true ? req.regimeId : null;
    this.deps.settingsRepo.set(SETTING_PINNED_YOL, this.pinnedYol);
    this.pendingSwitchYol = null;

    if (req.regimeId !== this.activeYol) {
      this.switchRegime(this.activeYol, req.regimeId);
    } else {
      this.deps.onStatusChange?.(this.getStatus());
    }

    return { ok: true, status: this.getStatus() };
  }

  public getStatus(): RegimeStatusResponse {
    const det = this.deps.regimeDetector.getState();
    const championsByRegime = new Map(
      this.deps.regimeRepo.listChampions().map((c) => [c.regime_id, c])
    );

    const regimes: RegimeSummary[] = ALL_YOL_REGIMES.map((regimeId) => {
      const champ = championsByRegime.get(regimeId);
      const defaultPreset = getShadowPresetsForRegime(regimeId)[0]!;
      const initialized = champ ? champ.initialized === 1 : false;
      const championVariantId =
        champ?.champion_variant_id ?? defaultPreset.id;
      const championName =
        champ?.champion_name ?? defaultPreset.name;

      const closed = initialized
        ? this.deps.shadowTradesRepo.listClosedTrades(championVariantId, 10_000, regimeId)
        : [];
      const stats = computeClosedTradeStats(closed);

      return {
        regimeId,
        label: YOL_LABELS[regimeId],
        initialized,
        championVariantId,
        championName,
        trades: stats.trades,
        profitFactor: stats.profitFactor,
        maxDrawdownUsd: stats.maxDrawdownUsd,
        netPnlUsd: stats.netPnlUsd,
      };
    });

    const recentPromotions = this.deps.regimeRepo.listPromotions(undefined, 10).map((p, idx) => ({
      id: p.id ?? idx + 1,
      regimeId: p.regime_id,
      fromVariantId: p.from_variant_id,
      toVariantId: p.to_variant_id,
      candidatePf: p.candidate_pf,
      baselinePf: p.baseline_pf,
      candidateMdd: p.candidate_mdd,
      tradesCount: p.trades_count,
      promotedAt: p.promoted_at,
      ...(p.transition_type ? { transitionType: p.transition_type } : {}),
    }));

    return {
      activeYol: this.activeYol,
      pendingYol: this.pendingSwitchYol ?? det.pendingYol,
      pinnedYol: this.pinnedYol,
      consecutiveBars: det.consecutiveBars,
      requiredBars: det.requiredBars,
      indicators: det.indicators,
      regimes,
      recentPromotions,
      updatedAt: Date.now(),
    };
  }
}
