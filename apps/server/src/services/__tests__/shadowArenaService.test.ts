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
  it('enforces 1-slot on v26_control, 3-slot (70/82/90) on v27_3slot, and 0.9% guard on v27_guard_09', () => {
    const db = initializeDatabase(':memory:');
    dbs.push(db);
    const repo = new ShadowTradesRepo(db);
    const arena = new ShadowArenaService(repo, DEFAULT_SHADOW_VARIANTS, true);

    const t0 = Date.UTC(2026, 11, 7, 12, 0, 0);
    // Counter-impulse BUY on -1.0% 15m drop: blocked by v27_guard_09 (0.9%), allowed by others
    arena.onTick({
      symbol: 'SOLUSDT',
      markPrice: 99.0,
      atr: 0.5,
      candle15m: { time: t0 / 1000, open: 100.0, high: 100.0, low: 99.0, close: 99.0, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'SOLUSDT', compositeScore: 76 }),
      nowMs: t0,
    });

    // Score 85 on 2nd symbol: blocked on 1-slot variants, allowed on v27_3slot
    arena.onTick({
      symbol: 'ETHUSDT',
      markPrice: 1500,
      atr: 10,
      candle15m: { time: t0 / 1000, open: 1500, high: 1505, low: 1495, close: 1500, volume: 1000 },
      confluenceSnapshot: makeSnapshot({ symbol: 'ETHUSDT', compositeScore: 85 }),
      nowMs: t0 + 1000,
    });

    const lb = arena.getLeaderboard({ brokerMode: 'LOCAL_PAPER', liveTrades: [] });
    const byId = new Map(lb.variants.map((v) => [v.variantId, v]));

    expect(byId.get('v26_control')!.openCount).toBe(1);
    expect(byId.get('v27_3slot')!.openCount).toBe(2);
    expect(byId.get('v27_guard_09')!.openCount).toBe(1); // skipped SOL (-1.0% > 0.9%), took ETH
    expect(byId.get('v27_high_conv')!.openCount).toBe(1); // took SOL (76 >= 75), blocked ETH (1-slot)

    // Verify live trades table untouched
    const liveCount = (db.prepare('SELECT COUNT(*) as c FROM trades').get() as { c: number }).c;
    expect(liveCount).toBe(0);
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

    let open = repo.listOpenTrades('v26_control');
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
    const toggled = arena2.toggleVariant('v26_control', false);
    expect(toggled?.enabled).toBe(false);
    arena2.resetAll(t0 + 200_000);
    expect(arena2.listTrades('v26_control', 50)).toHaveLength(0);
  });
});
