import { afterEach, describe, expect, it } from 'vitest';
import type { ConfluenceSnapshot, ShadowTradeRecord } from '@tradeos/shared';
import { initializeDatabase, ShadowTradesRepo } from '../../db/sqlite.js';
import {
  ShadowArenaService,
  DEFAULT_SHADOW_VARIANTS,
  REGIME_SHADOW_VARIANTS,
  getShadowPresetsForRegime,
} from '../shadowArenaService.js';

function createRegimeAwareRepo(db: ReturnType<typeof initializeDatabase>) {
  const base = new ShadowTradesRepo(db);
  const regimeByTradeId = new Map<string, string>();
  const tradesById = new Map<string, ShadowTradeRecord>();

  return {
    upsertVariant: base.upsertVariant.bind(base),
    listVariants: base.listVariants.bind(base),
    getVariant: base.getVariant.bind(base),
    setVariantEnabled: base.setVariantEnabled.bind(base),
    updateVariantCircuitBreaker: base.updateVariantCircuitBreaker.bind(base),
    resetAll: (resetAtMs?: number) => {
      regimeByTradeId.clear();
      tradesById.clear();
      base.resetAll(resetAtMs);
    },
    insertTrade: (trade: ShadowTradeRecord, regimeId: string = 'LEGACY') => {
      regimeByTradeId.set(trade.id, regimeId);
      tradesById.set(trade.id, { ...trade });
      base.insertTrade(trade);
    },
    updateTrade: (trade: ShadowTradeRecord) => {
      tradesById.set(trade.id, { ...trade });
      base.updateTrade(trade);
    },
    listOpenTrades: (regimeId?: string, variantId?: string) => {
      return Array.from(tradesById.values()).filter((t) => {
        if (t.status === 'CLOSED') return false;
        if (regimeId && regimeByTradeId.get(t.id) !== regimeId) return false;
        if (variantId && t.variant_id !== variantId) return false;
        return true;
      });
    },
    listClosedTrades: (variantId?: string, limit: number = 100, regimeId?: string) => {
      return Array.from(tradesById.values())
        .filter((t) => {
          if (t.status !== 'CLOSED') return false;
          if (variantId && t.variant_id !== variantId) return false;
          if (regimeId && regimeByTradeId.get(t.id) !== regimeId) return false;
          return true;
        })
        .slice(0, limit);
    },
    listRecentTrades: (variantId?: string, limit: number = 50, regimeId?: string) => {
      return Array.from(tradesById.values())
        .filter((t) => {
          if (variantId && t.variant_id !== variantId) return false;
          if (regimeId && regimeByTradeId.get(t.id) !== regimeId) return false;
          return true;
        })
        .slice(0, limit);
    },
    getRegimeForTrade: (tradeId: string) => regimeByTradeId.get(tradeId),
  };
}

function makeSnapshot(overrides: Partial<ConfluenceSnapshot> = {}): ConfluenceSnapshot {
  return {
    symbol: 'SOLUSDT',
    timestamp: Date.now(),
    compositeScore: 76,
    consensusMet: true,
    consensusBias: 'BULLISH',
    recommendedAction: 'BUY',
    macroRegime: 'BEAR',
    macroVetoActive: false,
    noiseBandActive: false,
    eventBlackoutActive: false,
    blockReason: null,
    pillars: [
      { id: 'NATIVE_SMC', label: 'SMC', bias: 'BULLISH', score: 80, weight: 0.25, summary: '' },
      { id: 'CVD_ABSORPTION', label: 'CVD', bias: 'BULLISH', score: 75, weight: 0.25, summary: '' },
      { id: 'LIQ_CLUSTERS', label: 'LIQ', bias: 'BULLISH', score: 75, weight: 0.25, summary: '' },
      { id: 'FUNDING_ARBITRAGE', label: 'Funding', bias: 'BULLISH', score: 74, weight: 0.25, summary: '' },
    ],
    ...overrides,
  } as ConfluenceSnapshot;
}

const dbs: Array<{ close: () => void }> = [];

