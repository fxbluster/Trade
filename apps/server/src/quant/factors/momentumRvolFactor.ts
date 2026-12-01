/**
 * MOMENTUM_RVOL Alpha Factor (14% default weight)
 *
 * Evaluates 15m RSI(14) & MACD momentum (falling back to 1m indicators during
 * 15m warmup) to provide a 30–60 minute directional impulse signal.
 *
 * rawAlpha in [-1.0, +1.0]
 */

import type { DatabaseSync } from 'node:sqlite';
import type { FactorEvaluationContext, FactorOutput, KlineCandle } from '@tradeos/shared';
import type { IAlphaFactor } from '../alphaRegistry.js';

const FACTOR_ID = 'MOMENTUM_RVOL';
const FACTOR_NAME = 'Momentum & RVOL (15m)';
const DEFAULT_WEIGHT = 0.14;
const HALF_LIFE_MS = 1_800_000; // 30 minutes

export class MomentumRvolFactor implements IAlphaFactor {
  readonly id = FACTOR_ID;
  readonly name = FACTOR_NAME;
  readonly defaultWeight = DEFAULT_WEIGHT;

  async initialize(_db: DatabaseSync): Promise<void> {}

  warmup(_candles: KlineCandle[]): void {}

  onCandleClosed(_candle: KlineCandle, _interval: string): void {}

  async teardown(): Promise<void> {}

  computeFactor(context: FactorEvaluationContext): FactorOutput {
    const use15m = Boolean(
      context.indicators15m &&
        context.indicators15m.rsi14 !== null &&
        context.indicators15m.macd !== null
    );
    const ind = use15m ? context.indicators15m! : context.indicators;
    if (!ind || ind.rsi14 === null || ind.macd === null) {
      return {
        factorId: FACTOR_ID,
        bias: 'NEUTRAL',
        rawAlpha: 0,
        confidence: 0,
        uncertainty: 0.5,
        halfLifeMs: HALF_LIFE_MS,
        metadata: { horizon: use15m ? '15m' : '1m', warm: false },
      };
    }

    const rsi = ind.rsi14;
    const hist = ind.macd.histogram;
    let rawAlpha = 0;
    let bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';

    if (rsi >= 50 && hist > 0) {
      bias = 'BULLISH';
      const rsiStrength = Math.min(1, Math.max(0.2, (rsi - 50) / 25));
      rawAlpha = Number(Math.min(1, 0.4 + 0.6 * rsiStrength).toFixed(4));
    } else if (rsi <= 50 && hist < 0) {
      bias = 'BEARISH';
      const rsiStrength = Math.min(1, Math.max(0.2, (50 - rsi) / 25));
      rawAlpha = Number((-Math.min(1, 0.4 + 0.6 * rsiStrength)).toFixed(4));
    }

    const confidence = Math.abs(rawAlpha);
    return {
      factorId: FACTOR_ID,
      bias,
      rawAlpha,
      confidence,
      uncertainty: Number((1 - confidence * 0.7).toFixed(4)),
      halfLifeMs: HALF_LIFE_MS,
      metadata: {
        horizon: use15m ? '15m' : '1m',
        rsi14: Number(rsi.toFixed(2)),
        macdHistogram: Number(hist.toFixed(4)),
      },
    };
  }
}
