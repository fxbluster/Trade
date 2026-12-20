import { randomUUID } from 'node:crypto';
import type {
  AccountInfo,
  BrokerMode,
  OpenOrderInfo,
  OpenOrderRequest,
  ShadowTradeRecord,
  TradeSide,
} from '@tradeos/shared';
import {
  PostOnlyRejectedError,
  type AlgoOrderParams,
  type AlgoOrderResult,
  type BrokerAdapter,
  type OrderExecutionResult,
  type PositionInfo,
} from './broker.js';
import type { SymbolPrecisionRule } from './bybitClient.js';
import { computeDepthWalkedFillPrice, type PaperDepthSnapshot } from './localPaperAdapter.js';

export interface VirtualBbo {
  bestBid: number;
  bestAsk: number;
}

interface VirtualOrder {
  orderId: string;
  clientOrderId: string;
  symbol: string;
  side: TradeSide;
  qty: number;
  executedQty: number;
  avgPrice: number;
  limitPrice: number;
  timeInForce: 'GTC' | 'IOC' | 'FOK' | 'GTX';
  status: 'NEW' | 'FILLED' | 'REJECTED' | 'CANCELED';
  placedAt: number;
}

interface VirtualAlgoOrder {
  algoId: string;
  clientAlgoId?: string;
  symbol: string;
  side: TradeSide;
  type: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
  triggerPrice: number;
  quantity?: number;
  reduceOnly: boolean;
}

interface VirtualPosition {
  symbol: string;
  positionAmt: number; // > 0 LONG, < 0 SHORT
  entryPrice: number;
  markPrice: number;
  leverage: number;
}

export interface VirtualBrokerOptions {
  initialBalanceUsd?: number;
  ackLatencyMs?: number;
  makerFeeRate?: number;
  takerFeeRate?: number;
  stopLossSlippageBps?: number;
  watchdogSlBufferPct?: number;
  nowMs?: () => number;
}

/**
 * Deterministic in-memory BrokerAdapter for virtual Slugs and the silent TWIN.
 * Models 200ms ACK/cancel latency, PostOnly (GTX) cross-BBO rejections, and L2 depth-walk fills.
 */
export class VirtualBroker implements BrokerAdapter {
  public readonly mode: BrokerMode = 'LOCAL_PAPER';
  private walletBalance: number;
  private readonly ackLatencyMs: number;
  private readonly makerFeeRate: number;
  private readonly takerFeeRate: number;
  private readonly stopLossSlippageBps: number;
  private readonly watchdogSlBufferPct: number;
  private readonly nowFn: () => number;

  private readonly positions = new Map<string, VirtualPosition>();
  private readonly orders = new Map<string, VirtualOrder>();
  private readonly algoOrders = new Map<string, VirtualAlgoOrder>();
  private readonly marketBySymbol = new Map<
    string,
    { markPrice: number; bbo: VirtualBbo; depth: PaperDepthSnapshot | null }
  >();
  private readonly leverages = new Map<string, number>();

  constructor(opts: VirtualBrokerOptions = {}) {
    this.walletBalance = opts.initialBalanceUsd ?? 5000;
    this.ackLatencyMs = opts.ackLatencyMs ?? 200;
    this.makerFeeRate = opts.makerFeeRate ?? 0.0002;
    this.takerFeeRate = opts.takerFeeRate ?? 0.00055;
    this.stopLossSlippageBps = opts.stopLossSlippageBps ?? 2;
    this.watchdogSlBufferPct = opts.watchdogSlBufferPct ?? 0.0003;
    this.nowFn = opts.nowMs ?? (() => Date.now());
  }

  public setBalance(balanceUsd: number): void {
    if (Number.isFinite(balanceUsd) && balanceUsd > 0) {
      this.walletBalance = balanceUsd;
    }
  }

  public rehydrateFromTrades(baseBalanceUsd: number, trades: ShadowTradeRecord[]): void {
    this.positions.clear();
    this.orders.clear();
    this.algoOrders.clear();
    let bal = baseBalanceUsd;
    for (const t of trades) {
      if (t.status === 'CLOSED') {
        bal += (t.realized_pnl_usd ?? 0) - (t.fees_usd ?? 0);
      } else if (t.status === 'OPEN' || t.status === 'PARTIALLY_CLOSED') {
        bal += (t.partial_realized_pnl_usd ?? 0) - (t.fees_usd ?? 0);
        const amt = t.side === 'BUY' ? t.remaining_qty : -t.remaining_qty;
        this.positions.set(t.symbol, {
          symbol: t.symbol,
          positionAmt: amt,
          entryPrice: t.entry_price,
          markPrice: t.entry_price,
          leverage: 10,
        });
      }
    }
    this.walletBalance = Math.max(0, bal);
  }

