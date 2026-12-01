/**
 * SENTIMENT_MACRO Alpha Factor (5% default weight)
 *
 * Converts SentimentHarvester evaluation (funding + news sentiment) into
 * normalized alpha for AlphaRegistry Bayesian fusion.
 *
 * rawAlpha in [-1.0, +1.0]
 */

import type { DatabaseSync } from 'node:sqlite';
import type { FactorEvaluationContext, FactorOutput, KlineCandle } from '@tradeos/shared';
import type { IAlphaFactor } from '../alphaRegistry.js';

const FACTOR_ID = 'SENTIMENT_MACRO';
const FACTOR_NAME = 'Macro & Funding Sentiment';
const DEFAULT_WEIGHT = 0.05;
const HALF_LIFE_MS = 3_600_000; // 60 minutes

export class SentimentMacroFactor implements IAlphaFactor {
  readonly id = FACTOR_ID;
  readonly name = FACTOR_NAME;
  readonly defaultWeight = DEFAULT_WEIGHT;

  async initialize(_db: DatabaseSync): Promise<void> {}

  warmup(_candles: KlineCandle[]): void {}

  onCandleClosed(_candle: KlineCandle, _interval: string): void {}

  async teardown(): Promise<void> {}

  computeFactor(context: FactorEvaluationContext): FactorOutput {
    const sent = context.sentimentEvaluation;
    if (!sent || sent.bias === 'NEUTRAL') {
      return {
        factorId: FACTOR_ID,
        bias: 'NEUTRAL',
        rawAlpha: 0,
        confidence: 0,
        uncertainty: 0.5,
        halfLifeMs: HALF_LIFE_MS,
        metadata: { valueText: sent?.valueText ?? 'Neutral' },
      };
    }

    const mag = Math.max(0, Math.min(1, Math.abs(sent.score - 50) / 50));
    const rawAlpha = Number((sent.bias === 'BULLISH' ? mag : -mag).toFixed(4));
    const confidence = sent.confirmed ? Math.max(0.3, mag) : mag * 0.5;

    return {
      factorId: FACTOR_ID,
      bias: sent.bias,
      rawAlpha,
      confidence: Number(confidence.toFixed(4)),
      uncertainty: Number((1 - confidence * 0.6).toFixed(4)),
      halfLifeMs: HALF_LIFE_MS,
      metadata: { valueText: sent.valueText, confirmed: sent.confirmed },
    };
  }
}
