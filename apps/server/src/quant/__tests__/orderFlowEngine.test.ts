import { describe, it, expect, beforeEach } from 'vitest';
import { OrderFlowEngine } from '../orderFlowEngine.js';

describe('OrderFlowEngine — [DEF-04 / ARCH-15] Imbalance Winsorization', () => {
  let engine: OrderFlowEngine;

  beforeEach(() => {
    engine = new OrderFlowEngine();
  });

  it('clamps extreme negative taker imbalance to -500% when opposite volume is tiny', () => {
    const now = Date.now();
    engine.processTrade(1786.2, true, now, 100);
    engine.processTrade(0.01, false, now + 10, 100);

    const res = engine.evaluateL2(100, now + 20);
    expect(res.bias).toBe('BEARISH');
    expect(res.confirmed).toBe(true);
    expect(res.valueText).toBe('-500% Sell Imbalance');
  });

  it('clamps extreme positive taker imbalance to +500% when opposite flow is zero', () => {
    const now = Date.now();
    engine.processTrade(5000, false, now, 100);

    const res = engine.evaluateL2(100, now + 20);
    expect(res.bias).toBe('BULLISH');
    expect(res.confirmed).toBe(true);
    expect(res.valueText).toBe('+500% Buy Imbalance');
  });

  it('clamps extreme L2 book depth imbalance to [-500%, +500%]', () => {
    const now = Date.now();
    engine.updateDepth([[100, 0.001]], [[101, 10000]]);

    const res = engine.evaluateL2(100, now);
    expect(res.bias).toBe('BEARISH');
    expect(res.confirmed).toBe(true);
    expect(res.valueText).toBe('-500% Sell Imbalance');
  });

  it('preserves moderate imbalance percentages within [-500%, +500%]', () => {
    const now = Date.now();
    engine.processTrade(40, false, now, 100);
    engine.processTrade(10, true, now + 10, 100);

    const res = engine.evaluateL2(100, now + 20);
    expect(res.bias).toBe('BULLISH');
    expect(res.confirmed).toBe(true);
    expect(res.valueText).toBe('+300% Buy Imbalance');
  });
});

describe('OrderFlowEngine — v2.23 Microstructure Metrics (VPIN, Delta-OFI, Kyle lambda, Thin Book)', () => {
  it('computes VPIN across proportional bucket splits, stays cold until 10 buckets, and guards zero-variance Kyle lambda', () => {
    const engine = new OrderFlowEngine();
    // Cold start (< 10 buckets)
    engine.processTrade(1, false, 1000, 100);
    const cold = engine.getMicrostructureMetrics();
    expect(cold.vpinWarm).toBe(false);
    expect(cold.vpin).toBe(0);
    expect(Number.isFinite(cold.kylesLambda)).toBe(true);
    expect(cold.kylesLambda).toBe(0);

    // Fill >= 10 buy-only buckets (setRolling24hQuoteVolume(2_000_000) -> V_bucket = 10,000)
    engine.setRolling24hQuoteVolume(2_000_000);
    for (let i = 0; i < 12; i++) {
      engine.processTrade(100, false, 2000 + i * 100, 100 + i * 0.01); // 10,000+ quote each
    }
    const warm = engine.getMicrostructureMetrics();
    expect(warm.vpinWarm).toBe(true);
    expect(warm.vpin).toBeCloseTo(1.0, 2);
    expect(Number.isFinite(warm.kylesLambda)).toBe(true);
  });

  it('splits a single large aggTrade proportionally across multiple VPIN buckets without losing volume', () => {
    const engine = new OrderFlowEngine();
    engine.setRolling24hQuoteVolume(2_000_000); // V_bucket = 10,000
    // One massive buy trade of 150,000 quote volume (15 buckets)
    engine.processTrade(1500, false, 1000, 100);
    const metrics = engine.getMicrostructureMetrics();
    expect(metrics.vpinWarm).toBe(true);
    expect(metrics.vpin).toBeCloseTo(1.0, 2);

    // Now add balanced sell volume of 150,000 quote volume (15 more buckets) -> 15 buy buckets + 15 sell buckets, still each bucket is pure buy or pure sell -> VPIN = 1.0
    // Instead, test mixed within same bucket: 5,000 buy + 5,000 sell = 10,000 -> |5000 - 5000| = 0 imbalance
    const balancedEngine = new OrderFlowEngine();
    balancedEngine.setRolling24hQuoteVolume(2_000_000); // V_bucket = 10,000
    for (let i = 0; i < 12; i++) {
      balancedEngine.processTrade(50, false, 1000 + i * 200, 100); // 5,000 buy
      balancedEngine.processTrade(50, true, 1100 + i * 200, 100);  // 5,000 sell
    }
    const balanced = balancedEngine.getMicrostructureMetrics();
    expect(balanced.vpinWarm).toBe(true);
    expect(balanced.vpin).toBeCloseTo(0.0, 2);
  });

  it('returns kylesLambda = 0 when price is constant or signed-volume variance is zero', () => {
    const engine = new OrderFlowEngine();
    for (let i = 0; i < 20; i++) {
      // Identical price AND identical signed quote volume -> Var === 0 and Cov === 0
      engine.processTrade(10, false, 1000 + i * 100, 100);
    }
    const metrics = engine.getMicrostructureMetrics();
    expect(metrics.kylesLambda).toBe(0);
    expect(Number.isNaN(metrics.kylesLambda)).toBe(false);
  });

  it('computes positive deltaOfi on bid queue additions and detects thin book when depth drops below 50% of median', () => {
    const engine = new OrderFlowEngine();
    // Establish median depth around 10,000 USD
    for (let i = 0; i < 10; i++) {
      engine.updateDepth([[100, 50]], [[101, 50]]); // 5000 + 5050 = 10,050 USD
    }
    // Bid queue grows at same price -> positive OFI
    engine.updateDepth([[100, 100]], [[101, 50]]);
    const thick = engine.getMicrostructureMetrics();
    expect(thick.deltaOfi).toBeGreaterThan(0);
    expect(thick.isThinBook).toBe(false);

    // Book suddenly thins to < 50% of median (e.g. 1,000 USD)
    engine.updateDepth([[100, 5]], [[101, 5]]);
    const thin = engine.getMicrostructureMetrics();
    expect(thin.isThinBook).toBe(true);
  });
});