  public forceDiscardAll(): void {
    this.positions.clear();
    this.orders.clear();
    this.algoOrders.clear();
  }

  public onMarketTick(
    symbol: string,
    markPrice: number,
    bbo: VirtualBbo,
    depth: PaperDepthSnapshot | null,
    nowMs: number = this.nowFn()
  ): void {
    const sym = symbol.toUpperCase();
    this.marketBySymbol.set(sym, { markPrice, bbo, depth });

    const pos = this.positions.get(sym);
    if (pos) {
      pos.markPrice = markPrice;
    }

    // 1. Evaluate resting limit orders once ACK latency has elapsed
    for (const ord of this.orders.values()) {
      if (ord.symbol !== sym || ord.status !== 'NEW') continue;
      if (nowMs - ord.placedAt < this.ackLatencyMs) continue;

      const touched =
        ord.side === 'BUY' ? bbo.bestAsk <= ord.limitPrice : bbo.bestBid >= ord.limitPrice;
      if (touched) {
        this.fillOrder(ord, ord.limitPrice, true);
      }
    }

    // 2. Evaluate algo SL/TP triggers against markPrice (with +-0.03% Watchdog SL parity)
    for (const algo of Array.from(this.algoOrders.values())) {
      if (algo.symbol !== sym) continue;
      const curPos = this.positions.get(sym);
      if (!curPos || Math.abs(curPos.positionAmt) <= 1e-8) {
        this.algoOrders.delete(algo.algoId);
        continue;
      }

      const isLongPos = curPos.positionAmt > 0;
      let triggered = false;
      let isStop = algo.type === 'STOP_MARKET';

      if (isStop) {
        triggered = isLongPos
          ? markPrice <= algo.triggerPrice * (1 + this.watchdogSlBufferPct)
          : markPrice >= algo.triggerPrice * (1 - this.watchdogSlBufferPct);
      } else {
        triggered = isLongPos
          ? markPrice >= algo.triggerPrice
          : markPrice <= algo.triggerPrice;
      }

      if (triggered) {
        this.algoOrders.delete(algo.algoId);
        const closeQty = Math.min(
          Math.abs(curPos.positionAmt),
          algo.quantity ?? Math.abs(curPos.positionAmt)
        );
        const slipFactor = isStop
          ? (algo.side === 'SELL' ? 1 - this.stopLossSlippageBps / 10_000 : 1 + this.stopLossSlippageBps / 10_000)
          : 1;
        const exitPrice = isStop ? markPrice * slipFactor : algo.triggerPrice;
        this.applyPositionFill(sym, algo.side, closeQty, exitPrice, !isStop);
      }
    }
  }

  private fillOrder(ord: VirtualOrder, fillPrice: number, isMaker: boolean): void {
    ord.status = 'FILLED';
    ord.executedQty = ord.qty;
    ord.avgPrice = fillPrice;
    this.applyPositionFill(ord.symbol, ord.side, ord.qty, fillPrice, isMaker);
  }

  private applyPositionFill(
    symbol: string,
    side: TradeSide,
    qty: number,
    fillPrice: number,
    isMaker: boolean
  ): void {
    const fee = qty * fillPrice * (isMaker ? this.makerFeeRate : this.takerFeeRate);
    this.walletBalance -= fee;

    const existing = this.positions.get(symbol);
    const signedDelta = side === 'BUY' ? qty : -qty;
    const leverage = this.leverages.get(symbol) ?? 10;

    if (!existing) {
      this.positions.set(symbol, {
        symbol,
        positionAmt: signedDelta,
        entryPrice: fillPrice,
        markPrice: fillPrice,
        leverage,
      });
      return;
    }

    const sameDir = Math.sign(existing.positionAmt) === Math.sign(signedDelta);
    if (sameDir) {
      const totalAbs = Math.abs(existing.positionAmt) + qty;
      existing.entryPrice =
        (Math.abs(existing.positionAmt) * existing.entryPrice + qty * fillPrice) / totalAbs;
      existing.positionAmt += signedDelta;
      existing.markPrice = fillPrice;
      return;
    }

    const closingQty = Math.min(Math.abs(existing.positionAmt), qty);
    const pnl =
      existing.positionAmt > 0
        ? (fillPrice - existing.entryPrice) * closingQty
        : (existing.entryPrice - fillPrice) * closingQty;
    this.walletBalance += pnl;

    const nextAmt = existing.positionAmt + signedDelta;
    if (Math.abs(nextAmt) <= 1e-8) {
      this.positions.delete(symbol);
    } else {
      existing.positionAmt = nextAmt;
      existing.markPrice = fillPrice;
      if (Math.sign(nextAmt) !== Math.sign(existing.positionAmt - signedDelta)) {
        existing.entryPrice = fillPrice;
      }
    }
  }

