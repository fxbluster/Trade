import type { TradeSide, ChasingOrderState, ChasingStatus } from '@tradeos/shared';
import { PostOnlyRejectedError, type BrokerAdapter } from '../exchange/broker.js';
import {
  BinanceApiError,
  DEFAULT_SYMBOL_RULES,
  snapPriceToTick,
  snapQuantityToStep,
} from '../exchange/binanceClient.js';

function isPostOnlyRejectError(err: unknown): boolean {
  return (
    err instanceof PostOnlyRejectedError ||
    (err instanceof BinanceApiError && err.code === -5022)
  );
}

export interface ChasingEngineOptions {
  /** Minimum ms between order amendments (default 250) */
  debouncMs?: number;
  /** Max amendments per order before abort (default 10) */
  maxAmendments?: number;
  /** Hard timeout ms for the full chasing session (default 15000) */
  timeoutMs?: number;
  /** Max price deviation % from anchor price before abort (default 0.002 = 0.20%) */
  maxDeviationPct?: number;
  /** Token bucket: max amendments per second (default 5) */
  maxAmendPerSec?: number;
  /** Tick size for penny-jumping (default 0.01) */
  tickSize?: number;
  /** Passive offset in ticks behind BBO on GTX Post-Only orders to avoid crossing spread (default 1) */
  passiveOffsetTicks?: number;
  /** Injectable clock for deterministic virtual-time testing (default Date.now) */
  nowFn?: () => number;
  /** Injectable sleep for deterministic virtual-time testing (default setTimeout) */
  sleepFn?: (ms: number) => Promise<void>;
}

/**
 * Shared Maker Post-Only (GTX) target price formula used by both ChasingExecutionEngine (Live)
 * and SlugExecutionEngine / SlugsService (Virtual & TWIN).
 * Joins BBO (0 ticks) when spread >= 2 ticks (unless passiveOffsetTicks is explicitly forced),
 * otherwise steps passiveOffsetTicks behind BBO, snapped to tickSize.
 */
export function computeMakerChasePrice(
  side: TradeSide,
  bbo: { bestBid: number; bestAsk: number },
  tickSize: number,
  passiveOffsetTicks: number = 1,
  forcePassiveOffset: boolean = false
): number {
  const safeTick = Number.isFinite(tickSize) && tickSize > 0 ? tickSize : 0.01;
  const spreadTicks = Math.round((bbo.bestAsk - bbo.bestBid) / safeTick);
  const effTicks = !forcePassiveOffset && spreadTicks >= 2 ? 0 : Math.max(0, Math.round(passiveOffsetTicks));
  const offset = effTicks * safeTick;
  if (side === 'BUY') {
    const raw = Math.max(safeTick, Math.min(bbo.bestBid - offset, bbo.bestAsk - offset));
    return snapPriceToTick(raw, safeTick);
  }
  const raw = Math.max(bbo.bestAsk + offset, bbo.bestBid + offset);
  return snapPriceToTick(raw, safeTick);
}

export interface DepthSnapshot {
  bestBid: number;
  bestAsk: number;
}

export interface ChasingResult {
  orderId: string;
  status: 'FILLED' | 'CANCELLED' | 'TIMEOUT' | 'ABORTED';
  fillPrice?: number;
  fillQty?: number;
  amendCount: number;
  feeSavedUsd?: number;
}

export type CheckFillResult =
  | { status: 'FILLED'; fillPrice: number; fillQty: number }
  | { status: 'TERMINAL'; reason: string }
  | null;

/**
 * Token bucket rate limiter: allows at most `capacity` tokens per second.
 */
class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly capacity: number,
    private readonly refillRatePerSec: number
  ) {
    this.tokens = capacity;
    this.lastRefill = Date.now();
  }

  consume(): boolean {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillRatePerSec);
    this.lastRefill = now;

    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

/**
 * Maker Post-Only (GTX) Limit Order Chasing Engine.
 *
 * Penny-jumps inside the BBO spread, amends in-flight via broker.modifyOrder,
 * and enforces debounce, token-bucket rate limiting, 0.20% runaway guard,
 * 15s timeout, and 10-amendment cap.
 */
export class ChasingExecutionEngine {
  private readonly debouncMs: number;
  private readonly maxAmendments: number;
  private readonly timeoutMs: number;
  private readonly maxDeviationPct: number;
  private readonly tickSize: number;
  private readonly hasExplicitTickSize: boolean;
  private readonly passiveOffsetTicks: number;
  private readonly hasExplicitPassiveOffset: boolean;
  private readonly bucket: TokenBucket;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private state: ChasingOrderState | null = null;
  private onStateUpdate?: (state: ChasingOrderState) => void;

