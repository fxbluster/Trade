import crypto from 'node:crypto';
import type { ExchangeHealth, KlineCandle, RestLatencyStats } from '@tradeos/shared';
import {
  DEFAULT_SYMBOL_RULES,
  ExchangeDegradedError,
  snapPriceToTick,
  snapQuantityToStep,
} from './binanceClient.js';

export interface SymbolPrecisionRule {
  tickSize: number;
  stepSize: number;
  minQty?: number;
  minNotional?: number;
}

const BYBIT_DEFAULT_SYMBOL_RULES: Record<string, SymbolPrecisionRule> = {
  BTCUSDT: { tickSize: 0.1, stepSize: 0.001, minQty: 0.001 },
  ETHUSDT: { tickSize: 0.01, stepSize: 0.01, minQty: 0.01 },
  SOLUSDT: { tickSize: 0.01, stepSize: 0.1, minQty: 0.1 },
  XRPUSDT: { tickSize: 0.0001, stepSize: 0.1, minQty: 0.1 },
};

export class BybitApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly retCode?: number,
    public readonly retMsg?: string
  ) {
    super(message);
    this.name = 'BybitApiError';
  }
}

export interface BybitClientOptions {
  apiKey?: string;
  apiSecret?: string;
  isTestnet?: boolean;
  baseUrl?: string;
  recvWindow?: string | number;
  timeoutMs?: number;
  onRateLimit?: (retryAfterSec: number, statusCode: number) => void;
}

export interface BybitRequestOptions {
  method?: 'GET' | 'POST';
  params?: Record<string, unknown>;
  signed?: boolean;
  timeoutMs?: number;
}

const BYBIT_INTERVAL_MAP: Record<string, string> = {
  '1m': '1',
  '3m': '3',
  '5m': '5',
  '15m': '15',
  '30m': '30',
  '1h': '60',
  '2h': '120',
  '4h': '240',
  '6h': '360',
  '12h': '720',
  '1d': 'D',
  '1w': 'W',
  '1M': 'M',
};

export function mapIntervalToBybit(interval: string): string {
  return BYBIT_INTERVAL_MAP[interval] ?? interval;
}

export class BybitClient {
  public apiKey: string;
  public apiSecret: string;
  public isTestnet: boolean;
  public baseUrl: string;
  public recvWindow: string;
  public timeoutMs: number;
  public onRateLimit?: (retryAfterSec: number, statusCode: number) => void;

  private clockOffsetMs: number = 0;
  private rateLimitedUntil: number = 0;
  private exchangeHealth: ExchangeHealth = 'HEALTHY';
  private instrumentsCache: { timestamp: number; list: any[] } | null = null;
  private symbolRulesCache: Map<string, SymbolPrecisionRule> = new Map();
  private readonly rttBuffer = new Float64Array(500);
  private rttWriteIdx = 0;
  private rttCount = 0;

  constructor(options: BybitClientOptions = {}) {
    this.isTestnet = options.isTestnet ?? true;
    this.apiKey =
      options.apiKey ??
      (this.isTestnet ? process.env.BYBIT_TESTNET_API_KEY : process.env.BYBIT_LIVE_API_KEY) ??
      '';
    this.apiSecret =
      options.apiSecret ??
      (this.isTestnet ? process.env.BYBIT_TESTNET_API_SECRET : process.env.BYBIT_LIVE_API_SECRET) ??
      '';
    this.baseUrl =
      options.baseUrl ||
      (this.isTestnet
        ? process.env.BYBIT_TESTNET_BASE_URL || 'https://api-testnet.bybit.com'
        : process.env.BYBIT_LIVE_BASE_URL || 'https://api.bybit.com');
    this.recvWindow = String(options.recvWindow ?? process.env.BYBIT_RECV_WINDOW ?? '5000');
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.onRateLimit = options.onRateLimit;
  }

  public isRateLimited(): boolean {
    if (this.rateLimitedUntil > Date.now()) {
      return true;
    }
    if (this.rateLimitedUntil > 0 && this.exchangeHealth === 'DEGRADED') {
      this.rateLimitedUntil = 0;
      this.exchangeHealth = 'HEALTHY';
    }
    return false;
  }