  public async getAccount(): Promise<AccountInfo> {
    let unrealizedPnl = 0;
    let usedMargin = 0;
    for (const p of this.positions.values()) {
      const pnl = (p.markPrice - p.entryPrice) * p.positionAmt;
      unrealizedPnl += pnl;
      usedMargin += (Math.abs(p.positionAmt) * p.entryPrice) / p.leverage;
    }
    const equity = this.walletBalance + unrealizedPnl;
    return {
      walletBalance: Number(this.walletBalance.toFixed(4)),
      equity: Number(equity.toFixed(4)),
      availableBalance: Number(Math.max(0, equity - usedMargin).toFixed(4)),
      unrealizedPnl: Number(unrealizedPnl.toFixed(4)),
      currency: 'USDT',
    };
  }

  public async getPosition(symbol: string): Promise<PositionInfo | null> {
    const pos = this.positions.get(symbol.toUpperCase());
    if (!pos || Math.abs(pos.positionAmt) <= 1e-8) return null;
    const uPnl = (pos.markPrice - pos.entryPrice) * pos.positionAmt;
    return {
      symbol: pos.symbol,
      positionAmt: pos.positionAmt,
      entryPrice: pos.entryPrice,
      markPrice: pos.markPrice,
      unRealizedProfit: uPnl,
      liquidationPrice:
        pos.positionAmt > 0
          ? pos.entryPrice * (1 - 1 / pos.leverage)
          : pos.entryPrice * (1 + 1 / pos.leverage),
      leverage: pos.leverage,
    };
  }

  public async getAllPositions(): Promise<PositionInfo[]> {
    const out: PositionInfo[] = [];
    for (const sym of this.positions.keys()) {
      const p = await this.getPosition(sym);
      if (p) out.push(p);
    }
    return out;
  }

