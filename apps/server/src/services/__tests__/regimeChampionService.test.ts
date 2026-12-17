import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { AutoPilotConfig, KlineCandle, ShadowTradeRecord } from '@tradeos/shared';
import {
  initializeDatabase,
  RegimeRepo,
  SettingsRepo,
  ShadowTradesRepo,
} from '../../db/sqlite.js';
import { RegimeDetectorService } from '../../quant/regimeDetector.js';
import {
  DEFAULT_SHADOW_VARIANTS,
  ShadowArenaService,
} from '../shadowArenaService.js';
import {
  mapShadowConfigToAutoPilot,
  RegimeChampionManager,
} from '../regimeChampionService.js';

function makeCandles(
  count: number,
  opts: {
    startClose?: number;
    step?: number;
    spread?: number;
    startTime?: number;
  } = {}
): KlineCandle[] {
  const {
    startClose = 50_000,
    step = 0,
    spread = 100,
    startTime = 1_700_000_000,
  } = opts;
  const candles: KlineCandle[] = [];
  for (let i = 0; i < count; i++) {
    const close = startClose + i * step;
    const open = i === 0 ? close : candles[i - 1]!.close;
    const high = Math.max(open, close) + spread;
    const low = Math.min(open, close) - spread;
    candles.push({
      time: startTime + i * 3600,
      open,
      high,
      low,
      close,
      volume: 1000,
    });
  }
  return candles;
}

function makeClosedShadowTrade(
  id: string,
  variantId: string,
  regimeId: string,
  pnlUsd: number,
  closedAt: number
): { trade: ShadowTradeRecord; regimeId: string } {
  return {
    regimeId,
    trade: {
      id,
      variant_id: variantId,
      symbol: 'SOLUSDT',
      side: 'BUY',
      status: 'CLOSED',
      entry_price: 100,
      exit_price: pnlUsd >= 0 ? 102 : 99,
      initial_stop_loss: 98,
      stop_loss: 98,
      tp1: 102,
      tp2: 104,
      qty: 10,
      remaining_qty: 0,
      atr: 1,
      tp1_hit: pnlUsd >= 0 ? 1 : 0,
      is_breakeven: 0,
      trailing_stop_active: 0,
      peak_price: 102,
      peak_mfe: 2,
      worst_price: 99,
      partial_realized_pnl_usd: 0,
      realized_pnl_usd: pnlUsd,
      fees_usd: 0,
      exit_reason: pnlUsd >= 0 ? 'TAKE_PROFIT_2' : 'STOP_LOSS',
      score: 75,
      opened_at: closedAt - 60_000,
      closed_at: closedAt,
    },
  };
}

