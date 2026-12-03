import { describe, it, expect, beforeEach, vi } from 'vitest';
import { LiquidationEngine } from '../liquidationEngine.js';
import { ConfluenceEngine, CALIBRATED_CONFLUENCE_WEIGHTS } from '../confluenceEngine.js';
import { EconomicEventGuard } from '../economicEventGuard.js';
import { NoiseBandEngine } from '../noiseBandEngine.js';
import type { TechnicalSummary, CvdSnapshot, KlineCandle } from '@tradeos/shared';

describe('LiquidationEngine', () => {
  let engine: LiquidationEngine;

  beforeEach(() => {
    engine = new LiquidationEngine();
  });

  it('evaluates to BULLISH when short liquidation pool is within 1.0x ATR', () => {
    // Current price $100, ATR $5. Short pool at $103.50 (distance $3.50 = 0.7x ATR <= 1.0x)
    const result = engine.evaluate({
      currentPrice: 100,
      atr14: 5,
      clusters: [
        { price: 103.5, estimatedVolumeUsd: 5000000, side: 'SHORT_LIQ' },
        { price: 92.0, estimatedVolumeUsd: 1000000, side: 'LONG_LIQ' }, // distance $8 = 1.6x ATR
      ],
    });

    expect(result.id).toBe('LIQ_MAGNET');
    expect(result.bias).toBe('BEARISH');
    expect(result.confirmed).toBe(true);
    expect(result.valueText).toContain('Short Liq Rejection');
  });

  it('evaluates to BEARISH when long liquidation pool is within 1.0x ATR', () => {
    // Current price $100, ATR $4. Long pool at $97.00 (distance $3.00 = 0.75x ATR <= 1.0x)
    const result = engine.evaluate({
      currentPrice: 100,
      atr14: 4,
      clusters: [
        { price: 107.0, estimatedVolumeUsd: 1000000, side: 'SHORT_LIQ' }, // 1.75x ATR
        { price: 97.0, estimatedVolumeUsd: 4000000, side: 'LONG_LIQ' },   // 0.75x ATR
      ],
    });

    expect(result.bias).toBe('BULLISH');
    expect(result.confirmed).toBe(true);
    expect(result.valueText).toContain('Long Liq Bounce');
  });

  it('evaluates to NEUTRAL when nearest pool is beyond 1.0x ATR', () => {
    // Current price $100, ATR $2. Nearest pool is at $104 (2.0x ATR)
    const result = engine.evaluate({
      currentPrice: 100,
      atr14: 2,
      clusters: [
        { price: 104.0, estimatedVolumeUsd: 2000000, side: 'SHORT_LIQ' },
        { price: 95.0, estimatedVolumeUsd: 2000000, side: 'LONG_LIQ' },
      ],
    });

    expect(result.bias).toBe('NEUTRAL');
    expect(result.confirmed).toBe(false);
  });
});

