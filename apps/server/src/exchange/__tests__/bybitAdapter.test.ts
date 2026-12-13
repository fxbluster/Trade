import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BybitClient } from '../bybitClient.js';
import { BybitAdapter } from '../bybitAdapter.js';
import { ExchangeDegradedError, PostOnlyRejectedError } from '../broker.js';
import { ChasingExecutionEngine } from '../../services/chasingExecutionEngine.js';

describe('BybitClient & BybitAdapter V5', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('computes exact V5 HMAC-SHA256 signature (timestamp + apiKey + recvWindow + payload)', () => {
    const client = new BybitClient({
      apiKey: 'test_key',
      apiSecret: 'test_secret',
      recvWindow: '5000',
      isTestnet: true,
    });
    const ts = '1700000000000';
    const payload = '{"category":"linear","symbol":"SOLUSDT"}';
    const expected = crypto
      .createHmac('sha256', 'test_secret')
      .update(`${ts}test_key5000${payload}`)
      .digest('hex');

    expect(client.signPayload(ts, payload)).toBe(expected);
  });

  it('reverses newest-first Bybit /v5/market/kline rows into chronological oldest-first order', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        retCode: 0,
        retMsg: 'OK',
        result: {
          list: [
            ['1700000180000', '103', '105', '102', '104', '300', '30000'],
            ['1700000120000', '101', '103', '100', '103', '200', '20000'],
            ['1700000060000', '100', '102', '99', '101', '100', '10000'],
          ],
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new BybitClient({ isTestnet: true });
    const klines = await client.getKlines('SOLUSDT', '1m', 3);

    expect(klines).toHaveLength(3);
    expect(klines[0]!.time).toBe(1700000060);
    expect(klines[1]!.time).toBe(1700000120);
    expect(klines[2]!.time).toBe(1700000180);
    expect(klines[0]!.open).toBe(100);
    expect(klines[2]!.close).toBe(104);
  });

  it('triggers rate-limit backoff and throws ExchangeDegradedError on retCode 10006', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'x-bapi-limit-reset-timestamp': String(Date.now() + 3000) }),
      json: async () => ({
        retCode: 10006,
        retMsg: 'Too many visits!',
        result: {},
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new BybitClient({ isTestnet: true });
    await expect(client.getTickers('SOLUSDT')).rejects.toThrow(ExchangeDegradedError);
    expect(client.isRateLimited()).toBe(true);
  });

  it('maps GTX -> PostOnly, omits side on modifyOrder, and throws PostOnlyRejectedError on EC_PostOnlyWillTakeLiquidity', async () => {
    const sentBodies: any[] = [];
    let callIdx = 0;
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      callIdx++;
      if (init?.body) {
        sentBodies.push({ url, body: JSON.parse(init.body as string) });
      }
      // 1: switchPositionMode -> 110025 (already one-way)
      if (url.includes('/v5/position/switch-mode')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ retCode: 110025, retMsg: 'Position mode is not modified', result: {} }),
        };
      }
      // 2: setLeverage -> 110043 (leverage not modified)
      if (url.includes('/v5/position/set-leverage')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ retCode: 110043, retMsg: 'leverage not modified', result: {} }),
        };
      }
      // 3: order/create -> success
      if (url.includes('/v5/order/create')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            retCode: 0,
            retMsg: 'OK',
            result: { orderId: 'bybit_ord_1', orderLinkId: 'tos_t1_ent' },
          }),
        };
      }
      // 4: order/amend -> PostOnly rejection
      if (url.includes('/v5/order/amend')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            retCode: 170131,
            retMsg: 'EC_PostOnlyWillTakeLiquidity',
            result: {},
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ retCode: 0, retMsg: 'OK', result: {} }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new BybitClient({
      apiKey: 'k',
      apiSecret: 's',
      isTestnet: true,
    });
    const adapter = new BybitAdapter({ client, mode: 'BYBIT_TESTNET' });

    const opened = await adapter.openOrder({
      symbol: 'SOLUSDT',
      side: 'BUY',
      orderType: 'LIMIT',
      timeInForce: 'GTX',
      marginUsd: 100,
      leverage: 10,
      limitPrice: 150.123,
      quantity: 2.5,
      clientOrderId: 'tos_t1_ent',
    });

    expect(opened.orderId).toBe('bybit_ord_1');
    const createCall = sentBodies.find((b) => b.url.includes('/v5/order/create'));
    expect(createCall.body.timeInForce).toBe('PostOnly');
    expect(createCall.body.side).toBe('Buy');
    expect(createCall.body.positionIdx).toBe(0);
    expect(createCall.body.price).toBe('150.12');

    await expect(
      adapter.modifyOrder('SOLUSDT', 'bybit_ord_1', 150.25, 2.5, 'BUY')
    ).rejects.toThrow(PostOnlyRejectedError);

    const amendCall = sentBodies.find((b) => b.url.includes('/v5/order/amend'));
    expect(amendCall.body.side).toBeUndefined();
    expect(amendCall.body.orderId).toBe('bybit_ord_1');
  });

  it('creates split conditional SL/TP1/TP2 orders with distinct algoIds and cancels with StopOrder filter', async () => {
    const calls: any[] = [];
    let seq = 1;
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ url, body });
      if (url.includes('/v5/order/create')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            retCode: 0,
            retMsg: 'OK',
            result: { orderId: `algo_${seq++}`, orderLinkId: body.orderLinkId },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ retCode: 0, retMsg: 'OK', result: {} }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new BybitClient({ apiKey: 'k', apiSecret: 's', isTestnet: true });
    const adapter = new BybitAdapter({ client, mode: 'BYBIT_TESTNET' });

    const sl = await adapter.createAlgoOrder({
      symbol: 'SOLUSDT',
      side: 'SELL',
      type: 'STOP_MARKET',
      triggerPrice: 145.5,
      quantity: 10,
      clientAlgoId: 'tos_t1_sl',
      reduceOnly: true,
    });
    const tp1 = await adapter.createAlgoOrder({
      symbol: 'SOLUSDT',
      side: 'SELL',
      type: 'TAKE_PROFIT_MARKET',
      triggerPrice: 155.0,
      quantity: 5,
      clientAlgoId: 'tos_t1_tp1',
      reduceOnly: true,
    });
    const tp2 = await adapter.createAlgoOrder({
      symbol: 'SOLUSDT',
      side: 'SELL',
      type: 'TAKE_PROFIT_MARKET',
      triggerPrice: 160.0,
      quantity: 5,
      clientAlgoId: 'tos_t1_tp2',
      reduceOnly: true,
    });

    expect(sl.algoId).toBe('algo_1');
    expect(tp1.algoId).toBe('algo_2');
    expect(tp2.algoId).toBe('algo_3');

    const createCalls = calls.filter((c) => c.url.includes('/v5/order/create'));
    expect(createCalls[0].body.triggerDirection).toBe(2); // SL for LONG: falls
    expect(createCalls[1].body.triggerDirection).toBe(1); // TP1 for LONG: rises
    expect(createCalls[0].body.triggerBy).toBe('MarkPrice');
    expect(createCalls[0].body.reduceOnly).toBe(true);
    expect(createCalls[0].body.positionIdx).toBe(0);

    const cancelled = await adapter.cancelOrder('SOLUSDT', 'algo_1', true);
    expect(cancelled).toBe(true);
    const cancelCall = calls.find((c) => c.url.includes('/v5/order/cancel'));
    expect(cancelCall.body.orderFilter).toBe('StopOrder');
    expect(cancelCall.body.orderId).toBe('algo_1');
  });

  it('reads UNIFIED wallet balance and fails closed with ExchangeDegradedError on failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                totalWalletBalance: '10250.5',
                totalEquity: '10300.25',
                totalAvailableBalance: '9800.1',
                totalPerpUPL: '49.75',
              },
            ],
          },
        }),
      })
      .mockRejectedValueOnce(new Error('network timeout'));
    vi.stubGlobal('fetch', fetchMock);

    const client = new BybitClient({ apiKey: 'k', apiSecret: 's', isTestnet: true });
    const adapter = new BybitAdapter({ client, mode: 'BYBIT_TESTNET' });

    const acc = await adapter.getAccount();
    expect(acc.walletBalance).toBe(10250.5);
    expect(acc.equity).toBe(10300.25);
    expect(acc.availableBalance).toBe(9800.1);
    expect(acc.unrealizedPnl).toBe(49.75);

    await expect(adapter.getAccount()).rejects.toThrow(ExchangeDegradedError);
  });

  it('integrates PostOnlyRejectedError backoff cleanly in ChasingExecutionEngine', async () => {
    let placeAttempts = 0;
    const placedPrices: number[] = [];
    const mockBroker = {
      mode: 'BYBIT_TESTNET' as const,
      getSymbolRules: () => ({ tickSize: 0.1, stepSize: 0.001 }),
      cancelOrder: async () => true,
      modifyOrder: async () => ({}),
    } as any;

    const engine = new ChasingExecutionEngine(mockBroker, {
      debouncMs: 20,
      timeoutMs: 2000,
      passiveOffsetTicks: 1,
    });

    const result = await engine.chase({
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: 0.01,
      anchorPrice: 90000,
      getDepth: async () => ({ bestBid: 90000.0, bestAsk: 90000.2 }),
      placeOrder: async (price: number) => {
        placeAttempts++;
        placedPrices.push(price);
        if (placeAttempts === 1) {
          throw new PostOnlyRejectedError('EC_PostOnlyWillTakeLiquidity');
        }
        return 'bybit_chase_ok';
      },
      checkFill: async (orderId: string) => ({
        status: 'FILLED',
        fillPrice: placedPrices[placedPrices.length - 1]!,
        fillQty: 0.01,
      }),
    });

    expect(placeAttempts).toBe(2);
    expect(result.status).toBe('FILLED');
    expect(placedPrices[1]).toBeLessThan(placedPrices[0]!);
  });

  it('retries with 2-tick backoff when async Bybit getOrder throws PostOnlyRejectedError inside checkFill', async () => {
    let placeAttempts = 0;
    const placedPrices: number[] = [];
    const mockBroker = {
      mode: 'BYBIT_TESTNET' as const,
      getSymbolRules: () => ({ tickSize: 0.1, stepSize: 0.001 }),
      cancelOrder: async () => true,
      modifyOrder: async () => ({}),
    } as any;

    const engine = new ChasingExecutionEngine(mockBroker, {
      debouncMs: 20,
      timeoutMs: 3000,
      passiveOffsetTicks: 1,
    });

    const result = await engine.chase({
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: 0.01,
      anchorPrice: 90000,
      getDepth: async () => ({ bestBid: 90000.0, bestAsk: 90000.2 }),
      placeOrder: async (price: number) => {
        placeAttempts++;
        placedPrices.push(price);
        return `ord_${placeAttempts}`;
      },
      checkFill: async (orderId: string) => {
        if (orderId === 'ord_1') {
          throw new PostOnlyRejectedError('Bybit PostOnly order ord_1 rejected: CancelByPostOnly');
        }
        return {
          status: 'FILLED',
          fillPrice: placedPrices[placedPrices.length - 1]!,
          fillQty: 0.01,
        };
      },
    });

    expect(placeAttempts).toBe(2);
    expect(result.status).toBe('FILLED');
    expect(result.orderId).toBe('ord_2');
    expect(placedPrices[1]).toBeLessThan(placedPrices[0]!);
  });
});