  constructor(
    private broker: BrokerAdapter,
    options: ChasingEngineOptions = {}
  ) {
    this.debouncMs = options.debouncMs ?? 250;
    this.maxAmendments = options.maxAmendments ?? 15;
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.maxDeviationPct = options.maxDeviationPct ?? 0.002;
    this.hasExplicitTickSize = options.tickSize !== undefined;
    this.tickSize = options.tickSize ?? 0.01;
    this.hasExplicitPassiveOffset = options.passiveOffsetTicks !== undefined;
    this.passiveOffsetTicks = Math.max(0, Math.round(options.passiveOffsetTicks ?? 1));
    const ratePerSec = options.maxAmendPerSec ?? 5;
    this.bucket = new TokenBucket(ratePerSec, ratePerSec);
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? sleep;
  }

  /** Hot-swap active broker adapter when switching between BINANCE_DEMO and LOCAL_PAPER */
  setBroker(broker: BrokerAdapter): void {
    this.broker = broker;
  }

  /** Register optional state update callback */
  setOnStateUpdate(cb: (state: ChasingOrderState) => void): void {
    this.onStateUpdate = cb;
  }

  /** Current chasing state snapshot */
  getState(): ChasingOrderState | null {
    return this.state;
  }

  /** Configured tick size for penny-jump distance calculations */
  getTickSize(symbol?: string): number {
    return symbol ? this.resolveTickSize(symbol) : this.tickSize;
  }

  /**
   * Resolves the effective tickSize for a symbol:
   * respects explicit constructor tickSize, otherwise checks broker exchangeInfo rules
   * and falls back to DEFAULT_SYMBOL_RULES (e.g. BTCUSDT: 0.1, ETHUSDT/SOLUSDT: 0.01, XRPUSDT: 0.0001).
   */
  resolveTickSize(symbol: string): number {
    if (this.hasExplicitTickSize) {
      return this.tickSize;
    }
    const symUpper = symbol.toUpperCase();
    const directRules = this.broker.getSymbolRules?.(symUpper);
    if (directRules && Number.isFinite(directRules.tickSize) && directRules.tickSize > 0) {
      return directRules.tickSize;
    }
    const brokerClient = (this.broker as any)?.client;
    if (brokerClient && typeof brokerClient.getSymbolRules === 'function') {
      const rules = brokerClient.getSymbolRules(symUpper);
      if (rules && Number.isFinite(rules.tickSize) && rules.tickSize > 0) {
        return rules.tickSize;
      }
    }
    return DEFAULT_SYMBOL_RULES[symUpper]?.tickSize ?? this.tickSize;
  }

  /**
   * Resolves the effective stepSize for a symbol from broker exchangeInfo rules or defaults.
   */
  resolveStepSize(symbol: string): number {
    const symUpper = symbol.toUpperCase();
    const directRules = this.broker.getSymbolRules?.(symUpper);
    if (directRules && Number.isFinite(directRules.stepSize) && directRules.stepSize > 0) {
      return directRules.stepSize;
    }
    const brokerClient = (this.broker as any)?.client;
    if (brokerClient && typeof brokerClient.getSymbolRules === 'function') {
      const rules = brokerClient.getSymbolRules(symUpper);
      if (rules && Number.isFinite(rules.stepSize) && rules.stepSize > 0) {
        return rules.stepSize;
      }
    }
    return DEFAULT_SYMBOL_RULES[symUpper]?.stepSize ?? 0.001;
  }

  /**
   * Resolves effective passive offset ticks: when spread >= 2 ticks (unless passiveOffsetTicks was
   * explicitly overridden), join BBO at 0 ticks instead of stepping behind BBO; otherwise use passiveOffsetTicks.
   */
  private resolveEffectiveOffsetTicks(bestBid: number, bestAsk: number, tickSize: number): number {
    const spreadTicks = tickSize > 0 ? Math.round((bestAsk - bestBid) / tickSize) : 0;
    if (!this.hasExplicitPassiveOffset && spreadTicks >= 2) {
      return 0;
    }
    return this.passiveOffsetTicks;
  }

