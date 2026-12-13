import crypto from 'node:crypto';
import WebSocket from 'ws';
import type { KlineCandle } from '@tradeos/shared';
import { BybitClient } from './bybitClient.js';
import type {
  AggTradeEvent,
  AggTradeListener,
  DepthEvent,
  DepthListener,
  KlineEvent,
  KlineListener,
  MarketStreams,
  MarkPriceEvent,
  MarkPriceListener,
  MarkPriceRestSnapshot,
  ReconcileListener,
  UserDataListener,
} from './marketStreams.js';

export interface BybitStreamsOptions {
  client: BybitClient;
  publicWsUrl?: string;
  privateWsUrl?: string;
  heartbeatIntervalMs?: number;
  safetySyncIntervalMs?: number;
}

const BYBIT_TO_STD_INTERVAL: Record<string, string> = {
  '1': '1m',
  '3': '3m',
  '5': '5m',
  '15': '15m',
  '30': '30m',
  '60': '1h',
  '120': '2h',
  '240': '4h',
  '360': '6h',
  '720': '12h',
  D: '1d',
  W: '1w',
  M: '1M',
};

export class BybitStreamsManager implements MarketStreams {
  private readonly client: BybitClient;
  private readonly publicWsUrl: string;
  private readonly privateWsUrl: string;
  private readonly heartbeatIntervalMs: number;
  private readonly safetySyncIntervalMs: number;

  private publicWs: WebSocket | null = null;
  private privateWs: WebSocket | null = null;
  private publicPingTimer: NodeJS.Timeout | null = null;
  private privatePingTimer: NodeJS.Timeout | null = null;
  private safetySyncTimer: NodeJS.Timeout | null = null;

  private isRunning = false;
  private activeTradesCount = 0;
  private activeSymbols = new Set<string>();

  private orderbooks = new Map<
    string,
    { bids: Map<number, number>; asks: Map<number, number> }
  >();
  private tickerCache = new Map<
    string,
    { markPrice: number; fundingRate: number | null; nextFundingTime: number | null }
  >();

  private markPriceListeners = new Set<MarkPriceListener>();
  private klineListeners = new Set<KlineListener>();
  private aggTradeListeners = new Set<AggTradeListener>();
  private depthListeners = new Set<DepthListener>();
  private userDataListeners = new Set<UserDataListener>();
  private reconcileListeners = new Set<ReconcileListener>();

  constructor(options: BybitStreamsOptions) {
    this.client = options.client;
    this.publicWsUrl =
      options.publicWsUrl ||
      (this.client.isTestnet
        ? process.env.BYBIT_TESTNET_PUBLIC_WS_URL || 'wss://stream-testnet.bybit.com/v5/public/linear'
        : process.env.BYBIT_LIVE_PUBLIC_WS_URL || 'wss://stream.bybit.com/v5/public/linear');
    this.privateWsUrl =
      options.privateWsUrl ||
      (this.client.isTestnet
        ? process.env.BYBIT_TESTNET_PRIVATE_WS_URL || 'wss://stream-testnet.bybit.com/v5/private'
        : process.env.BYBIT_LIVE_PRIVATE_WS_URL || 'wss://stream.bybit.com/v5/private');
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.safetySyncIntervalMs = options.safetySyncIntervalMs ?? 45_000;
  }

  isConnected(): boolean {
    return this.publicWs?.readyState === WebSocket.OPEN;
  }

  isRateLimited(): boolean {
    return this.client.isRateLimited();
  }

  setActiveTradesCount(count: number): void {
    this.activeTradesCount = Math.max(0, count);
  }

  onMarkPrice(cb: MarkPriceListener): () => void {
    this.markPriceListeners.add(cb);
    return () => this.markPriceListeners.delete(cb);
  }

  onKline(cb: KlineListener): () => void {
    this.klineListeners.add(cb);
    return () => this.klineListeners.delete(cb);
  }

  onAggTrade(cb: AggTradeListener): () => void {
    this.aggTradeListeners.add(cb);
    return () => this.aggTradeListeners.delete(cb);
  }