  public async openOrder(
    req: OpenOrderRequest & { clientOrderId?: string; quantity?: number }
  ): Promise<OrderExecutionResult> {
    const sym = req.symbol.toUpperCase();
    const now = this.nowFn();
    const mkt = this.marketBySymbol.get(sym);
    const markPrice = mkt?.markPrice ?? req.limitPrice ?? 1;
    const qty = req.quantity ?? (req.marginUsd * req.leverage) / markPrice;
    const orderId = `vb_${randomUUID().slice(0, 12)}`;
    const clientOrderId = req.clientOrderId ?? orderId;
    const tif = req.timeInForce ?? (req.orderType === 'LIMIT' ? 'GTX' : 'IOC');

    if (req.orderType === 'MARKET' || tif === 'IOC') {
      const hasLimitBound =
        req.orderType === 'LIMIT' &&
        tif === 'IOC' &&
        typeof req.limitPrice === 'number' &&
        Number.isFinite(req.limitPrice) &&
        req.limitPrice > 0;

      let fillPrice = 0;
      let fillQty = qty;

      if (hasLimitBound) {
        const limitPx = req.limitPrice!;
        const depth = mkt?.depth;
        const depthFresh =
          depth &&
          typeof depth.updatedAt === 'number' &&
          now - depth.updatedAt <= 5_000;
        const rawLevels = depthFresh
          ? req.side === 'BUY'
            ? depth.asks
            : depth.bids
          : [];

        if (rawLevels && rawLevels.length > 0) {
          let remaining = qty;
          let notionalSum = 0;
          let filledSum = 0;
          for (const lvl of rawLevels) {
            const px = Array.isArray(lvl) ? Number(lvl[0]) : Number(lvl.price);
            const sz = Array.isArray(lvl) ? Number(lvl[1]) : Number(lvl.qty);
            if (!(px > 0) || !(sz > 0)) continue;
            const withinLimit = req.side === 'BUY' ? px <= limitPx : px >= limitPx;
            if (!withinLimit) break;
            const take = Math.min(remaining, sz);
            notionalSum += take * px;
            filledSum += take;
            remaining -= take;
            if (remaining <= 1e-8) break;
          }
          if (filledSum <= 1e-8) {
            const canceledOrd: VirtualOrder = {
              orderId,
              clientOrderId,
              symbol: sym,
              side: req.side,
              qty,
              executedQty: 0,
              avgPrice: 0,
              limitPrice: limitPx,
              timeInForce: tif,
              status: 'CANCELED',
              placedAt: now,
            };
            this.orders.set(orderId, canceledOrd);
            return { orderId, clientOrderId, status: 'CANCELED', executedQty: 0, avgPrice: 0 };
          }
          fillQty = Number(filledSum.toFixed(6));
          fillPrice = notionalSum / filledSum;
        } else {
          const refFill =
            req.side === 'BUY'
              ? (mkt?.bbo?.bestAsk ?? markPrice)
              : (mkt?.bbo?.bestBid ?? markPrice);
          const crossesLimit = req.side === 'BUY' ? refFill > limitPx : refFill < limitPx;
          if (crossesLimit) {
            const canceledOrd: VirtualOrder = {
              orderId,
              clientOrderId,
              symbol: sym,
              side: req.side,
              qty,
              executedQty: 0,
              avgPrice: 0,
              limitPrice: limitPx,
              timeInForce: tif,
              status: 'CANCELED',
              placedAt: now,
            };
            this.orders.set(orderId, canceledOrd);
            return { orderId, clientOrderId, status: 'CANCELED', executedQty: 0, avgPrice: 0 };
          }
          fillPrice = refFill;
        }
      } else {
        fillPrice = computeDepthWalkedFillPrice({
          side: req.side,
          qty,
          refPrice: markPrice,
          depth: mkt?.depth,
          nowMs: now,
        });
      }

      const ord: VirtualOrder = {
        orderId,
        clientOrderId,
        symbol: sym,
        side: req.side,
        qty,
        executedQty: fillQty,
        avgPrice: fillPrice,
        limitPrice: req.limitPrice ?? fillPrice,
        timeInForce: tif,
        status: 'FILLED',
        placedAt: now,
      };
      this.orders.set(orderId, ord);
      this.applyPositionFill(sym, req.side, fillQty, fillPrice, false);
      return { orderId, clientOrderId, status: 'FILLED', executedQty: fillQty, avgPrice: fillPrice };
    }

    const limitPrice = req.limitPrice ?? markPrice;
    if (tif === 'GTX' && mkt?.bbo) {
      const crossesBook =
        req.side === 'BUY' ? limitPrice >= mkt.bbo.bestAsk : limitPrice <= mkt.bbo.bestBid;
      if (crossesBook) {
        throw new PostOnlyRejectedError(
          `PostOnly GTX rejected: ${req.side} @ ${limitPrice} crosses BBO (${mkt.bbo.bestBid}/${mkt.bbo.bestAsk})`,
          170131
        );
      }
    }

    const ord: VirtualOrder = {
      orderId,
      clientOrderId,
      symbol: sym,
      side: req.side,
      qty,
      executedQty: 0,
      avgPrice: 0,
      limitPrice,
      timeInForce: tif,
      status: 'NEW',
      placedAt: now,
    };
    this.orders.set(orderId, ord);
    return { orderId, clientOrderId, status: 'NEW', executedQty: 0, avgPrice: 0 };
  }

  public async createAlgoOrder(params: AlgoOrderParams): Promise<AlgoOrderResult> {
    const algoId = `vba_${randomUUID().slice(0, 12)}`;
    this.algoOrders.set(algoId, {
      algoId,
      clientAlgoId: params.clientAlgoId,
      symbol: params.symbol.toUpperCase(),
      side: params.side,
      type: params.type,
      triggerPrice: params.triggerPrice,
      quantity: params.quantity,
      reduceOnly: params.reduceOnly ?? true,
    });
    return {
      algoId,
      clientAlgoId: params.clientAlgoId,
      symbol: params.symbol.toUpperCase(),
      status: 'NEW',
    };
  }

  public async closePosition(symbol: string, qty?: number): Promise<{ orderId: string; status: string }> {
    const sym = symbol.toUpperCase();
    const pos = this.positions.get(sym);
    if (!pos || Math.abs(pos.positionAmt) <= 1e-8) {
      return { orderId: '', status: 'NO_POSITION' };
    }
    const closeQty = Math.min(Math.abs(pos.positionAmt), qty ?? Math.abs(pos.positionAmt));
    const closeSide: TradeSide = pos.positionAmt > 0 ? 'SELL' : 'BUY';
    const mkt = this.marketBySymbol.get(sym);
    const fillPrice = computeDepthWalkedFillPrice({
      side: closeSide,
      qty: closeQty,
      refPrice: mkt?.markPrice ?? pos.markPrice,
      depth: mkt?.depth,
      nowMs: this.nowFn(),
    });
    this.applyPositionFill(sym, closeSide, closeQty, fillPrice, false);
    return { orderId: `vbc_${randomUUID().slice(0, 12)}`, status: 'FILLED' };
  }