  /**
   * Compute passive GTX Post-Only target price for a BUY order, snapped cleanly to tickSize.
   * Joins BBO (0 ticks) when spread >= 3 ticks, otherwise steps passiveOffsetTicks behind bestBid.
   */
  computeTargetBuy(bestBid: number, bestAsk: number, tickSize: number = this.tickSize): number {
    return computeMakerChasePrice(
      'BUY',
      { bestBid, bestAsk },
      tickSize,
      this.passiveOffsetTicks,
      this.hasExplicitPassiveOffset
    );
  }

  /**
   * Compute passive GTX Post-Only target price for a SELL order, snapped cleanly to tickSize.
   * Joins BBO (0 ticks) when spread >= 2 ticks, otherwise steps passiveOffsetTicks behind bestAsk.
   */
  computeTargetSell(bestBid: number, bestAsk: number, tickSize: number = this.tickSize): number {
    return computeMakerChasePrice(
      'SELL',
      { bestBid, bestAsk },
      tickSize,
      this.passiveOffsetTicks,
      this.hasExplicitPassiveOffset
    );
  }

  private computeTarget(
    side: TradeSide,
    bestBid: number,
    bestAsk: number,
    tickSize: number = this.tickSize
  ): number {
    return side === 'BUY'
      ? this.computeTargetBuy(bestBid, bestAsk, tickSize)
      : this.computeTargetSell(bestBid, bestAsk, tickSize);
  }

  private emitState(): void {
    if (this.state && this.onStateUpdate) {
      this.onStateUpdate({ ...this.state });
    }
  }

  private setState(partial: Partial<ChasingOrderState>): void {
    if (this.state) {
      Object.assign(this.state, partial);
      this.emitState();
    }
  }

  /**
   * Doubles debounceMs when |kylesLambda| exceeds kylesLambdaP90 (high price-impact regime).
   */
  getEffectiveDebounceMs(kylesLambda?: number, kylesLambdaP90?: number): number {
    if (
      kylesLambda !== undefined &&
      kylesLambdaP90 !== undefined &&
      Number.isFinite(kylesLambda) &&
      Number.isFinite(kylesLambdaP90) &&
      kylesLambdaP90 > 0 &&
      Math.abs(kylesLambda) > kylesLambdaP90
    ) {
      return this.debouncMs * 2;
    }
    return this.debouncMs;
  }