  onDepth(cb: DepthListener): () => void {
    this.depthListeners.add(cb);
    return () => this.depthListeners.delete(cb);
  }

  onUserData(cb: UserDataListener): () => void {
    this.userDataListeners.add(cb);
    return () => this.userDataListeners.delete(cb);
  }

  onReconcile(cb: ReconcileListener): () => void {
    this.reconcileListeners.add(cb);
    return () => this.reconcileListeners.delete(cb);
  }

  private emitReconcile(reason: string): void {
    for (const listener of this.reconcileListeners) {
      try {
        listener(reason);
      } catch (err) {
        console.error('[BYBIT STREAMS] Reconcile listener error:', err);
      }
    }
  }

  private getSymbolTopics(symbol: string): string[] {
    const sym = symbol.toUpperCase();
    return [
      `tickers.${sym}`,
      `kline.1.${sym}`,
      `kline.5.${sym}`,
      `kline.15.${sym}`,
      `kline.60.${sym}`,
      `publicTrade.${sym}`,
      `orderbook.50.${sym}`,
    ];
  }

  private sendWsJson(ws: WebSocket | null, payload: Record<string, unknown>): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  async start(initialSymbols: string[] = ['SOLUSDT']): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;

    for (const sym of initialSymbols) {
      this.activeSymbols.add(sym.toUpperCase());
    }

