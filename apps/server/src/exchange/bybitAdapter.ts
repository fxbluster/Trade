import type {
  AccountInfo,
  BrokerMode,
  FillRecord,
  OpenOrderInfo,
  OpenOrderRequest,
  TradeSide,
} from '@tradeos/shared';
import {
  ExchangeDegradedError,
  snapPriceToTick,
  snapQuantityToStep,
} from './binanceClient.js';
import {
  BybitApiError,
  BybitClient,
  type SymbolPrecisionRule,
} from './bybitClient.js';
import {
  PostOnlyRejectedError,
  type AlgoOrderParams,
  type AlgoOrderResult,
  type BrokerAdapter,
  type OrderExecutionResult,
  type PositionInfo,
} from './broker.js';

export interface BybitAdapterOptions {
  client: BybitClient;
  mode?: 'BYBIT_TESTNET' | 'BYBIT_LIVE';
}

function isPostOnlyRejection(err: any): boolean {
  if (!err) return false;
  const msg = String(err.retMsg || err.message || '');
  const code = Number(err.retCode ?? err.code ?? 0);
  return (
    code === 170131 ||
    code === 110079 ||
    /EC_PostOnlyWillTakeLiquidity|PostOnly|post.?only/i.test(msg)
  );
}

function mapBybitOrderStatus(status?: string): string {
  switch (status) {
    case 'Filled':
      return 'FILLED';
    case 'PartiallyFilled':
      return 'PARTIALLY_FILLED';
    case 'New':
    case 'Untriggered':
      return 'NEW';
    case 'Cancelled':
    case 'Deactivated':
      return 'CANCELED';
    case 'Rejected':
      return 'REJECTED';
    default:
      return String(status || 'NEW').toUpperCase();
  }
}

export class BybitAdapter implements BrokerAdapter {
  public readonly mode: BrokerMode;
  public readonly client: BybitClient;
  private oneWayInitialized = false;

  constructor(options: BybitAdapterOptions) {
    this.client = options.client;
    this.mode = options.mode ?? (options.client.isTestnet ? 'BYBIT_TESTNET' : 'BYBIT_LIVE');
  }

  public async ensureOneWayMode(): Promise<void> {
    if (this.oneWayInitialized) return;
    await this.client.switchPositionMode(0);
    this.oneWayInitialized = true;
  }

  public getSymbolRules(symbol: string): SymbolPrecisionRule | undefined {
    return this.client.getSymbolRules(symbol);
  }

  async getAccount(): Promise<AccountInfo> {
    try {
      const res = await this.client.getWalletBalance('UNIFIED');
      const account = res?.list?.[0];
      if (!account) {
        throw new Error('Empty UNIFIED wallet balance payload from Bybit');
      }
      const usdtCoin = Array.isArray(account.coin)
        ? account.coin.find((c: any) => c.coin === 'USDT')
        : null;

      const walletBalance = parseFloat(
        account.totalWalletBalance ?? usdtCoin?.walletBalance ?? '0'
      );
      const equity = parseFloat(
        account.totalEquity ?? usdtCoin?.equity ?? account.totalWalletBalance ?? '0'
      );
      const availableBalance = parseFloat(
        account.totalAvailableBalance ?? usdtCoin?.availableToWithdraw ?? '0'
      );
      const unrealizedPnl = parseFloat(
        account.totalPerpUPL ?? usdtCoin?.unrealisedPnl ?? '0'
      );

      return {
        walletBalance: Number.isFinite(walletBalance) ? walletBalance : 0,
        equity: Number.isFinite(equity) ? equity : 0,
        availableBalance: Number.isFinite(availableBalance) ? availableBalance : 0,
        unrealizedPnl: Number.isFinite(unrealizedPnl) ? unrealizedPnl : 0,
        currency: 'USDT',
      };
    } catch (err: any) {
      if (err instanceof ExchangeDegradedError) throw err;
      throw new ExchangeDegradedError(
        `Failed to retrieve Bybit account balance: ${err?.message ?? err}`,
        err
      );
    }
  }

