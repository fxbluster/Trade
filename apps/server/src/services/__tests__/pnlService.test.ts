import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PnlService } from '../pnlService.js';
import { ExchangeBannedError, ExchangeDegradedError } from '../../exchange/binanceClient.js';

function createMocks(options?: {
  requestImpl?: (...args: any[]) => Promise<any>;
  usedWeight1m?: number;
  isBanned?: boolean;
  remainingBanSec?: number;
}) {
  const dbRow = {
    total: 2,
    wins: 1,
    losses: 1,
    total_pnl: 12.5,
    total_fees: 1.5,
  };

  const mockDb = {
    prepare: vi.fn((sql: string) => {
      if (sql.includes('session_started_at')) {
        return { get: vi.fn(() => undefined) };
      }
      return { get: vi.fn(() => dbRow) };
    }),
  } as any;

  const mockTradesRepo = {
    getActivePosition: vi.fn(() => undefined),
  } as any;

  const requestMock = vi.fn(
    options?.requestImpl ??
      (async () => [
        { incomeType: 'REALIZED_PNL', income: '25.50', time: Date.now() },
        { incomeType: 'COMMISSION', income: '-1.25', time: Date.now() },
        { incomeType: 'FUNDING_FEE', income: '0.25', time: Date.now() },
      ])
  );

  let usedWeight = options?.usedWeight1m ?? 50;
  let banned = options?.isBanned ?? false;
  let remainingBan = options?.remainingBanSec ?? 0;

  const mockClient = {
    request: requestMock,
    isBanned: vi.fn(() => banned),
    getRemainingBanSeconds: vi.fn(() => remainingBan),
    getRateLimits: vi.fn(() => ({
      usedWeight1m: usedWeight,
      orderCount10s: 0,
      orderCount1m: 0,
    })),
    setUsedWeight: (w: number) => {
      usedWeight = w;
    },
    setBanned: (b: boolean, sec = 60) => {
      banned = b;
      remainingBan = sec;
    },
  } as any;

  const mockGetMarkPrice = vi.fn(() => 150);
  const mockGetActiveBroker = vi.fn(() => ({
    mode: 'BINANCE_DEMO' as const,
    getAccount: vi.fn(async () => ({
      equity: '5024.50',
      walletBalance: '5024.50',
      availableBalance: '5024.50',
      currency: 'USDT',
    })),
  }));

  const service = new PnlService(
    mockDb,
    mockTradesRepo,
    mockClient,
    mockGetMarkPrice,
    mockGetActiveBroker
  );

  return { service, mockClient, requestMock };
}

