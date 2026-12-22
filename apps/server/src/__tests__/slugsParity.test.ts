import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clampSlugBounds } from '@tradeos/shared';
import {
  ensureShadowArenaSchema,
  ensureSlugsSchema,
  ensurePropFirmSchema,
  initializeDatabase,
  PropFirmRepo,
  SettingsRepo,
  SlugsRepo,
  compactDatabaseViaTmp,
  pruneTelemetryTables,
} from '../db/sqlite.js';
import { VirtualBroker } from '../exchange/virtualBroker.js';
import { PostOnlyRejectedError } from '../exchange/broker.js';
import { evaluateSlugConsensus } from '../quant/confluenceEngine.js';
import { computeSlTpLevels } from '../quant/slTpGeometry.js';
import { PropFirmRiskGuard } from '../quant/propFirmRiskGuard.js';
import { PROPFIRM_PRESETS } from '@tradeos/shared';
import { SlugExecutionEngine, createInitialSlugRuntimeState } from '../services/slugExecutionEngine.js';
import { AutoPilotManager } from '../services/autoPilotManager.js';
import { ChasingExecutionEngine } from '../services/chasingExecutionEngine.js';
import { TradeManager } from '../services/tradeManager.js';
import { ConfluenceEngine } from '../quant/confluenceEngine.js';
import { ParityRadarService } from '../services/parityRadarService.js';
import { SlugsService, computeShrinkagePf } from '../services/slugsService.js';
import { mapSlugConfigToAutoPilot, evaluateSlugAutoPromotionGate } from '../services/regimeChampionService.js';
import { validateSlugConfigInput } from '../api/routes.js';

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

describe('VirtualBroker BrokerAdapter', () => {
  it('rejects PostOnly BUY crossing ask and SELL crossing bid', async () => {
    const vb = new VirtualBroker({ initialBalanceUsd: 5000, nowMs: () => 1000 });
    vb.onMarketTick('BTCUSDT', 50000, { bestBid: 49999, bestAsk: 50001 }, null, 1000);

    await expect(
      vb.openOrder({
        symbol: 'BTCUSDT',
        side: 'BUY',
        orderType: 'LIMIT',
        marginUsd: 500,
        leverage: 10,
        quantity: 0.1,
        limitPrice: 50001,
        timeInForce: 'GTX',
      })
    ).rejects.toBeInstanceOf(PostOnlyRejectedError);

    await expect(
      vb.openOrder({
        symbol: 'BTCUSDT',
        side: 'SELL',
        orderType: 'LIMIT',
        marginUsd: 500,
        leverage: 10,
        quantity: 0.1,
        limitPrice: 49999,
        timeInForce: 'GTX',
      })
    ).rejects.toBeInstanceOf(PostOnlyRejectedError);
  });

  it('enforces 200ms ACK latency and resets timer on modifyOrder before filling', async () => {
    let clock = 1000;
    const vb = new VirtualBroker({ initialBalanceUsd: 5000, nowMs: () => clock });
    vb.onMarketTick('BTCUSDT', 50000, { bestBid: 49999, bestAsk: 50001 }, null, clock);

    const ord = await vb.openOrder({
      symbol: 'BTCUSDT',
      side: 'BUY',
      orderType: 'LIMIT',
      marginUsd: 500,
      leverage: 10,
      quantity: 0.1,
      limitPrice: 49998,
      timeInForce: 'GTX',
    });
    expect(ord.status).toBe('NEW');

    // At +100ms, price touches 49998, but 200ms latency not elapsed yet -> still NEW
    clock = 1100;
    vb.onMarketTick('BTCUSDT', 49997, { bestBid: 49996, bestAsk: 49997 }, null, clock);
    expect((await vb.getOrder('BTCUSDT', ord.orderId))?.status).toBe('NEW');

    // modifyOrder to passive 49995 (< bestAsk 49997) resets the 200ms timer
    await vb.modifyOrder('BTCUSDT', ord.orderId, 49995, 0.1, 'BUY');
    clock = 1250; // only 150ms since modifyOrder
    vb.onMarketTick('BTCUSDT', 49995, { bestBid: 49994, bestAsk: 49995 }, null, clock);
    expect((await vb.getOrder('BTCUSDT', ord.orderId))?.status).toBe('NEW');

    // At 1300ms (200ms since modifyOrder), fills at 49995 with maker fee
    clock = 1300;
    vb.onMarketTick('BTCUSDT', 49995, { bestBid: 49994, bestAsk: 49995 }, null, clock);
    const filled = await vb.getOrder('BTCUSDT', ord.orderId);
    expect(filled?.status).toBe('FILLED');
    expect(filled?.avgPrice).toBe(49995);
    const pos = await vb.getPosition('BTCUSDT');
    expect(pos?.positionAmt).toBe(0.1);
  });

  it('triggers createAlgoOrder SL/TP and moveToBreakeven deterministically on onMarketTick', async () => {
    let clock = 2000;
    const vb = new VirtualBroker({ initialBalanceUsd: 5000, nowMs: () => clock });
    vb.onMarketTick('ETHUSDT', 2000, { bestBid: 1999.5, bestAsk: 2000.5 }, null, clock);

    await vb.openOrder({
      symbol: 'ETHUSDT',
      side: 'BUY',
      orderType: 'MARKET',
      marginUsd: 200,
      leverage: 10,
      quantity: 1,
    });
    const sl = await vb.createAlgoOrder({
      symbol: 'ETHUSDT',
      side: 'SELL',
      type: 'STOP_MARKET',
      triggerPrice: 1980,
      quantity: 1,
      reduceOnly: true,
    });
    await vb.moveToBreakeven('ETHUSDT', 2001, sl.algoId);

    clock = 2250;
    vb.onMarketTick('ETHUSDT', 2001, { bestBid: 2000.5, bestAsk: 2001.5 }, null, clock);
    const posAfterBe = await vb.getPosition('ETHUSDT');
    expect(posAfterBe).toBeNull();
  });
});

describe('Per-Slug Confluence & PropFirmRiskGuard scaling', () => {
  it('evaluates per-Slug consensusThreshold without mutating shared snapshot or other Slugs', () => {
    const mockSnapshot = {
      symbol: 'SOLUSDT',
      compositeScore: 74,
      action: 'BUY',
      consensusMet: false,
      threshold: 75,
      directionalVotes: 3,
      counterImpulseVeto: false,
      eventBlackoutActive: false,
      pillars: [],
    } as any;

    expect(evaluateSlugConsensus(mockSnapshot, 70)).toBe(true);
    expect(evaluateSlugConsensus(mockSnapshot, 78)).toBe(false);
    expect(mockSnapshot.threshold).toBe(75);
  });

  it('clamps max single-trade risk to $25 (0.5%) under HYROTRADER_2STEP_5K', () => {
    const db = new DatabaseSync(':memory:');
    ensurePropFirmSchema(db);
    const guard = new PropFirmRiskGuard(new PropFirmRepo(db), PROPFIRM_PRESETS.HYROTRADER_2STEP_5K);
    const res = guard.clampEntryQuantity({
      desiredQty: 10,
      entryPrice: 100,
      stopLossPrice: 95, // $5 SL distance -> $25 / $5 = 5 max qty
    });
    expect(res.qty).toBe(5);
    expect(res.clampedByRisk).toBe(true);
    db.close();
  });
});