    this.connectPublicWs();
    if (this.client.apiKey && this.client.apiSecret) {
      this.connectPrivateWs();
    }
    this.startSafetySyncTimer();
  }

  subscribeSymbol(symbol: string): void {
    const sym = symbol.toUpperCase();
    if (this.activeSymbols.has(sym)) return;
    this.activeSymbols.add(sym);
    this.sendWsJson(this.publicWs, {
      op: 'subscribe',
      args: this.getSymbolTopics(sym),
    });
  }

  unsubscribeSymbol(symbol: string): void {
    const sym = symbol.toUpperCase();
    if (!this.activeSymbols.has(sym)) return;
    this.activeSymbols.delete(sym);
    this.orderbooks.delete(sym);
    this.sendWsJson(this.publicWs, {
      op: 'unsubscribe',
      args: this.getSymbolTopics(sym),
    });
  }

  private connectPublicWs(): void {
    if (!this.isRunning) return;
    try {
      const ws = new WebSocket(this.publicWsUrl);
      this.publicWs = ws;

      ws.on('open', () => {
        const topics = Array.from(this.activeSymbols).flatMap((s) => this.getSymbolTopics(s));
        if (topics.length > 0) {
          this.sendWsJson(ws, { op: 'subscribe', args: topics });
        }
        if (this.publicPingTimer) clearInterval(this.publicPingTimer);
        this.publicPingTimer = setInterval(() => {
          this.sendWsJson(ws, { op: 'ping' });
        }, this.heartbeatIntervalMs);
      });

      ws.on('message', (data: WebSocket.RawData) => {
        try {
          this.processPublicMessage(JSON.parse(data.toString()));
        } catch (err) {
          console.error('[BYBIT PUBLIC WS] Parse error:', err);
        }
      });

      ws.on('error', (err: Error) => {
        console.error('[BYBIT PUBLIC WS] Error:', err.message);
      });

      ws.on('close', () => {
        this.publicWs = null;
        if (this.publicPingTimer) {
          clearInterval(this.publicPingTimer);
          this.publicPingTimer = null;
        }
        if (this.isRunning) {
          setTimeout(() => this.connectPublicWs(), 3000);
        }
      });
    } catch (err) {
      console.error('[BYBIT PUBLIC WS] Init failed:', err);
      if (this.isRunning) {
        setTimeout(() => this.connectPublicWs(), 5000);
      }
    }
  }

  public processPublicMessage(msg: any): void {
    if (!msg || typeof msg !== 'object') return;
    if (msg.op === 'pong' || msg.op === 'subscribe' || msg.ret_msg === 'pong') return;

    const topic = typeof msg.topic === 'string' ? msg.topic : '';
    if (!topic || !msg.data) return;

    // 1. Tickers (markPrice + fundingRate)
    if (topic.startsWith('tickers.')) {
      const sym = topic.slice('tickers.'.length).toUpperCase();
      const d = msg.data;
      const prev = this.tickerCache.get(sym) ?? {
        markPrice: 0,
        fundingRate: null,
        nextFundingTime: null,
      };
      const markPrice = d.markPrice !== undefined ? parseFloat(d.markPrice) : prev.markPrice;
      const fundingRate =
        d.fundingRate !== undefined ? parseFloat(d.fundingRate) : prev.fundingRate;
      const nextFundingTime =
        d.nextFundingTime !== undefined ? Number(d.nextFundingTime) : prev.nextFundingTime;

      const updated = {
        markPrice: Number.isFinite(markPrice) ? markPrice : prev.markPrice,
        fundingRate:
          fundingRate !== null && Number.isFinite(fundingRate) ? fundingRate : prev.fundingRate,
        nextFundingTime:
          nextFundingTime !== null && Number.isFinite(nextFundingTime)
            ? nextFundingTime
            : prev.nextFundingTime,
      };
      this.tickerCache.set(sym, updated);

      if (updated.markPrice > 0) {
        const ev: MarkPriceEvent = {
          symbol: sym,
          markPrice: updated.markPrice,
          fundingRate: updated.fundingRate,
          nextFundingTime: updated.nextFundingTime,
          time: Number(msg.ts || Date.now()),
        };
        for (const listener of this.markPriceListeners) {
          try {
            listener(ev);
          } catch (e) {
            console.error('[BYBIT STREAMS] MarkPrice listener error:', e);
          }
        }
      }
      return;
    }

    // 2. Klines (kline.<interval>.<symbol>)
    if (topic.startsWith('kline.')) {
      const parts = topic.split('.');
      if (parts.length < 3) return;
      const rawInterval = parts[1];
      const sym = parts[2].toUpperCase();
      const stdInterval = BYBIT_TO_STD_INTERVAL[rawInterval] ?? rawInterval;
      const rows = Array.isArray(msg.data) ? msg.data : [msg.data];

      for (const k of rows) {
        if (!k) continue;
        const candle: KlineCandle = {
          time: Math.floor(Number(k.start) / 1000),
          open: parseFloat(k.open),
          high: parseFloat(k.high),
          low: parseFloat(k.low),
          close: parseFloat(k.close),
          volume: parseFloat(k.volume),
        };
        const ev: KlineEvent = {
          symbol: sym,
          interval: stdInterval,
          candle,
          isFinal: Boolean(k.confirm),
        };
        for (const listener of this.klineListeners) {
          try {
            listener(ev);
          } catch (e) {
            console.error('[BYBIT STREAMS] Kline listener error:', e);
          }
        }
      }
      return;
    }

    // 3. Public Trades (publicTrade.<symbol>)
    if (topic.startsWith('publicTrade.')) {
      const sym = topic.slice('publicTrade.'.length).toUpperCase();
      const trades = Array.isArray(msg.data) ? msg.data : [msg.data];
      for (const t of trades) {
        if (!t) continue;
        const ev: AggTradeEvent = {
          symbol: sym,
          price: parseFloat(t.p),
          qty: parseFloat(t.v),
          isBuyerMaker: t.S === 'Sell',
          time: Number(t.T || msg.ts || Date.now()),
        };
        for (const listener of this.aggTradeListeners) {
          try {
            listener(ev);
          } catch (e) {
            console.error('[BYBIT STREAMS] AggTrade listener error:', e);
          }
        }
      }
      return;
    }

    // 4. L2 Orderbook (orderbook.50.<symbol>)
    if (topic.startsWith('orderbook.')) {
      const parts = topic.split('.');
      const sym = (parts[2] || '').toUpperCase();
      if (!sym) return;

      let book = this.orderbooks.get(sym);
      if (!book) {
        book = { bids: new Map<number, number>(), asks: new Map<number, number>() };
        this.orderbooks.set(sym, book);
      }

      const d = msg.data;
      const isSnapshot = msg.type === 'snapshot' || Number(d.u) === 1;
      if (isSnapshot) {
        book.bids.clear();
        book.asks.clear();
      }

      if (Array.isArray(d.b)) {
        for (const [pStr, qStr] of d.b) {
          const p = parseFloat(pStr);
          const q = parseFloat(qStr);
          if (!Number.isFinite(p)) continue;
          if (!Number.isFinite(q) || q <= 0) {
            book.bids.delete(p);
          } else {
            book.bids.set(p, q);
          }
        }
      }

      if (Array.isArray(d.a)) {
        for (const [pStr, qStr] of d.a) {
          const p = parseFloat(pStr);
          const q = parseFloat(qStr);
          if (!Number.isFinite(p)) continue;
          if (!Number.isFinite(q) || q <= 0) {
            book.asks.delete(p);
          } else {
            book.asks.set(p, q);
          }
        }
      }

      const sortedBids: [number, number][] = Array.from(book.bids.entries())
        .sort((a, b) => b[0] - a[0])
        .slice(0, 20);
      const sortedAsks: [number, number][] = Array.from(book.asks.entries())
        .sort((a, b) => a[0] - b[0])
        .slice(0, 20);

      const ev: DepthEvent = {
        symbol: sym,
        bids: sortedBids,
        asks: sortedAsks,
        time: Number(msg.ts || Date.now()),
      };
      for (const listener of this.depthListeners) {
        try {
          listener(ev);
        } catch (e) {
          console.error('[BYBIT STREAMS] Depth listener error:', e);
        }
      }
    }
  }

  private connectPrivateWs(): void {
    if (!this.isRunning || !this.client.apiKey || !this.client.apiSecret) return;
    try {
      const ws = new WebSocket(this.privateWsUrl);
      this.privateWs = ws;

      ws.on('open', () => {
        const expires = Date.now() + 10_000;
        const signature = crypto
          .createHmac('sha256', this.client.apiSecret)
          .update(`GET/realtime${expires}`)
          .digest('hex');
        this.sendWsJson(ws, {
          op: 'auth',
          args: [this.client.apiKey, expires, signature],
        });

        if (this.privatePingTimer) clearInterval(this.privatePingTimer);
        this.privatePingTimer = setInterval(() => {
          this.sendWsJson(ws, { op: 'ping' });
        }, this.heartbeatIntervalMs);
      });

      ws.on('message', (data: WebSocket.RawData) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.op === 'auth' && msg.success) {
            this.sendWsJson(ws, {
              op: 'subscribe',
              args: ['order', 'execution', 'position'],
            });
            return;
          }
          this.processPrivateMessage(msg);
        } catch (err) {
          console.error('[BYBIT PRIVATE WS] Parse error:', err);
        }
      });

      ws.on('error', (err: Error) => {
        console.error('[BYBIT PRIVATE WS] Error:', err.message);
      });

      ws.on('close', () => {
        this.privateWs = null;
        if (this.privatePingTimer) {
          clearInterval(this.privatePingTimer);
          this.privatePingTimer = null;
        }
        if (this.isRunning) {
          setTimeout(() => {
            this.connectPrivateWs();
            this.emitReconcile('BYBIT_PRIVATE_WS_RECONNECT');
          }, 3000);
        }
      });
    } catch (err) {
      console.error('[BYBIT PRIVATE WS] Init failed:', err);
    }
  }

  public processPrivateMessage(msg: any): void {
    if (!msg || typeof msg !== 'object') return;
    const topic = typeof msg.topic === 'string' ? msg.topic : '';
    if (!topic || !Array.isArray(msg.data)) return;

    if (topic === 'execution') {
      for (const item of msg.data) {
        const normalized = {
          clientOrderId: item.orderLinkId || '',
          orderId: String(item.orderId || ''),
          tradeId: String(item.execId || ''),
          lastFilledPrice: parseFloat(item.execPrice ?? '0') || 0,
          lastFilledQty: parseFloat(item.execQty ?? '0') || 0,
          executedQty: parseFloat(item.execQty ?? '0') || 0,
          commission: parseFloat(item.execFee ?? '0') || 0,
          commissionAsset: item.feeCurrency || 'USDT',
          tradeTime: Number(item.execTime || Date.now()),
          side: item.side === 'Sell' ? 'SELL' : 'BUY',
        };
        for (const listener of this.userDataListeners) {
          try {
            listener(normalized);
          } catch (e) {
            console.error('[BYBIT STREAMS] UserData listener error:', e);
          }
        }
      }
      return;
    }

    // Ignore `topic === 'order'` for userData fill dispatch: Bybit sends both `execution`
    // (with authoritative execId/execQty/execFee) and `order` (with cumExecQty and no execId).
    // Forwarding `order` without tradeId risks duplicate fill recording if `order` arrives before `execution`.
    if (topic === 'order') {
      return;
    }
  }

  private startSafetySyncTimer(): void {
    if (this.safetySyncTimer) clearInterval(this.safetySyncTimer);
    this.safetySyncTimer = setInterval(() => {
      if (!this.isRunning) return;
      if (this.activeTradesCount > 0) {
        this.emitReconcile('SAFETY_45S_POLL');
      }
    }, this.safetySyncIntervalMs);
  }

  async getHistoricalKlines(
    symbol: string,
    interval: string,
    limit: number,
    startTimeMs?: number,
    endTimeMs?: number
  ): Promise<KlineCandle[]> {
    return this.client.getKlines(symbol, interval, limit, startTimeMs, endTimeMs);
  }

  async getInitialDepth(
    symbol: string,
    limit: number = 20
  ): Promise<{ bids: [number, number][]; asks: [number, number][] }> {
    return this.client.getOrderbook(symbol, limit);
  }

  async getMarkPrice(symbol: string): Promise<MarkPriceRestSnapshot | null> {
    const sym = symbol.toUpperCase();
    const list = await this.client.getTickers(sym);
    const t = list[0];
    if (!t || t.markPrice === undefined) return null;
    const price = parseFloat(t.markPrice);
    if (!Number.isFinite(price) || price <= 0) return null;
    return {
      symbol: sym,
      markPrice: price,
      fundingRate: t.fundingRate !== undefined ? parseFloat(t.fundingRate) : null,
      nextFundingTime: t.nextFundingTime ? Number(t.nextFundingTime) : null,
    };
  }

  async getRecentAggTrades(
    symbol: string,
    limit: number = 1000
  ): Promise<AggTradeEvent[]> {
    const sym = symbol.toUpperCase();
    const list = await this.client.getRecentTrades(sym, limit);
    return list
      .slice()
      .reverse()
      .map((t: any) => ({
        symbol: sym,
        price: parseFloat(t.price ?? '0'),
        qty: parseFloat(t.size ?? '0'),
        isBuyerMaker: t.side === 'Sell',
        time: Number(t.time ?? Date.now()),
      }));
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    if (this.publicPingTimer) {
      clearInterval(this.publicPingTimer);
      this.publicPingTimer = null;
    }
    if (this.privatePingTimer) {
      clearInterval(this.privatePingTimer);
      this.privatePingTimer = null;
    }
    if (this.safetySyncTimer) {
      clearInterval(this.safetySyncTimer);
      this.safetySyncTimer = null;
    }
    if (this.publicWs) {
      try {
        this.publicWs.terminate();
      } catch {}
      this.publicWs = null;
    }
    if (this.privateWs) {
      try {
        this.privateWs.terminate();
      } catch {}
      this.privateWs = null;
    }
    this.markPriceListeners.clear();
    this.klineListeners.clear();
    this.aggTradeListeners.clear();
    this.depthListeners.clear();
    this.userDataListeners.clear();
    this.reconcileListeners.clear();
  }
}