  async getAllPositions(): Promise<PositionInfo[]> {
    try {
      const list = await this.client.getPositions();
      const result: PositionInfo[] = [];
      for (const pos of list) {
        const rawSize = parseFloat(pos.size ?? '0');
        if (!Number.isFinite(rawSize) || Math.abs(rawSize) < 1e-8) continue;
        const positionAmt = pos.side === 'Sell' ? -Math.abs(rawSize) : Math.abs(rawSize);
        result.push({
          symbol: String(pos.symbol ?? '').toUpperCase(),
          positionAmt,
          entryPrice: parseFloat(pos.avgPrice ?? '0') || 0,
          markPrice: parseFloat(pos.markPrice ?? '0') || 0,
          unRealizedProfit: parseFloat(pos.unrealisedPnl ?? '0') || 0,
          liquidationPrice: parseFloat(pos.liqPrice ?? '0') || 0,
          leverage: parseFloat(pos.leverage ?? '1') || 1,
          marginType: pos.tradeMode === 1 ? 'ISOLATED' : 'CROSS',
        });
      }
      return result;
    } catch (err: any) {
      if (err instanceof ExchangeDegradedError) throw err;
      throw new ExchangeDegradedError(
        `Failed to retrieve Bybit positions: ${err?.message ?? err}`,
        err
      );
    }
  }

  async getPosition(symbol: string): Promise<PositionInfo | null> {
    const symUpper = symbol.toUpperCase();
    try {
      const list = await this.client.getPositions(symUpper);
      const pos = list.find((p: any) => String(p.symbol).toUpperCase() === symUpper && parseFloat(p.size ?? '0') > 0);
      if (!pos) return null;
      const rawSize = parseFloat(pos.size ?? '0');
      if (!Number.isFinite(rawSize) || Math.abs(rawSize) < 1e-8) return null;
      const positionAmt = pos.side === 'Sell' ? -Math.abs(rawSize) : Math.abs(rawSize);
      return {
        symbol: symUpper,
        positionAmt,
        entryPrice: parseFloat(pos.avgPrice ?? '0') || 0,
        markPrice: parseFloat(pos.markPrice ?? '0') || 0,
        unRealizedProfit: parseFloat(pos.unrealisedPnl ?? '0') || 0,
        liquidationPrice: parseFloat(pos.liqPrice ?? '0') || 0,
        leverage: parseFloat(pos.leverage ?? '1') || 1,
        marginType: pos.tradeMode === 1 ? 'ISOLATED' : 'CROSS',
      };
    } catch (err: any) {
      if (err instanceof ExchangeDegradedError) throw err;
      throw new ExchangeDegradedError(
        `Failed to retrieve Bybit position for ${symUpper}: ${err?.message ?? err}`,
        err
      );
    }
  }

  async setLeverage(symbol: string, leverage: number): Promise<number> {
    try {
      return await this.client.setLeverage(symbol.toUpperCase(), leverage);
    } catch (err: any) {
      if (err instanceof ExchangeDegradedError) throw err;
      throw new ExchangeDegradedError(
        `Failed to set leverage on Bybit (${symbol}): ${err?.message ?? err}`,
        err
      );
    }
  }