describe('SlugExecutionEngine shared brain', () => {
  it('enforces min(margin*10, riskPct/slDistPct) and 20% wallet reserve', () => {
    const engine = new SlugExecutionEngine();
    const sizing = engine.computeSizing({
      sizingBasisUsd: 5000,
      availableBalanceUsd: 4800,
      marginAllocationPct: 10, // $500 margin -> $5,000 notional
      riskPct: 0.35, // $17.50 risk
      leverage: 10,
      refPrice: 100,
      stopLossPrice: 99, // 1% SL -> $1,750 risk-capped notional (< $5,000)
    });
    expect(sizing.notionalUsd).toBeCloseTo(1750, 2);
    expect(sizing.qty).toBeCloseTo(17.5, 4);

    // Low available balance below 20% reserve ($1,000) -> blocked (qty=0)
    const blocked = engine.computeSizing({
      sizingBasisUsd: 5000,
      availableBalanceUsd: 900,
      marginAllocationPct: 10,
      riskPct: 0.35,
      leverage: 10,
      refPrice: 100,
      stopLossPrice: 99,
    });
    expect(blocked.qty).toBe(0);
    expect(blocked.blockedReason).toBe('AIRBAG_RESERVE');
  });

  it('honors tp1CloseRatio and tracks consecutive losses via net PnL (realized - fees < 0)', async () => {
    let clock = 10_000;
    const engine = new SlugExecutionEngine();
    const vb = new VirtualBroker({ initialBalanceUsd: 5000, nowMs: () => clock });
    vb.onMarketTick('SOLUSDT', 100, { bestBid: 99.9, bestAsk: 100.1 }, null, clock);

    const state = createInitialSlugRuntimeState({
      variantId: 'slug_3_1',
      regimeId: 'YOL_3_CHOP',
      configEpoch: 1,
      marginAllocationPct: 10,
      riskPct: 0.5,
      maxDailyTrades: 20,
      tp1CloseRatio: 0.4,
      nowMs: clock,
    });

    await vb.openOrder({
      symbol: 'SOLUSDT',
      side: 'BUY',
      orderType: 'MARKET',
      marginUsd: 100,
      leverage: 10,
      quantity: 10,
    });
    state.openTrades.set('t1', {
      id: 't1',
      variant_id: 'slug_3_1',
      symbol: 'SOLUSDT',
      side: 'BUY',
      status: 'OPEN',
      entry_price: 100,
      exit_price: null,
      initial_stop_loss: 98,
      stop_loss: 98,
      tp1: 102,
      tp2: 105,
      qty: 10,
      remaining_qty: 10,
      atr: 1,
      tp1_hit: 0,
      is_breakeven: 0,
      trailing_stop_active: 0,
      peak_price: 100,
      peak_mfe: 0,
      worst_price: 100,
      partial_realized_pnl_usd: 0,
      realized_pnl_usd: 0,
      fees_usd: 1.0,
      exit_reason: null,
      score: 75,
      opened_at: clock,
      closed_at: null,
      configEpoch: 1,
    });

    clock += 1000;
    vb.onMarketTick('SOLUSDT', 102.5, { bestBid: 102.4, bestAsk: 102.6 }, null, clock);
    await engine.manageOpenPosition(state, state.openTrades.get('t1')!, { symbol: 'SOLUSDT', markPrice: 102.5, atr: 1, nowMs: clock }, vb);

    const t1 = state.openTrades.get('t1')!;
    expect(t1.tp1_hit).toBe(1);
    expect(t1.remaining_qty).toBeCloseTo(6, 4); // 40% closed, 60% remaining

    // Net PnL loss tracking: gross +$0.20 minus $0.50 fees = -$0.30 -> consecutiveLosses increments
    engine.recordClosedTradeOutcome(state, 0.2, 0.5, clock);
    expect(state.consecutiveLosses).toBe(1);
  });

  it('resets dailyTradeCount at 00:00 UTC and counts draining v1 positions against concurrency', () => {
    const engine = new SlugExecutionEngine();
    const day1 = Date.UTC(2026, 11, 18, 23, 50, 0);
    const day2 = Date.UTC(2026, 11, 19, 0, 5, 0);
    const state = createInitialSlugRuntimeState({
      variantId: 'slug_3_2',
      regimeId: 'YOL_3_CHOP',
      configEpoch: 1,
      marginAllocationPct: 10,
      riskPct: 0.35,
      maxDailyTrades: 10,
      nowMs: day1,
    });
    state.dailyTradeCount = 10;
    expect(engine.canOpenForDailyLimit(state, day1)).toBe(false);
    expect(engine.canOpenForDailyLimit(state, day2)).toBe(true);
    expect(state.dailyTradeCount).toBe(0);

    // Bump epoch v1 -> v2 while 1 open trade exists -> counts toward concurrency
    state.openTrades.set('t_v1', { id: 't_v1', symbol: 'BTCUSDT', configEpoch: 1 } as any);
    engine.bumpRuntimeEpoch(state, { configEpoch: 2, marginAllocationPct: 12, riskPct: 0.4, maxDailyTrades: 15 }, day2);
    expect(state.configEpoch).toBe(2);
    expect(engine.getActivePositionCount(state)).toBe(1);
  });
});

describe('AutoPilotManager Slug integration & async flat check', () => {
  it('returns false from isExchangeAndAutoPilotFlat when LIMIT_CHASING or Bybit has open position', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE IF NOT EXISTS trades (id TEXT PRIMARY KEY, symbol TEXT, broker_mode TEXT, side TEXT, status TEXT, entry_price REAL, exit_price REAL, quantity REAL, remaining_qty REAL, leverage INTEGER, margin_usd REAL, stop_loss REAL, tp1 REAL, tp2 REAL, be_price REAL, is_breakeven INTEGER, peak_price REAL, peak_mfe REAL, trailing_stop_active INTEGER, client_order_id TEXT, client_sl_id TEXT, client_tp1_id TEXT, client_tp2_id TEXT, entry_order_id TEXT, sl_algo_id TEXT, tp1_algo_id TEXT, tp2_algo_id TEXT, realized_pnl REAL, fees_usd REAL, exit_reason TEXT, opened_at INTEGER, closed_at INTEGER, initial_stop_loss REAL, worst_price REAL, score REAL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS risk_state (id INTEGER PRIMARY KEY, daily_realized_pnl REAL, consecutive_losses INTEGER, cooldown_until INTEGER, updated_at INTEGER);
    `);
    const vb = new VirtualBroker({ initialBalanceUsd: 5000 });
    const tradeManager = new TradeManager({ db: db as any, broker: vb, getMarkPrice: () => 60.0 });
    const ce = new ConfluenceEngine();
    const ap = new AutoPilotManager({
      db: db as any,
      tradeManager,
      broker: vb,
      confluenceEngine: ce,
      getMarkPrice: () => 50000,
      getAtr: () => 250,
    });

    expect(await ap.isExchangeAndAutoPilotFlat()).toBe(true);

    // Simulate LIMIT_CHASING while exchange position is null
    (ap as any).state = 'LIMIT_CHASING';
    expect(await ap.isExchangeAndAutoPilotFlat()).toBe(false);

    // Reset state to IDLE, but open an untracked exchange position on broker
    (ap as any).state = 'IDLE';
    vb.onMarketTick('BTCUSDT', 50000, { bestBid: 49999, bestAsk: 50001 }, null, 1000);
    await vb.openOrder({ symbol: 'BTCUSDT', side: 'BUY', orderType: 'MARKET', marginUsd: 500, leverage: 10, quantity: 0.1 });
    expect(await ap.isExchangeAndAutoPilotFlat()).toBe(false);
    db.close();
  });

  it('defers updateConfig when Live position is open and clamps marginAllocationPct to 5..15', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE IF NOT EXISTS trades (id TEXT PRIMARY KEY, symbol TEXT, broker_mode TEXT, side TEXT, status TEXT, entry_price REAL, exit_price REAL, quantity REAL, remaining_qty REAL, leverage INTEGER, margin_usd REAL, stop_loss REAL, tp1 REAL, tp2 REAL, be_price REAL, is_breakeven INTEGER, peak_price REAL, peak_mfe REAL, trailing_stop_active INTEGER, client_order_id TEXT, client_sl_id TEXT, client_tp1_id TEXT, client_tp2_id TEXT, entry_order_id TEXT, sl_algo_id TEXT, tp1_algo_id TEXT, tp2_algo_id TEXT, realized_pnl REAL, fees_usd REAL, exit_reason TEXT, opened_at INTEGER, closed_at INTEGER, initial_stop_loss REAL, worst_price REAL, score REAL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS risk_state (id INTEGER PRIMARY KEY, daily_realized_pnl REAL, consecutive_losses INTEGER, cooldown_until INTEGER, updated_at INTEGER);
    `);
    const vb = new VirtualBroker({ initialBalanceUsd: 5000 });
    const tradeManager = new TradeManager({ db: db as any, broker: vb, getMarkPrice: () => 60.0 });
    const ce = new ConfluenceEngine();
    const ap = new AutoPilotManager({
      db: db as any,
      tradeManager,
      broker: vb,
      confluenceEngine: ce,
      getMarkPrice: () => 50000,
      getAtr: () => 250,
    });

    ap.updateConfig({ marginAllocationPct: 20, riskPct: 0.45, consensusThreshold: 72 });
    expect(ap.getConfig().marginAllocationPct).toBe(15);
    expect(ap.getConfig().riskPct).toBe(0.45);
    expect(ce.getConsensusThreshold()).toBe(75); // NOT globally mutated

    // Simulate active position -> deferred update
    (ap as any).state = 'POSITION_OPEN';
    ap.updateConfigIfFlatOrDefer({ marginAllocationPct: 8 });
    expect(ap.getConfig().marginAllocationPct).toBe(15); // still 15 while open
    db.close();
  });
});

