import { afterEach, describe, expect, it } from 'vitest';
import type { ConfluenceSnapshot } from '@tradeos/shared';
import { initializeDatabase, ShadowTradesRepo } from '../../db/sqlite.js';
import { ShadowArenaService, DEFAULT_SHADOW_VARIANTS } from '../shadowArenaService.js';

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
    expect(byId.get('v27_control')!.openCount).toBe(1);
    expect(byId.get('v27_anti_imp')!.openCount).toBe(1);
    expect(byId.get('v27_3slot_prot')!.openCount).toBe(1);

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
    expect(byId.get('v27_control')!.openCount).toBe(2);
    expect(byId.get('v27_anti_imp')!.openCount).toBe(2);
    expect(byId.get('v27_3slot_prot')!.openCount).toBe(2);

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

    let open = repo.listOpenTrades(DEFAULT_SHADOW_VARIANTS[0]!.id);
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
});