  async openOrder(
    req: OpenOrderRequest & { clientOrderId?: string; quantity?: number }
  ): Promise<OrderExecutionResult> {
    const symUpper = req.symbol.toUpperCase();
    try {
      await this.ensureOneWayMode().catch(() => {});
      if (req.leverage) {
        await this.client.setLeverage(symUpper, req.leverage).catch(() => {});
      }

      if (!this.client.hasSymbolRules(symUpper)) {
        await this.client.getInstrumentsInfo(symUpper).catch(() => {});
      }
      const rules = this.client.getSymbolRules(symUpper);
      let rawQty = req.quantity;
      if (!rawQty || rawQty <= 0) {
        let price = req.orderType === 'LIMIT' && req.limitPrice ? req.limitPrice : 0;
        if (!price || price <= 0) {
          const tickers = await this.client.getTickers(symUpper).catch(() => []);
          price = parseFloat(tickers?.[0]?.markPrice ?? '0') || 1;
        }
        rawQty = req.marginUsd && req.leverage ? (req.marginUsd * req.leverage) / price : rules.stepSize;
      }

      const snappedQty = snapQuantityToStep(rawQty, rules.stepSize);
      const isLimit = req.orderType === 'LIMIT';
      const snappedPrice =
        isLimit && req.limitPrice !== undefined
          ? snapPriceToTick(req.limitPrice, rules.tickSize)
          : undefined;

      const timeInForce =
        req.timeInForce === 'GTX'
          ? 'PostOnly'
          : req.timeInForce === 'IOC'
            ? 'IOC'
            : req.timeInForce === 'FOK'
              ? 'FOK'
              : 'GTC';

      const res = await this.client.createOrder({
        symbol: symUpper,
        side: req.side === 'BUY' ? 'Buy' : 'Sell',
        orderType: isLimit ? 'Limit' : 'Market',
        qty: String(snappedQty),
        ...(isLimit && snappedPrice !== undefined ? { price: String(snappedPrice) } : {}),
        ...(isLimit ? { timeInForce } : {}),
        positionIdx: 0,
        ...(req.clientOrderId ? { orderLinkId: req.clientOrderId } : {}),
      });

      const orderId = String(res?.orderId ?? '');
      const clientOrderId = String(res?.orderLinkId ?? req.clientOrderId ?? '');
      let status = 'NEW';
      let executedQty = 0;
      let avgPrice = 0;

      if ((!isLimit || timeInForce === 'IOC' || timeInForce === 'FOK') && orderId) {
        for (let attempt = 0; attempt < 3; attempt++) {
          await new Promise((r) => setTimeout(r, attempt === 0 ? 150 : 250));
          const checked = await this.getOrder(symUpper, orderId).catch(() => null);
          if (checked && (checked.executedQty > 0 || checked.status === 'FILLED' || checked.status === 'CANCELED' || checked.status === 'REJECTED')) {
            status = checked.status;
            executedQty = checked.executedQty;
            avgPrice = checked.avgPrice;
            break;
          }
        }
      }

      return {
        orderId,
        clientOrderId,
        status,
        executedQty,
        avgPrice,
      };
    } catch (err: any) {
      if (err instanceof PostOnlyRejectedError || isPostOnlyRejection(err)) {
        throw new PostOnlyRejectedError(err?.message || 'Bybit PostOnly order rejected');
      }
      if (err instanceof BybitApiError || err instanceof ExchangeDegradedError) {
        throw err;
      }
      throw new ExchangeDegradedError(
        `Failed to open order on Bybit (${symUpper}): ${err?.message ?? err}`,
        err
      );
    }
  }

  async modifyOrder(
    symbol: string,
    orderId: string | number,
    price: number,
    quantity: number,
    _side?: TradeSide
  ): Promise<any> {
    try {
      return await this.client.amendOrder({
        symbol: symbol.toUpperCase(),
        orderId: String(orderId),
        price,
        qty: quantity,
      });
    } catch (err: any) {
      if (isPostOnlyRejection(err)) {
        throw new PostOnlyRejectedError(err?.message || 'Bybit PostOnly amend rejected');
      }
      throw err;
    }
  }

  async createAlgoOrder(params: AlgoOrderParams): Promise<AlgoOrderResult> {
    const symUpper = params.symbol.toUpperCase();
    try {
      if (!this.client.hasSymbolRules(symUpper)) {
        await this.client.getInstrumentsInfo(symUpper).catch(() => {});
      }
      const rules = this.client.getSymbolRules(symUpper);
      let rawQty = params.quantity;
      if (!rawQty || rawQty <= 0) {
        const pos = await this.getPosition(symUpper);
        rawQty = pos ? Math.abs(pos.positionAmt) : rules.stepSize;
      }
      const snappedQty = snapQuantityToStep(rawQty, rules.stepSize);
      const snappedTrigger = snapPriceToTick(params.triggerPrice, rules.tickSize);

      // triggerDirection: 1 = rises to triggerPrice, 2 = falls to triggerPrice
      const triggerDirection =
        (params.type === 'STOP_MARKET' && params.side === 'BUY') ||
        (params.type === 'TAKE_PROFIT_MARKET' && params.side === 'SELL')
          ? 1
          : 2;

      const basePayload = {
        symbol: symUpper,
        side: params.side === 'BUY' ? 'Buy' as const : 'Sell' as const,
        orderType: 'Market' as const,
        qty: String(snappedQty),
        triggerPrice: String(snappedTrigger),
        triggerDirection,
        triggerBy: 'MarkPrice' as const,
        reduceOnly: params.reduceOnly ?? true,
        positionIdx: 0,
      };
      let res: any;
      try {
        res = await this.client.createOrder({
          ...basePayload,
          ...(params.clientAlgoId ? { orderLinkId: params.clientAlgoId } : {}),
        });
      } catch (orderErr: any) {
        if (orderErr instanceof BybitApiError && (orderErr.retCode === 110072 || /duplicate/i.test(orderErr.message))) {
          const fallbackLinkId = `${(params.clientAlgoId || `tos_${Date.now()}`).slice(0, 30)}_${Date.now().toString(36).slice(-5)}`;
          res = await this.client.createOrder({
            ...basePayload,
            orderLinkId: fallbackLinkId,
          });
        } else {
          throw orderErr;
        }
      }

      return {
        algoId: String(res?.orderId ?? ''),
        clientAlgoId: params.clientAlgoId || res?.orderLinkId,
        symbol: symUpper,
        status: 'NEW',
      };
    } catch (err: any) {
      if (err instanceof ExchangeDegradedError) throw err;
      throw new ExchangeDegradedError(
        `Failed to place conditional order (${params.type}) on Bybit: ${err?.message ?? err}`,
        err
      );
    }
  }