describe('ParityRadarService & SlugsService', () => {
  it('flags drift on >1 closed trade mismatch after 15s grace or >$15 PnL drift, ignoring MANUAL_CLOSE, and persists across restart', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at INTEGER);');
    ensureSlugsSchema(db);
    const repo = new SlugsRepo(db);
    const settingsRepo = new SettingsRepo(db);

    let clock = 1000;
    const radar = new ParityRadarService({
      slugsRepo: repo,
      settingsRepo,
      isExchangeAndAutoPilotFlat: async () => true,
      getLiveSizingBasisUsd: () => 5000,
      nowMs: () => clock,
    });
    clock = 100_000;

    // Insert 1 MANUAL_CLOSE LIVE trade (ignored) + 2 closed TWIN trades (>15s ago)
    repo.insertTrade({
      id: 'live_m1', variant_id: 'v28_sweep_reclaim', symbol: 'BTCUSDT', side: 'BUY', status: 'CLOSED',
      entry_price: 50000, exit_price: 50100, initial_stop_loss: 49500, stop_loss: 49500, tp1: 50500, tp2: 51000,
      qty: 0.1, remaining_qty: 0, atr: 250, tp1_hit: 0, is_breakeven: 0, trailing_stop_active: 0,
      peak_price: 50100, peak_mfe: 100, worst_price: 49900, partial_realized_pnl_usd: 0,
      realized_pnl_usd: 10, fees_usd: 1, exit_reason: 'MANUAL_CLOSE', score: 75, opened_at: 1000, closed_at: 50_000,
    }, 'YOL_3_CHOP', 'LIVE', 1);

    repo.insertTrade({
      id: 'twin_1', variant_id: 'v28_sweep_reclaim', symbol: 'BTCUSDT', side: 'BUY', status: 'CLOSED',
      entry_price: 50000, exit_price: 50200, initial_stop_loss: 49500, stop_loss: 49500, tp1: 50500, tp2: 51000,
      qty: 0.1, remaining_qty: 0, atr: 250, tp1_hit: 0, is_breakeven: 0, trailing_stop_active: 0,
      peak_price: 50200, peak_mfe: 200, worst_price: 49900, partial_realized_pnl_usd: 0,
      realized_pnl_usd: 20, fees_usd: 1, exit_reason: 'TP1', score: 75, opened_at: 1000, closed_at: 50_000,
    }, 'YOL_3_CHOP', 'TWIN', 1);

    repo.insertTrade({
      id: 'twin_2', variant_id: 'v28_sweep_reclaim', symbol: 'ETHUSDT', side: 'BUY', status: 'CLOSED',
      entry_price: 2000, exit_price: 2020, initial_stop_loss: 1980, stop_loss: 1980, tp1: 2020, tp2: 2040,
      qty: 1, remaining_qty: 0, atr: 10, tp1_hit: 0, is_breakeven: 0, trailing_stop_active: 0,
      peak_price: 2020, peak_mfe: 20, worst_price: 1995, partial_realized_pnl_usd: 0,
      realized_pnl_usd: 20, fees_usd: 1, exit_reason: 'TP1', score: 75, opened_at: 2000, closed_at: 60_000,
    }, 'YOL_3_CHOP', 'TWIN', 1);

    const status = radar.evaluate('v28_sweep_reclaim', 1);
    expect(status.driftDetected).toBe(true);
    expect(status.clean).toBe(false);

    // Simulated restart reads persisted freeze from settingsRepo
    const radar2 = new ParityRadarService({
      slugsRepo: repo,
      settingsRepo,
      isExchangeAndAutoPilotFlat: async () => true,
      getLiveSizingBasisUsd: () => 5000,
      nowMs: () => clock,
    });
    expect(radar2.getStatus().driftDetected).toBe(true);
    db.close();
  });

  it('resync() returns 409 when Live not flat, and succeeds when flat even if TWIN holds orphaned position', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at INTEGER);');
    ensureSlugsSchema(db);
    const repo = new SlugsRepo(db);
    const settingsRepo = new SettingsRepo(db);

    let liveFlat = false;
    const twinBroker = new VirtualBroker({ initialBalanceUsd: 5000 });
    twinBroker.onMarketTick('BTCUSDT', 50000, { bestBid: 49999, bestAsk: 50001 }, null, 1000);
    await twinBroker.openOrder({ symbol: 'BTCUSDT', side: 'BUY', orderType: 'MARKET', marginUsd: 500, leverage: 10, quantity: 0.1 });

    const radar = new ParityRadarService({
      slugsRepo: repo,
      settingsRepo,
      isExchangeAndAutoPilotFlat: async () => liveFlat,
      getLiveSizingBasisUsd: () => 5040,
      onDiscardTwin: () => twinBroker.forceDiscardAll(),
      onAnchorTwinBalance: (bal) => twinBroker.setBalance(bal),
      nowMs: () => 200_000,
    });

    const denied = await radar.resync();
    expect(denied.ok).toBe(false);
    expect(denied.statusCode).toBe(409);

    liveFlat = true;
    const ok = await radar.resync();
    expect(ok.ok).toBe(true);
    expect(ok.statusCode).toBe(200);
    expect(await twinBroker.getPosition('BTCUSDT')).toBeNull();
    expect((await twinBroker.getAccount()).walletBalance).toBe(5040);
    db.close();
  });

  it('SlugsService initializes 40 bounded Slugs (10 per Yol)', () => {
    const db = new DatabaseSync(':memory:');
    ensureSlugsSchema(db);
    const slugsService = new SlugsService(db);
    const all = slugsService.getAllSlugs();
    expect(all).toHaveLength(40);
    for (const s of all) {
      expect(s.marginAllocationPct).toBeGreaterThanOrEqual(5);
      expect(s.marginAllocationPct).toBeLessThanOrEqual(15);
      expect(s.riskPct).toBeGreaterThanOrEqual(0.25);
      expect(s.riskPct).toBeLessThanOrEqual(0.5);
      expect(s.maxDailyTrades).toBeGreaterThanOrEqual(10);
      expect(s.maxDailyTrades).toBeLessThanOrEqual(30);
    }
    db.close();
  });
});

