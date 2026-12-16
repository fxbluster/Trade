import type {
  ConfluenceSnapshot,
  KlineCandle,
  TechnicalSummary,
} from '@tradeos/shared';
import { DEFAULT_SYMBOL_RULES } from '../exchange/binanceClient.js';
import type { SymbolPrecisionRule } from '../exchange/bybitClient.js';
import type { ShadowArenaService } from '../services/shadowArenaService.js';
import { calculateIndicators } from './indicators.js';
import type { HierarchicalMtfManager } from './hierarchicalMtfManager.js';
import type { SymbolQuantContext } from './symbolQuantRegistry.js';
import type { DepthLevel } from './orderFlowEngine.js';

export interface EvaluateSymbolTickInput {
  symbol: string;
  evalPrice: number;
  nowMs: number;
  ctx: SymbolQuantContext;
  mtfManager: HierarchicalMtfManager;
  vwap?: number;
  fundingRate?: number;
  spotPrice?: number;
  depth?: { bids: DepthLevel[]; asks: DepthLevel[] };
  symbolRules?: Record<string, SymbolPrecisionRule>;
  candles1mFallback?: KlineCandle[];
  requireWarmCandles?: boolean;
}

export interface EvaluatedSymbolTick {
  symbol: string;
  evalPrice: number;
  nowMs: number;
  tickSize: number;
  ind1m: TechnicalSummary | null;
  ind15m: TechnicalSummary | null;
  atr: number;
  candle15m?: KlineCandle;
  prevCandle15m?: KlineCandle;
  snapshot: ConfluenceSnapshot;
  depth: { bids: DepthLevel[]; asks: DepthLevel[] };
  liquidationClusters: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>;
  fundingRate?: number;
}

export interface ShadowArenaDispatchOptions {
  shouldDeferEntry?: (symbol: string, score: number, nowMs?: number) => boolean;
  eventBlackoutActive?: boolean;
  entryIsMaker?: boolean;
  omitDepthForArena?: boolean;
  tickMicro?: {
    low?: number;
    high?: number;
    buyVol?: number;
    sellVol?: number;
    bestBid?: number;
    bestAsk?: number;
  };
}

export function resolveSymbolTickSize(
  symbol: string,
  symbolRules?: Record<string, SymbolPrecisionRule>
): number {
  const sym = symbol.toUpperCase();
  return symbolRules?.[sym]?.tickSize ?? DEFAULT_SYMBOL_RULES[sym]?.tickSize ?? 0.01;
}

export function evaluateSymbolTick(input: EvaluateSymbolTickInput): EvaluatedSymbolTick | null {
  const sym = input.symbol.toUpperCase();
  const mtf1m = input.mtfManager.getCandles(sym, '1m');
  const c1m = mtf1m.length > 0 ? mtf1m : (input.candles1mFallback ?? []);
  const c15m = input.mtfManager.getCandles(sym, '15m');

  if (input.requireWarmCandles && (c1m.length < 20 || c15m.length < 15)) {
    return null;
  }

  const tickSize = resolveSymbolTickSize(sym, input.symbolRules);
  const ind1m = c1m.length > 0 ? calculateIndicators(c1m, tickSize) : null;
  const ind15m = c15m.length >= 15 ? calculateIndicators(c15m, tickSize) : null;
  const recent1m = c1m.slice(-20);
  const recentHigh =
    recent1m.length > 0 ? Math.max(...recent1m.map((c) => c.high)) : undefined;
  const recentLow =
    recent1m.length > 0 ? Math.min(...recent1m.map((c) => c.low)) : undefined;
  const candle15m = c15m.length > 0 ? c15m[c15m.length - 1] : undefined;
  const prevCandle15m = c15m.length >= 2 ? c15m[c15m.length - 2] : undefined;
  const depth = input.depth ?? input.ctx.confluenceEngine.orderFlowEngine.getDepth();
  const cvdSnap = input.ctx.cvdEngine.getSnapshot(input.nowMs);

  const snapshot = input.ctx.confluenceEngine.evaluate({
    symbol: sym,
    currentPrice: input.evalPrice,
    indicators: ind1m,
    indicators15m: ind15m,
    cvd: cvdSnap,
    recentHigh,
    recentLow,
    candle15m,
    prevCandle15m,
    candles: c15m,
    vwap: input.vwap,
    fundingRate: input.fundingRate,
    spotPrice: input.spotPrice,
    depth: depth.bids.length > 0 || depth.asks.length > 0 ? depth : undefined,
    timestamp: input.nowMs,
  });

  const atr = ind15m?.atr14 ?? ind1m?.atr14 ?? input.evalPrice * 0.005;
  const liquidationClusters = input.ctx.confluenceEngine.liquidationEngine.projectClusters(
    input.evalPrice,
    100_000_000
  );

  return {
    symbol: sym,
    evalPrice: input.evalPrice,
    nowMs: input.nowMs,
    tickSize,
    ind1m,
    ind15m,
    atr,
    candle15m,
    prevCandle15m,
    snapshot,
    depth,
    liquidationClusters,
    fundingRate: input.fundingRate,
  };
}

export function tickShadowArenaForEvaluation(
  evaluated: EvaluatedSymbolTick,
  shadowArenaService: ShadowArenaService,
  options: ShadowArenaDispatchOptions = {}
): void {
  shadowArenaService.onTick({
    symbol: evaluated.symbol,
    markPrice: evaluated.evalPrice,
    atr: evaluated.atr,
    candle15m: evaluated.candle15m,
    confluenceSnapshot: evaluated.snapshot,
    liquidationClusters: evaluated.liquidationClusters,
    depth: options.omitDepthForArena ? undefined : evaluated.depth,
    shouldDeferEntry: options.shouldDeferEntry,
    eventBlackoutActive: Boolean(
      options.eventBlackoutActive || evaluated.snapshot.eventBlackoutActive
    ),
    fundingRate: evaluated.fundingRate,
    entryIsMaker: options.entryIsMaker,
    tickMicro: options.tickMicro,
    nowMs: evaluated.nowMs,
  });
}

export function evaluateAndTickShadowArena(
  input: EvaluateSymbolTickInput,
  shadowArenaService: ShadowArenaService,
  dispatchOptions: ShadowArenaDispatchOptions = {}
): EvaluatedSymbolTick | null {
  const evaluated = evaluateSymbolTick(input);
  if (!evaluated) return null;
  tickShadowArenaForEvaluation(evaluated, shadowArenaService, dispatchOptions);
  return evaluated;
}