  async placeAlgoOrder(params: AlgoOrderParams): Promise<AlgoOrderResult> {
    return this.createAlgoOrder(params);
  }

  async closePosition(symbol: string, qty?: number): Promise<{ orderId: string; status: string }> {
    const symUpper = symbol.toUpperCase();
    try {
      const pos = await this.getPosition(symUpper);
      if (!pos || Math.abs(pos.positionAmt) < 1e-8) {
        return { orderId: '', status: 'ALREADY_CLOSED' };
      }
      if (!this.client.hasSymbolRules(symUpper)) {
        await this.client.getInstrumentsInfo(symUpper).catch(() => {});
      }
      const rules = this.client.getSymbolRules(symUpper);
      const absPos = Math.abs(pos.positionAmt);
      const rawCloseQty = qty !== undefined && qty < absPos - 1e-5 ? qty : absPos;
      const closeQty = snapQuantityToStep(rawCloseQty, rules.stepSize);
      const closeSide = pos.positionAmt > 0 ? 'Sell' : 'Buy';

      const res = await this.client.createOrder({
        symbol: symUpper,
        side: closeSide,
        orderType: 'Market',
        qty: String(closeQty),
        reduceOnly: true,
        positionIdx: 0,
      });

      return {
        orderId: String(res?.orderId ?? ''),
        status: 'FILLED',
      };
    } catch (err: any) {
      if (err instanceof ExchangeDegradedError) throw err;
      throw new ExchangeDegradedError(
        `Failed to close Bybit position (${symUpper}): ${err?.message ?? err}`,
        err
      );
    }
  }

  async cancelOrder(symbol: string, orderId: string, isAlgo: boolean = false): Promise<boolean> {
    const symUpper = symbol.toUpperCase();
    try {
      await this.client.cancelOrder({
        symbol: symUpper,
        orderId,
        orderFilter: isAlgo ? 'StopOrder' : 'Order',
      });
      return true;
    } catch (err: any) {
      console.warn(`[BYBIT] Cancel order warning for ${orderId}:`, err?.message ?? err);
      return false;
    }
  }

  async cancelAllOrders(symbol: string): Promise<boolean> {
    try {
      await this.client.cancelAllOrders(symbol.toUpperCase());
      return true;
    } catch (err: any) {
      console.warn(`[BYBIT] Cancel all orders warning for ${symbol}:`, err?.message ?? err);
      return false;
    }
  }

  async moveToBreakeven(
    symbol: string,
    bePrice: number,
    currentSlId?: string
  ): Promise<{ newSlId: string }> {
    const symUpper = symbol.toUpperCase();
    if (currentSlId) {
      await this.cancelOrder(symUpper, currentSlId, true).catch(() => {});
    }
    const pos = await this.getPosition(symUpper);
    if (!pos || Math.abs(pos.positionAmt) < 1e-8) {
      throw new ExchangeDegradedError(
        `Cannot move to Breakeven: No active Bybit position found on ${symUpper}`
      );
    }
    const slSide: TradeSide = pos.positionAmt > 0 ? 'SELL' : 'BUY';
    const algoRes = await this.createAlgoOrder({
      symbol: symUpper,
      side: slSide,
      type: 'STOP_MARKET',
      triggerPrice: bePrice,
      quantity: Math.abs(pos.positionAmt),
      reduceOnly: true,
    });
    return { newSlId: algoRes.algoId };
  }

