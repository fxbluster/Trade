import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clampSlugBounds } from '@tradeos/shared';
import {
  ensureShadowArenaSchema,
  ensureSlugsSchema,
  SlugsRepo,
  compactDatabaseViaTmp,
  pruneTelemetryTables,
} from '../db/sqlite.js';

describe('SlugConfig bounds', () => {
  it('clamps marginAllocationPct (5..15), riskPct (0.25..0.50), maxDailyTrades (10..30), leverage=10', () => {
    const out = clampSlugBounds({
      marginAllocationPct: 25,
      riskPct: 0.1,
      maxDailyTrades: 50,
      leverage: 20,
    });
    expect(out).toEqual({
      marginAllocationPct: 15,
      riskPct: 0.25,
      maxDailyTrades: 30,
      leverage: 10,
    });
  });
});

describe('SQLite Slugs migration, compaction & pruning', () => {
  it('migrates shadow_variants and shadow_trades to slugs and slug_trades without data loss', () => {
    const db = new DatabaseSync(':memory:');
    ensureShadowArenaSchema(db);
    db.prepare(`
      INSERT INTO shadow_variants (id, name, config_json, enabled, started_at, reset_at)
      VALUES (?, ?, ?, 1, 1000, 1000)
    `).run('v_test_1', 'Test Variant', JSON.stringify({ id: 'v_test_1', accountRiskUsd: 200 }));
    db.prepare(`
      INSERT INTO shadow_trades (
        id, variant_id, symbol, side, status, entry_price, exit_price,
        initial_stop_loss, stop_loss, tp1, tp2, qty, remaining_qty, atr,
        peak_price, worst_price, realized_pnl_usd, fees_usd, regime_id, opened_at, closed_at
      ) VALUES ('st_1', 'v_test_1', 'BTCUSDT', 'BUY', 'CLOSED', 50000, 50500, 49500, 49500, 50500, 51000, 0.1, 0, 250, 50500, 49900, 50, 1, 'YOL_3_CHOP', 1000, 2000)
    `).run();

    ensureSlugsSchema(db);
    const repo = new SlugsRepo(db);
    const slugRow = repo.getSlug('v_test_1');
    expect(slugRow).not.toBeNull();
    expect(slugRow?.risk_pct).toBe(0.4);
    expect(slugRow?.margin_allocation_pct).toBe(10);
    expect(slugRow?.max_daily_trades).toBe(20);
    expect(slugRow?.config_epoch).toBe(1);

    const trades = repo.listTrades({ variantId: 'v_test_1' });
    expect(trades).toHaveLength(1);
    expect(trades[0].execution_mode).toBe('VIRTUAL');
    expect(trades[0].config_epoch).toBe(1);
    db.close();
  });

  it('preserves slugs and slug_trades across compactDatabaseViaTmp and exempts archived/LIVE rows from pruning', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slugs-db-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    ensureSlugsSchema(db);
    const repo = new SlugsRepo(db);
    repo.upsertSlug({
      id: 'v_prune_1',
      regime_id: 'YOL_3_CHOP',
      name: 'Prune Test',
      config_json: '{}',
      enabled: 1,
      margin_allocation_pct: 10,
      risk_pct: 0.35,
      max_daily_trades: 20,
      config_epoch: 2,
      edited_at: 5000,
      started_at: 1000,
      reset_at: 1000,
    });
    const oldTs = Date.now() - 40 * 24 * 3600_000;
    repo.insertTrade({
      id: 't_old_virtual_v2',
      variant_id: 'v_prune_1',
      regime_id: 'YOL_3_CHOP',
      symbol: 'SOLUSDT',
      side: 'BUY',
      status: 'CLOSED',
      entry_price: 100,
      exit_price: 101,
      initial_stop_loss: 99,
      stop_loss: 99,
      tp1: 101,
      tp2: 102,
      qty: 1,
      remaining_qty: 0,
      atr: 1,
      tp1_hit: 1,
      is_breakeven: 1,
      trailing_stop_active: 0,
      peak_price: 101,
      peak_mfe: 1,
      worst_price: 99.5,
      partial_realized_pnl_usd: 0,
      realized_pnl_usd: 1,
      fees_usd: 0.1,
      exit_reason: 'TP1',
      score: 75,
      opened_at: oldTs,
      closed_at: oldTs + 1000,
    }, 'YOL_3_CHOP', 'VIRTUAL', 2);
    repo.insertTrade({
      id: 't_old_archived_v1',
      variant_id: 'v_prune_1',
      regime_id: 'YOL_3_CHOP',
      symbol: 'SOLUSDT',
      side: 'BUY',
      status: 'CLOSED',
      entry_price: 100,
      exit_price: 101,
      initial_stop_loss: 99,
      stop_loss: 99,
      tp1: 101,
      tp2: 102,
      qty: 1,
      remaining_qty: 0,
      atr: 1,
      tp1_hit: 1,
      is_breakeven: 1,
      trailing_stop_active: 0,
      peak_price: 101,
      peak_mfe: 1,
      worst_price: 99.5,
      partial_realized_pnl_usd: 0,
      realized_pnl_usd: 1,
      fees_usd: 0.1,
      exit_reason: 'TP1',
      score: 75,
      opened_at: oldTs,
      closed_at: oldTs + 1000,
    }, 'YOL_3_CHOP', 'VIRTUAL', 1);
    repo.insertTrade({
      id: 't_old_live_v2',
      variant_id: 'v_prune_1',
      regime_id: 'YOL_3_CHOP',
      symbol: 'SOLUSDT',
      side: 'BUY',
      status: 'CLOSED',
      entry_price: 100,
      exit_price: 101,
      initial_stop_loss: 99,
      stop_loss: 99,
      tp1: 101,
      tp2: 102,
      qty: 1,
      remaining_qty: 0,
      atr: 1,
      tp1_hit: 1,
      is_breakeven: 1,
      trailing_stop_active: 0,
      peak_price: 101,
      peak_mfe: 1,
      worst_price: 99.5,
      partial_realized_pnl_usd: 0,
      realized_pnl_usd: 1,
      fees_usd: 0.1,
      exit_reason: 'TP1',
      score: 75,
      opened_at: oldTs,
      closed_at: oldTs + 1000,
    }, 'YOL_3_CHOP', 'LIVE', 2);

    pruneTelemetryTables(db);
    const remainingIds = repo.listTrades({ variantId: 'v_prune_1' }).map((t) => t.id).sort();
    expect(remainingIds).toEqual(['t_old_archived_v1', 't_old_live_v2']);

    db.close();
    const schemaSql = fs.readFileSync(path.resolve('apps/server/src/db/schema.sql'), 'utf8');
    compactDatabaseViaTmp(dbPath, schemaSql);
    const db2 = new DatabaseSync(dbPath);
    const repo2 = new SlugsRepo(db2);
    expect(repo2.getSlug('v_prune_1')).not.toBeNull();
    expect(repo2.listTrades({ variantId: 'v_prune_1' }).map((t) => t.id).sort()).toEqual([
      't_old_archived_v1',
      't_old_live_v2',
    ]);
    db2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