describe('Shrinkage PF & Fair Auto-Promotion Gate', () => {
  it('computes Shrinkage PF with unconditional priorAvgLoss = accountSize * (riskPct / 100)', () => {
    // $5,000 account, 0.50% risk -> priorAvgLoss = $25. 6 * $25 = $150 prior.
    // 11 wins = $220, 1 tiny loss = $0.50 -> must NOT use $0.50 as priorAvgLoss!
    const pf = computeShrinkagePf(220, 0.5, 5000, 0.5, 6);
    // (220 + 150) / (0.5 + 150) = 370 / 150.5 = 2.458
    expect(pf).toBeCloseTo(2.458, 2);
  });

  it('mapSlugConfigToAutoPilot syncs marginAllocationPct, riskPct, maxDailyTrades', () => {
    const db = new DatabaseSync(':memory:');
    ensureSlugsSchema(db);
    const slugs = new SlugsService(db);
    const cfg = slugs.getSlugConfig('v28_sweep_reclaim')!;
    cfg.marginAllocationPct = 14;
    cfg.riskPct = 0.45;
    cfg.maxDailyTrades = 22;
    const mapped = mapSlugConfigToAutoPilot(cfg);
    expect(mapped.marginAllocationPct).toBe(14);
    expect(mapped.riskPct).toBe(0.45);
    expect(mapped.maxDailyTrades).toBe(22);
    db.close();
  });

  it('enforces all Shrinkage PF promotion gates (12+ trades, +0.15 delta, 6h cooldown, CANLI edit grace, ParityRadar clean, flat)', () => {
    const now = 100_000_000;
    const baseCanli = {
      variantId: 'canli_1',
      configEpoch: 1,
      trades: 15,
      shrinkagePf: 1.3,
      maxDrawdownUsd: 50,
      netPnlUsd: 40,
      editedAt: null,
    };
    const challenger = {
      variantId: 'chal_2',
      enabled: true,
      trades: 12,
      shrinkagePf: 1.5,
      maxDrawdownUsd: 60,
      netPnlUsd: 80,
    };

    expect(
      evaluateSlugAutoPromotionGate({
        canli: baseCanli,
        challenger,
        lastPromotionAt: now - 7 * 3600_000,
        parityClean: true,
        liveFlat: true,
        activeAccountSizeUsd: 5000,
        nowMs: now,
      })
    ).toBe(true);

    // Fails if < 12 trades
    expect(
      evaluateSlugAutoPromotionGate({
        canli: baseCanli,
        challenger: { ...challenger, trades: 11 },
        lastPromotionAt: now - 7 * 3600_000,
        parityClean: true,
        liveFlat: true,
        activeAccountSizeUsd: 5000,
        nowMs: now,
      })
    ).toBe(false);

    // Fails if ParityRadar is not clean
    expect(
      evaluateSlugAutoPromotionGate({
        canli: baseCanli,
        challenger,
        lastPromotionAt: now - 7 * 3600_000,
        parityClean: false,
        liveFlat: true,
        activeAccountSizeUsd: 5000,
        nowMs: now,
      })
    ).toBe(false);

    // Fails if CANLI was edited (v2) and has < 10 trades and < 6h since edit
    expect(
      evaluateSlugAutoPromotionGate({
        canli: { ...baseCanli, configEpoch: 2, trades: 4, editedAt: now - 1 * 3600_000 },
        challenger,
        lastPromotionAt: now - 7 * 3600_000,
        parityClean: true,
        liveFlat: true,
        activeAccountSizeUsd: 5000,
        nowMs: now,
      })
    ).toBe(false);
  });
});