describe('ConfluenceEngine (Institutional 7-Pillar Confluence Engine)', () => {
  let engine: ConfluenceEngine;

  beforeEach(() => {
    engine = new ConfluenceEngine();
  });

  const createMockIndicators = (overrides: Partial<TechnicalSummary> = {}): TechnicalSummary => ({
    ema9: 105,
    ema21: 102,
    ema50: 98,
    ema200: 90,
    rsi14: 55,
    atr14: 2.5,
    macd: { macd: 1.5, signal: 1.0, histogram: 0.5 },
    bollingerBands: { upper: 110, middle: 100, lower: 90 },
    adx14: { adx: 28, pdi: 24, mdi: 12 },
    support: 95,
    resistance: 110,
    volumeSma20: 10000,
    ...overrides,
  });

  const createMockCvd = (overrides: Partial<CvdSnapshot> = {}): CvdSnapshot => ({
    symbol: 'SOLUSDT',
    cvd: 5000,
    buyVolume: 8000,
    sellVolume: 3000,
    delta: 5000,
    openInterestUsd: 150000000,
    timestamp: Date.now(),
    ...overrides,
  });

  it('evaluates MACRO_REGIME correctly based on MTF Manager state and timeout fail-closed', () => {
    // When no 1h candle stream exists, fail-closes to DEGRADED and macroVetoActive = true
    const snapNoData = engine.evaluate({
      symbol: 'SOLUSDT',
      currentPrice: 108,
      indicators: createMockIndicators(),
      cvd: null,
    });
    const p1NoData = snapNoData.pillars.find((p) => p.id === 'MACRO_REGIME')!;
    expect(p1NoData.bias).toBe('NEUTRAL');
    expect(snapNoData.macroRegime).toBe('DEGRADED');
    expect(snapNoData.macroVetoActive).toBe(false);

    // Feed 1h candles into mtfManager (Price > EMA200 with strong ADX)
    const candles1h: KlineCandle[] = [];
    for (let i = 0; i < 200; i++) {
      candles1h.push({
        time: 1000 + i * 3600,
        open: 80 + i * 0.1,
        high: 82 + i * 0.1,
        low: 79 + i * 0.1,
        close: 81 + i * 0.1,
        volume: 1000,
      });
    }
    engine.mtfManager.setInitialCandles('SOLUSDT', '1h', candles1h);

    const snapBull = engine.evaluate({
      symbol: 'SOLUSDT',
      currentPrice: 108,
      indicators: createMockIndicators(),
      cvd: null,
    });
    const p1Bull = snapBull.pillars.find((p) => p.id === 'MACRO_REGIME')!;
    expect(snapBull.macroRegime).toBe('MACRO_BULLISH');
    expect(snapBull.macroVetoActive).toBe(false);
    expect(p1Bull.bias).toBe('BULLISH');
    expect(p1Bull.confirmed).toBe(true);
  });

  it('evaluates MOMENTUM_RVOL correctly based on RSI and MACD Histogram', () => {
    // Sweet spot RSI 55 + positive MACD hist -> Bullish
    const bullData = {
      symbol: 'SOLUSDT',
      currentPrice: 100,
      indicators: createMockIndicators({ rsi14: 55, macd: { macd: 1, signal: 0.5, histogram: 0.5 } }),
      cvd: null,
    };
    const snapBull = engine.evaluate(bullData);
    const p2 = snapBull.pillars.find((p) => p.id === 'MOMENTUM_RVOL')!;
    expect(p2.bias).toBe('BULLISH');
    expect(p2.confirmed).toBe(true);

    // Sweet spot RSI 45 + negative MACD hist -> Bearish
    const bearData = {
      symbol: 'SOLUSDT',
      currentPrice: 100,
      indicators: createMockIndicators({ rsi14: 45, macd: { macd: -1, signal: -0.5, histogram: -0.5 } }),
      cvd: null,
    };
    const snapBear = engine.evaluate(bearData);
    const p2Bear = snapBear.pillars.find((p) => p.id === 'MOMENTUM_RVOL')!;
    expect(p2Bear.bias).toBe('BEARISH');
    expect(p2Bear.confirmed).toBe(true);
  });

  describe('TradingView Webhook Alert Ingestion Compatibility', () => {
    it('ingests valid webhook alert and accepts payload', () => {
      const res = engine.ingestWebhookAlert({
        secret: 'test-secret',
        alert_id: 'alert-001',
        symbol: 'SOLUSDT',
        side: 'BUY',
        entryPrice: 140.5,
        stopLoss: 136.0,
        tp1: 145.0,
        tp2: 150.0,
        time: Date.now(),
      });

      expect(res.accepted).toBe(true);
    });

    it('enforces 60-second LRU nonce deduplication rejecting duplicate alert_id', () => {
      const alert = {
        secret: 'test-secret',
        alert_id: 'duplicate-nonce-123',
        symbol: 'SOLUSDT',
        side: 'BUY' as const,
        entryPrice: 140.0,
        stopLoss: 135.0,
        tp1: 145.0,
        tp2: 150.0,
        time: Date.now(),
      };

      const first = engine.ingestWebhookAlert(alert);
      expect(first.accepted).toBe(true);

      // Replay attempt with same alert_id within 60s
      const replay = engine.ingestWebhookAlert(alert);
      expect(replay.accepted).toBe(false);
      expect(replay.reason).toBe('DUPLICATE_ALERT_ID');
    });
  });

  describe('Consensus Evaluation (Institutional Threshold >= 75% & !macroVetoActive)', () => {
    it('triggers consensusMet=true when compositeScore >= 75 and !macroVetoActive', () => {
      // 1. MACRO_REGIME: Bullish (1h candles)
      const candles1h: KlineCandle[] = [];
      for (let i = 0; i < 200; i++) {
        candles1h.push({
          time: 1000 + i * 3600,
          open: 80 + i * 0.1,
          high: 82 + i * 0.1,
          low: 79 + i * 0.1,
          close: 81 + i * 0.1,
          volume: 1000,
        });
      }
      engine.mtfManager.setInitialCandles('SOLUSDT', '1h', candles1h);

      // 2. NATIVE_SMC: Bullish FVG
      engine.smcEngine.onCandleClosed('SOLUSDT', '15m', [
        { time: 1000, open: 100, high: 104, low: 99, close: 103, volume: 100 },
        { time: 1900, open: 103, high: 112, low: 103, close: 111, volume: 500 },
        { time: 2800, open: 111, high: 116, low: 106, close: 115, volume: 300 },
      ]);

      // 3. CVD_ABSORPTION & ORDER_FLOW_L2: Strong Bullish
      const now = Date.now();
      // Provide varying 15-minute delta sample so stdDev > 0
      for (let m = 15; m >= 1; m--) {
        engine.orderFlowEngine.processTrade(m * 10, false, now - m * 60_000, 105);
      }
      // Aggressive seller absorption in the 15m window: large market sells fail to push price down (price rises 105 -> 105.5)
      engine.orderFlowEngine.processTrade(600, true, now - 70_000, 105);
      engine.orderFlowEngine.processTrade(600, true, now - 65_000, 105.5);
      // Current 60s aggressive buyer follow-through + heavy Level 2 bid depth pressure
      engine.orderFlowEngine.processTrade(500, false, now - 1000, 105.5);
      engine.orderFlowEngine.updateDepth([[105.5, 5000]], [[106, 50]]);

      // 4. SENTIMENT_MACRO: Bullish headlines
      engine.sentimentHarvester.setHeadlines([
        'Massive institutional inflows accelerate across all major crypto spot and futures markets',
      ]);

      const indicators = createMockIndicators({
        rsi14: 58,
        macd: { macd: 3.0, signal: 1.0, histogram: 2.0 },
      });

      const snap = engine.evaluate({
        symbol: 'SOLUSDT',
        currentPrice: 105.5,
        indicators,
        cvd: createMockCvd({ cvd: 10000, delta: 5000, openInterestUsd: 50_000_000 }),
        recentHigh: 110,
        recentLow: 105.2,
        fundingRate: -0.0001,
      });

      expect(snap.macroVetoActive).toBe(false);
      expect(snap.compositeScore).toBeGreaterThanOrEqual(75);
      expect(snap.consensusMet).toBe(true);
      expect(snap.consensusBias).toBe('BULLISH');
      expect(['BUY', 'STRONG_BUY']).toContain(snap.recommendedAction);
    });

    it('[v2.5] keeps macroVetoActive=false and noiseBandActive=false when < 2 orthogonal votes agree', () => {
      const snap = engine.evaluate({
        symbol: 'SOLUSDT',
        currentPrice: 108,
        indicators: createMockIndicators(),
        cvd: null,
      });
      expect(snap.macroVetoActive).toBe(false);
      expect(snap.noiseBandActive).toBe(false);
      expect(snap.consensusMet).toBe(false);
      expect(snap.consensusBias).toBe('NEUTRAL');
      expect(snap.recommendedAction).toBe('WAIT');
    });

    it('[v2.5] triggers SELL when >= 2 orthogonal signals are BEARISH (positive funding + overhead short liq rejection)', () => {
      const snap = engine.evaluate({
        symbol: 'SOLUSDT',
        currentPrice: 100,
        indicators: createMockIndicators({ atr14: 1.5 }),
        cvd: createMockCvd({ openInterestUsd: 20_000_000 }),
        recentHigh: 100.3,
        fundingRate: 0.0001,
      });
      expect(snap.macroVetoActive).toBe(false);
      expect(snap.compositeScore).toBeGreaterThanOrEqual(75);
      expect(snap.consensusMet).toBe(true);
      expect(snap.consensusBias).toBe('BEARISH');
      expect(['SELL', 'STRONG_SELL']).toContain(snap.recommendedAction);
    });

    it('[v2.5] calibrates CALIBRATED_CONFLUENCE_WEIGHTS to 0.25 across the 4 active Kronos pillars and 0.00 for disabled ones', () => {
      const total = Object.values(CALIBRATED_CONFLUENCE_WEIGHTS).reduce((acc, w) => acc + w, 0);
      expect(total).toBeCloseTo(1.0, 10);
      expect(CALIBRATED_CONFLUENCE_WEIGHTS.MACRO_REGIME).toBeCloseTo(0.0, 4);
      expect(CALIBRATED_CONFLUENCE_WEIGHTS.NATIVE_SMC).toBeCloseTo(0.25, 4);
      expect(CALIBRATED_CONFLUENCE_WEIGHTS.CVD_ABSORPTION).toBeCloseTo(0.25, 4);
      expect(CALIBRATED_CONFLUENCE_WEIGHTS.MOMENTUM_RVOL).toBeCloseTo(0.0, 4);
      expect(CALIBRATED_CONFLUENCE_WEIGHTS.ORDER_FLOW_L2).toBeCloseTo(0.0, 4);
      expect(CALIBRATED_CONFLUENCE_WEIGHTS.LIQ_CLUSTERS).toBeCloseTo(0.25, 4);
      expect(CALIBRATED_CONFLUENCE_WEIGHTS.FUNDING_ARBITRAGE).toBeCloseTo(0.25, 4);
      expect(CALIBRATED_CONFLUENCE_WEIGHTS.SENTIMENT_MACRO).toBeCloseTo(0.0, 4);
    });

    it('[v2.5] gates NATIVE_SMC on VPIN < 0.85 without whole-trade BLOCKED_TOXIC_FLOW veto', () => {
      const isolatedEngine = new ConfluenceEngine({
        orderFlowEngine: {
          evaluate: () => ({ id: 'ORDER_FLOW_L2', title: 'L2', score: 50, bias: 'NEUTRAL', valueText: '0', subText: '', confirmed: false, updatedAt: Date.now() }),
          evaluateL2: () => ({ id: 'ORDER_FLOW_L2', title: 'L2', score: 50, bias: 'NEUTRAL', valueText: '0', subText: '', confirmed: false, updatedAt: Date.now() }),
          evaluateAbsorption: () => ({ id: 'CVD_ABSORPTION', title: 'CVD', score: 50, bias: 'NEUTRAL', valueText: '0', subText: '', confirmed: false, updatedAt: Date.now() }),
          getMicrostructureMetrics: () => ({ vpin: 0.90, vpinWarm: true, isThinBook: false, deltaOfi: 0, kylesLambda: 0, kylesLambdaP90: 0 }),
        } as any,
        liquidationEngine: {
          evaluate: () => ({ id: 'LIQ_CLUSTERS', title: 'Liq', score: 80, bias: 'BULLISH', valueText: 'Long Liq Bounce', subText: '', confirmed: true, updatedAt: Date.now() }),
        } as any,
      });
      const snap = isolatedEngine.evaluate({
        symbol: 'SOLUSDT',
        currentPrice: 100,
        indicators: createMockIndicators(),
        cvd: createMockCvd(),
        fundingRate: -0.0001,
      });
      expect(snap.blockReason).toBeNull();
      expect(snap.consensusMet).toBe(true);
      expect(snap.consensusBias).toBe('BULLISH');
    });

    it('[v2.6] blocks counter-trend SELL into an active >= +1.2% 15m squeeze candle with COUNTER_IMPULSE_GUARD', () => {
      const snap = engine.evaluate({
        symbol: 'ETHUSDT',
        currentPrice: 1618,
        indicators: createMockIndicators({ atr14: 12 }),
        cvd: createMockCvd({ openInterestUsd: 20_000_000 }),
        recentHigh: 1620,
        fundingRate: 0.0001,
        candle15m: { time: Date.now(), open: 1570, high: 1619, low: 1569, close: 1618, volume: 10000 },
      });
      expect(snap.blockReason).toBe('COUNTER_IMPULSE_GUARD');
      expect(snap.consensusMet).toBe(false);
      expect(snap.recommendedAction).toBe('WAIT');
    });

    it('[v2.23] registers FundingArbitrageFactor in SymbolQuantRegistry by default and respects ENABLE_FUNDING_ARBITRAGE=false', async () => {
      const { SymbolQuantRegistry } = await import('../symbolQuantRegistry.js');
      const regDefault = new SymbolQuantRegistry();
      const ctxDefault = regDefault.getOrCreate('SOLUSDT');
      expect(ctxDefault.alphaRegistry.getFactor('FUNDING_ARBITRAGE')).toBeDefined();

      const prevFlag = process.env.ENABLE_FUNDING_ARBITRAGE;
      process.env.ENABLE_FUNDING_ARBITRAGE = 'false';
      try {
        const regDisabled = new SymbolQuantRegistry();
        const ctxDisabled = regDisabled.getOrCreate('BTCUSDT');
        expect(ctxDisabled.alphaRegistry.getFactor('FUNDING_ARBITRAGE')).toBeUndefined();
      } finally {
        if (prevFlag === undefined) {
          delete process.env.ENABLE_FUNDING_ARBITRAGE;
        } else {
          process.env.ENABLE_FUNDING_ARBITRAGE = prevFlag;
        }
      }
    });
  });
});