  public async cancelOrder(_symbol: string, orderId: string, isAlgo?: boolean): Promise<boolean> {
    if (isAlgo) {
      return this.algoOrders.delete(orderId);
    }
    const ord = this.orders.get(orderId);
    if (!ord || ord.status !== 'NEW') return false;
    ord.status = 'CANCELED';
    return true;
  }

  public async cancelAllOrders(symbol: string): Promise<boolean> {
    const sym = symbol.toUpperCase();
    for (const ord of this.orders.values()) {
      if (ord.symbol === sym && ord.status === 'NEW') {
        ord.status = 'CANCELED';
      }
    }
    for (const [id, algo] of this.algoOrders.entries()) {
      if (algo.symbol === sym) {
        this.algoOrders.delete(id);
      }
    }
    return true;
  }

  public async moveToBreakeven(
    symbol: string,
    bePrice: number,
    currentSlId?: string
  ): Promise<{ newSlId: string }> {
    if (currentSlId) {
      this.algoOrders.delete(currentSlId);
    }
    const pos = this.positions.get(symbol.toUpperCase());
    const side: TradeSide = pos && pos.positionAmt < 0 ? 'BUY' : 'SELL';
    const created = await this.createAlgoOrder({
      symbol,
      side,
      type: 'STOP_MARKET',
      triggerPrice: bePrice,
      quantity: pos ? Math.abs(pos.positionAmt) : undefined,
      reduceOnly: true,
    });
    return { newSlId: created.algoId };
  }

  public async getOpenOrders(symbol?: string): Promise<OpenOrderInfo[]> {
    const sym = symbol?.toUpperCase();
    const out: OpenOrderInfo[] = [];
    for (const o of this.orders.values()) {
      if (o.status === 'NEW' && (!sym || o.symbol === sym)) {
        out.push({
          orderId: o.orderId,
          symbol: o.symbol,
          side: o.side,
          price: o.limitPrice,
          origQty: o.qty,
          executedQty: o.executedQty,
          type: 'LIMIT',
          isAlgo: false,
          clientOrderId: o.clientOrderId,
        });
      }
    }
    for (const a of this.algoOrders.values()) {
      if (!sym || a.symbol === sym) {
        out.push({
          orderId: a.algoId,
          symbol: a.symbol,
          side: a.side,
          price: a.triggerPrice,
          origQty: a.quantity ?? 0,
          executedQty: 0,
          type: a.type,
          isAlgo: true,
          clientOrderId: a.clientAlgoId,
        });
      }
    }
    return out;
  }

  public async getOrder(_symbol: string, orderId: string): Promise<OrderExecutionResult | null> {
    const ord = this.orders.get(orderId);
    if (!ord) return null;
    return {
      orderId: ord.orderId,
      clientOrderId: ord.clientOrderId,
      status: ord.status,
      executedQty: ord.executedQty,
      avgPrice: ord.avgPrice,
    };
  }

  public async setLeverage(symbol: string, leverage: number): Promise<number> {
    this.leverages.set(symbol.toUpperCase(), leverage);
    return leverage;
  }

  public async modifyOrder(
    symbol: string,
    orderId: string | number,
    price: number,
    quantity: number,
    side?: TradeSide
  ): Promise<OrderExecutionResult> {
    const id = String(orderId);
    const ord = this.orders.get(id);
    if (!ord || ord.status !== 'NEW') {
      throw new Error(`VirtualBroker.modifyOrder: order ${id} not open`);
    }
    const sym = symbol.toUpperCase();
    const mkt = this.marketBySymbol.get(sym);
    const effectiveSide = side ?? ord.side;
    if (ord.timeInForce === 'GTX' && mkt?.bbo) {
      const crossesBook =
        effectiveSide === 'BUY' ? price >= mkt.bbo.bestAsk : price <= mkt.bbo.bestBid;
      if (crossesBook) {
        throw new PostOnlyRejectedError(
          `PostOnly GTX modify rejected: ${effectiveSide} @ ${price} crosses BBO (${mkt.bbo.bestBid}/${mkt.bbo.bestAsk})`,
          170131
        );
      }
    }
    ord.limitPrice = price;
    ord.qty = quantity;
    ord.side = effectiveSide;
    ord.placedAt = this.nowFn(); // Reset 200ms ACK latency timer on modify
    return {
      orderId: ord.orderId,
      clientOrderId: ord.clientOrderId,
      status: ord.status,
      executedQty: ord.executedQty,
      avgPrice: ord.avgPrice,
    };
  }

  public getSymbolRules(_symbol: string): SymbolPrecisionRule | undefined {
    return undefined;
  }
}
