import type { ParityRadarStatus } from '@tradeos/shared';
import type { SettingsRepo, SlugsRepo } from '../db/sqlite.js';

const PARITY_SETTINGS_KEY = 'parity_radar_state';

export interface ParityRadarOptions {
  slugsRepo: SlugsRepo;
  settingsRepo: SettingsRepo;
  isExchangeAndAutoPilotFlat: () => Promise<boolean>;
  getLiveSizingBasisUsd: () => number;
  onDiscardTwin?: () => void;
  onAnchorTwinBalance?: (balanceUsd: number) => void;
  onRecordCheckpoint?: (nowMs: number) => void;
  getLiveCooldownUntil?: () => number;
  onSyncTwinCooldown?: (untilMs: number) => void;
  settlementGraceMs?: number;
  pnlDriftThresholdUsd?: number;
  nowMs?: () => number;
}

/**
 * Monitors LIVE vs silent TWIN execution parity for the active CANLI Slug.
 * Persists freeze state in SQLite settings so restarts never silently clear drift.
 */
export class ParityRadarService {
  private readonly slugsRepo: SlugsRepo;
  private readonly settingsRepo: SettingsRepo;
  private readonly isExchangeAndAutoPilotFlat: () => Promise<boolean>;
  private readonly getLiveSizingBasisUsd: () => number;
  private readonly onDiscardTwin?: () => void;
  private readonly onAnchorTwinBalance?: (balanceUsd: number) => void;
  private readonly onRecordCheckpoint?: (nowMs: number) => void;
  private readonly getLiveCooldownUntil?: () => number;
  private readonly onSyncTwinCooldown?: (untilMs: number) => void;
  private readonly settlementGraceMs: number;
  private readonly pnlDriftThresholdUsd: number;
  private readonly nowFn: () => number;
  private status: ParityRadarStatus;

  constructor(opts: ParityRadarOptions) {
    this.slugsRepo = opts.slugsRepo;
    this.settingsRepo = opts.settingsRepo;
    this.isExchangeAndAutoPilotFlat = opts.isExchangeAndAutoPilotFlat;
    this.getLiveSizingBasisUsd = opts.getLiveSizingBasisUsd;
    this.onDiscardTwin = opts.onDiscardTwin;
    this.onAnchorTwinBalance = opts.onAnchorTwinBalance;
    this.onRecordCheckpoint = opts.onRecordCheckpoint;
    this.getLiveCooldownUntil = opts.getLiveCooldownUntil;
    this.onSyncTwinCooldown = opts.onSyncTwinCooldown;
    this.settlementGraceMs = opts.settlementGraceMs ?? 15_000;
    this.pnlDriftThresholdUsd = opts.pnlDriftThresholdUsd ?? 15.0;
    this.nowFn = opts.nowMs ?? (() => Date.now());

    const persisted = this.settingsRepo.get<ParityRadarStatus>(PARITY_SETTINGS_KEY);
    const now = this.nowFn();
    this.status = persisted ?? {
      clean: true,
      driftDetected: false,
      tradeCountDelta: 0,
      netPnlDeltaUsd: 0,
      lastResyncAt: now,
      lastCheckedAt: now,
      frozenSince: null,
      reason: null,
    };
  }

  public getStatus(): ParityRadarStatus {
    return { ...this.status };
  }

  public evaluate(canliVariantId: string, configEpoch: number): ParityRadarStatus {
    const now = this.nowFn();
    const anchor = this.status.lastResyncAt;
    const cutoff = now - this.settlementGraceMs;

    const liveTrades = this.slugsRepo
      .listTrades({ variantId: canliVariantId, executionMode: 'LIVE', configEpoch, status: 'CLOSED', limit: 1000 })
      .filter((t) => (t.closed_at ?? 0) >= anchor && (t.closed_at ?? 0) <= cutoff && t.exit_reason !== 'MANUAL_CLOSE');

    const twinTrades = this.slugsRepo
      .listTrades({ variantId: canliVariantId, executionMode: 'TWIN', configEpoch, status: 'CLOSED', limit: 1000 })
      .filter((t) => (t.closed_at ?? 0) >= anchor && (t.closed_at ?? 0) <= cutoff && t.exit_reason !== 'MANUAL_CLOSE');

    const tradeCountDelta = Math.abs(liveTrades.length - twinTrades.length);
    const liveNet = liveTrades.reduce((acc, t) => acc + (t.realized_pnl_usd - (t.fees_usd ?? 0)), 0);
    const twinNet = twinTrades.reduce((acc, t) => acc + (t.realized_pnl_usd - (t.fees_usd ?? 0)), 0);
    const netPnlDeltaUsd = Number(Math.abs(liveNet - twinNet).toFixed(2));

    const drifted = tradeCountDelta > 1 || netPnlDeltaUsd > this.pnlDriftThresholdUsd;
    if (drifted && !this.status.driftDetected) {
      this.status.driftDetected = true;
      this.status.clean = false;
      this.status.frozenSince = now;
      this.status.reason =
        tradeCountDelta > 1
          ? `Trade count mismatch (${liveTrades.length} LIVE vs ${twinTrades.length} TWIN)`
          : `Net PnL drift ($${netPnlDeltaUsd.toFixed(2)} > $${this.pnlDriftThresholdUsd.toFixed(2)})`;
    }

    this.status.tradeCountDelta = tradeCountDelta;
    this.status.netPnlDeltaUsd = netPnlDeltaUsd;
    this.status.lastCheckedAt = now;
    this.persist();
    return this.getStatus();
  }

  public onPromotionOrYolSwitch(): void {
    const now = this.nowFn();
    this.onDiscardTwin?.();
    const liveCooldownUntil = this.getLiveCooldownUntil?.() ?? 0;
    if (liveCooldownUntil > now) {
      this.onSyncTwinCooldown?.(liveCooldownUntil);
    }
    this.onAnchorTwinBalance?.(this.getLiveSizingBasisUsd());
    this.onRecordCheckpoint?.(now);
    this.status = {
      clean: true,
      driftDetected: false,
      tradeCountDelta: 0,
      netPnlDeltaUsd: 0,
      lastResyncAt: now,
      lastCheckedAt: now,
      frozenSince: null,
      reason: null,
    };
    this.persist();
  }

  public async resync(): Promise<{ ok: boolean; statusCode: number; parityRadar: ParityRadarStatus; error?: string }> {
    const flat = await this.isExchangeAndAutoPilotFlat();
    if (!flat) {
      return {
        ok: false,
        statusCode: 409,
        parityRadar: this.getStatus(),
        error: 'Cannot re-sync parity while Live AutoPilot or Bybit position is open/chasing',
      };
    }

    const now = this.nowFn();
    this.onDiscardTwin?.();
    const liveCooldownUntil = this.getLiveCooldownUntil?.() ?? 0;
    if (liveCooldownUntil > now) {
      this.onSyncTwinCooldown?.(liveCooldownUntil);
    }
    this.onAnchorTwinBalance?.(this.getLiveSizingBasisUsd());
    this.onRecordCheckpoint?.(now);
    this.status = {
      clean: true,
      driftDetected: false,
      tradeCountDelta: 0,
      netPnlDeltaUsd: 0,
      lastResyncAt: now,
      lastCheckedAt: now,
      frozenSince: null,
      reason: null,
    };
    this.persist();
    return { ok: true, statusCode: 200, parityRadar: this.getStatus() };
  }

  private persist(): void {
    this.settingsRepo.set(PARITY_SETTINGS_KEY, this.status);
  }
}
