import type { KlineCandle } from '@tradeos/shared';

export interface MarkPriceEvent {
  symbol: string;
  markPrice: number;
  fundingRate: number | null;
  nextFundingTime: number | null;
  time: number;
}

export interface KlineEvent {
  symbol: string;
  interval: string;
  candle: KlineCandle;
  isFinal: boolean;
}

export interface AggTradeEvent {
  symbol: string;
  price: number;
  qty: number;
  isBuyerMaker: boolean;
  time: number;
}

export interface DepthEvent {
  symbol: string;
  bids: [number, number][];
  asks: [number, number][];
  time: number;
}

export interface MarkPriceRestSnapshot {
  symbol: string;
  markPrice: number;
  fundingRate: number | null;
  nextFundingTime: number | null;
}

export type MarkPriceListener = (event: MarkPriceEvent) => void;
export type KlineListener = (event: KlineEvent) => void;
export type AggTradeListener = (event: AggTradeEvent) => void;
export type DepthListener = (event: DepthEvent) => void;
export type UserDataListener = (event: any) => void;
export type ReconcileListener = (reason: string) => void;

export interface MarketStreams {
  start(initialSymbols?: string[]): Promise<void>;
  stop(): Promise<void> | void;
  isConnected(): boolean;
  subscribeSymbol(symbol: string): void;
  unsubscribeSymbol(symbol: string): void;
  setActiveTradesCount(count: number): void;

  onMarkPrice(cb: MarkPriceListener): () => void;
  onKline(cb: KlineListener): () => void;
  onAggTrade(cb: AggTradeListener): () => void;
  onDepth(cb: DepthListener): () => void;
  onUserData(cb: UserDataListener): () => void;
  onReconcile(cb: ReconcileListener): () => void;

  getHistoricalKlines(
    symbol: string,
    interval: string,
    limit: number,
    startTimeMs?: number,
    endTimeMs?: number
  ): Promise<KlineCandle[]>;
  getInitialDepth(
    symbol: string,
    limit?: number
  ): Promise<{ bids: [number, number][]; asks: [number, number][] }>;
  getMarkPrice(symbol: string): Promise<MarkPriceRestSnapshot | null>;
  getRecentAggTrades(symbol: string, limit?: number, endTimeMs?: number): Promise<AggTradeEvent[]>;
  isRateLimited(): boolean;
}
