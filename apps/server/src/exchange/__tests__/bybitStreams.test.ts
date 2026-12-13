import { describe, expect, it } from 'vitest';
import { BybitClient } from '../bybitClient.js';
import { BybitStreamsManager } from '../bybitStreams.js';
import type {
  AggTradeEvent,
  DepthEvent,
  KlineEvent,
  MarkPriceEvent,
} from '../marketStreams.js';

describe('BybitStreamsManager V5', () => {
  it('reconstructs sorted L2 orderbook from snapshot + delta (deletes size=0, upserts non-zero)', () => {
    const client = new BybitClient({ isTestnet: true });
    const streams = new BybitStreamsManager({ client });
    const depthEvents: DepthEvent[] = [];
    streams.onDepth((ev) => depthEvents.push(ev));

    // 1. Initial snapshot
    streams.processPublicMessage({
      topic: 'orderbook.50.SOLUSDT',
      type: 'snapshot',
      ts: 1700000000000,
      data: {
        s: 'SOLUSDT',
        b: [
          ['150.00', '10'],
          ['149.90', '20'],
        ],
        a: [
          ['150.10', '15'],
          ['150.20', '25'],
        ],
        u: 1,
      },
    });

    expect(depthEvents).toHaveLength(1);
    expect(depthEvents[0]!.bids).toEqual([
      [150.0, 10],
      [149.9, 20],
    ]);
    expect(depthEvents[0]!.asks).toEqual([
      [150.1, 15],
      [150.2, 25],
    ]);

    // 2. Delta: remove 150.00 bid (size 0), add 150.05 bid, update 150.10 ask
    streams.processPublicMessage({
      topic: 'orderbook.50.SOLUSDT',
      type: 'delta',
      ts: 1700000001000,
      data: {
        s: 'SOLUSDT',
        b: [
          ['150.00', '0'],
          ['150.05', '12'],
        ],
        a: [['150.10', '30']],
        u: 2,
      },
    });

    expect(depthEvents).toHaveLength(2);
    expect(depthEvents[1]!.bids).toEqual([
      [150.05, 12],
      [149.9, 20],
    ]);
    expect(depthEvents[1]!.asks).toEqual([
      [150.1, 30],
      [150.2, 25],
    ]);
  });

  it('merges tickers snapshot + delta and preserves fundingRate across partial deltas', () => {
    const client = new BybitClient({ isTestnet: true });
    const streams = new BybitStreamsManager({ client });
    const events: MarkPriceEvent[] = [];
    streams.onMarkPrice((ev) => events.push(ev));

    streams.processPublicMessage({
      topic: 'tickers.BTCUSDT',
      type: 'snapshot',
      ts: 1700000000000,
      data: {
        markPrice: '90000.5',
        fundingRate: '0.0001',
        nextFundingTime: '1700006400000',
      },
    });

    streams.processPublicMessage({
      topic: 'tickers.BTCUSDT',
      type: 'delta',
      ts: 1700000001000,
      data: {
        markPrice: '90010.0',
      },
    });

    expect(events).toHaveLength(2);
    expect(events[0]!.markPrice).toBe(90000.5);
    expect(events[0]!.fundingRate).toBe(0.0001);
    expect(events[1]!.markPrice).toBe(90010.0);
    expect(events[1]!.fundingRate).toBe(0.0001);
  });

  it('normalizes kline and publicTrade messages to TradeOS MarketStreams contracts', () => {
    const client = new BybitClient({ isTestnet: true });
    const streams = new BybitStreamsManager({ client });
    const klines: KlineEvent[] = [];
    const trades: AggTradeEvent[] = [];
    streams.onKline((k) => klines.push(k));
    streams.onAggTrade((t) => trades.push(t));

    streams.processPublicMessage({
      topic: 'kline.15.ETHUSDT',
      data: [
        {
          start: 1700000000000,
          open: '3000',
          high: '3010',
          low: '2995',
          close: '3005',
          volume: '123.45',
          confirm: true,
        },
      ],
    });

    expect(klines).toHaveLength(1);
    expect(klines[0]!.symbol).toBe('ETHUSDT');
    expect(klines[0]!.interval).toBe('15m');
    expect(klines[0]!.isFinal).toBe(true);
    expect(klines[0]!.candle.time).toBe(1700000000);
    expect(klines[0]!.candle.close).toBe(3005);

    streams.processPublicMessage({
      topic: 'publicTrade.ETHUSDT',
      data: [
        { p: '3005.5', v: '1.5', S: 'Sell', T: 1700000001000 },
        { p: '3006.0', v: '2.0', S: 'Buy', T: 1700000002000 },
      ],
    });

    expect(trades).toHaveLength(2);
    expect(trades[0]!.isBuyerMaker).toBe(true);
    expect(trades[1]!.isBuyerMaker).toBe(false);
    expect(trades[1]!.qty).toBe(2.0);
  });

  it('normalizes private execution messages for TradeManager.handleOrderTradeUpdate', () => {
    const client = new BybitClient({ apiKey: 'k', apiSecret: 's', isTestnet: true });
    const streams = new BybitStreamsManager({ client });
    const userEvents: any[] = [];
    streams.onUserData((ev) => userEvents.push(ev));

    streams.processPrivateMessage({
      topic: 'execution',
      data: [
        {
          orderLinkId: 'tos_abc123_tp1',
          orderId: 'bybit_tp1_99',
          execId: 'exec_999',
          execPrice: '155.25',
          execQty: '5',
          execFee: '0.155',
          feeCurrency: 'USDT',
          execTime: '1700000005000',
          side: 'Sell',
        },
      ],
    });

    expect(userEvents).toHaveLength(1);
    expect(userEvents[0]).toMatchObject({
      clientOrderId: 'tos_abc123_tp1',
      orderId: 'bybit_tp1_99',
      tradeId: 'exec_999',
      lastFilledPrice: 155.25,
      lastFilledQty: 5,
      commission: 0.155,
      side: 'SELL',
    });

    // `order` topic with cumExecQty should NOT emit a duplicate userData fill without tradeId
    streams.processPrivateMessage({
      topic: 'order',
      data: [
        {
          orderLinkId: 'tos_abc123_tp1',
          orderId: 'bybit_tp1_99',
          cumExecQty: '5',
          avgPrice: '155.25',
          side: 'Sell',
          orderStatus: 'Filled',
        },
      ],
    });
    expect(userEvents).toHaveLength(1);
  });
});