  async getOpenOrders(symbol?: string): Promise<OpenOrderInfo[]> {
    const symUpper = symbol?.toUpperCase();
    try {
      const [regular, stopOrders] = await Promise.all([
        this.client.getOpenOrders(symUpper, 'Order').catch(() => []),
        this.client.getOpenOrders(symUpper, 'StopOrder').catch(() => []),
      ]);
      const combined = [...regular, ...stopOrders];
      const seen = new Set<string>();
      const result: OpenOrderInfo[] = [];

      for (const o of combined) {
        const id = String(o.orderId ?? '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const isAlgo = Boolean(o.triggerPrice && parseFloat(o.triggerPrice) > 0) || Boolean(o.stopOrderType);
        result.push({
          orderId: id,
          symbol: String(o.symbol ?? '').toUpperCase(),
          side: o.side === 'Sell' ? 'SELL' : 'BUY',
          price: parseFloat(isAlgo ? o.triggerPrice : o.price ?? '0') || 0,
          origQty: parseFloat(o.qty ?? '0') || 0,
          executedQty: parseFloat(o.cumExecQty ?? '0') || 0,
          type: String(o.stopOrderType || o.orderType || 'LIMIT').toUpperCase(),
          isAlgo,
          clientOrderId: o.orderLinkId || undefined,
        });
      }
      return result;
    } catch (err: any) {
      if (err instanceof ExchangeDegradedError) throw err;
      throw new ExchangeDegradedError(
        `Failed to fetch open orders from Bybit: ${err?.message ?? err}`,
        err
      );
    }
  }

  async getOrder(symbol: string, orderId: string): Promise<OrderExecutionResult | null> {
    const symUpper = symbol.toUpperCase();
    try {
      const openList = await this.client.getOpenOrders(symUpper).catch(() => []);
      let found = openList.find((o: any) => String(o.orderId) === String(orderId));
      if (!found) {
        const hist = await this.client.getOrderHistory(symUpper, orderId).catch(() => []);
        found = hist.find((o: any) => String(o.orderId) === String(orderId));
      }
      if (!found) return null;

      const cumExecQty = parseFloat(found.cumExecQty ?? '0') || 0;
      if (
        cumExecQty <= 0 &&
        (found.orderStatus === 'Cancelled' || found.orderStatus === 'Rejected') &&
        (/CancelByPostOnly|PostOnly/i.test(String(found.cancelType || '')) ||
          /EC_PostOnlyWillTakeLiquidity|PostOnly/i.test(String(found.rejectReason || '')))
      ) {
        throw new PostOnlyRejectedError(
          `Bybit PostOnly order ${orderId} rejected: ${found.rejectReason || found.cancelType}`
        );
      }

      return {
        orderId: String(found.orderId ?? orderId),
        clientOrderId: String(found.orderLinkId ?? ''),
        status: mapBybitOrderStatus(found.orderStatus),
        executedQty: parseFloat(found.cumExecQty ?? '0') || 0,
        avgPrice: parseFloat(found.avgPrice ?? found.price ?? '0') || 0,
      };
    } catch (err: any) {
      if (err instanceof PostOnlyRejectedError || err instanceof ExchangeDegradedError) {
        throw err;
      }
      throw new ExchangeDegradedError(
        `Failed to query Bybit order ${orderId} (${symUpper}): ${err?.message ?? err}`,
        err
      );
    }
  }

  async getSymbolUserTrades(symbol: string, startTimeMs: number): Promise<FillRecord[]> {
    const symUpper = symbol.toUpperCase();
    try {
      const execs = await this.client.getExecutionList(symUpper, startTimeMs);
      return execs.map((e: any) => ({
        binance_trade_id: String(e.execId ?? ''),
        trade_id: '',
        order_id: String(e.orderId ?? ''),
        symbol: String(e.symbol ?? symUpper).toUpperCase(),
        side: e.side === 'Sell' ? 'SELL' : 'BUY',
        price: parseFloat(e.execPrice ?? '0') || 0,
        qty: parseFloat(e.execQty ?? '0') || 0,
        realized_pnl: parseFloat(e.closedPnl ?? '0') || 0,
        commission: parseFloat(e.execFee ?? '0') || 0,
        commission_asset: e.feeCurrency ?? 'USDT',
        filled_at: Number(e.execTime ?? 0),
      }));
    } catch (err: any) {
      if (err instanceof ExchangeDegradedError) throw err;
      throw new ExchangeDegradedError(
        `Failed to fetch Bybit executions for ${symUpper}: ${err?.message ?? err}`,
        err
      );
    }
  }
}