describe('PnlService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('caches /fapi/v1/income for 90s across UI polling intervals', async () => {
    const { service, requestMock } = createMocks();

    const first = await service.getPnlSummary('SOLUSDT');
    expect(first.today.realizedPnl).toBe(25.5);
    expect(first.today.netPnl).toBe(24.5);
    expect(requestMock).toHaveBeenCalledTimes(1);

    // Simulate 15s, 45s, and 89s UI polls — should hit cache
    vi.advanceTimersByTime(15_000);
    await service.getPnlSummary('SOLUSDT');
    vi.advanceTimersByTime(30_000);
    await service.getPnlSummary('SOLUSDT');
    vi.advanceTimersByTime(44_000);
    await service.getPnlSummary('SOLUSDT');
    expect(requestMock).toHaveBeenCalledTimes(1);

    // Advance past 90s TTL — should refresh
    vi.advanceTimersByTime(2_000);
    await service.getPnlSummary('SOLUSDT');
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent in-flight /fapi/v1/income requests', async () => {
    let resolveRequest!: (val: any[]) => void;
    const pendingPromise = new Promise<any[]>((resolve) => {
      resolveRequest = resolve;
    });

    const { service, requestMock } = createMocks({
      requestImpl: () => pendingPromise,
    });

    const p1 = service.getPnlSummary('SOLUSDT');
    const p2 = service.getPnlSummary('BTCUSDT');
    const p3 = service.getPnlSummary('ETHUSDT');

    // Allow microtasks up to client.request to run
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledTimes(1);

    resolveRequest([
      { incomeType: 'REALIZED_PNL', income: '40.00', time: Date.now() },
      { incomeType: 'COMMISSION', income: '-2.00', time: Date.now() },
    ]);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.today.realizedPnl).toBe(40);
    expect(r2.today.realizedPnl).toBe(40);
    expect(r3.today.realizedPnl).toBe(40);
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it('backs off for 60s on ExchangeDegradedError and falls back to DB or stale cache', async () => {
    let shouldFail = true;
    const { service, requestMock } = createMocks({
      requestImpl: async () => {
        if (shouldFail) {
          throw new ExchangeDegradedError(
            'Rate limit weight threshold reached (1003/1200). Scanner (P2) throttled to preserve execution bandwidth.'
          );
        }
        return [{ incomeType: 'REALIZED_PNL', income: '18.00', time: Date.now() }];
      },
    });

    // First call hits ExchangeDegradedError -> falls back to SQLite DB (12.5 - 1.5 = 11.0)
    const fallbackRes = await service.getPnlSummary('SOLUSDT');
    expect(fallbackRes.today.realizedPnl).toBe(12.5);
    expect(fallbackRes.today.netPnl).toBe(11);
    expect(requestMock).toHaveBeenCalledTimes(1);

    // Subsequent polls within 60s backoff do not hit Binance API
    vi.advanceTimersByTime(10_000);
    await service.getPnlSummary('SOLUSDT');
    vi.advanceTimersByTime(40_000);
    await service.getPnlSummary('SOLUSDT');
    expect(requestMock).toHaveBeenCalledTimes(1);

    // After 60s backoff expires, next poll retries and succeeds
    shouldFail = false;
    vi.advanceTimersByTime(11_000);
    const recovered = await service.getPnlSummary('SOLUSDT');
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(recovered.today.realizedPnl).toBe(18);
  });

  it('skips Binance call and enters backoff when usedWeight1m >= 1000', async () => {
    const { service, mockClient, requestMock } = createMocks({
      usedWeight1m: 1003,
    });

    const res = await service.getPnlSummary('SOLUSDT');
    expect(requestMock).not.toHaveBeenCalled();
    expect(res.today.realizedPnl).toBe(12.5);

    // Even if weight drops during the 60s backoff, it waits out the backoff window
    mockClient.setUsedWeight(100);
    vi.advanceTimersByTime(30_000);
    await service.getPnlSummary('SOLUSDT');
    expect(requestMock).not.toHaveBeenCalled();

    // Once backoff expires, it calls Binance
    vi.advanceTimersByTime(31_000);
    const afterBackoff = await service.getPnlSummary('SOLUSDT');
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(afterBackoff.today.realizedPnl).toBe(25.5);
  });

  it('respects ExchangeBannedError retryAfterSec duration', async () => {
    let shouldBan = true;
    const { service, requestMock } = createMocks({
      requestImpl: async () => {
        if (shouldBan) {
          throw new ExchangeBannedError(90);
        }
        return [{ incomeType: 'REALIZED_PNL', income: '50.00', time: Date.now() }];
      },
    });

    await service.getPnlSummary('SOLUSDT');
    expect(requestMock).toHaveBeenCalledTimes(1);

    // At +65s (past default 60s, before 90s retryAfterSec), still backed off
    shouldBan = false;
    vi.advanceTimersByTime(65_000);
    await service.getPnlSummary('SOLUSDT');
    expect(requestMock).toHaveBeenCalledTimes(1);

    // At +91s, backoff has expired and request succeeds
    vi.advanceTimersByTime(26_000);
    const res = await service.getPnlSummary('SOLUSDT');
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(res.today.realizedPnl).toBe(50);
  });

  it('skips Binance /fapi/v1/income in LOCAL_PAPER mode and aggregates today, threeDays, and weekly from SQLite trades', async () => {
    const now = Date.now();
    const paperTrades = [
      // Today (2h ago): -$199.73 loss, $4.20 fee
      {
        broker_mode: 'LOCAL_PAPER',
        realized_pnl: -199.73,
        fees_usd: 4.2,
        opened_at: now - 3 * 3600 * 1000,
        closed_at: now - 2 * 3600 * 1000,
      },
      // 2 days ago: +$60.00 win, $1.50 fee (included in threeDays & weekly, not today)
      {
        broker_mode: 'LOCAL_PAPER',
        realized_pnl: 60.0,
        fees_usd: 1.5,
        opened_at: now - 49 * 3600 * 1000,
        closed_at: now - 48 * 3600 * 1000,
      },
      // 5 days ago: -$25.00 loss, $0.80 fee (included in weekly only)
      {
        broker_mode: 'LOCAL_PAPER',
        realized_pnl: -25.0,
        fees_usd: 0.8,
        opened_at: now - 121 * 3600 * 1000,
        closed_at: now - 120 * 3600 * 1000,
      },
      // BINANCE_DEMO trade today: must be ignored in LOCAL_PAPER mode
      {
        broker_mode: 'BINANCE_DEMO',
        realized_pnl: 500.0,
        fees_usd: 2.0,
        opened_at: now - 3600 * 1000,
        closed_at: now - 1800 * 1000,
      },
    ];

    const mockDb = {
      prepare: vi.fn((sql: string) => {
        if (sql.includes('session_started_at')) {
          return { get: vi.fn(() => undefined) };
        }
        return {
          get: vi.fn((...args: any[]) => {
            const hasBrokerFilter = sql.includes('broker_mode = ?');
            const brokerMode = hasBrokerFilter ? args[0] : undefined;
            const startTime = hasBrokerFilter ? args[1] : args[0];

            const matched = paperTrades.filter((t) => {
              if (brokerMode && t.broker_mode !== brokerMode) return false;
              return t.closed_at >= startTime || (t.closed_at === null && t.opened_at >= startTime);
            });

            return {
              total: matched.length,
              wins: matched.filter((t) => t.realized_pnl > 0).length,
              losses: matched.filter((t) => t.realized_pnl < 0).length,
              total_pnl: matched.reduce((sum, t) => sum + t.realized_pnl, 0),
              total_fees: matched.reduce((sum, t) => sum + t.fees_usd, 0),
            };
          }),
        };
      }),
    } as any;

    const mockTradesRepo = {
      getActivePosition: vi.fn(() => undefined),
    } as any;

    const requestMock = vi.fn(async () => [
      { incomeType: 'REALIZED_PNL', income: '999.00', time: now },
    ]);
    const mockClient = {
      request: requestMock,
      isBanned: vi.fn(() => false),
      getRemainingBanSeconds: vi.fn(() => 0),
      getRateLimits: vi.fn(() => ({ usedWeight1m: 0, orderCount10s: 0, orderCount1m: 0 })),
    } as any;

    const service = new PnlService(
      mockDb,
      mockTradesRepo,
      mockClient,
      vi.fn(() => 150),
      vi.fn(() => ({
        mode: 'LOCAL_PAPER' as const,
        getAccount: vi.fn(async () => ({
          equity: '4800.27',
          walletBalance: '4800.27',
          availableBalance: '4800.27',
          currency: 'USDT',
        })),
      }))
    );

    const summary = await service.getPnlSummary('SOLUSDT');

    expect(requestMock).not.toHaveBeenCalled();

    // Today: -199.73 realized, -4.20 commission, -203.93 net
    expect(summary.today.realizedPnl).toBe(-199.73);
    expect(summary.today.commission).toBe(-4.2);
    expect(summary.today.netPnl).toBe(-203.93);
    expect(summary.today.tradeCount).toBe(1);
    expect(summary.today.lossCount).toBe(1);

    // 3 days: -199.73 + 60.00 = -139.73 realized, -5.70 commission, -145.43 net
    expect(summary.threeDays.realizedPnl).toBe(-139.73);
    expect(summary.threeDays.commission).toBe(-5.7);
    expect(summary.threeDays.netPnl).toBe(-145.43);
    expect(summary.threeDays.tradeCount).toBe(2);
    expect(summary.threeDays.winCount).toBe(1);
    expect(summary.threeDays.lossCount).toBe(1);

    // Weekly: -139.73 - 25.00 = -164.73 realized, -6.50 commission, -171.23 net
    expect(summary.weekly.realizedPnl).toBe(-164.73);
    expect(summary.weekly.commission).toBe(-6.5);
    expect(summary.weekly.netPnl).toBe(-171.23);
    expect(summary.weekly.tradeCount).toBe(3);
  });
});
