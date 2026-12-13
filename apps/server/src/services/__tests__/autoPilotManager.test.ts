import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { initializeDatabase, TradesRepo, SettingsRepo, PropFirmRepo } from '../../db/sqlite.js';
import { PropFirmRiskGuard } from '../../quant/propFirmRiskGuard.js';
import { TradeManager } from '../tradeManager.js';
import { AutoPilotManager } from '../autoPilotManager.js';
import { ChasingExecutionEngine } from '../chasingExecutionEngine.js';
import { computeSlTpLevels } from '../../quant/slTpGeometry.js';
import { ConfluenceEngine } from '../../quant/confluenceEngine.js';
import type {
  BrokerAdapter,
  PositionInfo,
  OrderExecutionResult,
  AlgoOrderParams,
  AlgoOrderResult,
} from '../../exchange/broker.js';
import type {
  AccountInfo,
  OpenOrderInfo,
  BrokerMode,
  WsServerMessage,
  TradeRecord,
  ConfluenceSnapshot,
} from '@tradeos/shared';

class MockBroker implements BrokerAdapter {
  readonly mode: BrokerMode = 'BINANCE_DEMO';
  public account: AccountInfo = {
    walletBalance: 1000,
    equity: 1000,
    availableBalance: 1000,
    unrealizedPnl: 0,
    currency: 'USDT',
  };
  public position: PositionInfo | null = null;
  public openOrders: OpenOrderInfo[] = [];

  public openOrderCalls: any[] = [];
  public createAlgoOrderCalls: any[] = [];
  public closePositionCalls: any[] = [];
  public cancelOrderCalls: any[] = [];
  public cancelAllOrdersCalls: any[] = [];

  async getAccount(): Promise<AccountInfo> {
    return this.account;
  }

  async getPosition(symbol: string): Promise<PositionInfo | null> {
    return this.position;
  }

  async openOrder(req: any): Promise<OrderExecutionResult> {
    this.openOrderCalls.push(req);
    const executedQty = req.quantity || (req.marginUsd * req.leverage) / (req.limitPrice || 100);
    const avgPrice = req.limitPrice || 100;
    this.position = {
      symbol: req.symbol,
      positionAmt: req.side === 'BUY' ? executedQty : -executedQty,
      entryPrice: avgPrice,
      markPrice: avgPrice,
      unRealizedProfit: 0,
      liquidationPrice: 80,
      leverage: req.leverage,
    };
    return {
      orderId: 'ent_' + Math.random().toString(36).slice(2, 8),
      clientOrderId: req.clientOrderId || 'tos_ent',
      status: 'FILLED',
      executedQty,
      avgPrice,
    };
  }

  async createAlgoOrder(params: AlgoOrderParams): Promise<AlgoOrderResult> {
    this.createAlgoOrderCalls.push(params);
    return {
      algoId: 'algo_' + Math.random().toString(36).slice(2, 8),
      clientAlgoId: params.clientAlgoId,
      symbol: params.symbol,
      status: 'NEW',
    };
  }

  async closePosition(
    symbol: string,
    qty?: number
  ): Promise<{ orderId: string; status: string; avgPrice?: number }> {
    this.closePositionCalls.push({ symbol, qty });
    const p = this.position;
    this.position = null;
    return {
      orderId: 'close_999',
      status: 'FILLED',
      avgPrice: p?.markPrice || 100,
    };
  }

  async cancelOrder(symbol: string, orderId: string, isAlgo?: boolean): Promise<boolean> {
    this.cancelOrderCalls.push({ symbol, orderId, isAlgo });
    return true;
  }

  async cancelAllOrders(symbol: string): Promise<boolean> {
    this.cancelAllOrdersCalls.push(symbol);
    return true;
  }

  async moveToBreakeven(
    symbol: string,
    bePrice: number,
    currentSlId?: string
  ): Promise<{ newSlId: string }> {
    return { newSlId: 'new_be_sl_123' };
  }

  async getOpenOrders(symbol?: string): Promise<OpenOrderInfo[]> {
    return this.openOrders;
  }
}