  /**
   * Chase an order. Accepts a factory for fetching the current order book depth
   * and a factory for checking if the order has been filled (returns fill price/qty or null).
   *
   * @param symbol - Trading symbol (e.g. 'BTCUSDT')
   * @param side - 'BUY' | 'SELL'
   * @param quantity - Order quantity
   * @param anchorPrice - Initial mark price anchor (runaway guard reference)
   * @param getDepth - Async function returning { bestBid, bestAsk }
   * @param checkFill - Async function checking if order filled; returns { fillPrice, fillQty } or null
   * @param placeOrder - Async function to place the initial GTX limit order; returns orderId
   */
  async chase(params: {
    symbol: string;
    side: TradeSide;
    quantity: number;
    anchorPrice: number;
    getDepth: () => Promise<DepthSnapshot>;
    checkFill: (orderId: string) => Promise<CheckFillResult>;
    placeOrder: (price: number) => Promise<string>;
    kylesLambda?: number;
    kylesLambdaP90?: number;
  }): Promise<ChasingResult> {
    const { symbol, side, quantity, anchorPrice } = params;
    const effectiveDebounceMs = this.getEffectiveDebounceMs(
      params.kylesLambda,
      params.kylesLambdaP90
    );
    const startTime = this.nowFn();
    const tickSize = this.resolveTickSize(symbol);
    const stepSize = this.resolveStepSize(symbol);
    const snappedQty = snapQuantityToStep(quantity, stepSize);

    // Initial depth snapshot
    const initialDepth = await params.getDepth();
    let initialPrice = this.computeTarget(side, initialDepth.bestBid, initialDepth.bestAsk, tickSize);

    // Place initial GTX limit order (wrap in PostOnly 2-tick backoff retry)
    let orderId: string;
    try {
      orderId = await params.placeOrder(initialPrice);
    } catch (err: any) {
      if (isPostOnlyRejectError(err)) {
        const backoff = Math.max(2, this.passiveOffsetTicks) * tickSize;
        const backedOffPrice = snapPriceToTick(
          side === 'BUY' ? Math.max(tickSize, initialPrice - backoff) : initialPrice + backoff,
          tickSize
        );
        await this.sleepFn(250);
        const freshDepth = await params.getDepth();
        const requotedPrice = this.computeTarget(side, freshDepth.bestBid, freshDepth.bestAsk, tickSize);
        const retryPrice = snapPriceToTick(
          side === 'BUY'
            ? Math.min(backedOffPrice, requotedPrice)
            : Math.max(backedOffPrice, requotedPrice),
          tickSize
        );
        initialPrice = retryPrice;
        orderId = await params.placeOrder(retryPrice);
      } else {
        throw err;
      }
    }

    this.state = {
      active: true,
      orderId,
      symbol,
      side,
      anchorPrice,
      currentLimitPrice: initialPrice,
      amendCount: 0,
      startTime,
      timeoutMs: this.timeoutMs,
      status: 'CHASING',
      feeSavedUsd: 0,
    };
    this.emitState();

    let lastAmendTime = startTime;
    let currentPrice = initialPrice;
    let terminalRetriesUsed = 0;

    // Polling loop: >= 300ms intervals to stay within exchange API weight limits
    while (true) {
      await this.sleepFn(300);

      const now = this.nowFn();

      // 1. Hard timeout guard (15s)
      if (now - startTime >= this.timeoutMs) {
        return this.cancelAndCheckPartialFill(
          orderId,
          symbol,
          'TIMEOUT',
          params.checkFill
        );
      }

      // 2. Check fill or terminal exchange abort (handle async PostOnly rejection via 2-tick backoff re-place)
      let fill: CheckFillResult;
      try {
        fill = await params.checkFill(orderId);
      } catch (err: any) {
        if (isPostOnlyRejectError(err)) {
          const backoff = Math.max(2, this.passiveOffsetTicks) * tickSize;
          const backedOffPrice = snapPriceToTick(
            side === 'BUY' ? Math.max(tickSize, currentPrice - backoff) : currentPrice + backoff,
            tickSize
          );
          await this.sleepFn(250);
          const freshDepth = await params.getDepth();
          const requotedPrice = this.computeTarget(side, freshDepth.bestBid, freshDepth.bestAsk, tickSize);
          const retryPrice = snapPriceToTick(
            side === 'BUY'
              ? Math.min(backedOffPrice, requotedPrice)
              : Math.max(backedOffPrice, requotedPrice),
            tickSize
          );
          orderId = await params.placeOrder(retryPrice);
          currentPrice = retryPrice;
          lastAmendTime = Date.now();
          this.setState({
            orderId,
            amendCount: this.state!.amendCount + 1,
            currentLimitPrice: currentPrice,
            status: 'CHASING',
          });
          continue;
        }
        throw err;
      }
      if (fill) {
        if (fill.status === 'TERMINAL') {
          if (
            terminalRetriesUsed < 1 &&
            now - startTime < this.timeoutMs &&
            this.state!.amendCount < this.maxAmendments
          ) {
            terminalRetriesUsed += 1;
            await this.sleepFn(250);
            if (this.nowFn() - startTime < this.timeoutMs) {
              const freshDepth = await params.getDepth();
              const requotedPrice = this.computeTarget(side, freshDepth.bestBid, freshDepth.bestAsk, tickSize);
              const deviation = anchorPrice > 0 ? Math.abs(requotedPrice - anchorPrice) / anchorPrice : 0;
              if (deviation <= this.maxDeviationPct) {
                try {
                  orderId = await params.placeOrder(requotedPrice);
                  currentPrice = requotedPrice;
                  lastAmendTime = this.nowFn();
                  this.setState({
                    orderId,
                    amendCount: this.state!.amendCount + 1,
                    currentLimitPrice: currentPrice,
                    status: 'CHASING',
                  });
                  continue;
                } catch {
                  // Fall through to terminal CANCELLED if re-place fails
                }
              }
            }
          }
          this.setState({
            active: false,
            status: 'CANCELLED',
          });
          return {
            orderId,
            status: 'CANCELLED',
            fillQty: 0,
            amendCount: this.state!.amendCount,
          };
        }

        if (fill.status === 'FILLED') {
          this.setState({
            active: false,
            status: 'FILLED',
            currentLimitPrice: fill.fillPrice,
          });
          return {
            orderId,
            status: 'FILLED',
            fillPrice: fill.fillPrice,
            fillQty: fill.fillQty,
            amendCount: this.state!.amendCount,
          };
        }
      }

      // 3. Debounce gate
      if (now - lastAmendTime < effectiveDebounceMs) {
        continue;
      }

      // 4. Max amendment cap
      if (this.state!.amendCount >= this.maxAmendments) {
        return this.cancelAndCheckPartialFill(
          orderId,
          symbol,
          'CANCELLED',
          params.checkFill
        );
      }

      // 5. Token bucket rate limit
      if (!this.bucket.consume()) {
        continue;
      }

      // 6. Fetch new depth
      const depth = await params.getDepth();
      const newTargetPrice = this.computeTarget(side, depth.bestBid, depth.bestAsk, tickSize);

      // 7. Toxic runaway guard: max 0.20% deviation from anchor
      const deviation = Math.abs(newTargetPrice - anchorPrice) / anchorPrice;
      if (deviation > this.maxDeviationPct) {
        return this.cancelAndCheckPartialFill(
          orderId,
          symbol,
          'CANCELLED',
          params.checkFill
        );
      }

      // 8. Only amend if price actually changed
      if (Math.abs(newTargetPrice - currentPrice) < tickSize * 0.5) {
        continue;
      }

      // 9. Attempt amendment
      try {
        await broker_modifyOrder(this.broker, symbol, orderId, newTargetPrice, snappedQty, side);
        currentPrice = newTargetPrice;
        lastAmendTime = now;
        this.setState({
          amendCount: this.state!.amendCount + 1,
          currentLimitPrice: currentPrice,
          status: 'AMENDING',
        });
        // After amendment, re-emit as CHASING
        this.setState({ status: 'CHASING' });
      } catch (err: any) {
        // Post-Only would trigger as taker → back off 2+ ticks
        if (isPostOnlyRejectError(err)) {
          const backoff = Math.max(2, this.passiveOffsetTicks) * tickSize;
          const backedOffPrice = snapPriceToTick(
            side === 'BUY' ? Math.max(tickSize, currentPrice - backoff) : currentPrice + backoff,
            tickSize
          );

          // Re-fetch depth and wait 250ms before re-quoting
          await this.sleepFn(250);
          const freshDepth = await params.getDepth();
          const requeotedPrice = this.computeTarget(side, freshDepth.bestBid, freshDepth.bestAsk, tickSize);
          const retryPrice = snapPriceToTick(
            side === 'BUY'
              ? Math.min(backedOffPrice, requeotedPrice)
              : Math.max(backedOffPrice, requeotedPrice),
            tickSize
          );

          try {
            await broker_modifyOrder(this.broker, symbol, orderId, retryPrice, snappedQty, side);
            currentPrice = retryPrice;
            lastAmendTime = Date.now();
            this.setState({
              amendCount: this.state!.amendCount + 1,
              currentLimitPrice: currentPrice,
              status: 'CHASING',
            });
          } catch {
            // Ignore secondary failure
          }
        }
        // Other errors: ignore and continue
      }
    }
  }

