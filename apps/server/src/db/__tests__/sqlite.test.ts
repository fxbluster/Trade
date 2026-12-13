import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  initializeDatabase,
  runTransaction,
  ensureRegimeSchema,
  ensureShadowArenaSchema,
  TradesRepo,
  FillsRepo,
  RiskStateRepo,
  SettingsRepo,
  AuditLogRepo,
  RegimeRepo,
  ShadowTradesRepo,
} from '../sqlite.js';
import type { TradeRecord, FillRecord, RiskStateRecord, ShadowTradeRecord } from '@tradeos/shared';

describe('SQLite WAL Database Engine & Repositories', () => {
  let db: DatabaseSync;
  let tradesRepo: TradesRepo;
  let fillsRepo: FillsRepo;
  let riskRepo: RiskStateRepo;
  let settingsRepo: SettingsRepo;
  let auditRepo: AuditLogRepo;

  beforeEach(() => {
    db = initializeDatabase(':memory:');
    tradesRepo = new TradesRepo(db);
    fillsRepo = new FillsRepo(db);
    riskRepo = new RiskStateRepo(db);
    settingsRepo = new SettingsRepo(db);
    auditRepo = new AuditLogRepo(db);
  });

  describe('Database Initialization & Seeds', () => {
    it('seeds initial risk state for BINANCE_DEMO and LOCAL_PAPER', () => {
      const demoRisk = riskRepo.get('BINANCE_DEMO');
      const paperRisk = riskRepo.get('LOCAL_PAPER');

      expect(demoRisk).not.toBeNull();
      expect(demoRisk?.broker_mode).toBe('BINANCE_DEMO');
      expect(demoRisk?.consecutive_losses).toBe(0);
      expect(demoRisk?.session_net_pnl).toBe(0);

      expect(paperRisk).not.toBeNull();
      expect(paperRisk?.broker_mode).toBe('LOCAL_PAPER');
      expect(paperRisk?.consecutive_losses).toBe(0);
      expect(paperRisk?.session_net_pnl).toBe(0);
    });

    it('seeds initial paper wallet balance ($10,000 USDT)', () => {
      const paperWallet = settingsRepo.get<{ balance: number; currency: string }>('paper_wallet_balance');
      expect(paperWallet).not.toBeNull();
      expect(paperWallet?.balance).toBe(10000.0);
      expect(paperWallet?.currency).toBe('USDT');
    });
  });

  describe('Trades & Fills with Foreign Key Cascading', () => {
    it('inserts, updates partial fill status, remaining_qty and closes trade', () => {
      const tradeId = 'trade-uuid-1';
      const initialTrade: TradeRecord = {
        id: tradeId,
        symbol: 'SOLUSDT',
        broker_mode: 'BINANCE_DEMO',
        side: 'BUY',
        status: 'OPEN',
        entry_price: 150.0,
        exit_price: null,
        quantity: 10.0,
        remaining_qty: 10.0,
        leverage: 5,
        margin_usd: 300.0,
        stop_loss: 145.0,
        tp1: 160.0,
        tp2: 170.0,
        be_price: null,
        is_breakeven: 0,
        client_order_id: `tos_${tradeId}_ent`,
        client_sl_id: `tos_${tradeId}_sl`,
        client_tp1_id: `tos_${tradeId}_tp1`,
        client_tp2_id: `tos_${tradeId}_tp2`,
        entry_order_id: '123456',
        sl_algo_id: 'algo-sl-1',
        tp1_algo_id: 'algo-tp1-1',
        tp2_algo_id: 'algo-tp2-1',
        realized_pnl: 0,
        fees_usd: 0.75,
        exit_reason: null,
        opened_at: Date.now(),
        closed_at: null
      };

      tradesRepo.insert(initialTrade);

      // Verify active position retrieval
      let active = tradesRepo.getActivePosition('BINANCE_DEMO', 'SOLUSDT');
      expect(active).not.toBeNull();
      expect(active?.id).toBe(tradeId);
      expect(active?.status).toBe('OPEN');

      // Partial fill at TP1: status -> PARTIALLY_CLOSED, remaining_qty -> 5.0
      tradesRepo.update(tradeId, {
        status: 'PARTIALLY_CLOSED',
        remaining_qty: 5.0,
        realized_pnl: 50.0
      });

      let updated = tradesRepo.getById(tradeId);
      expect(updated?.status).toBe('PARTIALLY_CLOSED');
      expect(updated?.remaining_qty).toBe(5.0);
      expect(updated?.realized_pnl).toBe(50.0);

      // Final close at TP2
      tradesRepo.update(tradeId, {
        status: 'CLOSED',
        remaining_qty: 0,
        exit_price: 170.0,
        realized_pnl: 150.0,
        exit_reason: 'TP2_HIT',
        closed_at: Date.now()
      });

      const closed = tradesRepo.getById(tradeId);
      expect(closed?.status).toBe('CLOSED');
      expect(closed?.remaining_qty).toBe(0);
      expect(closed?.exit_reason).toBe('TP2_HIT');

      // Should no longer be active
      active = tradesRepo.getActivePosition('BINANCE_DEMO', 'SOLUSDT');
      expect(active).toBeNull();

      // Should appear in closed list
      const closedList = tradesRepo.listClosed('BINANCE_DEMO');
      expect(closedList.length).toBe(1);
      expect(closedList[0]?.id).toBe(tradeId);
      expect(tradesRepo.countClosed('BINANCE_DEMO')).toBe(1);
    });

    it('cascades deletion of trade to all linked fills', () => {
      const tradeId = 'trade-uuid-2';
      const trade: TradeRecord = {
        id: tradeId,
        symbol: 'BTCUSDT',
        broker_mode: 'BINANCE_DEMO',
        side: 'SELL',
        status: 'OPEN',
        entry_price: 90000.0,
        exit_price: null,
        quantity: 0.1,
        remaining_qty: 0.1,
        leverage: 10,
        margin_usd: 900.0,
        stop_loss: 92000.0,
        tp1: 88000.0,
        tp2: 85000.0,
        be_price: null,
        is_breakeven: 0,
        client_order_id: `tos_${tradeId}_ent`,
        client_sl_id: null,
        client_tp1_id: null,
        client_tp2_id: null,
        entry_order_id: 'ord-101',
        sl_algo_id: null,
        tp1_algo_id: null,
        tp2_algo_id: null,
        realized_pnl: 0,
        fees_usd: 1.2,
        exit_reason: null,
        opened_at: Date.now(),
        closed_at: null
      };

      tradesRepo.insert(trade);

      const fill1: FillRecord = {
        binance_trade_id: 'fill-001',
        trade_id: tradeId,
        order_id: 'ord-101',
        symbol: 'BTCUSDT',
        side: 'SELL',
        price: 90000.0,
        qty: 0.05,
        realized_pnl: 0,
        commission: 0.6,
        commission_asset: 'USDT',
        filled_at: Date.now()
      };

      const fill2: FillRecord = {
        binance_trade_id: 'fill-002',
        trade_id: tradeId,
        order_id: 'ord-101',
        symbol: 'BTCUSDT',
        side: 'SELL',
        price: 90000.0,
        qty: 0.05,
        realized_pnl: 0,
        commission: 0.6,
        commission_asset: 'USDT',
        filled_at: Date.now() + 100
      };

      fillsRepo.insert(fill1);
      fillsRepo.insert(fill2);

      expect(fillsRepo.getByTradeId(tradeId).length).toBe(2);
      expect(fillsRepo.exists('fill-001')).toBe(true);

      // Deleting the trade must cascade-delete both fills
      db.prepare('DELETE FROM trades WHERE id = ?').run(tradeId);

      expect(tradesRepo.getById(tradeId)).toBeNull();
      expect(fillsRepo.getByTradeId(tradeId).length).toBe(0);
      expect(fillsRepo.exists('fill-001')).toBe(false);
    });

    it('rejects duplicate binance_trade_id in fills', () => {
      const tradeId = 'trade-uuid-3';
      tradesRepo.insert({
        id: tradeId,
        symbol: 'ETHUSDT',
        broker_mode: 'LOCAL_PAPER',
        side: 'BUY',
        status: 'OPEN',
        entry_price: 3000.0,
        exit_price: null,
        quantity: 1.0,
        remaining_qty: 1.0,
        leverage: 5,
        margin_usd: 600.0,
        stop_loss: null,
        tp1: null,
        tp2: null,
        be_price: null,
        is_breakeven: 0,
        client_order_id: null,
        client_sl_id: null,
        client_tp1_id: null,
        client_tp2_id: null,
        entry_order_id: null,
        sl_algo_id: null,
        tp1_algo_id: null,
        tp2_algo_id: null,
        realized_pnl: 0,
        fees_usd: 0,
        exit_reason: null,
        opened_at: Date.now(),
        closed_at: null
      });

      const fill: FillRecord = {
        binance_trade_id: 'dup-fill-1',
        trade_id: tradeId,
        order_id: 'ord-201',
        symbol: 'ETHUSDT',
        side: 'BUY',
        price: 3000.0,
        qty: 1.0,
        realized_pnl: 0,
        commission: 0.3,
        commission_asset: 'USDT',
        filled_at: Date.now()
      };

      fillsRepo.insert(fill);

      expect(() => {
        fillsRepo.insert(fill);
      }).toThrow();
    });
  });

  describe('Transactions & Rollback', () => {
    it('rolls back all atomic mutations inside runTransaction on throw', () => {
      const tradeId = 'rollback-trade-1';

      expect(() => {
        runTransaction(db, () => {
          tradesRepo.insert({
            id: tradeId,
            symbol: 'SOLUSDT',
            broker_mode: 'BINANCE_DEMO',
            side: 'BUY',
            status: 'OPEN',
            entry_price: 150.0,
            exit_price: null,
            quantity: 1.0,
            remaining_qty: 1.0,
            leverage: 5,
            margin_usd: 30.0,
            stop_loss: null,
            tp1: null,
            tp2: null,
            be_price: null,
            is_breakeven: 0,
            client_order_id: null,
            client_sl_id: null,
            client_tp1_id: null,
            client_tp2_id: null,
            entry_order_id: null,
            sl_algo_id: null,
            tp1_algo_id: null,
            tp2_algo_id: null,
            realized_pnl: 0,
            fees_usd: 0,
            exit_reason: null,
            opened_at: Date.now(),
            closed_at: null
          });

          // Simulate unexpected error during execution
          throw new Error('Simulated bracket placement failure');
        });
      }).toThrow('Simulated bracket placement failure');

      // The trade record should NOT exist after rollback
      expect(tradesRepo.getById(tradeId)).toBeNull();
    });

    it('commits state when runTransaction completes successfully', () => {
      const tradeId = 'commit-trade-1';

      const result = runTransaction(db, () => {
        tradesRepo.insert({
          id: tradeId,
          symbol: 'SOLUSDT',
          broker_mode: 'BINANCE_DEMO',
          side: 'BUY',
          status: 'OPEN',
          entry_price: 150.0,
          exit_price: null,
          quantity: 1.0,
          remaining_qty: 1.0,
          leverage: 5,
          margin_usd: 30.0,
          stop_loss: null,
          tp1: null,
          tp2: null,
          be_price: null,
          is_breakeven: 0,
          client_order_id: null,
          client_sl_id: null,
          client_tp1_id: null,
          client_tp2_id: null,
          entry_order_id: null,
          sl_algo_id: null,
          tp1_algo_id: null,
          tp2_algo_id: null,
          realized_pnl: 0,
          fees_usd: 0,
          exit_reason: null,
          opened_at: Date.now(),
          closed_at: null
        });
        return 'SUCCESS';
      });

      expect(result).toBe('SUCCESS');
      expect(tradesRepo.getById(tradeId)).not.toBeNull();
    });
  });

  describe('Risk State Partitioning by BrokerMode', () => {
    it('isolates BINANCE_DEMO and LOCAL_PAPER risk states completely', () => {
      const now = Date.now();
      const demoUpdate: RiskStateRecord = {
        broker_mode: 'BINANCE_DEMO',
        consecutive_losses: 2,
        cooldown_until: now + 900000, // 15 mins cooldown
        cooldown_reason: '2_CONSECUTIVE_LOSSES',
        session_net_pnl: -45.5,
        session_started_at: now - 3600000,
        updated_at: now
      };

      riskRepo.update(demoUpdate);

      // Verify BINANCE_DEMO is locked
      const demoState = riskRepo.get('BINANCE_DEMO');
      expect(demoState?.consecutive_losses).toBe(2);
      expect(demoState?.cooldown_reason).toBe('2_CONSECUTIVE_LOSSES');
      expect(demoState?.session_net_pnl).toBe(-45.5);

      // Verify LOCAL_PAPER was unaffected
      const paperState = riskRepo.get('LOCAL_PAPER');
      expect(paperState?.consecutive_losses).toBe(0);
      expect(paperState?.cooldown_until).toBe(0);
      expect(paperState?.cooldown_reason).toBeNull();
      expect(paperState?.session_net_pnl).toBe(0.0);

      // Reset demo session
      riskRepo.resetSession('BINANCE_DEMO');
      const resetDemo = riskRepo.get('BINANCE_DEMO');
      expect(resetDemo?.consecutive_losses).toBe(0);
      expect(resetDemo?.cooldown_until).toBe(0);
      expect(resetDemo?.cooldown_reason).toBeNull();
      expect(resetDemo?.session_net_pnl).toBe(0.0);
    });
  });

  describe('Settings & Audit Log', () => {
    it('stores and retrieves settings objects seamlessly', () => {
      settingsRepo.set('paper_wallet_balance', { balance: 12500.75, currency: 'USDT' });
      const retrieved = settingsRepo.get<{ balance: number; currency: string }>('paper_wallet_balance');
      expect(retrieved?.balance).toBe(12500.75);
      expect(retrieved?.currency).toBe('USDT');

      // Non-existent key returns null
      expect(settingsRepo.get('non_existent')).toBeNull();
    });

    it('inserts and retrieves recent audit log entries', () => {
      const now = Date.now();
      auditRepo.insert({
        id: 'audit-1',
        event_type: 'COOLDOWN_BYPASS',
        actor: 'USER',
        reason: 'Market condition changed, user override requested',
        payload_json: JSON.stringify({ previousCooldown: now + 600000 }),
        created_at: now
      });

      const list = auditRepo.listRecent(10);
      expect(list.length).toBe(1);
      expect(list[0]?.event_type).toBe('COOLDOWN_BYPASS');
      expect(list[0]?.reason).toContain('user override');
    });
  });

  describe('4-Yol Regime Schema, Legacy Isolation & RegimeRepo', () => {
    it('creates regime_champions, regime_shadow_snapshots, and regime_promotions tables', () => {
      ensureRegimeSchema(db);
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
          (r) => r.name
        )
      );

      expect(tables.has('regime_champions')).toBe(true);
      expect(tables.has('regime_shadow_snapshots')).toBe(true);
      expect(tables.has('regime_promotions')).toBe(true);
    });

    it('migrates pre-4-Yol shadow_trades rows to regime_id = LEGACY', () => {
      const legacyDb = new DatabaseSync(':memory:');
      legacyDb.exec(`
        CREATE TABLE shadow_variants (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          config_json TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          started_at INTEGER NOT NULL,
          reset_at INTEGER NOT NULL,
          consecutive_losses INTEGER NOT NULL DEFAULT 0,
          cooldown_until INTEGER NOT NULL DEFAULT 0,
          last_close_at INTEGER NOT NULL DEFAULT 0,
          last_sl_close_by_sym_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE shadow_trades (
          id TEXT PRIMARY KEY,
          variant_id TEXT NOT NULL REFERENCES shadow_variants(id) ON DELETE CASCADE,
          symbol TEXT NOT NULL,
          side TEXT NOT NULL,
          status TEXT NOT NULL,
          entry_price REAL NOT NULL,
          exit_price REAL,
          initial_stop_loss REAL NOT NULL,
          stop_loss REAL NOT NULL,
          tp1 REAL NOT NULL,
          tp2 REAL NOT NULL,
          qty REAL NOT NULL,
          remaining_qty REAL NOT NULL,
          atr REAL NOT NULL,
          tp1_hit INTEGER NOT NULL DEFAULT 0,
          is_breakeven INTEGER NOT NULL DEFAULT 0,
          trailing_stop_active INTEGER NOT NULL DEFAULT 0,
          peak_price REAL NOT NULL,
          peak_mfe REAL NOT NULL DEFAULT 0,
          worst_price REAL NOT NULL,
          partial_realized_pnl_usd REAL NOT NULL DEFAULT 0,
          realized_pnl_usd REAL NOT NULL DEFAULT 0,
          fees_usd REAL NOT NULL DEFAULT 0,
          exit_reason TEXT,
          score REAL NOT NULL DEFAULT 0,
          opened_at INTEGER NOT NULL,
          closed_at INTEGER
        );
      `);
      legacyDb
        .prepare(
          `INSERT INTO shadow_variants (id, name, config_json, enabled, started_at, reset_at)
           VALUES ('v27_control', 'v2.7 Control', '{}', 1, 1000, 1000)`
        )
        .run();
      legacyDb
        .prepare(
          `INSERT INTO shadow_trades (
            id, variant_id, symbol, side, status, entry_price, exit_price,
            initial_stop_loss, stop_loss, tp1, tp2, qty, remaining_qty, atr,
            peak_price, worst_price, opened_at, closed_at
          ) VALUES ('legacy-t1', 'v27_control', 'SOLUSDT', 'BUY', 'CLOSED', 150, 155, 145, 145, 155, 160, 1, 0, 2, 155, 149, 1000, 2000)`
        )
        .run();

      ensureShadowArenaSchema(legacyDb);

      const row = legacyDb
        .prepare('SELECT regime_id FROM shadow_trades WHERE id = ?')
        .get('legacy-t1') as { regime_id: string } | undefined;
      expect(row?.regime_id).toBe('LEGACY');

      const shadowRepo = new ShadowTradesRepo(legacyDb);
      expect(shadowRepo.listRecentTrades('v27_control', 50, 'YOL_3_CHOP')).toHaveLength(0);
      expect(shadowRepo.listRecentTrades('v27_control', 50, 'LEGACY')).toHaveLength(1);
      legacyDb.close();
    });

    it('round-trips champions, snapshots, and promotions via RegimeRepo', () => {
      const regimeRepo = new RegimeRepo(db);
      const now = Date.now();

      expect(regimeRepo.getChampion('YOL_1_BULL')).toBeNull();

      regimeRepo.upsertChampion({
        regime_id: 'YOL_1_BULL',
        champion_variant_id: 'v27_control',
        champion_name: 'v2.7 Control',
        config_json: JSON.stringify({ leverage: 5 }),
        initialized: 1,
        updated_at: now,
      });

      const champ = regimeRepo.getChampion('YOL_1_BULL');
      expect(champ).not.toBeNull();
      expect(champ?.champion_variant_id).toBe('v27_control');
      expect(champ?.initialized).toBe(1);
      expect(regimeRepo.listChampions()).toHaveLength(1);

      regimeRepo.upsertSnapshots('YOL_1_BULL', [
        {
          variant_id: 'v27_control',
          config_json: JSON.stringify({ id: 'v27_control' }),
          enabled: 1,
          started_at: now - 5000,
          reset_at: now - 5000,
          consecutive_losses: 1,
          cooldown_until: 0,
          last_close_at: now - 1000,
          last_sl_close_by_sym_json: '{"SOLUSDT":123}',
        },
        {
          variant_id: 'v27_aggressive',
          config_json: JSON.stringify({ id: 'v27_aggressive' }),
          enabled: 1,
          started_at: now - 5000,
          reset_at: now - 5000,
          consecutive_losses: 0,
          cooldown_until: 0,
          last_close_at: 0,
          last_sl_close_by_sym_json: '{}',
        },
      ]);

      const snapshots = regimeRepo.listSnapshots('YOL_1_BULL');
      expect(snapshots).toHaveLength(2);
      expect(snapshots.find((s) => s.variant_id === 'v27_control')?.consecutive_losses).toBe(1);
      expect(regimeRepo.listSnapshots('YOL_2_BEAR')).toHaveLength(0);

      regimeRepo.insertPromotion({
        regime_id: 'YOL_1_BULL',
        from_variant_id: 'v27_control',
        to_variant_id: 'v27_aggressive',
        candidate_pf: 1.85,
        baseline_pf: 1.2,
        candidate_mdd: 80,
        trades_count: 22,
        promoted_at: now,
      });

      const promos = regimeRepo.listPromotions('YOL_1_BULL');
      expect(promos).toHaveLength(1);
      expect(promos[0]?.to_variant_id).toBe('v27_aggressive');
      expect(promos[0]?.trades_count).toBe(22);
      expect(regimeRepo.listPromotions('YOL_2_BEAR')).toHaveLength(0);
    });

    it('scopes ShadowTradesRepo queries and inserts by regimeId', () => {
      const shadowRepo = new ShadowTradesRepo(db);
      const now = Date.now();
      shadowRepo.upsertVariant({
        id: 'v27_control',
        name: 'v2.7 Control',
        config_json: '{}',
        enabled: 1,
        started_at: now,
        reset_at: now,
      });

      const makeTrade = (id: string, status: ShadowTradeRecord['status'], closedAt: number | null): ShadowTradeRecord => ({
        id,
        variant_id: 'v27_control',
        symbol: 'SOLUSDT',
        side: 'BUY',
        status,
        entry_price: 150,
        exit_price: status === 'CLOSED' ? 155 : null,
        initial_stop_loss: 145,
        stop_loss: 145,
        tp1: 155,
        tp2: 160,
        qty: 1,
        remaining_qty: status === 'CLOSED' ? 0 : 1,
        atr: 2,
        tp1_hit: 0,
        is_breakeven: 0,
        trailing_stop_active: 0,
        peak_price: 155,
        peak_mfe: 5,
        worst_price: 149,
        partial_realized_pnl_usd: 0,
        realized_pnl_usd: status === 'CLOSED' ? 5 : 0,
        fees_usd: 0.1,
        exit_reason: status === 'CLOSED' ? 'TP1' : null,
        score: 75,
        opened_at: now,
        closed_at: closedAt,
      });

      shadowRepo.insertTrade(makeTrade('bull-open', 'OPEN', null), 'YOL_1_BULL');
      shadowRepo.insertTrade(makeTrade('bull-closed', 'CLOSED', now + 1000), 'YOL_1_BULL');
      shadowRepo.insertTrade(makeTrade('bear-open', 'OPEN', null), 'YOL_2_BEAR');
      shadowRepo.insertTrade(makeTrade('legacy-default', 'CLOSED', now + 500));

      expect(shadowRepo.listOpenTrades('YOL_1_BULL').map((t) => t.id)).toEqual(['bull-open']);
      expect(shadowRepo.listOpenTrades('YOL_2_BEAR').map((t) => t.id)).toEqual(['bear-open']);
      expect(shadowRepo.listOpenTrades()).toHaveLength(2);

      expect(shadowRepo.listRecentTrades('v27_control', 50, 'YOL_1_BULL').map((t) => t.id)).toEqual([
        'bull-closed',
        'bull-open',
      ]);
      expect(shadowRepo.listRecentTrades(undefined, 50, 'YOL_2_BEAR').map((t) => t.id)).toEqual(['bear-open']);
      expect(shadowRepo.listRecentTrades(undefined, 50, 'LEGACY').map((t) => t.id)).toEqual(['legacy-default']);
    });
  });
});