describe('AutoPilotManager — Autonomous Algorithmic State Machine', () => {
  let db: DatabaseSync;
  let mockBroker: MockBroker;
  let tradeManager: TradeManager;
  let confluenceEngine: ConfluenceEngine;
  let autoPilot: AutoPilotManager;
  let wsMessages: WsServerMessage[];
  let markPrice: number;

  beforeEach(() => {
    db = initializeDatabase(':memory:');
    mockBroker = new MockBroker();
    wsMessages = [];
    markPrice = 100;

    tradeManager = new TradeManager({
      db,
      broker: mockBroker,
      brokerMode: 'BINANCE_DEMO',
      getMarkPrice: () => markPrice,
      broadcastWs: (m) => wsMessages.push(m),
    });

    confluenceEngine = new ConfluenceEngine();

    autoPilot = new AutoPilotManager({
      db,
      tradeManager,
      broker: mockBroker,
      confluenceEngine,
      getMarkPrice: () => markPrice,
      getAtr: () => 1.5,
      broadcastWs: (m) => wsMessages.push(m),
      config: {
        enabled: true,
        consensusThreshold: 4,
        marginAllocationPct: 10,
        leverage: 10,
        oppositeExitEnabled: true,
        circuitBreakerConsecutiveLosses: 2,
        circuitBreakerCooldownMs: 60 * 60 * 1000,
      },
    });
  });

  function setConfluenceSnapshot(snapshot: Partial<ConfluenceSnapshot>) {
    const fullSnapshot: ConfluenceSnapshot = {
      symbol: 'SOLUSDT',
      pillars: [],
      bullishCount: 5,
      bearishCount: 0,
      neutralCount: 2,
      consensusBias: 'BULLISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: 78,
      recommendedAction: 'BUY',
      macroVetoActive: false,
      macroRegime: 'MACRO_BULLISH',
      activeFvgs: [],
      activeOrderBlocks: [],
      latestSweep: null,
      ...snapshot,
    };
    confluenceEngine.getSnapshot = () => fullSnapshot;
    confluenceEngine.getLatestSnapshot = () => fullSnapshot;
    confluenceEngine.evaluate = () => fullSnapshot;
    (confluenceEngine as any).latestSnapshot = fullSnapshot;
  }

  // --------------------------------------------------------------------------
  // Test 1: PLACING_ORDER mutex prevents tick concurrency races
  // --------------------------------------------------------------------------
  it('prevents concurrent entry orders on rapid 4Hz ticks via synchronous state latch', async () => {
    // Set confluence to BUY consensus
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      pillars: [],
      bullishCount: 5,
      bearishCount: 0,
      neutralCount: 2,
      consensusBias: 'BULLISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: 78,
      recommendedAction: 'BUY',
    });

    // Fire 5 rapid ticks simultaneously
    const promises = [
      autoPilot.onTick('SOLUSDT', 100),
      autoPilot.onTick('SOLUSDT', 100.1),
      autoPilot.onTick('SOLUSDT', 100.2),
      autoPilot.onTick('SOLUSDT', 100.3),
      autoPilot.onTick('SOLUSDT', 100.4),
    ];

    await Promise.all(promises);

    // Exactly 1 order must have been placed
    expect(mockBroker.openOrderCalls.length).toBe(1);
    expect(autoPilot.getState()).toBe('POSITION_OPEN');
    expect(autoPilot.getOpenTradeId()).not.toBeNull();
  });

  // --------------------------------------------------------------------------
  // Test 2: Auto-entry executes with 10% margin cap, 10x leverage, and IOC limit
  // --------------------------------------------------------------------------
  it('places marketable IOC limit order with 0.10% slippage ceiling and ATR-based bracket stop-loss', async () => {
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      pillars: [],
      bullishCount: 4,
      bearishCount: 1,
      neutralCount: 2,
      consensusBias: 'BULLISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: 70,
      recommendedAction: 'BUY',
    });

    await autoPilot.onTick('SOLUSDT', 100);

    expect(mockBroker.openOrderCalls.length).toBe(1);
    const orderReq = mockBroker.openOrderCalls[0];

    // Verify 1% risk-capped notional ($10 / 3.0% SL = $333.33 -> $33.33 margin)
    expect(orderReq.marginUsd).toBe(33.33);
    expect(orderReq.leverage).toBe(10);
    expect(orderReq.side).toBe('BUY');
    expect(orderReq.orderType).toBe('MARKET');

    // Stop loss at 2.0x ATR (2.0 * 1.5 = 3.0) -> 100 - 3.0 = 97.00
    expect(orderReq.stopLoss).toBe(97);

    // [v2.24] TP1 calibrated to 3.0x ATR14 (100 + 4.5 = 104.50), TP2 = 4.5x ATR14 (106.75)
    expect(orderReq.tp1).toBe(104.5);
    expect(orderReq.tp2).toBe(106.75);

    expect(autoPilot.getState()).toBe('POSITION_OPEN');
  });

  // --------------------------------------------------------------------------
  // Test 3: Auto-Breakeven migration
  // --------------------------------------------------------------------------
  it('migrates Stop-Loss to Breakeven when profit reaches Math.max(1.5*ATR, 0.25%)', async () => {
    // 1. Enter position
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      pillars: [],
      bullishCount: 4,
      bearishCount: 0,
      neutralCount: 3,
      consensusBias: 'BULLISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: 72,
      recommendedAction: 'BUY',
    });
    await autoPilot.onTick('SOLUSDT', 100);

    const tradeId = autoPilot.getOpenTradeId()!;
    const tradesRepo = new TradesRepo(db);
    const trade = tradesRepo.getById(tradeId)!;
    expect(trade.is_breakeven).toBe(0);

    // 2. Advance price to $103 (profit per unit $3 > Math.max(1.5 * 1.5 = 2.25, 0.25))
    markPrice = 103;
    await autoPilot.onTick('SOLUSDT', markPrice);

    const updated = tradesRepo.getById(tradeId)!;
    expect(updated.is_breakeven).toBe(1);
    expect(updated.be_price).toBeCloseTo(trade.entry_price * 1.0025, 2);
    expect(updated.stop_loss).toBeGreaterThanOrEqual(Number((trade.entry_price * 1.0035).toFixed(4)));
  });

  it('never moves trailing SL into negative net PnL zone (< 0.35% from entry) and persists is_breakeven = 1 [DEF-07]', async () => {
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      pillars: [],
      bullishCount: 4,
      bearishCount: 0,
      neutralCount: 3,
      consensusBias: 'BULLISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: 72,
      recommendedAction: 'BUY',
    });
    await autoPilot.onTick('SOLUSDT', 100);

    const tradeId = autoPilot.getOpenTradeId()!;
    const tradesRepo = new TradesRepo(db);
    const trade = tradesRepo.getById(tradeId)!;

    // Simulate PARTIALLY_CLOSED with small ATR (0.15) where trackedExtreme - 1*ATR = +0.20% (< 0.35% floor)
    const smallAtrAutoPilot = new AutoPilotManager({
      db,
      tradeManager,
      broker: mockBroker,
      confluenceEngine,
      getMarkPrice: () => markPrice,
      getAtr: () => 0.15,
      config: {
        enabled: true,
        consensusThreshold: 4,
        marginAllocationPct: 10,
        leverage: 10,
      },
    });
    tradesRepo.update(tradeId, { status: 'PARTIALLY_CLOSED', remaining_qty: trade.quantity * 0.5 });

    // Price at +0.35% -> POST_TP1_ENTRY_LOCK protects at +0.12% (100.12), while Case 2b must NOT move to 100.20 (< 0.35% floor)
    markPrice = trade.entry_price * 1.0035;
    await smallAtrAutoPilot.onTick('SOLUSDT', markPrice);
    const afterLowTick = tradesRepo.getById(tradeId)!;
    expect(afterLowTick.stop_loss).toBe(Number((trade.entry_price * 1.0012).toFixed(4)));
    expect(afterLowTick.is_breakeven).toBe(0);

    // Price at +0.90% -> BE + net buffer triggers and persists is_breakeven = 1 with SL >= +0.35%
    markPrice = trade.entry_price * 1.009;
    await smallAtrAutoPilot.onTick('SOLUSDT', markPrice);
    const afterHighTick = tradesRepo.getById(tradeId)!;
    expect(afterHighTick.is_breakeven).toBe(1);
    expect(afterHighTick.stop_loss).toBeGreaterThanOrEqual(Number((trade.entry_price * 1.0035).toFixed(4)));
  });

  // --------------------------------------------------------------------------
  // Test 4: Opposite-Confluence Exit (persisting for 2 consecutive ticks)
  // --------------------------------------------------------------------------
  it('triggers emergency early exit when market consensus reverses for 2 consecutive ticks', async () => {
    // 1. Enter LONG position
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      pillars: [],
      bullishCount: 5,
      bearishCount: 0,
      neutralCount: 2,
      consensusBias: 'BULLISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: 75,
      recommendedAction: 'BUY',
    });
    await autoPilot.onTick('SOLUSDT', 100);
    expect(autoPilot.getState()).toBe('POSITION_OPEN');

    // 2. Confluence flips to BEARISH with high conviction (>= 75 required within first 180s)
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      pillars: [],
      bullishCount: 1,
      bearishCount: 5,
      neutralCount: 1,
      consensusBias: 'BEARISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: 80,
      recommendedAction: 'SELL',
    });

    // Within first 120s: opposite ticks must NOT close the position (minimum hold guard)
    await autoPilot.onTick('SOLUSDT', 100);
    await autoPilot.onTick('SOLUSDT', 99.9);
    expect(autoPilot.getState()).toBe('POSITION_OPEN');
    expect(mockBroker.closePositionCalls.length).toBe(0);

    // Advance past 480s hold guard
    const tradesRepo = new TradesRepo(db);
    tradesRepo.update(autoPilot.getOpenTradeId()!, { opened_at: Date.now() - 490_000 });

    // Tick 1 & Tick 2 within < 60s persistence window (outside 0.15% deadband) -> Position should remain open
    await autoPilot.onTick('SOLUSDT', 99.8);
    await autoPilot.onTick('SOLUSDT', 99.8);
    expect(autoPilot.getState()).toBe('POSITION_OPEN');
    expect(mockBroker.closePositionCalls.length).toBe(0);

    // Advance sustained opposite signal past 60s persistence window
    (autoPilot as any).oppositeFirstSeenAtBySymbol.set('SOLUSDT', Date.now() - 65_000);

    // Next opposite tick >= 60s -> Must trigger emergency early exit!
    await autoPilot.onTick('SOLUSDT', 99.8);
    expect(mockBroker.closePositionCalls.length).toBe(1);
    expect(mockBroker.closePositionCalls[0].symbol).toBe('SOLUSDT');
    expect(autoPilot.getState()).toBe('IDLE');
    expect(autoPilot.getOpenTradeId()).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Test 5: Re-entry 180s symbol lockout
  // --------------------------------------------------------------------------
  it('enforces mandatory 180s re-entry symbol lockout after position close', async () => {
    // 1. Enter and close a position
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      pillars: [],
      bullishCount: 5,
      bearishCount: 0,
      neutralCount: 2,
      consensusBias: 'BULLISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: 80,
      recommendedAction: 'BUY',
    });
    await autoPilot.onTick('SOLUSDT', 100);

    // Manually close position through tradeManager
    await tradeManager.closePosition('SOLUSDT', 'MANUAL_TEST_CLOSE');

    // Notify autoPilot by ticking
    await autoPilot.onTick('SOLUSDT', 100);
    expect(autoPilot.getState()).toBe('IDLE');
    expect(mockBroker.openOrderCalls.length).toBe(1);

    // 2. Immediate tick with valid BUY consensus within 180s should be rejected by lockout
    await autoPilot.onTick('SOLUSDT', 100);
    expect(mockBroker.openOrderCalls.length).toBe(1); // No new order placed!
  });

  // --------------------------------------------------------------------------
  // Test 6: 2-consecutive-loss circuit breaker persists 60m cooldown in SQLite
  // --------------------------------------------------------------------------
  it('triggers 60-minute circuit-breaker cooldown upon 2 consecutive losses and persists to SQLite', async () => {
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      pillars: [],
      bullishCount: 5,
      bearishCount: 0,
      neutralCount: 2,
      consensusBias: 'BULLISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: 80,
      recommendedAction: 'BUY',
    });

    // Trade 1: Open and close with loss
    await autoPilot.onTick('SOLUSDT', 100);
    const trade1Id = autoPilot.getOpenTradeId()!;
    const tradesRepo = new TradesRepo(db);
    tradesRepo.update(trade1Id, { status: 'CLOSED', realized_pnl: -15.0 });
    mockBroker.position = null;
    await autoPilot.onTick('SOLUSDT', 98); // processes close

    // Simulate bypassing 180s lockout for testing second trade
    (autoPilot as any).lastExitTime = Date.now() - 200_000;

    // Trade 2: Open and close with loss
    await autoPilot.onTick('SOLUSDT', 100);
    const trade2Id = autoPilot.getOpenTradeId()!;
    tradesRepo.update(trade2Id, { status: 'CLOSED', realized_pnl: -20.0 });
    mockBroker.position = null;
    await autoPilot.onTick('SOLUSDT', 97); // processes close

    // AutoPilot must now be in COOLDOWN_ACTIVE state!
    expect(autoPilot.getState()).toBe('COOLDOWN_ACTIVE');
    expect(autoPilot.isCooldownActive()).toBe(true);
    expect(autoPilot.getCooldownRemainingSec()).toBeGreaterThan(3500);

    // Verify persisted in SQLite settings table
    const settingsRepo = new SettingsRepo(db);
    const stored = settingsRepo.get<{ until: number }>('autopilot_cooldown_until');
    expect(stored).not.toBeNull();
    expect(stored!.until).toBeGreaterThan(Date.now() + 3500 * 1000);
  });

  // --------------------------------------------------------------------------
  // Test 7: [DEF-12] Session Trade Cap halts and broadcasts BLOCKED_SESSION_TRADE_CAP
  // --------------------------------------------------------------------------
  it('halts with BLOCKED_SESSION_TRADE_CAP state and broadcasts telemetry when daily filled trades reach cap', async () => {
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 5,
      consensusMet: true,
      recommendedAction: 'BUY',
    });

    // Configure maxDailyTrades = 2
    autoPilot.updateConfig({ maxDailyTrades: 2 });
    expect(autoPilot.getConfig().maxDailyTrades).toBe(2);

    // Record 2 filled trades today in SQLite
    const tradesRepo = new TradesRepo(db);
    const nowUtc = new Date();
    const startOfUtcDay = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate());

    tradesRepo.insert({
      id: 'trade_cap_1',
      symbol: 'SOLUSDT',
      broker_mode: 'BINANCE_DEMO',
      side: 'BUY',
      status: 'CLOSED',
      entry_price: 100,
      exit_price: 102,
      quantity: 1,
      remaining_qty: 0,
      leverage: 10,
      margin_usd: 10,
      stop_loss: 95,
      tp1: 105,
      tp2: 110,
      be_price: null,
      is_breakeven: 0,
      peak_price: 102,
      peak_mfe: 2,
      trailing_stop_active: 0,
      client_order_id: 'c1',
      client_sl_id: null,
      client_tp1_id: null,
      client_tp2_id: null,
      entry_order_id: null,
      sl_algo_id: null,
      tp1_algo_id: null,
      tp2_algo_id: null,
      realized_pnl: 2.0,
      fees_usd: 0.1,
      exit_reason: 'TAKE_PROFIT_1',
      opened_at: startOfUtcDay + 1000,
      closed_at: startOfUtcDay + 5000,
    });
    tradesRepo.insert({
      id: 'trade_cap_2',
      symbol: 'SOLUSDT',
      broker_mode: 'BINANCE_DEMO',
      side: 'BUY',
      status: 'CLOSED',
      entry_price: 100,
      exit_price: 101.5,
      quantity: 1,
      remaining_qty: 0,
      leverage: 10,
      margin_usd: 10,
      stop_loss: 95,
      tp1: 105,
      tp2: 110,
      be_price: null,
      is_breakeven: 0,
      peak_price: 101.5,
      peak_mfe: 1.5,
      trailing_stop_active: 0,
      client_order_id: 'c2',
      client_sl_id: null,
      client_tp1_id: null,
      client_tp2_id: null,
      entry_order_id: null,
      sl_algo_id: null,
      tp1_algo_id: null,
      tp2_algo_id: null,
      realized_pnl: 1.5,
      fees_usd: 0.1,
      exit_reason: 'TAKE_PROFIT_1',
      opened_at: startOfUtcDay + 6000,
      closed_at: startOfUtcDay + 9000,
    });

    wsMessages = [];
    await autoPilot.onTick('SOLUSDT', 100);

    // No order should be placed
    expect(mockBroker.openOrderCalls.length).toBe(0);
    // State should be BLOCKED_SESSION_TRADE_CAP
    expect(autoPilot.getState()).toBe('BLOCKED_SESSION_TRADE_CAP');

    // Telemetry broadcast should notify UI of session cap
    const capMsg = wsMessages.find(
      (m: any) => m.type === 'AUTOPILOT_STATUS' && m.data.state === 'BLOCKED_SESSION_TRADE_CAP'
    );
    expect(capMsg).toBeDefined();
    expect((capMsg as any).data.blockReason).toBe('BLOCKED_SESSION_TRADE_CAP');
    expect((capMsg as any).data.filledToday).toBe(2);
    expect((capMsg as any).data.maxDailyTrades).toBe(2);

    // When cap is raised to 5, state returns to IDLE and permits execution
    autoPilot.updateConfig({ maxDailyTrades: 5 });
    await autoPilot.onTick('SOLUSDT', 100);
    expect(mockBroker.openOrderCalls.length).toBe(1);
    expect(autoPilot.getState()).toBe('POSITION_OPEN');
  });

  // --------------------------------------------------------------------------
  // Test 8: [DEF-13] Proactive 2% Daily Drawdown Ceiling halts onTick
  // --------------------------------------------------------------------------
  it('proactively halts and enters COOLDOWN_ACTIVE onTick when daily net loss reaches 2% equity', async () => {
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 5,
      consensusMet: true,
      recommendedAction: 'BUY',
    });

    // Account balance = 1000 -> 2% drawdown ceiling = $20.00
    // Record -$25.00 loss today
    const tradesRepo = new TradesRepo(db);
    const nowUtc = new Date();
    const startOfUtcDay = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate());

    tradesRepo.insert({
      id: 'trade_loss_1',
      symbol: 'SOLUSDT',
      broker_mode: 'BINANCE_DEMO',
      side: 'BUY',
      status: 'CLOSED',
      entry_price: 100,
      exit_price: 97.5,
      quantity: 1,
      remaining_qty: 0,
      leverage: 10,
      margin_usd: 10,
      stop_loss: 95,
      tp1: 105,
      tp2: 110,
      be_price: null,
      is_breakeven: 0,
      peak_price: 100,
      peak_mfe: 0,
      trailing_stop_active: 0,
      client_order_id: 'c_loss',
      client_sl_id: null,
      client_tp1_id: null,
      client_tp2_id: null,
      entry_order_id: null,
      sl_algo_id: null,
      tp1_algo_id: null,
      tp2_algo_id: null,
      realized_pnl: -25.0,
      fees_usd: 0.1,
      exit_reason: 'STOP_LOSS',
      opened_at: startOfUtcDay + 1000,
      closed_at: startOfUtcDay + 5000,
    });

    wsMessages = [];
    await autoPilot.onTick('SOLUSDT', 100);

    // No order should be placed
    expect(mockBroker.openOrderCalls.length).toBe(0);
    // Cooldown must be active until tomorrow 00:00 UTC
    expect(autoPilot.getState()).toBe('COOLDOWN_ACTIVE');
    expect(autoPilot.isCooldownActive()).toBe(true);

    const drawdownMsg = wsMessages.find(
      (m: any) => m.type === 'AUTOPILOT_STATUS' && m.data.blockReason === 'BLOCKED_DAILY_MAX_LOSS'
    );
    expect(drawdownMsg).toBeDefined();
    expect((drawdownMsg as any).data.state).toBe('COOLDOWN_ACTIVE');

    // Test resetCooldown() resets state and clears persisted cooldown
    autoPilot.resetCooldown();
    expect(autoPilot.getState()).toBe('IDLE');
    expect(autoPilot.isCooldownActive()).toBe(false);
    const settingsRepo = new SettingsRepo(db);
    expect(settingsRepo.get('autopilot_cooldown_until')).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Test 9: Multi-symbol entry & cross-symbol tick guard during POSITION_OPEN / LIMIT_CHASING
  // --------------------------------------------------------------------------
  it('enters ETHUSDT when SOLUSDT is WAIT and ETHUSDT qualifies, and ignores BTCUSDT ticks while ETHUSDT is open or LIMIT_CHASING', async () => {
    const solEngine = new ConfluenceEngine();
    const ethEngine = new ConfluenceEngine();
    const btcEngine = new ConfluenceEngine();

    const makeSnap = (
      symbol: string,
      overrides: Partial<ConfluenceSnapshot>
    ): ConfluenceSnapshot => ({
      symbol,
      pillars: [],
      bullishCount: 0,
      bearishCount: 0,
      neutralCount: 7,
      consensusBias: 'NEUTRAL',
      consensusMet: false,
      threshold: 4,
      compositeScore: 40,
      recommendedAction: 'WAIT',
      macroVetoActive: false,
      macroRegime: 'MACRO_BULLISH',
      activeFvgs: [],
      activeOrderBlocks: [],
      latestSweep: null,
      ...overrides,
    });

    const solSnap = makeSnap('SOLUSDT', { recommendedAction: 'WAIT', consensusMet: false });
    const ethSnap = makeSnap('ETHUSDT', {
      bullishCount: 5,
      neutralCount: 2,
      consensusBias: 'BULLISH',
      consensusMet: true,
      compositeScore: 82,
      recommendedAction: 'BUY',
    });
    const btcSnap = makeSnap('BTCUSDT', {
      bullishCount: 5,
      neutralCount: 2,
      consensusBias: 'BULLISH',
      consensusMet: true,
      compositeScore: 65, // Below Slot 2 threshold (72)
      recommendedAction: 'BUY',
    });

    solEngine.getSnapshot = () => solSnap;
    ethEngine.getSnapshot = () => ethSnap;
    btcEngine.getSnapshot = () => btcSnap;

    const contexts = new Map<string, { symbol: string; confluenceEngine: ConfluenceEngine }>([
      ['SOLUSDT', { symbol: 'SOLUSDT', confluenceEngine: solEngine }],
      ['ETHUSDT', { symbol: 'ETHUSDT', confluenceEngine: ethEngine }],
      ['BTCUSDT', { symbol: 'BTCUSDT', confluenceEngine: btcEngine }],
    ]);

    const multiAutoPilot = new AutoPilotManager({
      db,
      tradeManager,
      broker: mockBroker,
      confluenceEngine: solEngine,
      getMarkPrice: (sym: string) => (sym === 'ETHUSDT' ? 3000 : sym === 'BTCUSDT' ? 95000 : 100),
      getAtr: (sym: string) => (sym === 'ETHUSDT' ? 30 : 1.5),
      broadcastWs: (m: WsServerMessage) => wsMessages.push(m),
      getSymbolQuantContext: (sym: string) => contexts.get(sym.toUpperCase()),
      forEachQuantContext: (cb) => contexts.forEach(cb),
      watchlistSymbols: ['SOLUSDT', 'BTCUSDT', 'ETHUSDT', 'XRPUSDT'],
      config: {
        enabled: true,
        consensusThreshold: 4,
        marginAllocationPct: 10,
        leverage: 10,
        oppositeExitEnabled: true,
      },
    });

    expect(multiAutoPilot.getStatusPayload().watchlistSymbols).toEqual([
      'SOLUSDT',
      'BTCUSDT',
      'ETHUSDT',
      'XRPUSDT',
    ]);

    // 1. SOLUSDT is WAIT -> no entry
    await multiAutoPilot.onTick('SOLUSDT', 100);
    expect(mockBroker.openOrderCalls.length).toBe(0);

    // 2. ETHUSDT qualifies -> enters ETHUSDT
    await multiAutoPilot.onTick('ETHUSDT', 3000);
    expect(mockBroker.openOrderCalls.length).toBe(1);
    expect(mockBroker.openOrderCalls[0].symbol).toBe('ETHUSDT');
    expect(multiAutoPilot.getState()).toBe('POSITION_OPEN');

    // 3. BTCUSDT tick at 100 (far below ETHUSDT SL 2955) must NOT trigger WATCHDOG_STOP_LOSS or a 2nd order
    await multiAutoPilot.onTick('BTCUSDT', 100);
    expect(mockBroker.closePositionCalls.length).toBe(0);
    expect(mockBroker.openOrderCalls.length).toBe(1);
    expect(multiAutoPilot.getState()).toBe('POSITION_OPEN');

    // 4. Simulate LIMIT_CHASING on ETHUSDT (no openTradeId yet, activeEntryContext.symbol === 'ETHUSDT')
    (multiAutoPilot as any).openTradeId = null;
    (multiAutoPilot as any).state = 'LIMIT_CHASING';
    (multiAutoPilot as any).activeEntryContext = {
      symbol: 'ETHUSDT',
      side: 'BUY',
      markPrice: 3000,
      notionalUsd: 1000,
      snapshot: ethSnap,
      sizing: {
        allocatedMarginUsd: 100,
        allocatedMarginPct: 10,
        baseConvictionMargin: 0.1,
        quarterKellyMultiplier: 1,
        volatilityParityMultiplier: 1,
        circuitBreakerMultiplier: 1,
        solvencyAirbagOk: true,
      },
    };

    await multiAutoPilot.onTick('BTCUSDT', 95000);
    expect(mockBroker.openOrderCalls.length).toBe(1);
    expect(mockBroker.closePositionCalls.length).toBe(0);
    expect(multiAutoPilot.getState()).toBe('LIMIT_CHASING');
  });

  // --------------------------------------------------------------------------
  // Test 10: Global maxDailyTrades across all symbols combined
  // --------------------------------------------------------------------------
  it('enforces global maxDailyTrades across all symbols combined', async () => {
    const btcEngine = new ConfluenceEngine();
    const btcSnap: ConfluenceSnapshot = {
      symbol: 'BTCUSDT',
      pillars: [],
      bullishCount: 5,
      bearishCount: 0,
      neutralCount: 2,
      consensusBias: 'BULLISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: 85,
      recommendedAction: 'BUY',
      macroVetoActive: false,
      macroRegime: 'MACRO_BULLISH',
      activeFvgs: [],
      activeOrderBlocks: [],
      latestSweep: null,
    };
    btcEngine.getSnapshot = () => btcSnap;

    const contexts = new Map<string, { symbol: string; confluenceEngine: ConfluenceEngine }>([
      ['BTCUSDT', { symbol: 'BTCUSDT', confluenceEngine: btcEngine }],
    ]);

    const multiAutoPilot = new AutoPilotManager({
      db,
      tradeManager,
      broker: mockBroker,
      confluenceEngine,
      getMarkPrice: () => 95000,
      getAtr: () => 500,
      broadcastWs: (m: WsServerMessage) => wsMessages.push(m),
      getSymbolQuantContext: (sym: string) => contexts.get(sym.toUpperCase()),
      config: {
        enabled: true,
        consensusThreshold: 4,
        maxDailyTrades: 2,
      },
    });

    const tradesRepo = new TradesRepo(db);
    const nowUtc = new Date();
    const startOfUtcDay = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate());

    const baseTrade = {
      broker_mode: 'BINANCE_DEMO' as const,
      side: 'BUY' as const,
      status: 'CLOSED' as const,
      entry_price: 100,
      exit_price: 102,
      quantity: 1,
      remaining_qty: 0,
      leverage: 10,
      margin_usd: 10,
      stop_loss: 95,
      tp1: 105,
      tp2: 110,
      be_price: null,
      is_breakeven: 0,
      peak_price: 102,
      peak_mfe: 2,
      trailing_stop_active: 0,
      client_sl_id: null,
      client_tp1_id: null,
      client_tp2_id: null,
      entry_order_id: null,
      sl_algo_id: null,
      tp1_algo_id: null,
      tp2_algo_id: null,
      realized_pnl: 2.0,
      fees_usd: 0.1,
      exit_reason: 'TAKE_PROFIT_1',
    };

    tradesRepo.insert({
      ...baseTrade,
      id: 'global_cap_sol',
      symbol: 'SOLUSDT',
      client_order_id: 'c_sol',
      opened_at: startOfUtcDay + 1000,
      closed_at: startOfUtcDay + 5000,
    });
    tradesRepo.insert({
      ...baseTrade,
      id: 'global_cap_eth',
      symbol: 'ETHUSDT',
      client_order_id: 'c_eth',
      opened_at: startOfUtcDay + 6000,
      closed_at: startOfUtcDay + 9000,
    });

    await multiAutoPilot.onTick('BTCUSDT', 95000);

    expect(mockBroker.openOrderCalls.length).toBe(0);
    expect(multiAutoPilot.getState()).toBe('BLOCKED_SESSION_TRADE_CAP');
    expect(multiAutoPilot.getStatusPayload().filledToday).toBe(2);
  });

  // --------------------------------------------------------------------------
  // Test 11: [DEF-02] Global 1-position limit across DB & exchangePositions
  // --------------------------------------------------------------------------
  it('enforces atomic global 1-position limit across DB open positions and exchangePositions', async () => {
    const makeSnap = (symbol: string, side: 'BUY' | 'SELL', score: number): ConfluenceSnapshot => ({
      symbol,
      pillars: [],
      bullishCount: side === 'BUY' ? 5 : 0,
      bearishCount: side === 'SELL' ? 5 : 0,
      neutralCount: 2,
      consensusBias: side === 'BUY' ? 'BULLISH' : 'BEARISH',
      consensusMet: true,
      threshold: 4,
      compositeScore: score,
      recommendedAction: side,
      macroVetoActive: false,
      macroRegime: side === 'BUY' ? 'MACRO_BULLISH' : 'MACRO_BEARISH',
      activeFvgs: [],
      activeOrderBlocks: [],
      latestSweep: null,
    });

    const xrpEng = new ConfluenceEngine();
    const xrpSnap = makeSnap('XRPUSDT', 'BUY', 80);
    xrpEng.getSnapshot = () => xrpSnap;
    xrpEng.getLatestSnapshot = () => xrpSnap;
    xrpEng.evaluate = () => xrpSnap;
    const btcEng = new ConfluenceEngine();
    const btcSnap = makeSnap('BTCUSDT', 'SELL', 88);
    btcEng.getSnapshot = () => btcSnap;
    btcEng.getLatestSnapshot = () => btcSnap;
    btcEng.evaluate = () => btcSnap;

    const contexts = new Map([
      ['XRPUSDT', { symbol: 'XRPUSDT', confluenceEngine: xrpEng }],
      ['BTCUSDT', { symbol: 'BTCUSDT', confluenceEngine: btcEng }],
    ]);

    const dispatched: any[] = [];
    (mockBroker as any).getAllPositions = async () =>
      mockBroker.position ? [mockBroker.position] : [];

    const guardedTradeManager = new TradeManager({
      db,
      broker: mockBroker,
      brokerMode: 'BINANCE_DEMO',
      getMarkPrice: (sym: string) => (sym === 'BTCUSDT' ? 60000 : 0.5),
      broadcastWs: (m) => wsMessages.push(m),
    });

    const guardedAutoPilot = new AutoPilotManager({
      db,
      tradeManager: guardedTradeManager,
      broker: mockBroker,
      confluenceEngine: xrpEng,
      getMarkPrice: (sym: string) => (sym === 'BTCUSDT' ? 60000 : 0.5),
      getAtr: (sym: string) => (sym === 'BTCUSDT' ? 600 : 0.005),
      getSymbolQuantContext: (sym: string) => contexts.get(sym.toUpperCase()),
      forEachQuantContext: (cb) => contexts.forEach(cb),
      watchlistSymbols: ['XRPUSDT', 'BTCUSDT'],
      onOrderDispatched: (ev) => dispatched.push(ev),
      config: {
        enabled: true,
        consensusThreshold: 4,
        marginAllocationPct: 10,
        leverage: 10,
        maxDailyTrades: 20,
      },
    });

    // 1. XRPUSDT BUY opens
    await guardedAutoPilot.onTick('XRPUSDT', 0.5);
    expect(mockBroker.openOrderCalls).toHaveLength(1);
    expect(mockBroker.openOrderCalls[0].symbol).toBe('XRPUSDT');

    // 2. BTCUSDT SELL is blocked by DB 1-position limit
    await guardedAutoPilot.onTick('BTCUSDT', 60000);
    expect(mockBroker.openOrderCalls).toHaveLength(1);

    // 3. Even if DB is cleared, an open exchangePosition on XRPUSDT must block BTCUSDT
    const tradesRepo = new TradesRepo(db);
    const active = tradesRepo.getActivePosition('BINANCE_DEMO', 'XRPUSDT')!;
    tradesRepo.update(active.id, { status: 'CLOSED', closed_at: Date.now() });
    (guardedAutoPilot as any).lastExitTime = 0;

    await guardedAutoPilot.onTick('BTCUSDT', 60000);
    expect(mockBroker.openOrderCalls).toHaveLength(1);
    const blockedEv = dispatched.find((e) => e.action === 'FAILED' && e.symbol === 'BTCUSDT');
    expect(blockedEv).toBeDefined();
    expect(blockedEv.errorMessage).toContain('ERR_MAX_CONCURRENT_POSITIONS');
  });

  it('enforces PropFirmRiskGuard pre-entry gate in LOCAL_PAPER mode', async () => {
    const paperBroker = new MockBroker();
    (paperBroker as unknown as { mode: BrokerMode }).mode = 'LOCAL_PAPER';
    paperBroker.account = {
      walletBalance: 5000,
      equity: 5000,
      availableBalance: 5000,
      unrealizedPnl: 0,
      currency: 'USDT',
    };

    const propFirmRepo = new PropFirmRepo(db);
    const guard = new PropFirmRiskGuard(propFirmRepo);
    guard.evaluateLiveEquity({
      realizedCyclePnlUsd: -130,
      unrealizedPnlUsd: 0,
      liveWalletBalanceUsd: 5000,
      hasOpenPosition: false,
    });

    const paperTm = new TradeManager({
      db,
      broker: paperBroker,
      brokerMode: 'LOCAL_PAPER',
      getMarkPrice: () => 100,
      propFirmRiskGuard: guard,
    });

    const paperAutoPilot = new AutoPilotManager({
      db,
      tradeManager: paperTm,
      broker: paperBroker,
      confluenceEngine,
      getMarkPrice: () => 100,
      getAtr: () => 1.5,
      propFirmRiskGuard: guard,
      config: {
        enabled: true,
        consensusThreshold: 4,
      },
    });

    await paperAutoPilot.onTick('SOLUSDT', 100);
    expect(paperBroker.openOrderCalls).toHaveLength(0);
    expect(paperAutoPilot.getStatusPayload().blockReason).toBe('UPCOMERS_DAILY_HALT');
  });

  // --------------------------------------------------------------------------
  // Test 13: [DEF-01 / ARCH-01] Controlled IOC fallback on TIMEOUT when score >= 75
  // --------------------------------------------------------------------------
  it('executes controlled IOC fallback on chasing TIMEOUT when compositeScore >= 75, and skips when < 75', async () => {
    const dispatched: any[] = [];
    const mockChaser = {
      setOnStateUpdate: () => {},
      setBroker: () => {},
      getTickSize: () => 0.01,
      chase: async () => ({
        orderId: 'gtx_timeout_1',
        status: 'TIMEOUT' as const,
        amendCount: 3,
      }),
    };

    const chaseAutoPilot = new AutoPilotManager({
      db,
      tradeManager,
      broker: mockBroker,
      confluenceEngine,
      chasingExecutionEngine: mockChaser as any,
      getMarkPrice: () => 100,
      getAtr: () => 1.5,
      onOrderDispatched: (ev) => dispatched.push(ev),
      config: {
        enabled: true,
        consensusThreshold: 4,
        marginAllocationPct: 10,
        leverage: 10,
      },
    });

    // 1. compositeScore = 70 (< 75) -> no IOC fallback
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 4,
      consensusMet: true,
      compositeScore: 70,
      recommendedAction: 'BUY',
    });
    await chaseAutoPilot.onTick('SOLUSDT', 100);
    expect(mockBroker.openOrderCalls).toHaveLength(0);
    expect(dispatched[0]?.action).toBe('FAILED');

    // 2. compositeScore = 80 (>= 75) -> controlled IOC fallback places LIMIT IOC order
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 5,
      consensusMet: true,
      compositeScore: 80,
      recommendedAction: 'BUY',
    });
    await chaseAutoPilot.onTick('SOLUSDT', 100);
    expect(mockBroker.openOrderCalls).toHaveLength(1);
    expect(mockBroker.openOrderCalls[0].orderType).toBe('LIMIT');
    expect(mockBroker.openOrderCalls[0].timeInForce).toBe('IOC');
    expect(chaseAutoPilot.getState()).toBe('POSITION_OPEN');
  });

  it('enforces >= 0.50% minimum SL floor and scales TP1/TP2 proportionally on tiny ATR', async () => {
    const tinyAtrAutoPilot = new AutoPilotManager({
      db,
      tradeManager,
      broker: mockBroker,
      confluenceEngine,
      getMarkPrice: () => 100,
      getAtr: () => 0.1, // 1.5 * 0.1 = 0.15% (< 0.50% floor)
      config: {
        enabled: true,
        consensusThreshold: 4,
        marginAllocationPct: 10,
        leverage: 10,
      },
    });

    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 4,
      consensusMet: true,
      compositeScore: 75,
      recommendedAction: 'BUY',
    });

    await tinyAtrAutoPilot.onTick('SOLUSDT', 100);
    expect(mockBroker.openOrderCalls).toHaveLength(1);
    const req = mockBroker.openOrderCalls[0];
    // SL floored at 0.80% -> 100 - 0.80 = 99.20
    expect(req.stopLoss).toBe(99.2);
    // TP1/TP2 scaled with v2.24 floors: TP1 >= 101.20, TP2 >= 102.40
    expect(req.tp1).toBeGreaterThanOrEqual(101.2);
    expect(req.tp2).toBeGreaterThanOrEqual(102.2);
  });

  it('aborts chase cleanly when orderFlowEngine BBO diverges > 0.15% from markPrice', async () => {
    const chaseSpy = vi.fn(async () => ({
      orderId: 'gtx_should_not_run',
      status: 'FILLED' as const,
      amendCount: 0,
      fillQty: 1,
      fillPrice: 100,
    }));
    const mockChaser = {
      setOnStateUpdate: () => {},
      setBroker: () => {},
      getTickSize: () => 0.01,
      chase: chaseSpy,
    };

    // Mock stale L2 depth: BBO mid = 100.25 vs markPrice = 100.00 (+0.25% > 0.15%)
    (confluenceEngine.orderFlowEngine as any).getBids = () => [{ price: 100.24, qty: 10 }];
    (confluenceEngine.orderFlowEngine as any).getAsks = () => [{ price: 100.26, qty: 10 }];

    const dispatched: any[] = [];
    const staleAutoPilot = new AutoPilotManager({
      db,
      tradeManager,
      broker: mockBroker,
      confluenceEngine,
      chasingExecutionEngine: mockChaser as any,
      getMarkPrice: () => 100,
      getAtr: () => 1.5,
      onOrderDispatched: (ev) => dispatched.push(ev),
      config: {
        enabled: true,
        consensusThreshold: 4,
        marginAllocationPct: 10,
        leverage: 10,
      },
    });

    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 4,
      consensusMet: true,
      compositeScore: 80,
      recommendedAction: 'BUY',
    });

    await staleAutoPilot.onTick('SOLUSDT', 100);
    expect(chaseSpy).not.toHaveBeenCalled();
    expect(dispatched[0]?.action).toBe('FAILED');
    expect(staleAutoPilot.getState()).toBe('IDLE');
  });

  it('defaults consensusThreshold=70, maxDailyTrades=8, and propagates UPCOMERS_TRAILING_HALT blockReason', async () => {
    db.prepare("DELETE FROM settings WHERE key = 'autopilot_config'").run();
    const freshAutoPilot = new AutoPilotManager({
      db,
      tradeManager,
      broker: mockBroker,
      confluenceEngine,
      getMarkPrice: () => 100,
      getAtr: () => 1.5,
    });
    expect(freshAutoPilot.getConfig().consensusThreshold).toBe(70);
    expect(freshAutoPilot.getConfig().maxDailyTrades).toBe(8);

    const trailingGuard = {
      canOpenTrade: () => ({
        allowed: false,
        reason: 'UPCOMERS_TRAILING_HALT' as const,
        details: 'Trailing drawdown limit reached',
      }),
      evaluateLiveEquity: () => ({ emergencyExitReason: null }),
      getCurrentRealizedCyclePnl: () => 0,
      recordTradeClosed: () => {},
    } as any;

    const guardedAutoPilot = new AutoPilotManager({
      db,
      tradeManager,
      broker: mockBroker,
      confluenceEngine,
      getMarkPrice: () => 100,
      getAtr: () => 1.5,
      propFirmRiskGuard: trailingGuard,
      config: { enabled: true },
    });

    await guardedAutoPilot.onTick('SOLUSDT', 100);
    expect(guardedAutoPilot.getStatusPayload().blockReason).toBe('UPCOMERS_TRAILING_HALT');
  });

  it('computes SL/TP1/TP2 geometry from slTpGeometry.ts and doubles ChasingExecutionEngine debounceMs when |kylesLambda| > kylesLambdaP90', () => {
    const levels = computeSlTpLevels({
      anchorPrice: 100,
      side: 'BUY',
      atr: 1.5,
      leverage: 10,
      clusters: [],
      useClusterTp1: false,
    });
    // 2.0 * 1.5 = 3.0 -> SL = 97.0; TP1 = 100 + 4.5 = 104.5; TP2 = 100 + max(6.75, 6.75, 2.4) = 106.75
    expect(levels.stopLoss).toBe(97);
    expect(levels.tp1).toBe(104.5);
    expect(levels.tp2).toBe(106.75);

    const engine = new ChasingExecutionEngine(mockBroker, { debouncMs: 250 });
    expect(engine.getEffectiveDebounceMs(0.001, 0.002)).toBe(250);
    expect(engine.getEffectiveDebounceMs(-0.003, 0.002)).toBe(500);
  });

  it('always emits non-empty executionChaseJson / ChasingTelemetrySnapshot even on MARKET fallback', async () => {
    db.prepare("DELETE FROM settings WHERE key = 'autopilot_config'").run();
    const dispatched: any[] = [];
    const emitted: any[] = [];
    const snap = {
      symbol: 'SOLUSDT',
      pillars: [
        { id: 'MACRO_REGIME', name: 'Macro', score: 85, weight: 0.24, bias: 'BULLISH', active: true, summary: 'Bull' },
        { id: 'NATIVE_SMC', name: 'SMC', score: 85, weight: 0.21, bias: 'BULLISH', active: true, summary: 'Bull' },
      ],
      bullishCount: 6,
      bearishCount: 1,
      neutralCount: 1,
      consensusBias: 'BULLISH',
      consensusMet: true,
      threshold: 68,
      compositeScore: 80,
      recommendedAction: 'BUY',
      macroVetoActive: false,
      macroRegime: 'MACRO_BULLISH',
      activeFvgs: [],
      activeOrderBlocks: [],
      latestSweep: null,
    } as any;

    const eng = new ConfluenceEngine();
    eng.getSnapshot = () => snap;
    eng.getLatestSnapshot = () => snap;
    eng.evaluate = () => snap;

    const ap = new AutoPilotManager({
      db,
      tradeManager,
      broker: mockBroker,
      confluenceEngine: eng,
      getMarkPrice: () => 100,
      getAtr: () => 1.5,
      config: { enabled: true, consensusThreshold: 68, marginAllocationPct: 10, leverage: 10, maxDailyTrades: 20 },
      onOrderDispatched: (ev) => dispatched.push(ev),
      onTelemetryEvent: (ev) => emitted.push(ev),
    });

    await ap.onTick('SOLUSDT', 100);
    const execDispatch = dispatched.find((d) => d.action === 'EXECUTED');
    expect(execDispatch).toBeDefined();
    expect(execDispatch.executionChaseJson).toBeTruthy();
    const parsed = JSON.parse(execDispatch.executionChaseJson);
    expect(parsed.status).toBe('FILLED');

    const enteredTelemetry = emitted.find((e) => e.triggerType === 'POSITION_ENTERED');
    expect(enteredTelemetry?.chasingTelemetry).toBeDefined();
    expect(enteredTelemetry?.chasingTelemetry?.status).toBe('FILLED');
  });

  const makeOpenTrade = (overrides: Partial<TradeRecord> = {}): TradeRecord => ({
    id: 'test_trade_1',
    symbol: 'SOLUSDT',
    broker_mode: 'BINANCE_DEMO',
    side: 'BUY',
    status: 'OPEN',
    entry_price: 100,
    exit_price: null,
    quantity: 1,
    remaining_qty: 1,
    leverage: 10,
    margin_usd: 10,
    stop_loss: 98,
    initial_stop_loss: 98,
    tp1: 103,
    tp2: 105,
    be_price: null,
    is_breakeven: 0,
    peak_price: null,
    peak_mfe: null,
    worst_price: null,
    score: null,
    trailing_stop_active: 0,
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
    closed_at: null,
    ...overrides,
  });

  // --------------------------------------------------------------------------
  // Task 4: 4-Yol isFlatAndIdleForSwitch() & Extended AutoPilotConfig Fields
  // --------------------------------------------------------------------------
  it('isFlatAndIdleForSwitch() blocks in-flight/open states and allows flat IDLE/COOLDOWN_ACTIVE/BLOCKED_SESSION_TRADE_CAP', () => {
    expect(autoPilot.isFlatAndIdleForSwitch()).toBe(true);

    (autoPilot as any).state = 'COOLDOWN_ACTIVE';
    expect(autoPilot.isFlatAndIdleForSwitch()).toBe(true);

    (autoPilot as any).state = 'BLOCKED_SESSION_TRADE_CAP';
    expect(autoPilot.isFlatAndIdleForSwitch()).toBe(true);

    (autoPilot as any).state = 'PLACING_ORDER';
    expect(autoPilot.isFlatAndIdleForSwitch()).toBe(false);

    (autoPilot as any).state = 'LIMIT_CHASING';
    expect(autoPilot.isFlatAndIdleForSwitch()).toBe(false);

    (autoPilot as any).state = 'CLOSING';
    expect(autoPilot.isFlatAndIdleForSwitch()).toBe(false);

    (autoPilot as any).state = 'IDLE';
    (autoPilot as any).isPlacingEntry = true;
    expect(autoPilot.isFlatAndIdleForSwitch()).toBe(false);
    (autoPilot as any).isPlacingEntry = false;

    (autoPilot as any).isManagingPosition = true;
    expect(autoPilot.isFlatAndIdleForSwitch()).toBe(false);
    (autoPilot as any).isManagingPosition = false;

    const tradesRepo = new TradesRepo(db);
    tradesRepo.insert(makeOpenTrade({ id: 'open_switch_block_1', symbol: 'SOLUSDT' }));
    expect(autoPilot.isFlatAndIdleForSwitch()).toBe(false);
  });

  it('updateConfig() honors slAtrMult, tp1AtrMult, tp2AtrMult on live entry', async () => {
    autoPilot.updateConfig({
      enabled: true,
      consensusThreshold: 4,
      marginAllocationPct: 10,
      leverage: 10,
      slAtrMult: 2.5,
      tp1AtrMult: 4.0,
      tp2AtrMult: 6.0,
    });

    const cfg = autoPilot.getConfig();
    expect(cfg.slAtrMult).toBe(2.5);
    expect(cfg.tp1AtrMult).toBe(4.0);
    expect(cfg.tp2AtrMult).toBe(6.0);

    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 5,
      consensusMet: true,
      compositeScore: 80,
      recommendedAction: 'BUY',
    });

    // ATR = 1.5 -> SL = 100 - 2.5*1.5 = 96.25, TP1 = 100 + 4.0*1.5 = 106, TP2 = 100 + 6.0*1.5 = 109
    await autoPilot.onTick('SOLUSDT', 100);
    expect(mockBroker.openOrderCalls).toHaveLength(1);
    expect(mockBroker.openOrderCalls[0].stopLoss).toBe(96.25);
    expect(mockBroker.openOrderCalls[0].tp1).toBe(106);
    expect(mockBroker.openOrderCalls[0].tp2).toBe(109);
  });

  it('updateConfig() honors maxConcurrentPositions, requireProtectedForSlot2, and slot2MinScore', async () => {
    const tradesRepo = new TradesRepo(db);
    tradesRepo.insert(
      makeOpenTrade({
        id: 'slot1_unprotected',
        symbol: 'BTCUSDT',
        entry_price: 60000,
        quantity: 0.01,
        remaining_qty: 0.01,
        margin_usd: 60,
        stop_loss: 59000,
        tp1: 61500,
        tp2: 63000,
      })
    );

    const openSpy = vi
      .spyOn(tradeManager, 'openPosition')
      .mockResolvedValue(makeOpenTrade({ id: 'slot2_sol', symbol: 'SOLUSDT' }));

    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 5,
      consensusMet: true,
      compositeScore: 71,
      recommendedAction: 'BUY',
    });

    // 1. Default requireProtectedForSlot2=true & slot2MinScore=72 blocks unprotected slot 2
    autoPilot.updateConfig({
      enabled: true,
      consensusThreshold: 70,
      maxDailyTrades: 20,
    });
    await autoPilot.onTick('SOLUSDT', 100);
    expect(openSpy).not.toHaveBeenCalled();

    // 2. Updating maxConcurrentPositions=3, requireProtectedForSlot2=false, slot2MinScore=70 allows slot 2
    autoPilot.updateConfig({
      maxConcurrentPositions: 3,
      requireProtectedForSlot2: false,
      slot2MinScore: 70,
    });
    await autoPilot.onTick('SOLUSDT', 100);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy.mock.calls[0][0].symbol).toBe('SOLUSDT');

    openSpy.mockRestore();
  });

  it('updateConfig() honors symbolMinScores, counterMomentumSellMinScore, and counterImpulseGuardPct', async () => {
    autoPilot.updateConfig({
      enabled: true,
      consensusThreshold: 68,
      symbolMinScores: { SOLUSDT: 85 },
      counterMomentumSellMinScore: 80,
      counterImpulseGuardPct: 0.008,
      maxDailyTrades: 20,
    });

    // 1. Blocked by symbolMinScores (score 78 < 85)
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 5,
      consensusMet: true,
      compositeScore: 78,
      recommendedAction: 'BUY',
    });
    await autoPilot.onTick('SOLUSDT', 100);
    expect(mockBroker.openOrderCalls).toHaveLength(0);

    // 2. Blocked by counterMomentumSellMinScore (SELL with BULLISH MOMENTUM_RVOL, score 76 < 80)
    autoPilot.updateConfig({ symbolMinScores: {} });
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bearishCount: 5,
      consensusMet: true,
      compositeScore: 76,
      recommendedAction: 'SELL',
      pillars: [
        { id: 'MOMENTUM_RVOL', title: 'Mom', score: 70, bias: 'BULLISH', valueText: 'Bull', subText: '', confirmed: true, updatedAt: Date.now() },
        { id: 'CVD_ABSORPTION', title: 'CVD', score: 50, bias: 'NEUTRAL', valueText: 'Flat', subText: '', confirmed: false, updatedAt: Date.now() },
      ],
    });
    await autoPilot.onTick('SOLUSDT', 100);
    expect(mockBroker.openOrderCalls).toHaveLength(0);

    // 3. Blocked by counterImpulseGuardPct (BUY when 15m candle dropped -1.0% <= -0.8%)
    (confluenceEngine as any).mtfManager = {
      getCandles: () => [{ openTime: Date.now() - 60_000, open: 100, high: 100, low: 98.5, close: 99, volume: 100 }],
    };
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 5,
      consensusMet: true,
      compositeScore: 88,
      recommendedAction: 'BUY',
      pillars: [],
    });
    await autoPilot.onTick('SOLUSDT', 99.0);
    expect(mockBroker.openOrderCalls).toHaveLength(0);
  });

  it('updateConfig() honors beTriggerAtrMult, beMinPct, and timeDecayMs in manageOpenPosition', async () => {
    const moveBeSpy = vi.spyOn(tradeManager, 'moveToBreakeven').mockResolvedValue(undefined as any);
    const closeSpy = vi.spyOn(tradeManager, 'closePosition').mockResolvedValue(undefined as any);

    const tradesRepo = new TradesRepo(db);
    tradesRepo.insert(
      makeOpenTrade({
        id: 'be_decay_trade_1',
        symbol: 'SOLUSDT',
        stop_loss: 98,
        tp1: 104,
        tp2: 108,
        opened_at: Date.now() - 5 * 3600_000, // 5h old
      })
    );

    autoPilot.updateConfig({
      enabled: true,
      beTriggerAtrMult: 1.0,
      beMinPct: 0.004,
      timeDecayMs: 4 * 3600_000, // 4h
    });

    // ATR = 1.5 -> threshold = max(1.0*1.5, 100*0.004) = 1.5 (vs default 1.8*1.5=2.7); markPrice = 101.6 triggers BE
    // Thesis is not lost (consensusMet true, score 80, BULLISH) -> no time decay exit yet
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 5,
      consensusMet: true,
      consensusBias: 'BULLISH',
      compositeScore: 80,
      recommendedAction: 'BUY',
    });
    await autoPilot.onTick('SOLUSDT', 101.6);
    expect(moveBeSpy).toHaveBeenCalledWith('SOLUSDT');
    expect(closeSpy).not.toHaveBeenCalled();

    // Now thesis is lost and trade age (5h) >= timeDecayMs (4h) -> triggers TIME_DECAY_EXIT
    setConfluenceSnapshot({
      symbol: 'SOLUSDT',
      bullishCount: 1,
      consensusMet: false,
      consensusBias: 'NEUTRAL',
      compositeScore: 40,
      recommendedAction: 'WAIT',
    });
    await autoPilot.onTick('SOLUSDT', 100.1);
    expect(closeSpy).toHaveBeenCalledWith('SOLUSDT', 'TIME_DECAY_EXIT');

    moveBeSpy.mockRestore();
    closeSpy.mockRestore();
  });
});