afterEach(() => {
  while (dbs.length > 0) {
    try {
      dbs.pop()!.close();
    } catch {}
  }
});

describe('ShadowArenaService', () => {
  it('enforces 1-slot on v26_control and Protected 2-Slot (BE/TP1 gate) on v271_audit_fix & v27_2slot_prot', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = new ShadowTradesRepo(db);
    const baseCtrl = { ...DEFAULT_SHADOW_VARIANTS[0]!, id: 'v26_control', maxConcurrentPositions: 1, requireProtectedForSlot2: false };
    const allEnabled = [baseCtrl, ...DEFAULT_SHADOW_VARIANTS.map((v) => ({ ...v, enabled: true }))];
    const arena = new ShadowArenaService(repo, allEnabled, true);

    const t0 = Date.UTC(2026, 11, 7, 12, 0, 0);
    // 1. Open SOLUSDT BUY on all variants at 100.0 (atr 0.5 -> SL ~99.0, BE triggers at +0.90 = 100.90)
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 100.0,
      atr: 0.5,
      candle15m: { time: t0 / 1000, open: 100.0, high: 100.1, low: 99.9, close: 100.0, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', compositeScore: 76 }),
      nowMs: t0,
    });

    // 2. While SOLUSDT is NOT protected yet, ETHUSDT score 85 must be BLOCKED even on 2-slot protected variants
    arena.onTick({
      symbol: 'ETHUSDT',
      markPrice: 1500,
      atr: 10,
      candle15m: { time: t0 / 1000, open: 1500, high: 1505, low: 1495, close: 1500, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'ETHUSDT', compositeScore: 85 }),
      nowMs: t0 + 1000,
    });

    let byId = new Map(arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [] }).variants.map((v) => [v.variantId, v]));
    expect(byId.get('v26_control')!.openCount).toBe(1);
    expect(byId.get('v28_fast_be_xrp')!.openCount).toBe(1);
    expect(byId.get('v28_chop_scalp')!.openCount).toBe(1);
    expect(byId.get('v28_multi_slot_3')!.openCount).toBe(1);

    // 3. Move SOLUSDT to +0.95% (100.95 >= 1.8*0.5 = 0.90) so Slot 1 becomes BE-protected
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 100.95,
      atr: 0.5,
      candle15m: { time: t0 / 1000, open: 100.0, high: 100.95, low: 99.9, close: 100.95, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', compositeScore: 76 }),
      nowMs: t0 + 2000,
    });

    // 4. Now ETHUSDT score 85 unlocks Slot 2 on v271_audit_fix and v27_2slot_prot, while 1-slot variants stay at 1
    arena.onTick({
      symbol: 'ETHUSDT',
      markPrice: 1500,
      atr: 10,
      candle15m: { time: t0 / 1000, open: 1500, high: 1505, low: 1495, close: 1500, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'ETHUSDT', compositeScore: 85 }),
      nowMs: t0 + 3000,
    });

    byId = new Map(arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [] }).variants.map((v) => [v.variantId, v]));
    expect(byId.get('v26_control')!.openCount).toBe(1);
    expect(byId.get('v28_fast_be_xrp')!.openCount).toBe(2);
    expect(byId.get('v28_chop_scalp')!.openCount).toBe(2);
    expect(byId.get('v28_multi_slot_3')!.openCount).toBe(2);

    // Verify live trades table untouched and shadow decision telemetry persisted
    const liveCount = (db.prepare('SELECT COUNT(*) as c FROM trades').get() as { c: number }).c;
    expect(liveCount).toBe(0);
    const v26Trades = arena.listTrades('v26_control', 10);
    expect(v26Trades[0]!.pillars_json).toBeTruthy();
    expect(JSON.parse(v26Trades[0]!.sizing_breakdown_json!).horizonMode).toBe('DUAL_15M_1M');
  });

  it('enforces higher staleRecoveryBePct (0.25%) on v271_audit_fix vs 0.12% on v26_control', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = new ShadowTradesRepo(db);
    const v26 = { ...DEFAULT_SHADOW_VARIANTS[0]!, id: 'v26_control', maxConcurrentPositions: 1 };
    const v271 = { ...DEFAULT_SHADOW_VARIANTS[0]!, id: 'v271_audit_fix', staleRecoveryBePct: 0.0025, enabled: true };
    const arena = new ShadowArenaService(repo, [v26, v271], true);

    const t0 = Date.UTC(2026, 11, 7, 12, 0, 0);
    arena.onTick({
      symbol: 'BTCUSDT',
      markPrice: 50000,
      atr: 250,
      candle15m: { time: t0 / 1000, open: 50000, high: 50050, low: 49950, close: 50000, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'BTCUSDT', compositeScore: 76 }),
      nowMs: t0,
    });

    // Dip -0.60% (49700 >= 0.5 * SL dist)
    arena.onTick({
      symbol: 'BTCUSDT',
      markPrice: 49700,
      atr: 250,
      candle15m: { time: t0 / 1000, open: 50000, high: 50050, low: 49700, close: 49700, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'BTCUSDT', compositeScore: 76 }),
      nowMs: t0 + 10 * 60_000,
    });

    // Recover to +0.15% (50075) after 25m: v26_control exits STALE_RECOVERY_EXIT, v271_audit_fix holds!
    arena.onTick({
      symbol: 'BTCUSDT',
      markPrice: 50075,
      atr: 250,
      candle15m: { time: t0 / 1000, open: 50000, high: 50075, low: 49700, close: 50075, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'BTCUSDT', compositeScore: 76 }),
      nowMs: t0 + 25 * 60_000,
    });

    let byId = new Map(arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [] }).variants.map((v) => [v.variantId, v]));
    expect(byId.get('v26_control')!.openCount).toBe(0);
    expect(byId.get('v26_control')!.trades).toBe(1);
    expect(byId.get('v271_audit_fix')!.openCount).toBe(1);

    // Recover to +0.26% (50130): now v271_audit_fix exits STALE_RECOVERY_EXIT cleanly
    arena.onTick({
      symbol: 'BTCUSDT',
      markPrice: 50130,
      atr: 250,
      candle15m: { time: t0 / 1000, open: 50000, high: 50130, low: 49700, close: 50130, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'BTCUSDT', compositeScore: 76 }),
      nowMs: t0 + 26 * 60_000,
    });

    byId = new Map(arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [] }).variants.map((v) => [v.variantId, v]));
    expect(byId.get('v271_audit_fix')!.openCount).toBe(0);
    expect(byId.get('v271_audit_fix')!.trades).toBe(1);
  });

  it('handles TP1 partial close + restart restoration + BE/trailing + STALE_RECOVERY_EXIT + circuit breaker', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = new ShadowTradesRepo(db);
    const arena1 = new ShadowArenaService(repo, [DEFAULT_SHADOW_VARIANTS[0]!], true);

    const t0 = Date.UTC(2026, 11, 7, 12, 0, 0);
    // Open SOLUSDT BUY at 100.0 (atr 0.5 -> SL ~99.0, TP1 ~101.5, TP2 ~102.4)
    arena1.onTick({
      symbol: 'SOLUSDT',
      markPrice: 100.0,
      atr: 0.5,
      candle15m: { time: t0 / 1000, open: 100.0, high: 100.1, low: 99.9, close: 100.0, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', compositeScore: 76 }),
      nowMs: t0,
    });

    // Hit TP1 at 101.55 (50% partial close)
    arena1.onTick({
      symbol: 'SOLUSDT',
      markPrice: 101.55,
      atr: 0.5,
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', compositeScore: 76 }),
      nowMs: t0 + 60_000,
    });

    let open = repo.listOpenTrades(undefined, DEFAULT_SHADOW_VARIANTS[0]!.id);
    expect(open).toHaveLength(1);
    expect(open[0]!.status).toBe('PARTIALLY_CLOSED');
    expect(open[0]!.tp1_hit).toBe(1);
    expect(open[0]!.is_breakeven).toBe(1);
    expect(open[0]!.remaining_qty).toBeCloseTo(open[0]!.qty * 0.5, 3);

    // Simulate server restart by creating a new ShadowArenaService on same DB
    const arena2 = new ShadowArenaService(repo, [DEFAULT_SHADOW_VARIANTS[0]!], true);
    // Hit TP2 at 102.5
    arena2.onTick({
      symbol: 'SOLUSDT',
      markPrice: 102.5,
      atr: 0.5,
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', compositeScore: 76 }),
      nowMs: t0 + 120_000,
    });

    const lb = arena2.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [] });
    expect(lb.variants[0]!.trades).toBe(1);
    expect(lb.variants[0]!.wins).toBe(1);
    expect(lb.variants[0]!.netPnlUsd).toBeGreaterThan(250);
    expect(lb.variants[0]!.openCount).toBe(0);

    // Toggle & reset test
    const firstId = DEFAULT_SHADOW_VARIANTS[0]!.id;
    const toggled = arena2.toggleVariant(firstId, false);
    expect(toggled?.enabled).toBe(false);
    arena2.resetAll(t0 + 200_000);
    expect(arena2.listTrades(firstId, 50)).toHaveLength(0);
  });

  it('defaults to YOL_3_CHOP and labels liveBaseline as v2.7 Live Production', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = new ShadowTradesRepo(db);
    const arena = new ShadowArenaService(repo, [DEFAULT_SHADOW_VARIANTS[0]!], true);

    expect(arena.getActiveRegimeId()).toBe('YOL_3_CHOP');
    const lb = arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [] });
    expect(lb.liveBaseline.label).toBe('v2.7 Live Production');
  });

  it('cancels pendingChases, drains openPositions under outgoing regime_id, and keeps incoming regime at 0 trades', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = createRegimeAwareRepo(db);
    const variant = { ...DEFAULT_SHADOW_VARIANTS[0]!, maxConcurrentPositions: 2, requireProtectedForSlot2: false };
    const arena = new ShadowArenaService(repo as unknown as ShadowTradesRepo, [variant], true);

    arena.loadRegimeState('YOL_1_BULL');
    expect(arena.getActiveRegimeId()).toBe('YOL_1_BULL');

    const t0 = Date.UTC(2026, 11, 13, 12, 0, 0);
    // 1. Open SOLUSDT BUY in YOL_1_BULL (no depth -> immediate fill)
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 100.0,
      atr: 0.5,
      candle15m: { time: t0 / 1000, open: 100.0, high: 100.1, low: 99.9, close: 100.0, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', compositeScore: 76 }),
      nowMs: t0,
    });
    expect(arena.hasOpenPosition(variant.id, 'SOLUSDT')).toBe(true);

    // 2. Start pending Maker Limit Chase on ETHUSDT in YOL_1_BULL (with depth, passive limit 1499.99)
    arena.onTick({
      symbol: 'ETHUSDT',
      markPrice: 1500.0,
      atr: 10,
      depth: { bids: [[1500.0, 10]], asks: [[1500.1, 10]] },
      candle15m: { time: t0 / 1000, open: 1500.0, high: 1500.5, low: 1499.5, close: 1500.0, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'ETHUSDT', compositeScore: 80 }),
      nowMs: t0 + 1_000,
    });
    expect(arena.hasOpenPosition(variant.id, 'ETHUSDT')).toBe(false);

    // 3. Switch to YOL_2_BEAR: pendingChases cancelled, SOLUSDT moved to drainingPositions
    arena.loadRegimeState('YOL_2_BEAR');
    expect(arena.getActiveRegimeId()).toBe('YOL_2_BEAR');
    expect(arena.hasOpenPosition(variant.id, 'SOLUSDT')).toBe(false);
    expect(arena.getDrainingCount('YOL_1_BULL')).toBe(1);
    expect(arena.getDrainingCount('YOL_2_BEAR')).toBe(0);

    // ETHUSDT tick at old passive limit with consensusMet=false must NOT fill (pendingChase was cancelled)
    arena.onTick({
      symbol: 'ETHUSDT',
      markPrice: 1499.5,
      atr: 10,
      depth: { bids: [[1499.4, 10]], asks: [[1499.5, 10]] },
      confluenceSnapshot: makeSnapshot({ symbol: 'ETHUSDT', consensusMet: false, recommendedAction: 'WAIT' }),
      nowMs: t0 + 2_000,
    });
    expect(arena.hasOpenPosition(variant.id, 'ETHUSDT')).toBe(false);

    // While draining, YOL_1_BULL leaderboard shows openCount=1, YOL_2_BEAR shows openCount=0
    const bullWhileDraining = arena.getLeaderboard({
      brokerMode: 'LOCAL_PAPER',
      liveTrades: [],
      regimeId: 'YOL_1_BULL',
    });
    const bearWhileDraining = arena.getLeaderboard({
      brokerMode: 'LOCAL_PAPER',
      liveTrades: [],
      regimeId: 'YOL_2_BEAR',
    });
    expect(bullWhileDraining.variants[0]!.openCount).toBe(1);
    expect(bearWhileDraining.variants[0]!.openCount).toBe(0);

    // 4. Settle draining SOLUSDT position via STOP_LOSS at 98.9 in YOL_1_BULL
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 98.9,
      atr: 0.5,
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', consensusMet: false, recommendedAction: 'WAIT' }),
      nowMs: t0 + 5_000,
    });
    expect(arena.getDrainingCount('YOL_1_BULL')).toBe(0);

    const bullAfter = arena.getLeaderboard({
      brokerMode: 'LOCAL_PAPER',
      liveTrades: [],
      regimeId: 'YOL_1_BULL',
    });
    const bearAfter = arena.getLeaderboard({
      brokerMode: 'LOCAL_PAPER',
      liveTrades: [],
      regimeId: 'YOL_2_BEAR',
    });
    expect(bullAfter.variants[0]!.trades).toBe(1);
    expect(bullAfter.variants[0]!.losses).toBe(1);
    expect(bullAfter.variants[0]!.openCount).toBe(0);
    expect(bearAfter.variants[0]!.trades).toBe(0);
    expect(bearAfter.variants[0]!.openCount).toBe(0);

    // 5. Verify draining SL close in YOL_1_BULL did NOT pollute YOL_2_BEAR's SL_LOCKOUT / REENTRY_LOCKOUT
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 99.0,
      atr: 0.5,
      candle15m: { time: (t0 + 6_000) / 1000, open: 99.0, high: 99.1, low: 98.9, close: 99.0, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', compositeScore: 76 }),
      nowMs: t0 + 6_000,
    });
    expect(arena.hasOpenPosition(variant.id, 'SOLUSDT')).toBe(true);
    const bearTrades = arena.listTrades(variant.id, 10, 'YOL_2_BEAR');
    expect(bearTrades).toHaveLength(1);
    expect(repo.getRegimeForTrade(bearTrades[0]!.id)).toBe('YOL_2_BEAR');
  });

  it('exportVariantSnapshots() and loadRegimeState() freeze and restore per-Yol variant state cleanly', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = createRegimeAwareRepo(db);
    const v1 = { ...DEFAULT_SHADOW_VARIANTS[0]! };
    const v2 = { ...DEFAULT_SHADOW_VARIANTS[1]! };
    const arena = new ShadowArenaService(repo as unknown as ShadowTradesRepo, [v1, v2], true);

    arena.loadRegimeState('YOL_1_BULL');
    const t0 = Date.UTC(2026, 11, 13, 14, 0, 0);

    // Disable v2 and trigger 2 consecutive losses on v1 to activate cooldown in YOL_1_BULL
    arena.toggleVariant(v2.id, false);
    for (let i = 0; i < 2; i += 1) {
      const ts = t0 + i * 400_000;
      arena.onTick({
        symbol: 'SOLUSDT',
        markPrice: 100.0,
        atr: 0.5,
        candle15m: { time: ts / 1000, open: 100.0, high: 100.1, low: 99.9, close: 100.0, volume: 1000 },
        confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', compositeScore: 76 }),
        nowMs: ts,
      });
      arena.onTick({
        symbol: 'SOLUSDT',
        markPrice: 98.5,
        atr: 0.5,
        confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', consensusMet: false, recommendedAction: 'WAIT' }),
        nowMs: ts + 10_000,
      });
    }

    const bullSnapshots = arena.exportVariantSnapshots();
    const v1Snap = bullSnapshots.find((s) => s.variantId === v1.id)!;
    const v2Snap = bullSnapshots.find((s) => s.variantId === v2.id)!;
    expect(v1Snap.consecutiveLosses).toBe(2);
    expect(v1Snap.cooldownUntil).toBeGreaterThan(t0);
    expect(v2Snap.enabled).toBe(false);

    // Switch to uninitialized YOL_2_BEAR -> fresh 0-trade state
    arena.loadRegimeState('YOL_2_BEAR');
    const bearSnapshots = arena.exportVariantSnapshots();
    expect(bearSnapshots.find((s) => s.variantId === v1.id)!.consecutiveLosses).toBe(0);
    expect(bearSnapshots.find((s) => s.variantId === v1.id)!.cooldownUntil).toBe(0);
    expect(bearSnapshots.find((s) => s.variantId === v2.id)!.enabled).toBe(true);

    // Restore YOL_1_BULL from bullSnapshots -> state matches frozen snapshot
    arena.loadRegimeState('YOL_1_BULL', bullSnapshots);
    const restored = arena.exportVariantSnapshots();
    expect(restored.find((s) => s.variantId === v1.id)!.consecutiveLosses).toBe(2);
    expect(restored.find((s) => s.variantId === v1.id)!.cooldownUntil).toBe(v1Snap.cooldownUntil);
    expect(restored.find((s) => s.variantId === v2.id)!.enabled).toBe(false);
  });

  it('enforces allowedSymbols, minDirectionalVotes, and custom tp1CloseRatio across independent wings', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = new ShadowTradesRepo(db);
    const majorsOnly = DEFAULT_SHADOW_VARIANTS.find((v) => v.id === 'v28_majors_only')!;
    const sniper = DEFAULT_SHADOW_VARIANTS.find((v) => v.id === 'v28_sniper_78')!;
    const trendRider = DEFAULT_SHADOW_VARIANTS.find((v) => v.id === 'v28_trend_rider')!;

    expect(DEFAULT_SHADOW_VARIANTS.length).toBe(10);
    expect(DEFAULT_SHADOW_VARIANTS.some((v) => /control|mirror|base/i.test(v.id + v.name))).toBe(false);

    const arena = new ShadowArenaService(repo, [majorsOnly, sniper, trendRider], true);
    const t0 = 1_700_050_000_000;

    // 1. SOLUSDT should be blocked on v28_majors_only, and 1-pillar snapshot blocked on v28_sniper_78
    const singlePillarSnap = makeSnapshot({
      symbol: 'SOLUSDT',
      compositeScore: 82,
      pillars: [
        { id: 'LIQ_CLUSTERS', title: 'LIQ', score: 85, bias: 'BULLISH', valueText: '85', subText: 'Sweep', confirmed: true, updatedAt: Date.now() },
        { id: 'NATIVE_SMC', title: 'SMC', score: 50, bias: 'NEUTRAL', valueText: '50', subText: 'Flat', confirmed: false, updatedAt: Date.now() },
      ],
    });
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 100,
      atr: 0.5,
      candle15m: { time: t0 / 1000, open: 100, high: 100.2, low: 99.8, close: 100, volume: 1000 },
      confluenceSnapshot: singlePillarSnap,
      nowMs: t0,
    });

    const lb1 = new Map(arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [] }).variants.map((v) => [v.variantId, v]));
    expect(lb1.get('v28_majors_only')!.openCount).toBe(0);
    expect(lb1.get('v28_sniper_78')!.openCount).toBe(0);
    expect(lb1.get('v28_trend_rider')!.openCount).toBe(1);

    // 2. Trend Rider closes 35% (not 50%) when TP1 is hit
    const openTrend = arena.listTrades('v28_trend_rider', 5)[0]!;
    const beforeQty = openTrend.remaining_qty;
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: openTrend.tp1 + 0.05,
      atr: 0.5,
      candle15m: { time: t0 / 1000, open: 100, high: openTrend.tp1 + 0.1, low: 99.8, close: openTrend.tp1 + 0.05, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', consensusMet: false, recommendedAction: 'WAIT' }),
      nowMs: t0 + 5_000,
    });
    const updatedTrend = arena.listTrades('v28_trend_rider', 5)[0]!;
    expect(updatedTrend.tp1_hit).toBe(1);
    expect(updatedTrend.remaining_qty).toBeCloseTo(beforeQty * 0.65, 2);
  });

  it('provides distinct 10-wing presets per regime and isolates getLeaderboard by regimeId', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = createRegimeAwareRepo(db);
    const arena = new ShadowArenaService(repo as unknown as ShadowTradesRepo);

    expect(getShadowPresetsForRegime('YOL_1_BULL')).toHaveLength(10);
    expect(getShadowPresetsForRegime('YOL_2_BEAR')).toHaveLength(10);
    expect(getShadowPresetsForRegime('YOL_3_CHOP')).toHaveLength(10);
    expect(getShadowPresetsForRegime('YOL_4_PANIC')).toHaveLength(10);

    expect(REGIME_SHADOW_VARIANTS.YOL_3_CHOP.map((v) => v.id)).toEqual([
      'v28_sweep_reclaim',
      'v28_fast_be_xrp',
      'v28_chop_scalp',
      'v28_trend_rider',
      'v28_sniper_78',
      'v28_majors_only',
      'v28_alts_strict',
      'v28_micro_pure',
      'v28_tight_defense',
      'v28_multi_slot_3',
    ]);
    expect(REGIME_SHADOW_VARIANTS.YOL_3_CHOP[0]!.name).toBe('Yol 3.1: Sweep & Reclaim');
    expect(REGIME_SHADOW_VARIANTS.YOL_2_BEAR[0]!.id).toBe('v29_bear_2_1');
    expect(REGIME_SHADOW_VARIANTS.YOL_2_BEAR[0]!.name).toBe('Yol 2.1: Sweep & Reclaim');
    expect(REGIME_SHADOW_VARIANTS.YOL_1_BULL[0]!.id).toBe('v29_bull_1_1');
    expect(REGIME_SHADOW_VARIANTS.YOL_4_PANIC[0]!.id).toBe('v29_panic_4_1');

    // Seed a closed trade under YOL_3_CHOP for v28_sweep_reclaim
    repo.insertTrade(
      {
        id: 'sh_chop_1',
        variant_id: 'v28_sweep_reclaim',
        symbol: 'SOLUSDT',
        side: 'BUY',
        status: 'CLOSED',
        entry_price: 100,
        exit_price: 102,
        initial_stop_loss: 98,
        stop_loss: 98,
        tp1: 102,
        tp2: 104,
        qty: 10,
        remaining_qty: 0,
        atr: 1,
        tp1_hit: 1,
        is_breakeven: 0,
        trailing_stop_active: 0,
        peak_price: 102,
        peak_mfe: 2,
        worst_price: 100,
        partial_realized_pnl_usd: 0,
        realized_pnl_usd: 20,
        fees_usd: 0,
        exit_reason: 'TAKE_PROFIT_2',
        score: 75,
        opened_at: 1_700_000_000,
        closed_at: 1_700_060_000,
      },
      'YOL_3_CHOP'
    );

    // Switch active regime to YOL_2_BEAR
    arena.loadRegimeState('YOL_2_BEAR');
    const bearLb = arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [], regimeId: 'YOL_2_BEAR' });
    expect(bearLb.variants).toHaveLength(10);
    expect(bearLb.variants.every((v) => v.variantId.startsWith('v29_bear_2_'))).toBe(true);
    expect(bearLb.variants.every((v) => v.trades === 0)).toBe(true);

    // Query YOL_3_CHOP leaderboard while YOL_2_BEAR is active -> returns YOL_3_CHOP's 10 variants + history
    const chopLb = arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [], regimeId: 'YOL_3_CHOP' });
    expect(chopLb.variants).toHaveLength(10);
    expect(chopLb.variants[0]!.variantId).toBe('v28_sweep_reclaim');
    expect(chopLb.variants[0]!.name).toBe('Yol 3.1: Sweep & Reclaim');
    expect(chopLb.variants[0]!.trades).toBe(1);
    expect(chopLb.variants[0]!.netPnlUsd).toBe(20);
  });

  it('allows OPPOSITE_CONFLUENCE_REVERSAL inside 0.15% deadband only when macroFlipped or smcFlipped', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = new ShadowTradesRepo(db);
    const variant = { ...DEFAULT_SHADOW_VARIANTS[0]!, maxConcurrentPositions: 1 };
    const arena = new ShadowArenaService(repo, [variant], true);

    const t0 = 1_700_100_000_000;
    // Open SOLUSDT BUY at 100.0
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 100.0,
      atr: 0.5,
      candle15m: { time: t0 / 1000, open: 100.0, high: 100.1, low: 99.9, close: 100.0, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', compositeScore: 76 }),
      nowMs: t0,
    });
    expect(arena.hasOpenPosition(variant.id, 'SOLUSDT')).toBe(true);

    // Inside 0.15% deadband (100.05) with NO macro/SMC flip -> must NOT close
    const noFlipOpp = makeSnapshot({
      symbol: 'SOLUSDT',
      consensusMet: true,
      consensusBias: 'BEARISH',
      recommendedAction: 'SELL',
      compositeScore: 82,
      macroRegime: 'MACRO_RANGING',
      pillars: [
        { id: 'NATIVE_SMC', title: 'SMC', bias: 'NEUTRAL', score: 50, valueText: '50', subText: '', confirmed: false, updatedAt: t0 },
      ],
    });
    arena.onTick({ symbol: 'SOLUSDT', markPrice: 100.05, atr: 0.5, confluenceSnapshot: noFlipOpp, nowMs: t0 + 500_000 });
    arena.onTick({ symbol: 'SOLUSDT', markPrice: 100.05, atr: 0.5, confluenceSnapshot: noFlipOpp, nowMs: t0 + 570_000 });
    expect(arena.hasOpenPosition(variant.id, 'SOLUSDT')).toBe(true);

    // Inside 0.15% deadband (100.05) WITH smcFlipped -> closes via OPPOSITE_CONFLUENCE_REVERSAL after 60s & 2 ticks
    const smcFlipOpp = makeSnapshot({
      symbol: 'SOLUSDT',
      consensusMet: true,
      consensusBias: 'BEARISH',
      recommendedAction: 'SELL',
      compositeScore: 82,
      macroRegime: 'MACRO_RANGING',
      pillars: [
        { id: 'NATIVE_SMC', title: 'SMC', bias: 'BEARISH', score: 85, valueText: '85', subText: '', confirmed: true, updatedAt: t0 },
      ],
    });
    arena.onTick({ symbol: 'SOLUSDT', markPrice: 100.05, atr: 0.5, confluenceSnapshot: smcFlipOpp, nowMs: t0 + 600_000 });
    arena.onTick({ symbol: 'SOLUSDT', markPrice: 100.05, atr: 0.5, confluenceSnapshot: smcFlipOpp, nowMs: t0 + 665_000 });
    expect(arena.hasOpenPosition(variant.id, 'SOLUSDT')).toBe(false);
    const closed = arena.listTrades(variant.id, 5);
    expect(closed[0]!.exit_reason).toBe('OPPOSITE_CONFLUENCE_REVERSAL');
  });
});