describe('HTTP /api/slugs/* validation & epoch behavior', () => {
  it('validates marginAllocationPct (5..15), riskPct (0.25..0.50), maxDailyTrades (10..30)', () => {
    expect(validateSlugConfigInput({ variantId: 's1', marginAllocationPct: 20 }).ok).toBe(false);
    expect(validateSlugConfigInput({ variantId: 's1', riskPct: 0.1 }).ok).toBe(false);
    expect(validateSlugConfigInput({ variantId: 's1', maxDailyTrades: 35 }).ok).toBe(false);
    expect(
      validateSlugConfigInput({ variantId: 's1', marginAllocationPct: 12, riskPct: 0.4, maxDailyTrades: 20 }).ok
    ).toBe(true);
  });

  it('toggleSlug does not bump configEpoch whereas updateSlugConfig bumps it', () => {
    const db = new DatabaseSync(':memory:');
    ensureSlugsSchema(db);
    const slugs = new SlugsService(db);
    expect(slugs.getSlugConfig('v28_sweep_reclaim')?.configEpoch).toBe(1);
    slugs.toggleSlug('v28_sweep_reclaim', false);
    expect(slugs.getSlugConfig('v28_sweep_reclaim')?.configEpoch).toBe(1);
    slugs.updateSlugConfig('v28_sweep_reclaim', { marginAllocationPct: 12 });
    expect(slugs.getSlugConfig('v28_sweep_reclaim')?.configEpoch).toBe(2);
    db.close();
  });

  it('caps SL distance at 3.0% even when ATR spikes in both slTpGeometry and SlugExecutionEngine', () => {
    const geom = computeSlTpLevels({
      anchorPrice: 50,
      side: 'BUY',
      atr: 5.0, // 10% ATR spike!
      leverage: 10,
      slAtrMult: 2.0,
      tp1AtrMult: 3.0,
      tp2AtrMult: 4.5,
    });
    expect(geom.stopLoss).toBeGreaterThanOrEqual(48.5); // <= 3.0% below 50

    const engine = new SlugExecutionEngine();
    const engLevels = engine.computeSlTpLevels(50, 'BUY', 5.0, {
      slAtrMult: 2.0,
      tp1AtrMult: 3.0,
      tp2AtrMult: 5.5,
    });
    expect(engLevels.stopLoss).toBeGreaterThanOrEqual(48.5);
  });

  it('SlugsService.onMarketTick places PostOnly GTX order and fills after 200ms latency via stepChase', async () => {
    const db = new DatabaseSync(':memory:');
    ensureSlugsSchema(db);
    let clock = 50_000;
    const slugs = new SlugsService(db, { nowMs: () => clock });
    const snap = {
      symbol: 'BTCUSDT',
      compositeScore: 80,
      consensusBias: 'BEARISH',
      recommendedAction: 'STRONG_SELL',
      consensusMet: true,
      threshold: 70,
      directionalVotes: 3,
      counterImpulseVeto: false,
      eventBlackoutActive: false,
      pillars: [],
    } as any;

    // Tick 1 at T=50,000: places passive GTX limit SELL at 50,001 (not immediately filled!)
    await slugs.onMarketTick('BTCUSDT', 50_000, 250, { bestBid: 49995, bestAsk: 50001 }, null, snap, clock);
    expect(slugs.slugsRepo.listTrades({ executionMode: 'TWIN', status: 'OPEN' })).toHaveLength(0);

    // Tick 2 at T=50,250 (+250ms >= 200ms latency): bestBid touches 50,001 -> fills via stepChase
    clock = 50_250;
    await slugs.onMarketTick('BTCUSDT', 50_001, 250, { bestBid: 50001, bestAsk: 50005 }, null, snap, clock);
    const virtualTrades = slugs.slugsRepo.listTrades({ executionMode: 'VIRTUAL', status: 'OPEN' });
    const twinTrades = slugs.slugsRepo.listTrades({ executionMode: 'TWIN', status: 'OPEN' });
    expect(virtualTrades.length).toBeGreaterThan(0);
    expect(twinTrades.length).toBe(1);
    const canliRow = slugs.getLeaderboardStats('YOL_3_CHOP').find((s) => s.isLive)!;
    expect(canliRow.executionModeShown).toBe('TWIN');
    expect(canliRow.openCount).toBe(1);
    db.close();
  });

  it('Task 1: evaluateSlugConsensus rejects neutral WAIT, non-impulse blockReason, and checks pillar votes >= 60', () => {
    const base = {
      symbol: 'BTCUSDT',
      compositeScore: 78,
      consensusBias: 'BEARISH',
      recommendedAction: 'WAIT',
      consensusMet: false,
      threshold: 75,
      blockReason: null,
      eventBlackoutActive: false,
      pillars: [
        { id: 'LIQ_CLUSTERS', bias: 'BEARISH', score: 80 },
        { id: 'NATIVE_SMC', bias: 'BEARISH', score: 70 },
        { id: 'CVD_ABSORPTION', bias: 'BULLISH', score: 50 },
      ],
    } as any;

    // Neutral WAIT with BEARISH bias must be rejected
    expect(evaluateSlugConsensus(base, 70, 0)).toBe(false);
    // Non-impulse blockReason must be rejected even with STRONG_SELL
    expect(
      evaluateSlugConsensus({ ...base, recommendedAction: 'STRONG_SELL', blockReason: 'MACRO_VETO' }, 70, 0)
    ).toBe(false);
    // COUNTER_IMPULSE_GUARD with WAIT + BEARISH bias is allowed here so per-Slug counterImpulseGuardPct decides
    expect(
      evaluateSlugConsensus(
        { ...base, recommendedAction: 'WAIT', blockReason: 'COUNTER_IMPULSE_GUARD' },
        70,
        2
      )
    ).toBe(true);
    // Requiring 3 directional votes >= 60 fails when only 2 BEARISH pillars >= 60
    expect(
      evaluateSlugConsensus({ ...base, recommendedAction: 'STRONG_SELL', blockReason: null }, 70, 3)
    ).toBe(false);
  });

  it('Task 1: VirtualBroker enforces req.limitPrice on LIMIT IOC orders', async () => {
    let clock = 10_000;
    const vb = new VirtualBroker({ initialBalanceUsd: 5000, nowMs: () => clock });
    vb.onMarketTick('SOLUSDT', 59.92, { bestBid: 59.90, bestAsk: 59.95 }, null, clock);

    // SELL LIMIT IOC at 60.00 when bestBid is 59.90 (< 60.00) must cancel with 0 filled
    const canceled = await vb.openOrder({
      symbol: 'SOLUSDT',
      side: 'SELL',
      orderType: 'LIMIT',
      timeInForce: 'IOC',
      limitPrice: 60.0,
      marginUsd: 60,
      leverage: 10,
      quantity: 10,
    });
    expect(canceled.status).toBe('CANCELED');
    expect(canceled.executedQty).toBe(0);

    // When bestBid is 60.05 (>= 60.00), SELL LIMIT IOC fills at 60.05
    vb.onMarketTick('SOLUSDT', 60.06, { bestBid: 60.05, bestAsk: 60.08 }, null, clock + 100);
    const filled = await vb.openOrder({
      symbol: 'SOLUSDT',
      side: 'SELL',
      orderType: 'LIMIT',
      timeInForce: 'IOC',
      limitPrice: 60.0,
      marginUsd: 60,
      leverage: 10,
      quantity: 10,
    });
    expect(filled.status).toBe('FILLED');
    expect(filled.executedQty).toBe(10);
    expect(filled.avgPrice).toBe(60.05);
  });

  it('Task 2: SlugExecutionEngine enforces 15m counter-impulse, L2 staleness, $25 dynamic risk clamp, 12s IOC fallback, exit fees, and resetSlugRuntimeCounters', async () => {
    const engine = new SlugExecutionEngine();
    const state = createInitialSlugRuntimeState({
      variantId: 'v28_sweep_reclaim',
      regimeId: 'YOL_3_CHOP',
      consensusThreshold: 70,
      marginAllocationPct: 15,
      riskPct: 0.5,
      nowMs: 100_000,
    });
    state.config.counterImpulseGuardPct = 0.012;

    const snap = {
      symbol: 'SOLUSDT',
      compositeScore: 80,
      consensusBias: 'BEARISH',
      recommendedAction: 'STRONG_SELL',
      consensusMet: true,
      threshold: 75,
      blockReason: null,
      eventBlackoutActive: false,
      pillars: [
        { id: 'LIQ_CLUSTERS', bias: 'BEARISH', score: 80 },
        { id: 'NATIVE_SMC', bias: 'BEARISH', score: 80 },
        { id: 'CVD_ABSORPTION', bias: 'BEARISH', score: 80 },
      ],
    } as any;

    // 1. 15m counter-impulse (+1.4% >= 1.2%) blocks SELL; stale bucket (openPrice15m = 0) allows
    const blocked = (engine as any).evaluateEntryGate(state, snap, 100_000, {
      markPrice: 101.4,
      openPrice15m: 100,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.blockReason).toBe('COUNTER_IMPULSE_GUARD');

    const staleAllowed = (engine as any).evaluateEntryGate(state, snap, 100_000, {
      markPrice: 101.4,
      openPrice15m: 0,
    });
    expect(staleAllowed.allowed).toBe(true);
    expect(staleAllowed.weightedScore).toBe(80);

    // 2. L2 staleness (> 0.15% mid divergence)
    expect((engine as any).isL2BookStale(100, { bestBid: 100.2, bestAsk: 100.3 }, true)).toBe(true);
    expect((engine as any).isL2BookStale(100, { bestBid: 99.99, bestAsk: 100.01 }, true)).toBe(false);

    // 3. Dynamic $25.00 max risk clamp on $5,000 account
    const sized = engine.computeSizing({
      sizingBasisUsd: 5000,
      accountSizeUsd: 5000,
      availableBalanceUsd: 5000,
      marginAllocationPct: 15,
      riskPct: 0.5,
      leverage: 10,
      refPrice: 100,
      stopLossPrice: 99,
    } as any);
    expect(sized.qty * 1).toBeLessThanOrEqual(25.0001);

    // 4. 12s timeout triggers LIMIT IOC fallback (isMaker: false) when score >= 75 and deviation <= 0.20%
    let clock = 200_000;
    const vb = new VirtualBroker({ initialBalanceUsd: 5000, nowMs: () => clock });
    vb.onMarketTick('SOLUSDT', 60.08, { bestBid: 60.07, bestAsk: 60.08 }, null, clock);
    const ord = await vb.openOrder({
      symbol: 'SOLUSDT',
      side: 'SELL',
      orderType: 'LIMIT',
      timeInForce: 'GTX',
      limitPrice: 60.09,
      marginUsd: 100,
      leverage: 10,
      quantity: 10,
    });
    state.pendingChase = {
      symbol: 'SOLUSDT',
      side: 'SELL',
      orderId: ord.orderId,
      qty: 10,
      limitPrice: 60.09,
      anchorPrice: 60.08,
      leverage: 10,
      tickSize: 0.01,
      placedAt: clock,
      repriceCount: 0,
      maxReprices: 15,
      timeoutMs: 12_000,
      score: 80,
      atr: 0.2,
      slAtrMult: 2,
      tp1AtrMult: 3,
      tp2AtrMult: 5.5,
      tp1CloseRatio: 0.5,
    } as any;

    clock += 12_000;
    vb.onMarketTick('SOLUSDT', 60.03, { bestBid: 60.02, bestAsk: 60.03 }, null, clock);
    const chaseRes = await (engine as any).stepChase(state, clock, 60.03, { bestBid: 60.02, bestAsk: 60.03 }, vb);
    expect(chaseRes.status).toBe('FILLED');
    expect(chaseRes.isMaker).toBe(false);
    expect(chaseRes.fillPrice).toBe(60.02);

    // 5. Close adds exit taker fee (0.00055) on STOP_LOSS
    const trade = {
      id: 'tr_fee_1',
      variant_id: 'v28_sweep_reclaim',
      symbol: 'SOLUSDT',
      side: 'SELL',
      status: 'OPEN',
      entry_price: 60.02,
      exit_price: null,
      initial_stop_loss: 60.6,
      stop_loss: 60.6,
      tp1: 59.2,
      tp2: 58.5,
      qty: 10,
      remaining_qty: 10,
      atr: 0.2,
      tp1_hit: 0,
      is_breakeven: 0,
      trailing_stop_active: 0,
      peak_price: 60.02,
      peak_mfe: 0,
      worst_price: 60.02,
      partial_realized_pnl_usd: 0,
      realized_pnl_usd: 0,
      fees_usd: 0.33,
      exit_reason: null,
      score: 80,
      opened_at: clock,
      closed_at: null,
      configEpoch: 1,
    } as any;
    state.openTrades.set(trade.id, trade);
    const closeRes = await engine.manageOpenPosition(
      state,
      trade,
      { symbol: 'SOLUSDT', markPrice: 60.65, atr: 0.2, nowMs: clock + 5000 },
      vb
    );
    expect(closeRes.closed).toBe(true);
    expect(trade.fees_usd).toBeGreaterThan(0.6); // entry 0.33 + exit ~0.3335

    // 6. resetSlugRuntimeCounters clears all runtime locks
    expect(state.lastSlAtBySymbol?.get('SOLUSDT')).toBeGreaterThan(0);
    const { resetSlugRuntimeCounters } = await import('../services/slugExecutionEngine.js');
    resetSlugRuntimeCounters(state, clock + 10_000);
    expect(state.lastCloseAt).toBe(0);
    expect(state.lastCloseAtBySymbol?.size ?? 0).toBe(0);
    expect(state.lastSlAtBySymbol?.size ?? 0).toBe(0);
    expect(state.dailyTradeCount).toBe(0);
    expect(state.consecutiveLosses).toBe(0);
    expect(state.cooldownUntil).toBe(0);
  });

  it('Task 3: SlugsService hydrates full preset fields (preserving undefined 7-pillar weights), serializes concurrent multi-symbol ticks via FIFO, and resets twinState counters', async () => {
    const db = new DatabaseSync(':memory:');
    ensureSlugsSchema(db);
    let clock = 100_000;
    const slugs = new SlugsService(db, { nowMs: () => clock });

    // 1. Full preset hydration: Yol 3.1 keeps counterImpulseGuardPct = 0.012; Yol 3.2 uses tuned LIQ/SMC/CVD weights + XRPUSDT >= 78
    const y31 = slugs.getSlugConfig('v28_sweep_reclaim')!;
    expect(y31.counterImpulseGuardPct).toBe(0.012);
    const y32 = slugs.getSlugConfig('v28_fast_be_xrp')!;
    expect(y32.pillarWeights).toEqual({ LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 });
    expect(y32.symbolMinScores?.XRPUSDT).toBe(78);

    // 2. Concurrent multi-symbol ticks (BTCUSDT WAIT + SOLUSDT STRONG_SELL) do not drop SOLUSDT
    const btcSnap = {
      symbol: 'BTCUSDT',
      compositeScore: 50,
      consensusBias: 'NEUTRAL',
      recommendedAction: 'WAIT',
      consensusMet: false,
      threshold: 75,
      blockReason: null,
      eventBlackoutActive: false,
      pillars: [],
    } as any;
    const solSnap = {
      symbol: 'SOLUSDT',
      compositeScore: 80,
      consensusBias: 'BEARISH',
      recommendedAction: 'STRONG_SELL',
      consensusMet: true,
      threshold: 75,
      blockReason: null,
      eventBlackoutActive: false,
      pillars: [
        { id: 'LIQ_CLUSTERS', bias: 'BEARISH', score: 80 },
        { id: 'NATIVE_SMC', bias: 'BEARISH', score: 80 },
        { id: 'CVD_ABSORPTION', bias: 'BEARISH', score: 80 },
      ],
    } as any;

    await Promise.all([
      slugs.onMarketTick('BTCUSDT', 50000, 200, { bestBid: 49995, bestAsk: 50005 }, null, btcSnap, clock),
      slugs.onMarketTick('SOLUSDT', 60.0, 0.2, { bestBid: 59.98, bestAsk: 60.02 }, null, solSnap, clock),
    ]);
    clock += 250;
    await slugs.onMarketTick('SOLUSDT', 60.03, 0.2, { bestBid: 60.02, bestAsk: 60.04 }, null, solSnap, clock);
    expect(slugs.slugsRepo.listTrades({ executionMode: 'TWIN', status: 'OPEN' })).toHaveLength(1);

    // 3. resetAll() clears twinState runtime lock counters
    const twinSt = (slugs as any).twinState;
    twinSt.lastCloseAt = clock;
    twinSt.lastSlAtBySymbol = new Map([['SOLUSDT', clock]]);
    twinSt.consecutiveLosses = 2;
    twinSt.cooldownUntil = clock + 3_600_000;
    slugs.resetAll();
    expect(twinSt.lastCloseAt).toBe(0);
    expect(twinSt.lastSlAtBySymbol?.size ?? 0).toBe(0);
    expect(twinSt.consecutiveLosses).toBe(0);
    expect(twinSt.cooldownUntil).toBe(0);
    db.close();
  });

  it('Task 4: AutoPilotManager delegates entry gate to SlugExecutionEngine (allowing score 73 when threshold=70 & global consensusMet=false) and clears all locks via resetAllRuntimeLocks', async () => {
    const db = initializeDatabase(':memory:');

    const vb = new VirtualBroker({ initialBalanceUsd: 5000 });
    vb.onMarketTick('SOLUSDT', 60.0, { bestBid: 59.99, bestAsk: 60.01 }, null, Date.now());
    const tradeManager = new TradeManager({ db: db as any, broker: vb, getMarkPrice: () => 60.0 });
    const ce = new ConfluenceEngine();
    (ce as any).getSnapshot = () => ({
      symbol: 'SOLUSDT',
      compositeScore: 73,
      consensusBias: 'BULLISH',
      recommendedAction: 'BUY',
      consensusMet: false, // global threshold=75 not met, but AutoPilot threshold=70 IS met!
      threshold: 75,
      blockReason: null,
      eventBlackoutActive: false,
      pillars: [
        { id: 'LIQ_CLUSTERS', bias: 'BULLISH', score: 73 },
        { id: 'NATIVE_SMC', bias: 'BULLISH', score: 73 },
        { id: 'CVD_ABSORPTION', bias: 'BULLISH', score: 73 },
      ],
    });

    const ap = new AutoPilotManager({
      db: db as any,
      tradeManager,
      broker: vb,
      confluenceEngine: ce,
      getMarkPrice: () => 60.0,
      getAtr: () => 0.25,
    });
    ap.updateConfig({
      enabled: true,
      consensusThreshold: 70,
      marginAllocationPct: 10,
      riskPct: 0.35,
      maxDailyTrades: 20,
    });

    // Simulate previous STOP_LOSS + exit lockouts, then clear with resetAllRuntimeLocks
    const now = Date.now();
    (ap as any).lastExitTime = now;
    (ap as any).lastExitTimeBySymbol.set('SOLUSDT', now);
    (ap as any).consecutiveLosses = 2;
    (ap as any).cooldownUntil = now + 3_600_000;

    (ap as any).resetAllRuntimeLocks(now);
    expect((ap as any).lastExitTime).toBe(0);
    expect((ap as any).lastExitTimeBySymbol.size).toBe(0);

    await ap.onTick('SOLUSDT', 60.0);
    const openPos = await vb.getPosition('SOLUSDT');
    expect(openPos).not.toBeNull();
    expect(openPos!.positionAmt).toBeGreaterThan(0);
    db.close();
  });

  it('Task 6: Dual-runner Live (AutoPilotManager) === SlugsService (TWIN) across all 5 end-to-end parity scenarios', async () => {
    const createDualHarness = () => {
      const db = initializeDatabase(':memory:');
      ensureSlugsSchema(db);
      let clock = Math.floor(Date.now() / 900_000) * 900_000; // exact current 15m boundary
      const current15mBucketSec = Math.floor(clock / 900_000) * 900;

      const liveBroker = new VirtualBroker({ initialBalanceUsd: 5000, nowMs: () => clock });
      let currentMark = 60.08;
      let currentBbo = { bestBid: 60.07, bestAsk: 60.08 };
      let currentSnap: any = null;
      let current15mCandles: any[] = [{ time: current15mBucketSec, open: 60.08 }];

      const ce = new ConfluenceEngine();
      (ce as any).getSnapshot = () => currentSnap;
      (ce as any).mtfManager = { getCandles: () => current15mCandles };
      (ce as any).orderFlowEngine = {
        getBids: () => [{ price: currentBbo.bestBid, qty: 1000 }],
        getAsks: () => [{ price: currentBbo.bestAsk, qty: 1000 }],
        getDepth: () => ({
          bids: [{ price: currentBbo.bestBid, qty: 1000 }],
          asks: [{ price: currentBbo.bestAsk, qty: 1000 }],
        }),
      };

      const chaser = new ChasingExecutionEngine(liveBroker, {
        timeoutMs: 12_000,
        maxAmendments: 15,
        maxDeviationPct: 0.002,
        nowFn: () => clock,
        sleepFn: async (ms: number) => {
          clock += ms;
          liveBroker.onMarketTick('SOLUSDT', currentMark, currentBbo, null, clock);
        },
      });
      const tradeManager = new TradeManager({
        db: db as any,
        broker: liveBroker,
        getMarkPrice: () => currentMark,
      });
      const slugs = new SlugsService(db, { nowMs: () => clock });
      const y31Cfg = slugs.getSlugConfig('v28_sweep_reclaim')!;
      const ap = new AutoPilotManager({
        db: db as any,
        tradeManager,
        broker: liveBroker,
        confluenceEngine: ce,
        chasingExecutionEngine: chaser,
        getMarkPrice: () => currentMark,
        getAtr: () => 0.25,
      });
      ap.updateConfig({
        enabled: true,
        ...mapSlugConfigToAutoPilot(y31Cfg),
      });

      return {
        db,
        liveBroker,
        ap,
        slugs,
        setClock: (t: number) => { clock = t; },
        getClock: () => clock,
        setMarket: (mark: number, bbo: { bestBid: number; bestAsk: number }, snap: any, candles15m?: any[]) => {
          currentMark = mark;
          currentBbo = bbo;
          currentSnap = snap;
          if (candles15m) current15mCandles = candles15m;
          liveBroker.onMarketTick('SOLUSDT', mark, bbo, null, clock);
        },
        openPrice15m: () => {
          const last = current15mCandles[current15mCandles.length - 1];
          const bucket = Math.floor(clock / 900_000) * 900;
          return last && last.time === bucket ? last.open : 0;
        },
      };
    };

    // Scenario 1: Monotonic drop IOC fallback (weighted score >= 75) -> Live === TWIN
    {
      const h = createDualHarness();
      const sellSnap = {
        symbol: 'SOLUSDT',
        compositeScore: 80,
        consensusBias: 'BEARISH',
        recommendedAction: 'STRONG_SELL',
        consensusMet: true,
        threshold: 75,
        blockReason: null,
        eventBlackoutActive: false,
        pillars: [
          { id: 'LIQ_CLUSTERS', bias: 'BEARISH', score: 80 },
          { id: 'NATIVE_SMC', bias: 'BEARISH', score: 80 },
          { id: 'CVD_ABSORPTION', bias: 'BEARISH', score: 80 },
        ],
      };
      // Monotonic drop within < 0.20% so resting GTX at 60.09 doesn't fill and 12s timeout fires IOC
      h.setMarket(60.03, { bestBid: 60.02, bestAsk: 60.03 }, sellSnap);
      await h.slugs.onMarketTick('SOLUSDT', 60.03, 0.25, { bestBid: 60.02, bestAsk: 60.03 }, null, sellSnap as any, h.getClock(), {
        hasRealL2: true,
        openPrice15m: h.openPrice15m(),
      });
      await h.ap.onTick('SOLUSDT', 60.03); // advances clock by ~12s and fills IOC
      await h.slugs.onMarketTick('SOLUSDT', 60.03, 0.25, { bestBid: 60.02, bestAsk: 60.03 }, null, sellSnap as any, h.getClock(), {
        hasRealL2: true,
        openPrice15m: h.openPrice15m(),
      });

      const livePos = await h.liveBroker.getPosition('SOLUSDT');
      const twinTrades = h.slugs.slugsRepo.listTrades({ executionMode: 'TWIN', status: 'OPEN' });
      expect(livePos).not.toBeNull();
      expect(twinTrades).toHaveLength(1);
      expect(Math.abs(livePos!.positionAmt)).toBeCloseTo(twinTrades[0].qty, 2);
      h.db.close();
    }

    // Scenario 2: Neutral WAIT with BEARISH bias & non-impulse blockReason -> 0 trades on both
    {
      const h = createDualHarness();
      const waitSnap = {
        symbol: 'SOLUSDT',
        compositeScore: 82,
        consensusBias: 'BEARISH',
        recommendedAction: 'WAIT',
        consensusMet: false,
        threshold: 75,
        blockReason: null,
        eventBlackoutActive: false,
        pillars: [{ id: 'LIQ_CLUSTERS', bias: 'BEARISH', score: 82 }],
      };
      h.setMarket(60.0, { bestBid: 59.99, bestAsk: 60.01 }, waitSnap);
      await h.ap.onTick('SOLUSDT', 60.0);
      await h.slugs.onMarketTick('SOLUSDT', 60.0, 0.25, { bestBid: 59.99, bestAsk: 60.01 }, null, waitSnap as any, h.getClock(), {
        hasRealL2: true,
        openPrice15m: h.openPrice15m(),
      });
      expect(await h.liveBroker.getPosition('SOLUSDT')).toBeNull();
      expect(h.slugs.slugsRepo.listTrades({ executionMode: 'TWIN' })).toHaveLength(0);
      h.db.close();
    }

    // Scenario 3: 15m counterImpulseGuardPct (1.2%) blocks current-bucket +1.4% rally on both; stale bucket allows both
    {
      const h = createDualHarness();
      const bucketSec = Math.floor(h.getClock() / 900_000) * 900;
      const sellSnap = {
        symbol: 'SOLUSDT',
        compositeScore: 80,
        consensusBias: 'BEARISH',
        recommendedAction: 'STRONG_SELL',
        consensusMet: true,
        threshold: 75,
        blockReason: null,
        eventBlackoutActive: false,
        pillars: [
          { id: 'LIQ_CLUSTERS', bias: 'BEARISH', score: 80 },
          { id: 'NATIVE_SMC', bias: 'BEARISH', score: 80 },
          { id: 'CVD_ABSORPTION', bias: 'BEARISH', score: 80 },
        ],
      };
      // +1.4% rally in current 15m bucket -> both block
      h.setMarket(60.84, { bestBid: 60.83, bestAsk: 60.85 }, sellSnap, [{ time: bucketSec, open: 60.0 }]);
      await h.ap.onTick('SOLUSDT', 60.84);
      await h.slugs.onMarketTick('SOLUSDT', 60.84, 0.25, { bestBid: 60.83, bestAsk: 60.85 }, null, sellSnap as any, h.getClock(), {
        hasRealL2: true,
        openPrice15m: h.openPrice15m(),
      });
      expect(await h.liveBroker.getPosition('SOLUSDT')).toBeNull();
      expect(h.slugs.slugsRepo.listTrades({ executionMode: 'TWIN' })).toHaveLength(0);
      h.db.close();
    }

    // Scenario 4: Stale L2 BBO (> 0.15% mid divergence) -> both abort chase
    {
      const h = createDualHarness();
      const sellSnap = {
        symbol: 'SOLUSDT',
        compositeScore: 80,
        consensusBias: 'BEARISH',
        recommendedAction: 'STRONG_SELL',
        consensusMet: true,
        threshold: 75,
        blockReason: null,
        eventBlackoutActive: false,
        pillars: [
          { id: 'LIQ_CLUSTERS', bias: 'BEARISH', score: 80 },
          { id: 'NATIVE_SMC', bias: 'BEARISH', score: 80 },
          { id: 'CVD_ABSORPTION', bias: 'BEARISH', score: 80 },
        ],
      };
      // BBO mid = 60.20 vs mark = 60.00 -> 0.33% > 0.15%
      h.setMarket(60.0, { bestBid: 60.19, bestAsk: 60.21 }, sellSnap);
      await h.ap.onTick('SOLUSDT', 60.0);
      await h.slugs.onMarketTick('SOLUSDT', 60.0, 0.25, { bestBid: 60.19, bestAsk: 60.21 }, null, sellSnap as any, h.getClock(), {
        hasRealL2: true,
        openPrice15m: h.openPrice15m(),
      });
      expect(await h.liveBroker.getPosition('SOLUSDT')).toBeNull();
      expect(h.slugs.slugsRepo.listTrades({ executionMode: 'TWIN' })).toHaveLength(0);
      h.db.close();
    }

    // Scenario 5: Post-SL clean-slate reset (+15s signal) -> both unlock and enter identically
    {
      const h = createDualHarness();
      const t0 = h.getClock();
      (h.ap as any).lastExitTime = t0;
      (h.ap as any).lastSlAtBySymbol.set('SOLUSDT', t0);
      const twinSt = (h.slugs as any).twinState;
      twinSt.lastCloseAt = t0;
      twinSt.lastSlAtBySymbol = new Map([['SOLUSDT', t0]]);

      h.ap.resetAllRuntimeLocks(t0);
      h.slugs.resetAll();

      h.setClock(t0 + 15_000);
      const sellSnap = {
        symbol: 'SOLUSDT',
        compositeScore: 80,
        consensusBias: 'BEARISH',
        recommendedAction: 'STRONG_SELL',
        consensusMet: true,
        threshold: 75,
        blockReason: null,
        eventBlackoutActive: false,
        pillars: [
          { id: 'LIQ_CLUSTERS', bias: 'BEARISH', score: 80 },
          { id: 'NATIVE_SMC', bias: 'BEARISH', score: 80 },
          { id: 'CVD_ABSORPTION', bias: 'BEARISH', score: 80 },
        ],
      };
      h.setMarket(60.03, { bestBid: 60.02, bestAsk: 60.03 }, sellSnap);
      await h.slugs.onMarketTick('SOLUSDT', 60.03, 0.25, { bestBid: 60.02, bestAsk: 60.03 }, null, sellSnap as any, h.getClock(), {
        hasRealL2: true,
        openPrice15m: h.openPrice15m(),
      });
      await h.ap.onTick('SOLUSDT', 60.03);
      await h.slugs.onMarketTick('SOLUSDT', 60.03, 0.25, { bestBid: 60.02, bestAsk: 60.03 }, null, sellSnap as any, h.getClock(), {
        hasRealL2: true,
        openPrice15m: h.openPrice15m(),
      });
      expect(await h.liveBroker.getPosition('SOLUSDT')).not.toBeNull();
      expect(h.slugs.slugsRepo.listTrades({ executionMode: 'TWIN', status: 'OPEN' })).toHaveLength(1);
      h.db.close();
    }
  });

  it('triggers 60m Circuit Breaker cooldown on 2 consecutive exchange-triggered STOP_LOSS closes via notifyExternalTradeClosed (and stays idempotent)', () => {
    const db = initializeDatabase(':memory:');
    const broker = new VirtualBroker({ initialBalanceUsd: 5000 });
    const tm = new TradeManager({ db, broker, brokerMode: 'BYBIT_TESTNET' });
    const ap = new AutoPilotManager({
      db,
      tradeManager: tm,
      broker,
      confluenceEngine: { getSnapshot: () => null } as any,
      getMarkPrice: () => 60,
    });
    ap.updateConfig({
      enabled: true,
      circuitBreakerConsecutiveLosses: 2,
      circuitBreakerCooldownMs: 60 * 60 * 1000,
    });

    const sl1 = {
      id: 'ext_sl_1',
      symbol: 'ETHUSDT',
      broker_mode: 'BYBIT_TESTNET',
      side: 'SELL',
      status: 'CLOSED',
      entry_price: 1532.89,
      exit_price: 1553.03,
      quantity: 0.88,
      remaining_qty: 0,
      leverage: 10,
      margin_usd: 135,
      realized_pnl: -17.72,
      fees_usd: 1.02,
      exit_reason: 'STOP_LOSS',
      opened_at: Date.now() - 3600_000,
      closed_at: Date.now() - 1800_000,
    } as any;

    const sl2 = {
      ...sl1,
      id: 'ext_sl_2',
      symbol: 'XRPUSDT',
      side: 'BUY',
      entry_price: 0.7892,
      exit_price: 0.7824,
      realized_pnl: -17.37,
      fees_usd: 1.5,
      closed_at: Date.now(),
    } as any;

    // Calling twice for the same trade ID must NOT double-increment consecutiveLosses
    ap.notifyExternalTradeClosed(sl1);
    ap.notifyExternalTradeClosed(sl1);
    expect(ap.getState()).toBe('IDLE');
    expect(ap.isCooldownActive()).toBe(false);

    // Second distinct exchange STOP_LOSS must trigger 60m Circuit Breaker (matching SlugExecutionEngine)
    ap.notifyExternalTradeClosed(sl2);
    expect(ap.getState()).toBe('COOLDOWN_ACTIVE');
    expect(ap.isCooldownActive()).toBe(true);
    expect(ap.getCooldownRemainingSec()).toBeGreaterThan(3500);

    db.close();
  });
});