describe('RegimeChampionManager', () => {
  let db: DatabaseSync;
  let settingsRepo: SettingsRepo;
  let regimeRepo: RegimeRepo;
  let shadowTradesRepo: ShadowTradesRepo;
  let shadowArenaService: ShadowArenaService;
  let regimeDetector: RegimeDetectorService;
  let isFlat: boolean;
  let autoPilotConfig: AutoPilotConfig;
  let updateConfigSpy: ReturnType<typeof vi.fn>;
  let statusBroadcasts: number;
  let manager: RegimeChampionManager;

  beforeEach(() => {
    db = initializeDatabase(':memory:');
    settingsRepo = new SettingsRepo(db);
    regimeRepo = new RegimeRepo(db);
    shadowTradesRepo = new ShadowTradesRepo(db);
    shadowArenaService = new ShadowArenaService(shadowTradesRepo, DEFAULT_SHADOW_VARIANTS, true);
    regimeDetector = new RegimeDetectorService(settingsRepo);
    isFlat = true;
    autoPilotConfig = {
      enabled: true,
      consensusThreshold: 70,
      marginAllocationPct: 5,
      leverage: 10,
      oppositeExitEnabled: true,
      circuitBreakerConsecutiveLosses: 2,
      circuitBreakerCooldownMs: 3_600_000,
    };
    updateConfigSpy = vi.fn((partial: Partial<AutoPilotConfig>) => {
      autoPilotConfig = { ...autoPilotConfig, ...partial };
    });
    statusBroadcasts = 0;

    manager = new RegimeChampionManager({
      db,
      regimeDetector,
      regimeRepo,
      shadowTradesRepo,
      shadowArenaService,
      autoPilotManager: {
        isFlatAndIdleForSwitch: () => isFlat,
        updateConfig: updateConfigSpy,
        getConfig: () => autoPilotConfig,
      },
      settingsRepo,
      onStatusChange: () => {
        statusBroadcasts += 1;
      },
    });
  });

  afterEach(() => {
    db.close();
  });

  it('maps ShadowVariantConfig fields to AutoPilotConfig cleanly', () => {
    const mapped = mapShadowConfigToAutoPilot({
      ...DEFAULT_SHADOW_VARIANTS[0]!,
      slAtrMult: 2.2,
      tp1AtrMult: 1.8,
      tp2AtrMult: 3.5,
      beTriggerAtrMult: 1.1,
      beMinPct: 0.002,
      timeDecayMs: 1_800_000,
      counterImpulseGuardPct: 0.015,
      counterMomentumSellMinScore: 78,
      maxConcurrentPositions: 3,
      requireProtectedForSlot2: true,
      slot2MinScore: 74,
      symbolMinScores: { SOLUSDT: 72 },
    });

    expect(mapped).toEqual({
      consensusThreshold: 70,
      leverage: 10,
      slAtrMult: 2.2,
      tp1AtrMult: 1.8,
      tp2AtrMult: 3.5,
      beTriggerAtrMult: 1.1,
      beMinPct: 0.002,
      timeDecayMs: 1_800_000,
      counterImpulseGuardPct: 0.015,
      counterMomentumSellMinScore: 78,
      maxConcurrentPositions: 3,
      requireProtectedForSlot2: true,
      slot2MinScore: 74,
      symbolMinScores: { SOLUSDT: 72 },
      allowedSymbols: undefined,
      minDirectionalVotes: undefined,
      tp1CloseRatio: undefined,
      pillarWeights: { LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 },
      staleRecoveryEnabled: true,
      staleRecoveryBePct: undefined,
    });
  });

  it('queues pendingYol while live position is open and applies switch on onAutoPilotFlat()', () => {
    const bullHistory = makeCandles(210, { startClose: 50_000, step: 40, spread: 80 });
    regimeDetector.warmup(bullHistory);

    // Confirm shift to YOL_1_BULL while flat = false
    isFlat = false;
    let series = [...bullHistory];
    for (let i = 0; i < 3; i++) {
      const next: KlineCandle = {
        time: series[series.length - 1]!.time + 3600,
        open: series[series.length - 1]!.close,
        high: series[series.length - 1]!.close + 120,
        low: series[series.length - 1]!.close - 40,
        close: series[series.length - 1]!.close + 60,
        volume: 1000,
      };
      series = [...series, next];
      manager.onClosed1hCandle(next, series);
    }

    // Must still be YOL_3_CHOP while open, with YOL_1_BULL queued
    const duringOpen = manager.getStatus();
    expect(duringOpen.activeYol).toBe('YOL_3_CHOP');
    expect(duringOpen.pendingYol).toBe('YOL_1_BULL');

    // Now live closes and transitions to flat
    isFlat = true;
    manager.onAutoPilotFlat();

    const afterFlat = manager.getStatus();
    expect(afterFlat.activeYol).toBe('YOL_1_BULL');
    expect(afterFlat.pendingYol).toBeNull();
    expect(shadowArenaService.getActiveRegimeId()).toBe('YOL_1_BULL');
    expect(afterFlat.regimes.find((r) => r.regimeId === 'YOL_1_BULL')?.initialized).toBe(true);
    expect(statusBroadcasts).toBeGreaterThan(0);
  });

  it('clears pendingYol if 1h candles revert to activeYol before AutoPilot becomes flat', () => {
    const dummyCandle: KlineCandle = {
      time: 1_700_000_000,
      open: 50_000,
      high: 50_100,
      low: 49_900,
      close: 50_000,
      volume: 1000,
    };

    const spy = vi.spyOn(regimeDetector, 'onClosedCandle');
    spy.mockReturnValueOnce({
      transitioned: true,
      fromYol: 'YOL_3_CHOP',
      toYol: 'YOL_1_BULL',
      pendingYol: null,
    });

    isFlat = false;
    manager.onClosed1hCandle(dummyCandle, [dummyCandle]);
    expect(manager.getStatus().activeYol).toBe('YOL_3_CHOP');
    expect(manager.getStatus().pendingYol).toBe('YOL_1_BULL');

    // Next 1h candle reverts classification back to activeYol (YOL_3_CHOP)
    spy.mockReturnValueOnce({
      transitioned: false,
      fromYol: 'YOL_3_CHOP',
      toYol: 'YOL_3_CHOP',
      pendingYol: null,
    });
    manager.onClosed1hCandle(dummyCandle, [dummyCandle]);
    expect(manager.getStatus().pendingYol).toBeNull();

    // Closing live position must NOT fire stale switch
    isFlat = true;
    manager.onAutoPilotFlat();
    expect(manager.getStatus().activeYol).toBe('YOL_3_CHOP');
  });

  it('freezes outgoing Yol and seeds uninitialized Yol at 0 trades, then restores on return', () => {
    // Seed a trade in YOL_3_CHOP
    const t = makeClosedShadowTrade('t-chop-1', DEFAULT_SHADOW_VARIANTS[0]!.id, 'YOL_3_CHOP', 25, 1_700_010_000);
    shadowTradesRepo.insertTrade(t.trade, t.regimeId);

    const res1 = manager.overrideRegime({ regimeId: 'YOL_2_BEAR', pin: false });
    expect(res1.ok).toBe(true);
    expect(manager.getStatus().activeYol).toBe('YOL_2_BEAR');
    expect(shadowArenaService.getActiveRegimeId()).toBe('YOL_2_BEAR');

    // YOL_2_BEAR starts at 0 trades
    const bearSummary = manager.getStatus().regimes.find((r) => r.regimeId === 'YOL_2_BEAR');
    expect(bearSummary?.initialized).toBe(true);
    expect(bearSummary?.trades).toBe(0);

    // Return to YOL_3_CHOP -> restores its snapshots & trade count
    const res2 = manager.overrideRegime({ regimeId: 'YOL_3_CHOP', pin: false });
    expect(res2.ok).toBe(true);
    const chopSummary = manager.getStatus().regimes.find((r) => r.regimeId === 'YOL_3_CHOP');
    expect(chopSummary?.trades).toBe(1);
    expect(chopSummary?.netPnlUsd).toBe(25);
  });

  it('promotes only when trades >= 15, PF >= max(1.35, baselinePf + 0.25), MDD <= max(baselineMdd, 150) with deterministic tie-break', () => {
    const vBase = DEFAULT_SHADOW_VARIANTS[0]!.id; // v27_control
    const vCandA = DEFAULT_SHADOW_VARIANTS[1]!.id; // v27_anti_imp
    const vCandB = DEFAULT_SHADOW_VARIANTS[2]!.id;

    const baseTime = Date.now() + 1_000;

    // Baseline: 15 trades, PF = 1.20 (9 wins * 10 = 90, 6 losses * -12.5 = -75, net = +15)
    for (let i = 0; i < 9; i++) {
      const tr = makeClosedShadowTrade(`b-w-${i}`, vBase, 'YOL_3_CHOP', 10, baseTime + i * 1000);
      shadowTradesRepo.insertTrade(tr.trade, tr.regimeId);
    }
    for (let i = 0; i < 6; i++) {
      const tr = makeClosedShadowTrade(`b-l-${i}`, vBase, 'YOL_3_CHOP', -12.5, baseTime + 20_000 + i * 1000);
      shadowTradesRepo.insertTrade(tr.trade, tr.regimeId);
    }

    // Candidate A: only 14 trades (should NOT promote yet)
    for (let i = 0; i < 11; i++) {
      const tr = makeClosedShadowTrade(`a-w-${i}`, vCandA, 'YOL_3_CHOP', 20, baseTime + i * 1000);
      shadowTradesRepo.insertTrade(tr.trade, tr.regimeId);
    }
    for (let i = 0; i < 3; i++) {
      const tr = makeClosedShadowTrade(`a-l-${i}`, vCandA, 'YOL_3_CHOP', -25, baseTime + 20_000 + i * 1000);
      shadowTradesRepo.insertTrade(tr.trade, tr.regimeId);
    }

    expect(manager.evaluateAutoPromotion(baseTime + 100_000)).toBeNull();

    // Add 15th trade to Candidate A -> PF = 220 / 88 = 2.50, MDD = 88, net = 132
    const trA15 = makeClosedShadowTrade('a-l-3', vCandA, 'YOL_3_CHOP', -13, baseTime + 30_000);
    shadowTradesRepo.insertTrade(trA15.trade, trA15.regimeId);

    // Candidate B: 15 trades, exact same PF = 2.50 (200 / 80) and lower MDD = 80
    for (let i = 0; i < 11; i++) {
      const tr = makeClosedShadowTrade(`c-w-${i}`, vCandB, 'YOL_3_CHOP', 200 / 11, baseTime + i * 2000);
      shadowTradesRepo.insertTrade(tr.trade, tr.regimeId);
    }
    for (let i = 0; i < 4; i++) {
      const tr = makeClosedShadowTrade(`c-l-${i}`, vCandB, 'YOL_3_CHOP', -20, baseTime + i * 2000 + 1000);
      shadowTradesRepo.insertTrade(tr.trade, tr.regimeId);
    }

    const promo = manager.evaluateAutoPromotion(baseTime + 200_000);
    expect(promo).not.toBeNull();
    expect(promo!.fromVariantId).toBe(vBase);
    expect(promo!.toVariantId).toBe(vCandB);
    expect(regimeRepo.getChampion('YOL_3_CHOP')?.champion_variant_id).toBe(vCandB);
    expect(regimeRepo.listPromotions('YOL_3_CHOP')).toHaveLength(1);
    expect(updateConfigSpy).toHaveBeenCalled();
  });

  it('demotes a promoted champion back to base v27_control after 3 consecutive live losses', () => {
    const baseTime = Date.now() + 1_000;
    const baseId = DEFAULT_SHADOW_VARIANTS[0]!.id;
    const promotedCfg = DEFAULT_SHADOW_VARIANTS[1]!;

    regimeRepo.upsertChampion({
      regime_id: 'YOL_3_CHOP',
      champion_variant_id: promotedCfg.id,
      champion_name: promotedCfg.name,
      config_json: JSON.stringify(promotedCfg),
      initialized: 1,
      updated_at: baseTime,
    });

    const insertLiveLoss = (id: string, closedAt: number) => {
      db.prepare(
        `INSERT INTO trades (id, symbol, side, status, entry_price, exit_price, quantity, remaining_qty, leverage, margin_usd, stop_loss, tp1, tp2, realized_pnl, fees_usd, opened_at, closed_at, broker_mode)
         VALUES (?, 'SOLUSDT', 'BUY', 'CLOSED', 57, 56.5, 10, 0, 10, 57, 56, 58, 59, -15, 1, ?, ?, 'BYBIT_TESTNET')`
      ).run(id, closedAt - 1000, closedAt);
    };

    insertLiveLoss('l1', baseTime + 10_000);
    insertLiveLoss('l2', baseTime + 20_000);
    expect(manager.evaluateChampionDemotion(baseTime + 25_000)).toBeNull();

    insertLiveLoss('l3', baseTime + 30_000);
    const demoted = manager.evaluateChampionDemotion(baseTime + 35_000);
    expect(demoted).not.toBeNull();
    expect(demoted!.fromVariantId).toBe(promotedCfg.id);
    expect(demoted!.toVariantId).toBe(baseId);
    expect(updateConfigSpy).toHaveBeenCalled();
    expect(regimeRepo.getChampion('YOL_3_CHOP')!.champion_variant_id).toBe(baseId);
  });

  it('rejects overrideRegime with 409 when not flat, and respects pin/unpin', () => {
    isFlat = false;
    const conflict = manager.overrideRegime({ regimeId: 'YOL_4_PANIC', pin: true });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.statusCode).toBe(409);
    }

    isFlat = true;
    const pinned = manager.overrideRegime({ regimeId: 'YOL_2_BEAR', pin: true });
    expect(pinned.ok).toBe(true);
    expect(manager.getStatus().activeYol).toBe('YOL_2_BEAR');
    expect(manager.getStatus().pinnedYol).toBe('YOL_2_BEAR');

    // 1h candles should not override while pinned
    const bullHistory = makeCandles(210, { startClose: 50_000, step: 40, spread: 80 });
    regimeDetector.warmup(bullHistory);
    let series = [...bullHistory];
    for (let i = 0; i < 3; i++) {
      const next: KlineCandle = {
        time: series[series.length - 1]!.time + 3600,
        open: series[series.length - 1]!.close,
        high: series[series.length - 1]!.close + 120,
        low: series[series.length - 1]!.close - 40,
        close: series[series.length - 1]!.close + 60,
        volume: 1000,
      };
      series = [...series, next];
      manager.onClosed1hCandle(next, series);
    }
    expect(manager.getStatus().activeYol).toBe('YOL_2_BEAR');

    // Unpin with null
    const unpinned = manager.overrideRegime({ regimeId: null });
    expect(unpinned.ok).toBe(true);
    expect(manager.getStatus().pinnedYol).toBeNull();
  });

  it('migrates stale YOL_2_BEAR champion (v28_alts_strict) to v29_bear_2_1 on switchRegime and syncs AutoPilot', () => {
    const staleBearCfg = DEFAULT_SHADOW_VARIANTS.find((v) => v.id === 'v28_alts_strict')!;
    const now = Date.now() - 10_000;
    regimeRepo.upsertChampion({
      regime_id: 'YOL_2_BEAR',
      champion_variant_id: staleBearCfg.id,
      champion_name: staleBearCfg.name,
      config_json: JSON.stringify(staleBearCfg),
      initialized: 1,
      updated_at: now,
    });
    regimeRepo.upsertSnapshots('YOL_2_BEAR', [
      {
        regime_id: 'YOL_2_BEAR',
        variant_id: staleBearCfg.id,
        config_json: JSON.stringify(staleBearCfg),
        enabled: 1,
        started_at: now,
        reset_at: now,
        consecutive_losses: 1,
        cooldown_until: 0,
        last_close_at: 0,
        last_sl_close_by_sym_json: '{}',
        rejection_counts_json: '{}',
      },
    ]);

    updateConfigSpy.mockClear();
    const res = manager.overrideRegime({ regimeId: 'YOL_2_BEAR', pin: true });
    expect(res.ok).toBe(true);

    const bearChamp = regimeRepo.getChampion('YOL_2_BEAR');
    expect(bearChamp?.champion_variant_id).toBe('v29_bear_2_1');
    expect(bearChamp?.champion_name).toBe('Yol 2.1: Sweep & Reclaim');

    const bearSnaps = regimeRepo.listSnapshots('YOL_2_BEAR');
    expect(bearSnaps).toHaveLength(10);
    expect(bearSnaps.every((s) => s.variant_id.startsWith('v29_bear_2_'))).toBe(true);

    expect(updateConfigSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        consensusThreshold: 72,
        slAtrMult: 2.3,
        tp1AtrMult: 3.0,
        tp2AtrMult: 5.0,
        allowedSymbols: ['BTCUSDT', 'SOLUSDT', 'XRPUSDT'],
      })
    );
  });

  it('migrates stale YOL_2_BEAR champion on boot initializeActiveRegime and updates YOL_3_CHOP champion_name', () => {
    // 1. Seed stale YOL_3_CHOP name ('Wing 1: Sweep & Reclaim') and stale YOL_2_BEAR champion ('v28_alts_strict')
    const oldChopCfg = { ...DEFAULT_SHADOW_VARIANTS[0]!, name: 'Wing 1: Sweep & Reclaim' };
    const staleBearCfg = DEFAULT_SHADOW_VARIANTS.find((v) => v.id === 'v28_alts_strict')!;
    const now = Date.now() - 10_000;

    regimeRepo.upsertChampion({
      regime_id: 'YOL_3_CHOP',
      champion_variant_id: 'v28_sweep_reclaim',
      champion_name: 'Wing 1: Sweep & Reclaim',
      config_json: JSON.stringify(oldChopCfg),
      initialized: 1,
      updated_at: now,
    });
    regimeRepo.upsertSnapshots('YOL_3_CHOP', [
      {
        regime_id: 'YOL_3_CHOP',
        variant_id: 'v28_sweep_reclaim',
        config_json: JSON.stringify(oldChopCfg),
        enabled: 1,
        started_at: now,
        reset_at: now,
        consecutive_losses: 0,
        cooldown_until: 0,
        last_close_at: 0,
        last_sl_close_by_sym_json: '{}',
        rejection_counts_json: '{}',
      },
    ]);

    // Boot manager on YOL_3_CHOP -> updates champion_name to Yol 3.1: Sweep & Reclaim
    const chopArena = new ShadowArenaService(shadowTradesRepo, DEFAULT_SHADOW_VARIANTS, true);
    new RegimeChampionManager({
      db,
      regimeDetector: new RegimeDetectorService(settingsRepo),
      regimeRepo,
      shadowTradesRepo,
      shadowArenaService: chopArena,
      autoPilotManager: {
        isFlatAndIdleForSwitch: () => true,
        updateConfig: updateConfigSpy,
        getConfig: () => autoPilotConfig,
      },
      settingsRepo,
    });
    expect(regimeRepo.getChampion('YOL_3_CHOP')?.champion_name).toBe('Yol 3.1: Sweep & Reclaim');

    // 2. Boot manager pinned to YOL_2_BEAR with stale v28_alts_strict -> migrates to v29_bear_2_1 & syncs AutoPilot
    settingsRepo.set('pinned_yol', 'YOL_2_BEAR');
    regimeRepo.upsertChampion({
      regime_id: 'YOL_2_BEAR',
      champion_variant_id: staleBearCfg.id,
      champion_name: staleBearCfg.name,
      config_json: JSON.stringify(staleBearCfg),
      initialized: 1,
      updated_at: now,
    });
    regimeRepo.upsertSnapshots('YOL_2_BEAR', [
      {
        regime_id: 'YOL_2_BEAR',
        variant_id: staleBearCfg.id,
        config_json: JSON.stringify(staleBearCfg),
        enabled: 1,
        started_at: now,
        reset_at: now,
        consecutive_losses: 0,
        cooldown_until: 0,
        last_close_at: 0,
        last_sl_close_by_sym_json: '{}',
        rejection_counts_json: '{}',
      },
    ]);

    updateConfigSpy.mockClear();
    const bearArena = new ShadowArenaService(shadowTradesRepo, DEFAULT_SHADOW_VARIANTS, true);
    new RegimeChampionManager({
      db,
      regimeDetector: new RegimeDetectorService(settingsRepo),
      regimeRepo,
      shadowTradesRepo,
      shadowArenaService: bearArena,
      autoPilotManager: {
        isFlatAndIdleForSwitch: () => true,
        updateConfig: updateConfigSpy,
        getConfig: () => autoPilotConfig,
      },
      settingsRepo,
    });

    const migratedBear = regimeRepo.getChampion('YOL_2_BEAR');
    expect(migratedBear?.champion_variant_id).toBe('v29_bear_2_1');
    expect(migratedBear?.champion_name).toBe('Yol 2.1: Sweep & Reclaim');
    expect(updateConfigSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        consensusThreshold: 72,
        slAtrMult: 2.3,
      })
    );
  });
});