  private async cancelAndCheckPartialFill(
    orderId: string,
    symbol: string,
    fallbackStatus: 'TIMEOUT' | 'CANCELLED',
    checkFill: (orderId: string) => Promise<CheckFillResult>
  ): Promise<ChasingResult> {
    await this.cancelOrder(orderId, symbol);
    try {
      const postCancelFill = await checkFill(orderId);
      if (postCancelFill && postCancelFill.status === 'FILLED' && postCancelFill.fillQty > 0) {
        this.setState({
          active: false,
          status: 'FILLED',
          currentLimitPrice: postCancelFill.fillPrice,
        });
        return {
          orderId,
          status: 'FILLED',
          fillPrice: postCancelFill.fillPrice,
          fillQty: postCancelFill.fillQty,
          amendCount: this.state!.amendCount,
        };
      }
    } catch {
      // Fall back to terminal status if post-cancel check fails
    }

    this.setState({ active: false, status: fallbackStatus });
    return {
      orderId,
      status: fallbackStatus,
      amendCount: this.state!.amendCount,
    };
  }

  private async cancelOrder(orderId: string, symbol: string): Promise<void> {
    try {
      await this.broker.cancelOrder(symbol, orderId, false);
    } catch {
      // best-effort cancel
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function broker_modifyOrder(
  broker: BrokerAdapter,
  symbol: string,
  orderId: string,
  price: number,
  quantity: number,
  side: TradeSide
): Promise<any> {
  if (typeof broker.modifyOrder === 'function') {
    return broker.modifyOrder(symbol, orderId, price, quantity, side);
  }
  return Promise.reject(new Error('broker.modifyOrder not implemented'));
}