  public getExchangeHealth(): ExchangeHealth {
    if (this.isRateLimited()) return 'DEGRADED';
    return this.exchangeHealth;
  }

  public getRestLatencyStats(): RestLatencyStats {
    const n = this.rttCount;
    if (n === 0) return { sampleCount: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 };
    const samples = Array.from(this.rttBuffer.subarray(0, n)).sort((a, b) => a - b);
    const pct = (p: number) => samples[Math.min(n - 1, Math.floor(p * n))];
    return {
      sampleCount: n,
      p50Ms: Math.round(pct(0.5)),
      p95Ms: Math.round(pct(0.95)),
      p99Ms: Math.round(pct(0.99)),
    };
  }

  private recordRtt(ms: number): void {
    this.rttBuffer[this.rttWriteIdx] = ms;
    this.rttWriteIdx = (this.rttWriteIdx + 1) % this.rttBuffer.length;
    if (this.rttCount < this.rttBuffer.length) this.rttCount++;
  }

  public signPayload(timestamp: string, payloadStr: string): string {
    const prehash = `${timestamp}${this.apiKey}${this.recvWindow}${payloadStr}`;
    return crypto.createHmac('sha256', this.apiSecret).update(prehash).digest('hex');
  }

  public async request<T = any>(endpoint: string, options: BybitRequestOptions = {}): Promise<T> {
    const method = options.method ?? 'GET';
    const signed = options.signed ?? false;
    const params = options.params ?? {};

    if (this.isRateLimited()) {
      const waitSec = Math.max(1, Math.ceil((this.rateLimitedUntil - Date.now()) / 1000));
      throw new ExchangeDegradedError(`Bybit rate-limit backoff active (${waitSec}s remaining)`);
    }

    if (signed && (!this.apiKey || !this.apiSecret)) {
      throw new BybitApiError('Bybit API key/secret not configured for signed request', 401, -1);
    }

    let url = `${this.baseUrl}${endpoint}`;
    let queryString = '';
    let bodyStr = '';

    if (method === 'GET') {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) {
          sp.append(k, String(v));
        }
      }
      queryString = sp.toString();
      if (queryString) {
        url += `?${queryString}`;
      }
    } else {
      const cleanParams: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) {
          cleanParams[k] = v;
        }
      }
      bodyStr = JSON.stringify(cleanParams);
    }

    const headers: Record<string, string> = {};
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
    }
    if (signed) {
      const ts = String(Date.now() + this.clockOffsetMs);
      const payloadToSign = method === 'GET' ? queryString : bodyStr;
      headers['X-BAPI-API-KEY'] = this.apiKey;
      headers['X-BAPI-TIMESTAMP'] = ts;
      headers['X-BAPI-SIGN'] = this.signPayload(ts, payloadToSign);
      headers['X-BAPI-RECV-WINDOW'] = this.recvWindow;
    }

    const startMs = Date.now();
    const res = await fetch(url, {
      method,
      headers,
      body: method === 'POST' ? bodyStr : undefined,
      signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs),
    });
    this.recordRtt(Date.now() - startMs);

    if (res.status === 403 || res.status === 429) {
      const retryHeader = res.headers.get('retry-after');
      const retryAfterSec = retryHeader ? Math.max(1, parseInt(retryHeader, 10) || 2) : 2;
      this.rateLimitedUntil = Date.now() + retryAfterSec * 1000;
      this.exchangeHealth = 'DEGRADED';
      this.onRateLimit?.(retryAfterSec, res.status);
      throw new ExchangeDegradedError(`Bybit HTTP ${res.status} rate-limited (retryAfter=${retryAfterSec}s)`);
    }

    const json = (await res.json()) as {
      retCode?: number;
      retMsg?: string;
      result?: T;
      time?: number;
    };

    const retCode = json?.retCode ?? 0;
    if (retCode === 10006 || retCode === 10018) {
      const resetTs = Number(res.headers.get('x-bapi-limit-reset-timestamp') || 0);
      const retryAfterSec =
        resetTs > Date.now() ? Math.max(1, Math.ceil((resetTs - Date.now()) / 1000)) : 2;
      this.rateLimitedUntil = Date.now() + retryAfterSec * 1000;
      this.exchangeHealth = 'DEGRADED';
      this.onRateLimit?.(retryAfterSec, res.status);
      throw new ExchangeDegradedError(`Bybit retCode ${retCode}: ${json.retMsg || 'Rate limit exceeded'}`);
    }

    if (!res.ok || retCode !== 0) {
      throw new BybitApiError(
        `Bybit API error (${retCode}): ${json?.retMsg || res.statusText}`,
        res.status,
        retCode,
        json?.retMsg
      );
    }

    if (this.exchangeHealth !== 'HEALTHY' && !this.isRateLimited()) {
      this.exchangeHealth = 'HEALTHY';
    }

    return json.result as T;
  }

  public async syncServerTime(): Promise<number> {
    const result = await this.request<{ timeSecond?: string; timeNano?: string }>('/v5/market/time');
    const serverMs = result?.timeNano
      ? Math.floor(Number(result.timeNano) / 1_000_000)
      : Number(result?.timeSecond ?? 0) * 1000;
    if (Number.isFinite(serverMs) && serverMs > 0) {
      this.clockOffsetMs = serverMs - Date.now();
    }
    return this.clockOffsetMs;
  }

  private cacheInstruments(list: any[]): void {
    for (const item of list) {
      const sym = String(item?.symbol ?? '').toUpperCase();
      if (!sym) continue;
      const tickSize = parseFloat(item?.priceFilter?.tickSize ?? '0');
      const stepSize = parseFloat(item?.lotSizeFilter?.qtyStep ?? '0');
      const minQty = parseFloat(item?.lotSizeFilter?.minOrderQty ?? '0');
      const minNotional = parseFloat(item?.lotSizeFilter?.minNotionalValue ?? '0');
      const fallback = BYBIT_DEFAULT_SYMBOL_RULES[sym] ?? DEFAULT_SYMBOL_RULES[sym];
      this.symbolRulesCache.set(sym, {
        tickSize: Number.isFinite(tickSize) && tickSize > 0 ? tickSize : (fallback?.tickSize ?? 0.01),
        stepSize: Number.isFinite(stepSize) && stepSize > 0 ? stepSize : (fallback?.stepSize ?? 0.001),
        minQty: Number.isFinite(minQty) && minQty > 0 ? minQty : fallback?.minQty,
        minNotional: Number.isFinite(minNotional) && minNotional > 0 ? minNotional : undefined,
      });
    }
  }

  public async getInstrumentsInfo(symbol?: string): Promise<any[]> {
    const now = Date.now();
    if (this.instrumentsCache && now - this.instrumentsCache.timestamp < 3600_000) {
      if (symbol) {
        const symUpper = symbol.toUpperCase();
        return this.instrumentsCache.list.filter((i) => i.symbol === symUpper);
      }
      return this.instrumentsCache.list;
    }

    const params: Record<string, unknown> = { category: 'linear', limit: 500 };
    if (symbol) params.symbol = symbol.toUpperCase();
    const res = await this.request<{ list?: any[] }>('/v5/market/instruments-info', { params });
    const list = Array.isArray(res?.list) ? res.list : [];
    if (!symbol) {
      this.instrumentsCache = { timestamp: now, list };
    }
    this.cacheInstruments(list);
    return list;
  }

  public hasSymbolRules(symbol: string): boolean {
    return this.symbolRulesCache.has(symbol.toUpperCase());
  }

  public getSymbolRules(symbol: string): SymbolPrecisionRule {
    const symUpper = symbol.toUpperCase();
    const cached = this.symbolRulesCache.get(symUpper);
    if (cached) return cached;
    const fallback = BYBIT_DEFAULT_SYMBOL_RULES[symUpper] ?? DEFAULT_SYMBOL_RULES[symUpper];
    return fallback ?? { tickSize: 0.01, stepSize: 0.001 };
  }

  public async getKlines(
    symbol: string,
    interval: string = '1m',
    limit: number = 400,
    startTimeMs?: number,
    endTimeMs?: number
  ): Promise<KlineCandle[]> {
    const params: Record<string, unknown> = {
      category: 'linear',
      symbol: symbol.toUpperCase(),
      interval: mapIntervalToBybit(interval),
      limit: Math.min(1000, Math.max(1, limit)),
    };
    if (startTimeMs !== undefined) params.start = Math.floor(startTimeMs);
    if (endTimeMs !== undefined) params.end = Math.floor(endTimeMs);

    const res = await this.request<{ list?: string[][] }>('/v5/market/kline', { params });
    const rawList = Array.isArray(res?.list) ? res.list : [];
    // CRITICAL: Bybit returns newest-first; reverse to chronological (oldest-first) order.
    return rawList
      .slice()
      .reverse()
      .map((row) => ({
        time: Math.floor(Number(row[0]) / 1000),
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
      }));
  }

  public async getOrderbook(
    symbol: string,
    limit: number = 50
  ): Promise<{ bids: [number, number][]; asks: [number, number][] }> {
    const res = await this.request<{ b?: string[][]; a?: string[][] }>('/v5/market/orderbook', {
      params: {
        category: 'linear',
        symbol: symbol.toUpperCase(),
        limit: Math.min(200, Math.max(1, limit)),
      },
    });
    return {
      bids: (res?.b ?? []).map((x) => [parseFloat(x[0]), parseFloat(x[1])]),
      asks: (res?.a ?? []).map((x) => [parseFloat(x[0]), parseFloat(x[1])]),
    };
  }

  public async getTickers(symbol?: string): Promise<any[]> {
    const params: Record<string, unknown> = { category: 'linear' };
    if (symbol) params.symbol = symbol.toUpperCase();
    const res = await this.request<{ list?: any[] }>('/v5/market/tickers', { params });
    return Array.isArray(res?.list) ? res.list : [];
  }

  public async getRecentTrades(symbol: string, limit: number = 1000): Promise<any[]> {
    const res = await this.request<{ list?: any[] }>('/v5/market/recent-trade', {
      params: {
        category: 'linear',
        symbol: symbol.toUpperCase(),
        limit: Math.min(1000, Math.max(1, limit)),
      },
    });
    return Array.isArray(res?.list) ? res.list : [];
  }

  public async getWalletBalance(accountType: string = 'UNIFIED'): Promise<any> {
    return this.request('/v5/account/wallet-balance', {
      signed: true,
      params: { accountType },
    });
  }

  /**
   * Adjusts Bybit Demo Trading virtual UTA balance (`adjustType: 0` = add, `1` = reduce).
   * Only supported on Bybit Demo Trading (`api-demo.bybit.com`).
   */
  public async adjustDemoMoney(
    adjustType: 0 | 1,
    utaDemoApplyMoney: Array<{ coin: string; amountStr: string }>
  ): Promise<any> {
    return this.request('/v5/account/demo-apply-money', {
      method: 'POST',
      signed: true,
      params: {
        adjustType,
        utaDemoApplyMoney,
      },
    });
  }

  public async getPositions(symbol?: string): Promise<any[]> {
    const params: Record<string, unknown> = {
      category: 'linear',
      settleCoin: 'USDT',
    };
    if (symbol) params.symbol = symbol.toUpperCase();
    const res = await this.request<{ list?: any[] }>('/v5/position/list', {
      signed: true,
      params,
    });
    return Array.isArray(res?.list) ? res.list : [];
  }

  public async switchPositionMode(mode: 0 | 3 = 0, symbol?: string): Promise<void> {
    const params: Record<string, unknown> = {
      category: 'linear',
      mode,
    };
    if (symbol) {
      params.symbol = symbol.toUpperCase();
    } else {
      params.coin = 'USDT';
    }
    try {
      await this.request('/v5/position/switch-mode', {
        method: 'POST',
        signed: true,
        params,
      });
    } catch (err: any) {
      // 110025: Position mode is not modified (already One-Way)
      if (err instanceof BybitApiError && err.retCode === 110025) {
        return;
      }
      throw err;
    }
  }

  public async setLeverage(symbol: string, leverage: number): Promise<number> {
    const symUpper = symbol.toUpperCase();
    const levStr = String(leverage);
    try {
      await this.request('/v5/position/set-leverage', {
        method: 'POST',
        signed: true,
        params: {
          category: 'linear',
          symbol: symUpper,
          buyLeverage: levStr,
          sellLeverage: levStr,
        },
      });
      return leverage;
    } catch (err: any) {
      // 110043: leverage not modified
      if (err instanceof BybitApiError && err.retCode === 110043) {
        return leverage;
      }
      throw err;
    }
  }

  public async createOrder(params: Record<string, unknown>): Promise<any> {
    return this.request('/v5/order/create', {
      method: 'POST',
      signed: true,
      params: {
        category: 'linear',
        ...params,
      },
    });
  }

  public async amendOrder(params: {
    symbol: string;
    orderId?: string;
    orderLinkId?: string;
    price?: number;
    qty?: number;
    triggerPrice?: number;
  }): Promise<any> {
    const sym = params.symbol.toUpperCase();
    const rules = this.getSymbolRules(sym);
    const body: Record<string, unknown> = {
      category: 'linear',
      symbol: sym,
    };
    if (params.orderId) body.orderId = params.orderId;
    if (params.orderLinkId) body.orderLinkId = params.orderLinkId;
    if (params.price !== undefined) {
      body.price = String(snapPriceToTick(params.price, rules.tickSize));
    }
    if (params.qty !== undefined) {
      body.qty = String(snapQuantityToStep(params.qty, rules.stepSize));
    }
    if (params.triggerPrice !== undefined) {
      body.triggerPrice = String(snapPriceToTick(params.triggerPrice, rules.tickSize));
    }
    return this.request('/v5/order/amend', {
      method: 'POST',
      signed: true,
      params: body,
    });
  }

  public async cancelOrder(params: {
    symbol: string;
    orderId?: string;
    orderLinkId?: string;
    orderFilter?: 'Order' | 'StopOrder';
  }): Promise<any> {
    return this.request('/v5/order/cancel', {
      method: 'POST',
      signed: true,
      params: {
        category: 'linear',
        symbol: params.symbol.toUpperCase(),
        ...(params.orderId ? { orderId: params.orderId } : {}),
        ...(params.orderLinkId ? { orderLinkId: params.orderLinkId } : {}),
        ...(params.orderFilter ? { orderFilter: params.orderFilter } : {}),
      },
    });
  }

  public async cancelAllOrders(symbol: string): Promise<any> {
    return this.request('/v5/order/cancel-all', {
      method: 'POST',
      signed: true,
      params: {
        category: 'linear',
        symbol: symbol.toUpperCase(),
      },
    });
  }

  public async getOpenOrders(symbol?: string, orderFilter?: 'Order' | 'StopOrder'): Promise<any[]> {
    const params: Record<string, unknown> = {
      category: 'linear',
      settleCoin: 'USDT',
      limit: 50,
    };
    if (symbol) params.symbol = symbol.toUpperCase();
    if (orderFilter) params.orderFilter = orderFilter;
    const res = await this.request<{ list?: any[] }>('/v5/order/realtime', {
      signed: true,
      params,
    });
    return Array.isArray(res?.list) ? res.list : [];
  }

  public async getOrderHistory(symbol: string, orderId?: string): Promise<any[]> {
    const params: Record<string, unknown> = {
      category: 'linear',
      symbol: symbol.toUpperCase(),
      limit: 20,
    };
    if (orderId) params.orderId = orderId;
    const res = await this.request<{ list?: any[] }>('/v5/order/history', {
      signed: true,
      params,
    });
    return Array.isArray(res?.list) ? res.list : [];
  }

  public async getExecutionList(symbol: string, startTimeMs?: number): Promise<any[]> {
    const params: Record<string, unknown> = {
      category: 'linear',
      symbol: symbol.toUpperCase(),
      limit: 100,
    };
    if (Number.isFinite(startTimeMs) && (startTimeMs as number) > 0) {
      params.startTime = Math.floor(startTimeMs as number);
    }
    const res = await this.request<{ list?: any[] }>('/v5/execution/list', {
      signed: true,
      params,
    });
    return Array.isArray(res?.list) ? res.list : [];
  }
}
