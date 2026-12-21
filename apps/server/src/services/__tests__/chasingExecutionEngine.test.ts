import { describe, it, expect, vi } from 'vitest';
import { ChasingExecutionEngine } from '../chasingExecutionEngine.js';
import type { BrokerAdapter } from '../../exchange/broker.js';
import { BinanceApiError } from '../../exchange/binanceClient.js';

function createMockBroker(extra: Record<string, unknown> = {}): BrokerAdapter {
  return {
    mode: 'LOCAL_PAPER',
    getAccount: vi.fn(),
    getPosition: vi.fn(),
    openOrder: vi.fn(),
    createAlgoOrder: vi.fn(),
    closePosition: vi.fn(),
    cancelOrder: vi.fn().mockResolvedValue(true),
    cancelAllOrders: vi.fn().mockResolvedValue(true),
    moveToBreakeven: vi.fn(),
    getOpenOrders: vi.fn(),
    modifyOrder: vi.fn(async () => ({ status: 'NEW' })),
    ...extra,
  };
}

describe('ChasingExecutionEngine symbol tickSize & precision [DEF-01 / ARCH-13]', () => {
  it('resolves symbol-specific tickSize when constructor tickSize is omitted', () => {
    const engine = new ChasingExecutionEngine(createMockBroker());
    expect(engine.getTickSize('BTCUSDT')).toBe(0.1);
    expect(engine.getTickSize('ETHUSDT')).toBe(0.01);
    expect(engine.getTickSize('SOLUSDT')).toBe(0.01);
    expect(engine.getTickSize('XRPUSDT')).toBe(0.0001);
  });

  it('snaps BTCUSDT penny-jump price to 0.1 tickSize (never 0.01) without float artifacts', async () => {
    const engine = new ChasingExecutionEngine(createMockBroker(), {
      debouncMs: 20,
      timeoutMs: 2000,
    });

    const placedPrices: number[] = [];
    const result = await engine.chase({
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: 0.0159,
      anchorPrice: 61578.8,
      getDepth: async () => ({ bestBid: 61578.8, bestAsk: 61579.5 }),
      checkFill: async () => ({ status: 'FILLED', fillPrice: 61578.9, fillQty: 0.015 }),
      placeOrder: async (price) => {
        placedPrices.push(price);
        return 'ord_btc_1';
      },
    });

    expect(result.status).toBe('FILLED');
    expect(placedPrices).toEqual([61578.8]);
  });

  it('snaps SOLUSDT modifyOrder price and quantity to symbol rules during amendment', async () => {
    const modifyCalls: Array<{ price: number; qty: number }> = [];
    const broker = createMockBroker({
      modifyOrder: vi.fn(async (_sym: string, _id: string | number, price: number, qty: number) => {
        modifyCalls.push({ price, qty });
        return { status: 'NEW' };
      }),
    });

    const engine = new ChasingExecutionEngine(broker, {
      debouncMs: 20,
      timeoutMs: 2000,
    });

    let iter = 0;
    const result = await engine.chase({
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 1.234567,
      anchorPrice: 142.3,
      getDepth: async () => {
        iter++;
        if (iter === 1) return { bestBid: 142.3, bestAsk: 142.35 };
        return { bestBid: 142.32, bestAsk: 142.38 };
      },
      checkFill: async () => {
        if (iter >= 2) {
          return { status: 'FILLED', fillPrice: 142.33, fillQty: 1.23 };
        }
        return null;
      },
      placeOrder: async () => 'ord_sol_1',
    });

    expect(result.status).toBe('FILLED');
    expect(modifyCalls[0]).toEqual({ price: 142.32, qty: 1.23 });
  });

  it('handles -5022 backoff on BTCUSDT using 0.1 tickSize cleanly', async () => {
    const engine = new ChasingExecutionEngine(createMockBroker(), {
      debouncMs: 20,
      timeoutMs: 2000,
    });

    const placedPrices: number[] = [];
    const result = await engine.chase({
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: 0.05,
      anchorPrice: 61578.8,
      getDepth: async () => ({ bestBid: 61578.8, bestAsk: 61579.2 }),
      checkFill: async () => ({ status: 'FILLED', fillPrice: 61578.8, fillQty: 0.05 }),
      placeOrder: async (price) => {
        placedPrices.push(price);
        if (placedPrices.length === 1) {
          throw new BinanceApiError('Post Only reject', 400, -5022);
        }
        return 'ord_btc_retry';
      },
    });

    expect(placedPrices).toEqual([61578.8, 61578.6]);
    expect(result.status).toBe('FILLED');
  });

  it('defaults passiveOffsetTicks to 1 when spread < 2 ticks and joins BBO at 0 ticks when spread >= 2 ticks [DEF-10]', () => {
    const defaultEngine = new ChasingExecutionEngine(createMockBroker(), {
      tickSize: 0.01,
    });
    // Spread = 1 tick (< 2): 1-tick passive offset
    expect(defaultEngine.computeTargetBuy(100.0, 100.01, 0.01)).toBe(99.99);
    expect(defaultEngine.computeTargetSell(100.0, 100.01, 0.01)).toBe(100.02);
    // Spread = 2 ticks (>= 2): join BBO at 0 ticks
    expect(defaultEngine.computeTargetBuy(100.0, 100.02, 0.01)).toBe(100.0);
    expect(defaultEngine.computeTargetSell(100.0, 100.02, 0.01)).toBe(100.02);
  });

  it('applies 1-2 tick passive offset on GTX Post-Only orders so BUY/SELL never cross BBO', () => {
    const engine1 = new ChasingExecutionEngine(createMockBroker(), {
      tickSize: 0.01,
      passiveOffsetTicks: 1,
    });
    expect(engine1.computeTargetBuy(100.0, 100.01, 0.01)).toBe(99.99);
    expect(engine1.computeTargetSell(100.0, 100.01, 0.01)).toBe(100.02);

    const engine2 = new ChasingExecutionEngine(createMockBroker(), {
      tickSize: 0.0001,
      passiveOffsetTicks: 2,
    });
    expect(engine2.computeTargetBuy(0.5, 0.5002, 0.0001)).toBe(0.4998);
    expect(engine2.computeTargetSell(0.5, 0.5002, 0.0001)).toBe(0.5004);
  });

  it('retries once on TERMINAL cancel within timeout window when price stays within 0.20% guard', async () => {
    const engine = new ChasingExecutionEngine(createMockBroker(), {
      debouncMs: 20,
      timeoutMs: 12_000,
    });

    const placedPrices: number[] = [];
    let checks = 0;
    const result = await engine.chase({
      symbol: 'ETHUSDT',
      side: 'SELL',
      quantity: 1.18,
      anchorPrice: 1498.05,
      getDepth: async () => ({ bestBid: 1498.0, bestAsk: 1498.07 }),
      checkFill: async () => {
        checks += 1;
        if (checks === 1) return { status: 'TERMINAL', reason: 'POST_ONLY_REJECTED' };
        return { status: 'FILLED', fillPrice: 1498.07, fillQty: 1.18 };
      },
      placeOrder: async (price) => {
        placedPrices.push(price);
        return `ord_eth_${placedPrices.length}`;
      },
    });

    expect(placedPrices).toHaveLength(2);
    expect(result.status).toBe('FILLED');
    expect(result.orderId).toBe('ord_eth_2');
    expect(result.amendCount).toBe(1);
  });

  it('does not retry on TERMINAL cancel when price exceeds 0.20% runaway guard', async () => {
    const engine = new ChasingExecutionEngine(createMockBroker(), {
      debouncMs: 20,
      timeoutMs: 12_000,
    });

    const placedPrices: number[] = [];
    let depthCalls = 0;
    const result = await engine.chase({
      symbol: 'ETHUSDT',
      side: 'SELL',
      quantity: 1.18,
      anchorPrice: 1500.0,
      getDepth: async () => {
        depthCalls += 1;
        if (depthCalls === 1) return { bestBid: 1500.0, bestAsk: 1500.1 };
        // >0.20% away from anchor 1500.0
        return { bestBid: 1495.0, bestAsk: 1495.1 };
      },
      checkFill: async () => ({ status: 'TERMINAL', reason: 'POST_ONLY_REJECTED' }),
      placeOrder: async (price) => {
        placedPrices.push(price);
        return `ord_eth_${placedPrices.length}`;
      },
    });

    expect(placedPrices).toHaveLength(1);
    expect(result.status).toBe('CANCELLED');
  });

  it('stops after at most one TERMINAL retry without looping', async () => {
    const engine = new ChasingExecutionEngine(createMockBroker(), {
      debouncMs: 20,
      timeoutMs: 12_000,
    });

    const placedPrices: number[] = [];
    const result = await engine.chase({
      symbol: 'ETHUSDT',
      side: 'SELL',
      quantity: 1.18,
      anchorPrice: 1500.0,
      getDepth: async () => ({ bestBid: 1500.0, bestAsk: 1500.1 }),
      checkFill: async () => ({ status: 'TERMINAL', reason: 'POST_ONLY_REJECTED' }),
      placeOrder: async (price) => {
        placedPrices.push(price);
        return `ord_eth_${placedPrices.length}`;
      },
    });

    expect(placedPrices).toHaveLength(2);
    expect(result.status).toBe('CANCELLED');
  });
});
