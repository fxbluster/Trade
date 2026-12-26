import crypto from 'node:crypto';
import fs from 'node:fs';
import polka, { type PolkaInstance, type Request, type Response } from 'polka';
import type { DatabaseSync } from 'node:sqlite';
import {
  computeOrderPreview,
  isLiveBrokerMode,
  PROPFIRM_PRESETS,
  type OpenOrderRequest,
  type OrderPreviewResponse,
  type BrokerMode,
  type ExchangeFeed,
  type PropFirmProfileId,
  type CockpitState,
  type TechnicalSummary,
  type KlineCandle,
  type JournalSummary,
  type TrajectoryHorizon,
  type PillarAttributionResponse,
  type ConfluenceSnapshot,
  type CvdSnapshot,
  type YolRegimeId,
} from '@tradeos/shared';
import {
  EXCHANGE_FEED,
  BYBIT_TESTNET_API_KEY,
  BYBIT_TESTNET_API_SECRET,
  BYBIT_LIVE_API_KEY,
  BYBIT_LIVE_API_SECRET,
  BYBIT_RECV_WINDOW,
} from '../config.js';
import { BybitClient } from '../exchange/bybitClient.js';
import type { MarketStreams } from '../exchange/marketStreams.js';
import {
  TradesRepo,
  RiskStateRepo,
  AuditLogRepo,
  SettingsRepo
} from '../db/sqlite.js';
import {
  TradeManager,
  TradeManagerError
} from '../services/tradeManager.js';
import {
  BrokerFactory,
  type BrokerAdapter,
  ExchangeDegradedError,
  ExchangeBannedError
} from '../exchange/broker.js';
import { BinanceClient } from '../exchange/binanceClient.js';
import type { BinanceStreamsManager } from '../exchange/binanceStreams.js';
import type { CvdEngine } from '../quant/cvd.js';
import {
  calculateKellyCriterion,
  calculateMaxDrawdown,
  calculateMaxDrawdownUsd,
  calculateProfitFactor
} from '../quant/riskEngine.js';
import { generateMentorBrief } from '../quant/sokratMentor.js';
import { scanMarket } from '../quant/scanner.js';
import { promptGeminiMentor } from '../services/geminiClient.js';
import type { MarketRecorderService } from '../services/marketRecorderService.js';
import type { ShadowArenaService } from '../services/shadowArenaService.js';
import type { SlugsService } from '../services/slugsService.js';
import type { ParityRadarService } from '../services/parityRadarService.js';
import {
  isValidYolRegimeId,
  mapSlugConfigToAutoPilot,
  type RegimeChampionManager,
} from '../services/regimeChampionService.js';
import type { GateBlocksRepo } from '../db/sqlite.js';
import {
  validateHost,
  validateOrigin,
  requireSessionToken,
  jsonBodyParser
} from '../security/auth.js';
import {
  SESSION_TOKEN,
  getWebhookSecret,
  getOperatorAccessPin
} from '../config.js';
import type { ConfluenceEngine } from '../quant/confluenceEngine.js';
import type { AutoPilotManager } from '../services/autoPilotManager.js';
import type { DecisionAuditService } from '../services/decisionAuditService.js';
import type { PillarAttributionService } from '../services/pillarAttributionService.js';
import type { PnlService } from '../services/pnlService.js';
import {
  PropFirmConflictError,
  formatPropFirmCertificateMarkdown,
  type PropFirmRiskGuard,
} from '../quant/propFirmRiskGuard.js';

export interface AppContext {
  tradeManager: TradeManager;
  broker: BrokerAdapter;
  binanceClient?: BinanceClient;
  bybitClient?: BybitClient;
  exchangeFeed?: ExchangeFeed;
  db: DatabaseSync;
  streamsManager?: MarketStreams;
  cvdEngine?: CvdEngine;
  confluenceEngine?: ConfluenceEngine;
  getConfluenceSnapshot?: (symbol: string) => ConfluenceSnapshot | null;
  getCvdSnapshot?: (symbol: string) => CvdSnapshot | null;
  getConfluenceEngine?: (symbol: string) => ConfluenceEngine | undefined;
  watchlistSymbols?: string[];
  autoPilotManager?: AutoPilotManager;
  decisionAuditService?: DecisionAuditService;
  pillarAttributionService?: PillarAttributionService;
  pnlService?: PnlService;
  propFirmRiskGuard?: PropFirmRiskGuard;
  marketRecorder?: MarketRecorderService;
  shadowArenaService?: ShadowArenaService;
  slugsService?: SlugsService;
  parityRadarService?: ParityRadarService;
  regimeChampionManager?: RegimeChampionManager;
  gateBlocksRepo?: GateBlocksRepo;
  getPropFirmWalletBalance?: () => number;
  activeSymbol?: string;
  getActiveSymbol?: () => string;
  getMarkPrice?: (symbol: string) => number;
  setActiveSymbol?: (symbol: string) => void;
  getIndicators?: (symbol: string) => TechnicalSummary | null;
  getKlines?: (symbol: string, interval: string, limit: number, startTime?: number, endTime?: number) => Promise<KlineCandle[]>;
  getFunding?: (symbol: string) => { rate: number | null; nextTime: number | null };
  onBrokerModeChange?: (adapter: BrokerAdapter) => void;
}

export type RouteOptions = AppContext;

export function aggregateTradesToKlines(
  trades: Array<{ p: string | number; q: string | number; T: number }>,
  stepSec: number
): KlineCandle[] {
  const buckets = new Map<number, KlineCandle>();
  const sorted = [...trades].sort((a, b) => Number(a.T) - Number(b.T));
  for (const t of sorted) {
    const tsMs = Number(t.T);
    const price = Number(t.p);
    const qty = Number(t.q);
    if (!Number.isFinite(tsMs) || !Number.isFinite(price) || price <= 0) continue;
    const bucket = Math.floor(tsMs / 1000 / stepSec) * stepSec;
    const existing = buckets.get(bucket);
    if (!existing) {
      buckets.set(bucket, {
        time: bucket,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: Number.isFinite(qty) ? qty : 0,
      });
    } else {
      existing.high = Math.max(existing.high, price);
      existing.low = Math.min(existing.low, price);
      existing.close = price;
      if (Number.isFinite(qty)) existing.volume += qty;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

function sendJson(res: Response, statusCode: number, data: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
}

const IN_FLIGHT_AUTOPILOT_STATES = new Set([
  'PLACING_ORDER',
  'LIMIT_CHASING',
  'POSITION_OPEN',
  'CLOSING',
]);

const PROXY_FORWARDING_HEADERS = [
  'x-forwarded-for',
  'cf-connecting-ip',
  'forwarded',
  'x-real-ip',
  'true-client-ip',
] as const;

const LOOPBACK_REMOTE_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isUnproxiedLoopback(req: Request): boolean {
  const remoteAddr = req.socket?.remoteAddress;
  if (!remoteAddr || !LOOPBACK_REMOTE_ADDRS.has(remoteAddr)) {
    return false;
  }
  const headers = req.headers || {};
  for (const headerName of PROXY_FORWARDING_HEADERS) {
    const val = headers[headerName];
    if (val !== undefined && String(val).trim() !== '') {
      return false;
    }
  }
  return true;
}

async function resolvePropFirmWalletBalance(ctx: AppContext): Promise<number> {
  let walletBalance = 0;

  if (ctx.broker?.mode === 'LOCAL_PAPER' && typeof ctx.broker?.getAccount === 'function') {
    try {
      const account = await ctx.broker.getAccount();
      if (account && Number.isFinite(account.walletBalance) && account.walletBalance > 0) {
        return account.walletBalance;
      }
    } catch {
      // Tolerate transient errors and fall back to cached balance
    }
  }

  try {
    const cached = ctx.getPropFirmWalletBalance?.();
    if (typeof cached === 'number' && Number.isFinite(cached) && cached > 0) {
      walletBalance = cached;
    }
  } catch {
    walletBalance = 0;
  }

  if (walletBalance <= 0 && typeof ctx.broker?.getAccount === 'function') {
    try {
      const account = await ctx.broker.getAccount();
      if (account && Number.isFinite(account.walletBalance) && account.walletBalance > 0) {
        walletBalance = account.walletBalance;
      }
    } catch {
      // Tolerate transient exchange errors without returning 500
    }
  }

  return walletBalance;
}

function computeClosedTradeWinStats(
  db: DatabaseSync,
  brokerMode: BrokerMode,
  startTime: number
): { tradeCount: number; winCount: number; lossCount: number; winRate: number } {
  const row = db
    .prepare(
      `SELECT
        COUNT(*) as total,
        SUM(CASE WHEN (COALESCE(realized_pnl, 0) - COALESCE(fees_usd, 0)) >= 0 THEN 1 ELSE 0 END) as wins,
        SUM(CASE WHEN (COALESCE(realized_pnl, 0) - COALESCE(fees_usd, 0)) < 0 THEN 1 ELSE 0 END) as losses
      FROM trades
      WHERE broker_mode = ?
        AND status = 'CLOSED'
        AND COALESCE(closed_at, opened_at) >= ?`
    )
    .get(brokerMode, startTime) as { total?: number; wins?: number; losses?: number } | undefined;

  const tradeCount = Number(row?.total || 0);
  const winCount = Number(row?.wins || 0);
  const lossCount = Number(row?.losses || 0);
  const winRate = tradeCount > 0 ? Number(((winCount / tradeCount) * 100).toFixed(1)) : 0;
  return { tradeCount, winCount, lossCount, winRate };
}

/**
 * Registers all 16 TradeOS v2 REST endpoints on the Polka application.
 */
export function registerRoutes(app: PolkaInstance, ctx: AppContext): PolkaInstance {
  const tradesRepo = new TradesRepo(ctx.db);
  const riskRepo = new RiskStateRepo(ctx.db);
  const auditRepo = new AuditLogRepo(ctx.db);
  const settingsRepo = new SettingsRepo(ctx.db);

  let fallbackSymbol = (ctx.activeSymbol || 'SOLUSDT').toUpperCase();
  const resolveActiveSymbol = (): string =>
    (ctx.getActiveSymbol?.() || fallbackSymbol).toUpperCase();

  // Apply security and auth middlewares
  app.use(validateHost);
  app.use(validateOrigin);
  app.use(requireSessionToken);
  app.use(jsonBodyParser);

  const bootTimeMs = Date.now() - Math.floor(process.uptime() * 1000);

  // 1. GET /api/health — Public liveliness & exchange status check
  app.get('/api/health', (req: Request, res: Response) => {
    const exchangeHealth = (ctx.broker as unknown as { getHealth?: () => string })?.getHealth?.() || 'HEALTHY';
    const wsConnected = ctx.streamsManager
      ? ctx.streamsManager.isConnected()
      : true;

    sendJson(res, 200, {
      ok: true,
      uptimeSec: Math.floor(process.uptime()),
      bootTimeMs,
      exchangeHealth,
      wsConnected,
      brokerMode: ctx.broker.mode,
      exchangeFeed: ctx.exchangeFeed ?? EXCHANGE_FEED,
      restLatency:
        ctx.bybitClient?.getRestLatencyStats?.() ?? ctx.binanceClient?.getLatencyStats?.(),
    });
  });

  // 2. GET /api/auth/session — Session token acquisition (unproxied loopback or X-Operator-Pin)
  app.get('/api/auth/session', (req: Request, res: Response) => {
    if (!req.socket?.remoteAddress) {
      return sendJson(res, 403, { error: 'Forbidden: Missing client socket address' });
    }

    const expectedPin = getOperatorAccessPin();
    const publicDomain = (process.env.PUBLIC_DOMAIN || '').trim();
    if (publicDomain && expectedPin.length < 16) {
      return sendJson(res, 403, {
        error: 'Forbidden: PUBLIC_DOMAIN tunnel requires OPERATOR_ACCESS_PIN (>= 16 chars)',
      });
    }

    if (isUnproxiedLoopback(req)) {
      return sendJson(res, 200, { token: SESSION_TOKEN });
    }

    const rawPin = req.headers['x-operator-pin'];
    const providedPin = Array.isArray(rawPin) ? rawPin[0] : rawPin;
    if (!providedPin || typeof providedPin !== 'string' || expectedPin.length < 16) {
      return sendJson(res, 401, { error: 'Unauthorized: Valid X-Operator-Pin required' });
    }

    const a = Buffer.from(providedPin.trim());
    const b = Buffer.from(expectedPin);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return sendJson(res, 401, { error: 'Unauthorized: Invalid X-Operator-Pin' });
    }

    return sendJson(res, 200, { token: SESSION_TOKEN });
  });

  // 3. GET /api/state — Full cockpit snapshot
  app.get('/api/state', async (req: Request, res: Response) => {
    try {
      const sym = resolveActiveSymbol();
      const markPrice = ctx.tradeManager.getMarkPrice(sym);
      const funding = ctx.getFunding ? ctx.getFunding(sym) : { rate: null, nextTime: null };
      const account = await ctx.broker.getAccount().catch(() => ({
        walletBalance: 0,
        equity: 0,
        availableBalance: 0,
        unrealizedPnl: 0,
        currency: 'USDT',
      }));
      const activePosition = tradesRepo.getActivePosition(ctx.broker.mode, sym);
      const activePositions = tradesRepo.getAllActivePositions(ctx.broker.mode);
      const trackedSymbols = new Set(activePositions.map((t) => t.symbol.toUpperCase()));
      const rawExchangePositions =
        typeof ctx.broker.getAllPositions === 'function'
          ? await ctx.broker.getAllPositions().catch(() => [])
          : [];
      const exchangePositions = rawExchangePositions
        .filter((p) => {
          const isTracked = trackedSymbols.has(p.symbol.toUpperCase());
          const notional = Math.abs(p.positionAmt * (p.markPrice || p.entryPrice || 0));
          return isTracked || notional >= 5;
        })
        .map((p) => ({
          symbol: p.symbol,
          positionAmt: p.positionAmt,
          entryPrice: p.entryPrice,
          markPrice: p.markPrice,
          unRealizedProfit: p.unRealizedProfit,
          leverage: p.leverage,
          tracked: trackedSymbols.has(p.symbol.toUpperCase()),
        }));
      const openOrders = await ctx.broker.getOpenOrders(sym).catch(() => []);
      const indicators = ctx.getIndicators ? ctx.getIndicators(sym) : null;
      const cvd = ctx.getCvdSnapshot?.(sym) ?? ctx.cvdEngine?.getSnapshot() ?? null;
      const risk = riskRepo.get(ctx.broker.mode) || {
        broker_mode: ctx.broker.mode,
        consecutive_losses: 0,
        cooldown_until: 0,
        cooldown_reason: null,
        session_net_pnl: 0,
        session_started_at: Date.now(),
        updated_at: Date.now()
      };
      const sokrat = generateMentorBrief({ indicators, markPrice }, risk);
      const exchangeHealth = (ctx.broker as unknown as { getHealth?: () => string })?.getHealth?.() || 'HEALTHY';

      const state: CockpitState = {
        symbol: sym,
        markPrice,
        fundingRate: funding.rate,
        nextFundingTime: funding.nextTime,
        account,
        activePosition,
        activePositions,
        exchangePositions,
        openOrders,
        indicators,
        cvd,
        risk,
        sokrat,
        exchangeHealth: exchangeHealth as CockpitState['exchangeHealth'],
        brokerMode: ctx.broker.mode
      };

      sendJson(res, 200, state);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to retrieve cockpit state: ${msg}` });
    }
  });

  // 4. GET /api/klines — Chart candle feed
  app.get('/api/klines', async (req: Request, res: Response) => {
    try {
      const query = (req.query || {}) as Record<string, string>;
      const symbol = (query.symbol || resolveActiveSymbol()).toUpperCase();
      const interval = query.interval || '1m';
      const limit = Math.min(Number(query.limit) || 500, 1000);
      const parsedStart = query.startTime !== undefined ? Number(query.startTime) : undefined;
      const parsedEnd = query.endTime !== undefined ? Number(query.endTime) : undefined;
      const startTime = typeof parsedStart === 'number' && Number.isFinite(parsedStart) && parsedStart > 0 ? Math.floor(parsedStart) : undefined;
      const endTime = typeof parsedEnd === 'number' && Number.isFinite(parsedEnd) && parsedEnd > 0 ? Math.floor(parsedEnd) : undefined;

      if (interval === '5s' || interval === '15s') {
        const stepSec = interval === '5s' ? 5 : 15;
        if (ctx.streamsManager) {
          const aggTrades = await ctx.streamsManager.getRecentAggTrades(symbol, 1000, endTime);
          const klines = aggregateTradesToKlines(
            aggTrades.map((t) => ({ p: t.price, q: t.qty, T: t.time })),
            stepSec
          );
          return sendJson(res, 200, { symbol, interval, klines });
        }
        let aggUrl = `https://fapi.binance.com/fapi/v1/aggTrades?symbol=${encodeURIComponent(symbol)}&limit=1000`;
        if (endTime !== undefined) aggUrl += `&endTime=${endTime}`;
        const aggRes = await fetch(aggUrl, { signal: AbortSignal.timeout(5000) });
        if (!aggRes.ok) {
          return sendJson(res, aggRes.status, { error: 'Failed to fetch aggTrades from exchange' });
        }
        const rawTrades = (await aggRes.json()) as Array<{ p: string | number; q: string | number; T: number }>;
        const klines = aggregateTradesToKlines(Array.isArray(rawTrades) ? rawTrades : [], stepSec);
        return sendJson(res, 200, { symbol, interval, klines });
      }

      if (ctx.getKlines) {
        const klines = await ctx.getKlines(symbol, interval, limit, startTime, endTime);
        return sendJson(res, 200, { symbol, interval, klines });
      }

      if (ctx.streamsManager) {
        const klines = await ctx.streamsManager.getHistoricalKlines(symbol, interval, limit, startTime, endTime);
        return sendJson(res, 200, { symbol, interval, klines });
      }

      // Fallback: direct public Binance futures REST
      let url = `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
      if (startTime !== undefined) url += `&startTime=${startTime}`;
      if (endTime !== undefined) url += `&endTime=${endTime}`;
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) {
        return sendJson(res, response.status, { error: 'Failed to fetch klines from exchange' });
      }

      const raw = await response.json() as (string | number)[][];
      const klines: KlineCandle[] = raw.map(row => ({
        time: Math.floor(Number(row[0]) / 1000),
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5])
      }));

      sendJson(res, 200, { symbol, interval, klines });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 502, { error: `Error fetching klines: ${msg}` });
    }
  });

  // 5. GET /api/scanner — Top Binance Futures USDT-M pairs
  app.get('/api/scanner', async (req: Request, res: Response) => {
    try {
      const items = await scanMarket();
      sendJson(res, 200, items);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 502, { error: `Market scan failed: ${msg}` });
    }
  });

  // 6. POST /api/symbol — Change active trading symbol
  app.post('/api/symbol', (req: Request, res: Response) => {
    const { symbol } = (req.body || {}) as { symbol?: string };
    if (!symbol || typeof symbol !== 'string') {
      return sendJson(res, 400, { error: 'Missing or invalid symbol string' });
    }

    const cleanSymbol = symbol.trim().toUpperCase();
    const isWatchlistSwitch = Boolean(ctx.watchlistSymbols?.some((s) => s.toUpperCase() === cleanSymbol));

    // Guard: conflict if active open position exists (allow non-destructive chart switch within watchlist)
    const active = tradesRepo.getActivePosition(ctx.broker.mode);
    if (
      !isWatchlistSwitch &&
      active &&
      (active.status === 'OPEN' ||
        active.status === 'PARTIALLY_CLOSED' ||
        active.status === 'CLOSING' ||
        active.status === 'CLOSING_IN_PROGRESS')
    ) {
      return sendJson(res, 409, {
        error: 'Cannot switch symbol while an active position is open',
        code: 'OPEN_POSITION_EXISTS',
      });
    }

    fallbackSymbol = cleanSymbol;

    if (ctx.setActiveSymbol) {
      ctx.setActiveSymbol(cleanSymbol);
    }

    sendJson(res, 200, { success: true, symbol: cleanSymbol });
  });

  // 7. POST /api/broker/mode — Switch between LOCAL_PAPER, BINANCE_DEMO, BYBIT_TESTNET, BYBIT_LIVE
  app.post('/api/broker/mode', (req: Request, res: Response) => {
    const { mode } = (req.body || {}) as { mode?: BrokerMode };
    const validModes: BrokerMode[] = ['LOCAL_PAPER', 'BINANCE_DEMO', 'BYBIT_TESTNET', 'BYBIT_LIVE'];
    if (!mode || !validModes.includes(mode)) {
      return sendJson(res, 400, {
        error: 'Invalid broker mode. Must be LOCAL_PAPER, BINANCE_DEMO, BYBIT_TESTNET, or BYBIT_LIVE',
      });
    }

    const activeFeed = ctx.exchangeFeed ?? EXCHANGE_FEED;
    if ((mode === 'BYBIT_TESTNET' || mode === 'BYBIT_LIVE') && activeFeed !== 'bybit') {
      return sendJson(res, 409, {
        error: `Cannot switch to ${mode} while EXCHANGE_FEED=${activeFeed}. Set EXCHANGE_FEED=bybit and restart.`,
      });
    }
    if (mode === 'BINANCE_DEMO' && activeFeed !== 'binance') {
      return sendJson(res, 409, {
        error: `Cannot switch to BINANCE_DEMO while EXCHANGE_FEED=${activeFeed}. Set EXCHANGE_FEED=binance and restart.`,
      });
    }

    // Guard: conflict if active open position exists
    const active = tradesRepo.getActivePosition(ctx.broker.mode);
    if (
      active &&
      (active.status === 'OPEN' ||
        active.status === 'PARTIALLY_CLOSED' ||
        active.status === 'CLOSING' ||
        active.status === 'CLOSING_IN_PROGRESS')
    ) {
      return sendJson(res, 409, { error: 'Cannot switch broker mode while an active position is open' });
    }

    const apState = ctx.autoPilotManager?.getState();
    if (apState && IN_FLIGHT_AUTOPILOT_STATES.has(apState)) {
      return sendJson(res, 409, {
        error: `Cannot switch broker mode while AutoPilot is ${apState}`,
        code: 'AUTOPILOT_IN_FLIGHT',
      });
    }

    try {
      let newAdapter: BrokerAdapter;
      if (mode === 'BINANCE_DEMO') {
        newAdapter = BrokerFactory.getAdapter('BINANCE_DEMO', {
          db: ctx.db,
          client: ctx.binanceClient ?? new BinanceClient(),
        });
      } else if (mode === 'BYBIT_TESTNET' || mode === 'BYBIT_LIVE') {
        const isTestnet = mode === 'BYBIT_TESTNET';
        const bybitClient =
          ctx.bybitClient && ctx.bybitClient.isTestnet === isTestnet
            ? ctx.bybitClient
            : new BybitClient({
                isTestnet,
                apiKey: isTestnet ? BYBIT_TESTNET_API_KEY : BYBIT_LIVE_API_KEY,
                apiSecret: isTestnet ? BYBIT_TESTNET_API_SECRET : BYBIT_LIVE_API_SECRET,
                recvWindow: BYBIT_RECV_WINDOW,
              });
        newAdapter = BrokerFactory.getAdapter(mode, {
          db: ctx.db,
          bybitClient,
        });
      } else {
        newAdapter = BrokerFactory.getAdapter('LOCAL_PAPER', { db: ctx.db });
      }
      ctx.broker = newAdapter;
      ctx.tradeManager.setBroker(newAdapter);
      ctx.tradeManager.setBrokerMode(mode);
      (ctx.autoPilotManager as { setBroker?: (b: BrokerAdapter) => void } | undefined)?.setBroker?.(newAdapter);
      (tradesRepo as { invalidateActiveCache?: () => void }).invalidateActiveCache?.();
      settingsRepo.set('broker_mode', mode);
      if (ctx.onBrokerModeChange) {
        ctx.onBrokerModeChange(newAdapter);
      }

      sendJson(res, 200, { success: true, mode });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to switch broker mode: ${msg}` });
    }
  });

  // 8. POST /api/orders/preview — Pre-trade calculation & Dead-SL armor preview
  app.post('/api/orders/preview', (req: Request, res: Response) => {
    const orderReq = req.body as OpenOrderRequest;
    if (!orderReq || !orderReq.symbol || !orderReq.side || !orderReq.marginUsd || !orderReq.leverage) {
      return sendJson(res, 400, { error: 'Missing required order preview fields' });
    }

    const markPrice = ctx.tradeManager.getMarkPrice(orderReq.symbol) || orderReq.limitPrice || 100;
    const tickSize = 0.01;
    const stepSize = 0.001;
    const mmr = 0.005;

    const preview: OrderPreviewResponse = computeOrderPreview(
      orderReq,
      markPrice,
      tickSize,
      stepSize,
      mmr
    );

    sendJson(res, 200, preview);
  });

  // 9. POST /api/orders/open — Open leveraged bracket position with risk armor
  app.post('/api/orders/open', async (req: Request, res: Response) => {
    const orderReq = req.body as OpenOrderRequest;
    if (!orderReq || !orderReq.symbol || !orderReq.side || !orderReq.marginUsd || !orderReq.leverage) {
      return sendJson(res, 400, { error: 'Missing required fields in open order request' });
    }

    try {
      const trade = await ctx.tradeManager.openPosition(orderReq);
      sendJson(res, 200, { success: true, trade });
    } catch (err: unknown) {
      if (err instanceof TradeManagerError) {
        if (err.code === 'ERR_COOLDOWN_ACTIVE') {
          return sendJson(res, 423, { error: err.message, code: err.code });
        }
        if (err.code === 'ERR_EXCHANGE_DEGRADED' || err.code === 'ERR_EXCHANGE_BANNED') {
          return sendJson(res, 503, { error: err.message, code: err.code });
        }
        if (err.code === 'ERR_BRACKET_COMPENSATION_UNWIND' || err.code === 'ERR_EMERGENCY_UNWIND_FAILED') {
          return sendJson(res, 502, { error: err.message, code: err.code });
        }
        return sendJson(res, err.statusCode || 400, { error: err.message, code: err.code });
      }

      if (err instanceof ExchangeBannedError || err instanceof ExchangeDegradedError) {
        return sendJson(res, 503, { error: err.message });
      }

      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to open order: ${msg}` });
    }
  });

  // 10. POST /api/orders/close — Emergency or market exit with OCO cancellation
  app.post('/api/orders/close', async (req: Request, res: Response) => {
    const { symbol, reason } = (req.body || {}) as { symbol?: string; reason?: string };
    const sym = (symbol || resolveActiveSymbol()).toUpperCase();

    try {
      const trade = await ctx.tradeManager.closePosition(sym, reason || 'USER_MANUAL');
      sendJson(res, 200, { success: true, trade });
    } catch (err: unknown) {
      if (err instanceof TradeManagerError && err.code === 'ERR_NO_ACTIVE_POSITION') {
        const exchangePos = await ctx.broker.getPosition(sym).catch(() => null);
        if (exchangePos && Math.abs(exchangePos.positionAmt) > 1e-8) {
          await ctx.broker.cancelAllOrders(sym).catch(() => {});
          const closeRes = await ctx.broker.closePosition(sym, Math.abs(exchangePos.positionAmt));
          return sendJson(res, 200, { success: true, untrackedClosed: true, closeRes });
        }
      }
      const msg = err instanceof Error ? err.message : String(err);
      const status = err instanceof TradeManagerError ? err.statusCode : 500;
      sendJson(res, status, { error: `Close position failed: ${msg}` });
    }
  });

  // 11. POST /api/orders/breakeven — Fail-closed Breakeven SL migration
  app.post('/api/orders/breakeven', async (req: Request, res: Response) => {
    const { symbol } = (req.body || {}) as { symbol?: string };
    const sym = (symbol || resolveActiveSymbol()).toUpperCase();

    try {
      const trade = await ctx.tradeManager.moveToBreakeven(sym);
      sendJson(res, 200, { success: true, trade });
    } catch (err: unknown) {
      if (err instanceof TradeManagerError) {
        if (err.code === 'ERR_BREAKEVEN_RESTORE_FAILED_UNWOUND') {
          return sendJson(res, 502, { error: err.message, code: err.code });
        }
        return sendJson(res, err.statusCode || 400, { error: err.message, code: err.code });
      }
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Breakeven adjustment failed: ${msg}` });
    }
  });

  // 12. DELETE /api/orders/:orderId — Cancel active limit or algo order
  app.delete('/api/orders/:orderId', async (req: Request, res: Response) => {
    const { orderId } = req.params;
    const query = (req.query || {}) as Record<string, string>;
    const symbol = (query.symbol || resolveActiveSymbol()).toUpperCase();
    const isAlgo = query.isAlgo === 'true' || (req.body as { isAlgo?: boolean })?.isAlgo === true;

    try {
      const success = await ctx.broker.cancelOrder(symbol, orderId, isAlgo);
      sendJson(res, 200, { success, orderId });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to cancel order: ${msg}` });
    }
  });

  // 13. POST /api/sync — Immediate exchange reconciliation
  app.post('/api/sync', async (req: Request, res: Response) => {
    try {
      await ctx.tradeManager.reconcileWithExchange();
      sendJson(res, 200, { success: true, syncedAt: Date.now() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 502, { error: `Reconciliation sync failed: ${msg}` });
    }
  });

  // 14. GET /api/journal — Closed trade log and institutional metrics
  app.get('/api/journal', (req: Request, res: Response) => {
    const query = (req.query || {}) as Record<string, string>;
    const limit = Math.min(Number(query.limit) || 50, 200);
    const offset = Math.max(Number(query.offset) || 0, 0);
    const symbol = query.symbol ? query.symbol.toUpperCase() : undefined;

    const trades = tradesRepo.listClosed(ctx.broker.mode, limit, offset, symbol);
    const totalTrades = tradesRepo.countClosed(ctx.broker.mode, symbol);

    const allClosedDesc = totalTrades > 0
      ? tradesRepo.listClosed(ctx.broker.mode, totalTrades, 0, symbol)
      : [];
    const allClosedAsc = [...allClosedDesc].sort((a, b) => {
      const ca = a.closed_at ?? a.opened_at;
      const cb = b.closed_at ?? b.opened_at;
      return ca !== cb ? ca - cb : a.opened_at - b.opened_at;
    });

    const cachedWallet = ctx.getPropFirmWalletBalance?.();
    const initialEquity =
      ctx.propFirmRiskGuard
        ? 50_000
        : cachedWallet && Number.isFinite(cachedWallet) && cachedWallet > 0
          ? cachedWallet
          : 10_000;

    const winRate = allClosedAsc.length > 0
      ? Number(((allClosedAsc.filter(t => (t.realized_pnl - t.fees_usd) > 0).length / allClosedAsc.length) * 100).toFixed(2))
      : 0;

    const summary: JournalSummary = {
      trades,
      totalTrades,
      winRate,
      profitFactor: calculateProfitFactor(allClosedAsc),
      maxDrawdown: calculateMaxDrawdown(allClosedAsc, initialEquity),
      maxDrawdownUsd: calculateMaxDrawdownUsd(allClosedAsc),
      kellyCriterion: calculateKellyCriterion(allClosedAsc)
    };

    sendJson(res, 200, summary);
  });

  // 15. POST /api/cooldown/bypass — Audited 15-minute anti-gambling lock release
  app.post('/api/cooldown/bypass', (req: Request, res: Response) => {
    const { reason } = (req.body || {}) as { reason?: string };
    if (!reason || typeof reason !== 'string' || reason.trim().length < 5) {
      return sendJson(res, 400, { error: 'A clear explanation (min 5 characters) is required to bypass Cooldown' });
    }

    // 1. Audit log persistence
    auditRepo.insert({
      id: crypto.randomUUID(),
      event_type: 'COOLDOWN_BYPASS',
      actor: 'USER',
      reason: reason.trim(),
      payload_json: JSON.stringify({ brokerMode: ctx.broker.mode, bypassedAt: Date.now() }),
      created_at: Date.now()
    });

    // 2. Clear cooldown in SQLite risk_state
    const risk = riskRepo.get(ctx.broker.mode);
    if (risk) {
      risk.cooldown_until = 0;
      risk.cooldown_reason = null;
      risk.updated_at = Date.now();
      riskRepo.update(risk);
    }

    sendJson(res, 200, { success: true, bypassedAt: Date.now() });
  });

  // 16. POST /api/mentor/chat — Sokrat mentor chat dialogue
  app.post('/api/mentor/chat', async (req: Request, res: Response) => {
    const { message } = (req.body || {}) as { message?: string };
    if (!message || typeof message !== 'string') {
      return sendJson(res, 400, { error: 'Missing or empty message in mentor chat request' });
    }

    const risk = riskRepo.get(ctx.broker.mode) || {
      broker_mode: ctx.broker.mode,
      consecutive_losses: 0,
      cooldown_until: 0,
      cooldown_reason: null,
      session_net_pnl: 0,
      session_started_at: Date.now(),
      updated_at: Date.now()
    };

    const currentSym = resolveActiveSymbol();
    const markPrice = ctx.tradeManager.getMarkPrice(currentSym);
    const indicators = ctx.getIndicators ? ctx.getIndicators(currentSym) : null;
    const brief = generateMentorBrief({ indicators, markPrice }, risk);

    let reply: string | null = null;
    try {
      reply = await promptGeminiMentor(message);
    } catch {
      reply = null;
    }

    if (!reply) {
      // Deterministic Azerbaijani counsel fallback
      reply = `${brief.headlineAz}\n\n${brief.adviceAz}`;
    }

    sendJson(res, 200, {
      reply,
      mode: brief.mode,
      timestamp: Date.now()
    });
  });

  // 17. POST /api/webhook — TradingView PineScript v6 webhook alert ingestion
  app.post('/api/webhook', (req: Request, res: Response) => {
    const expectedSecret = getWebhookSecret();
    if (!expectedSecret || expectedSecret.length < 16) {
      return sendJson(res, 503, { error: 'Webhook Disabled: WEBHOOK_SECRET not configured (min 16 chars)' });
    }

    const payload = (req.body || {}) as any;

    // Constant-time passphrase comparison against WEBHOOK_SECRET
    const secret = payload.secret;
    if (!secret || typeof secret !== 'string') {
      return sendJson(res, 401, { error: 'Unauthorized: Missing webhook secret passphrase' });
    }
    const a = Buffer.from(secret);
    const b = Buffer.from(expectedSecret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return sendJson(res, 401, { error: 'Unauthorized: Invalid webhook secret passphrase' });
    }

    // 30-second timestamp drift ceiling
    if (payload.time && Math.abs(Date.now() - Number(payload.time)) > 30_000) {
      return sendJson(res, 400, { error: 'Bad Request: Webhook timestamp drift exceeds 30 seconds' });
    }

    if (!payload.symbol || !payload.side) {
      return sendJson(res, 400, { error: 'Bad Request: Missing symbol or side in webhook payload' });
    }

    const targetEngine = ctx.getConfluenceEngine?.(String(payload.symbol)) ?? ctx.confluenceEngine;
    if (targetEngine) {
      const result = targetEngine.ingestWebhookAlert(payload);
      if (!result.accepted) {
        return sendJson(res, 400, { error: result.reason || 'Webhook rejected' });
      }
    }

    sendJson(res, 200, {
      ok: true,
      status: 'INGESTED',
      symbol: payload.symbol,
      side: payload.side,
      ingestedAt: Date.now(),
    });
  });

  // 18. GET /api/confluence — Live 6+1 Confluence snapshot
  app.get('/api/confluence', (req: Request, res: Response) => {
    const symbol = ((req.query?.symbol as string) || resolveActiveSymbol()).toUpperCase();
    const snapshot = ctx.getConfluenceSnapshot?.(symbol) ?? ctx.confluenceEngine?.getSnapshot(symbol);
    if (snapshot) {
      return sendJson(res, 200, snapshot);
    }
    sendJson(res, 404, { error: 'ConfluenceEngine not initialized' });
  });

  // 18b. GET /api/autopilot/status — Read live Auto-Pilot state & configuration
  app.get('/api/autopilot/status', (_req: Request, res: Response) => {
    if (ctx.autoPilotManager) {
      return sendJson(res, 200, ctx.autoPilotManager.getStatusPayload());
    }
    sendJson(res, 404, { error: 'AutoPilotManager not initialized' });
  });

  // 19. POST /api/autopilot/config — Update Auto-Pilot configuration
  app.post('/api/autopilot/config', (req: Request, res: Response) => {
    const rawBody = (req.body || {}) as any;
    const body = (rawBody.config && typeof rawBody.config === 'object') ? rawBody.config : rawBody;
    if (body.marginAllocationPct !== undefined && body.marginAllocationPct > 20.0) {
      return sendJson(res, 400, { error: 'Bad Request: Auto-Pilot margin allocation cannot exceed 20.0%' });
    }

    if (ctx.autoPilotManager) {
      ctx.autoPilotManager.updateConfig(body);
      return sendJson(res, 200, {
        ok: true,
        config: ctx.autoPilotManager.getConfig(),
      });
    }
    sendJson(res, 404, { error: 'AutoPilotManager not initialized' });
  });

  // 20. POST /api/autopilot/toggle — Enable/Disable Auto-Pilot state machine
  app.post('/api/autopilot/toggle', (req: Request, res: Response) => {
    const body = (req.body || {}) as any;
    if (ctx.autoPilotManager) {
      const current = ctx.autoPilotManager.getConfig().enabled;
      const target = body.enabled !== undefined ? Boolean(body.enabled) : !current;
      ctx.autoPilotManager.setEnabled(target);
      return sendJson(res, 200, {
        ok: true,
        enabled: target,
        state: ctx.autoPilotManager.getState(),
      });
    }
    sendJson(res, 404, { error: 'AutoPilotManager not initialized' });
  });

  // 21. POST /api/autopilot/reset-cooldown — Reset Auto-Pilot cooldown
  app.post('/api/autopilot/reset-cooldown', (req: Request, res: Response) => {
    if (ctx.autoPilotManager) {
      ctx.autoPilotManager.resetCooldown();
      return sendJson(res, 200, {
        ok: true,
        state: ctx.autoPilotManager.getState(),
      });
    }
    sendJson(res, 404, { error: 'AutoPilotManager not initialized' });
  });

  // 21. GET /api/audit/daily — Daily decision audit summary & counterfactual report
  app.get('/api/audit/daily', (req: Request, res: Response) => {
    if (!ctx.decisionAuditService) {
      return sendJson(res, 503, { error: 'DecisionAuditService not initialized' });
    }

    const query = (req.query || {}) as Record<string, string>;
    const session = query.session || 'current';
    const format = query.format || 'json';

    const sinceMs = session === 'current' ? Date.now() - 28_800_000 : undefined;

    const paginationOpts: { limit?: number; offset?: number; symbol?: string } = {};
    if (query.symbol !== undefined && query.symbol.trim() !== '') {
      paginationOpts.symbol = query.symbol.toUpperCase().trim();
    }
    if (query.limit !== undefined && query.limit !== '') {
      const parsedLimit = Number.parseInt(query.limit, 10);
      if (Number.isFinite(parsedLimit)) {
        paginationOpts.limit = Math.max(1, Math.min(200, parsedLimit));
      }
    }
    if (query.offset !== undefined && query.offset !== '') {
      const parsedOffset = Number.parseInt(query.offset, 10);
      if (Number.isFinite(parsedOffset)) {
        paginationOpts.offset = Math.max(0, parsedOffset);
      }
    }

    const summary =
      format !== 'markdown' && Object.keys(paginationOpts).length > 0
        ? ctx.decisionAuditService.generateSessionSummary(sinceMs, paginationOpts)
        : ctx.decisionAuditService.generateSessionSummary(sinceMs);

    if (format === 'markdown') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="tradeos-session-audit-${new Date().toISOString().slice(0, 10)}.md"`
      );
      res.end(ctx.decisionAuditService.formatMarkdownReport(summary));
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(summary));
  });

  // 22. GET /api/audit/pillars — Pillar attribution & empirical matrix calibration scorecard
  app.get('/api/audit/pillars', (req: Request, res: Response) => {
    if (!ctx.pillarAttributionService) {
      return sendJson(res, 503, { error: 'PillarAttributionService not initialized' });
    }

    const query = (req.query || {}) as Record<string, string>;
    const symbol = (query.symbol || resolveActiveSymbol()).toUpperCase().trim();
    const horizon = (query.horizon || '15m') as TrajectoryHorizon;

    const validHorizons: TrajectoryHorizon[] = ['1m', '5m', '15m', '60m'];
    if (!validHorizons.includes(horizon)) {
      return sendJson(res, 400, {
        error: `Invalid horizon '${horizon}'. Must be one of: 1m, 5m, 15m, 60m`,
      });
    }

    try {
      const scorecard = typeof (ctx.pillarAttributionService as any).getScorecard === 'function'
        ? (ctx.pillarAttributionService as any).getScorecard(symbol, horizon)
        : ctx.pillarAttributionService.generateScorecard(symbol, horizon);

      sendJson(res, 200, scorecard);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to generate pillar scorecard: ${msg}` });
    }
  });

  // 22b. GET /api/audit/config — Live engine & Shadow Arena config (Single Source of Truth for audits)
  app.get('/api/audit/config', (_req: Request, res: Response) => {
    const activeSym = resolveActiveSymbol();
    const snap = ctx.getConfluenceSnapshot?.(activeSym) ?? ctx.confluenceEngine?.getSnapshot(activeSym) ?? null;
    const autoCfg = ctx.autoPilotManager?.getConfig() ?? null;
    const shadowConfigs = ctx.shadowArenaService?.getVariantConfigs() ?? [];

    sendJson(res, 200, {
      generatedAt: Date.now(),
      activeSymbol: activeSym,
      exchangeFeed: ctx.exchangeFeed ?? EXCHANGE_FEED,
      brokerMode: ctx.broker.mode,
      propFirmProfile: ctx.propFirmRiskGuard?.getProfileConfig() ?? null,
      autoPilot: autoCfg,
      confluence: snap
        ? {
            threshold: snap.threshold,
            macroVetoActive: snap.macroVetoActive,
            noiseBandActive: Boolean(snap.noiseBandActive),
            pillars: snap.pillars.map((p) => ({ id: p.id, score: p.score, bias: p.bias })),
          }
        : null,
      shadowVariants: shadowConfigs,
    });
  });

  // 22c. GET /api/audit/blocks — Throttled gate block events (LIVE + Shadow Arena parity)
  app.get('/api/audit/blocks', (req: Request, res: Response) => {
    if (!ctx.gateBlocksRepo) {
      return sendJson(res, 503, { error: 'GateBlocksRepo not initialized' });
    }
    const query = (req.query || {}) as Record<string, string>;
    const sinceMs = query.sinceMs ? Number(query.sinceMs) : undefined;
    const limit = query.limit ? Number(query.limit) : 2000;
    const rawEvents = ctx.gateBlocksRepo.listSince({
      sinceMs: Number.isFinite(sinceMs) ? sinceMs : undefined,
      source: query.source?.trim() || undefined,
      symbol: query.symbol?.trim() || undefined,
      limit: Number.isFinite(limit) ? Math.min(5000, Math.max(1, limit)) : 2000,
    });
    const events = rawEvents.map((e) => ({ ...e, reason: e.gate_reason }));
    sendJson(res, 200, { events });
  });

  // 23. GET /api/pnl/summary — Multi-period PnL performance scorecard (Live, Today, 3D, Weekly)
  app.get('/api/pnl/summary', async (req: Request, res: Response) => {
    try {
      if (!ctx.pnlService) {
        return sendJson(res, 503, { error: 'PnlService not initialized' });
      }
      const query = (req.query || {}) as Record<string, string>;
      const symbol = (query.symbol || resolveActiveSymbol()).toUpperCase().trim();
      const summary = await ctx.pnlService.getPnlSummary(symbol);

      if (summary && ctx.db) {
        let sessionEpochMs = 0;
        try {
          const riskRow = ctx.db
            .prepare('SELECT session_started_at FROM risk_state WHERE broker_mode = ?')
            .get(ctx.broker.mode) as { session_started_at?: number } | undefined;
          if (riskRow && typeof riskRow.session_started_at === 'number' && riskRow.session_started_at > 0) {
            sessionEpochMs = riskRow.session_started_at;
          }
        } catch {
          // Ignore if risk_state unavailable
        }

        const now = typeof summary.timestamp === 'number' ? summary.timestamp : Date.now();
        const horizons: Array<['today' | 'threeDays' | 'weekly', number]> = [
          ['today', Math.max(now - 24 * 3600 * 1000, sessionEpochMs)],
          ['threeDays', Math.max(now - 3 * 24 * 3600 * 1000, sessionEpochMs)],
          ['weekly', Math.max(now - 7 * 24 * 3600 * 1000, sessionEpochMs)],
        ];

        for (const [key, startTime] of horizons) {
          const horizon = summary[key];
          if (horizon) {
            const stats = computeClosedTradeWinStats(ctx.db, ctx.broker.mode, startTime);
            horizon.tradeCount = stats.tradeCount;
            horizon.winCount = stats.winCount;
            horizon.lossCount = stats.lossCount;
            horizon.winRate = stats.winRate;
          }
        }
      }

      sendJson(res, 200, summary);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to generate PnL summary: ${msg}` });
    }
  });

  // 24. GET /api/propfirm/status — Live Upcomers $50K Challenge status & safety buffers
  app.get('/api/propfirm/status', async (_req: Request, res: Response) => {
    if (!ctx.propFirmRiskGuard) {
      return sendJson(res, 503, { error: 'PropFirmRiskGuard not initialized' });
    }
    try {
      const walletBalance = await resolvePropFirmWalletBalance(ctx);
      if (isLiveBrokerMode(ctx.broker.mode)) {
        const acct = await ctx.broker.getAccount().catch(() => null);
        const unrealizedPnlUsd = typeof acct?.unrealizedPnl === 'number' ? acct.unrealizedPnl : 0;
        const evalRes = ctx.propFirmRiskGuard.evaluateLiveEquity({
          realizedCyclePnlUsd: ctx.propFirmRiskGuard.getCurrentRealizedCyclePnl(),
          unrealizedPnlUsd,
          liveWalletBalanceUsd: walletBalance,
          hasOpenPosition: Math.abs(unrealizedPnlUsd) > 0,
        });
        return sendJson(res, 200, evalRes.status);
      }
      const status = ctx.propFirmRiskGuard.getStatus(walletBalance);
      sendJson(res, 200, status);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to retrieve prop firm status: ${msg}` });
    }
  });

  // 25b. GET /api/propfirm/profile & POST /api/propfirm/profile — Configurable PropFirm Profiles
  app.get('/api/propfirm/profile', (_req: Request, res: Response) => {
    if (!ctx.propFirmRiskGuard) {
      return sendJson(res, 503, { error: 'PropFirmRiskGuard not initialized' });
    }
    const config = ctx.propFirmRiskGuard.getProfileConfig();
    sendJson(res, 200, {
      profileId: config.profileId,
      config,
      presets: PROPFIRM_PRESETS,
    });
  });

  app.post('/api/propfirm/profile', async (req: Request, res: Response) => {
    if (!ctx.propFirmRiskGuard) {
      return sendJson(res, 503, { error: 'PropFirmRiskGuard not initialized' });
    }
    const { profileId } = (req.body || {}) as { profileId?: PropFirmProfileId };
    if (!profileId || !(profileId in PROPFIRM_PRESETS)) {
      return sendJson(res, 400, {
        error: `Invalid PropFirm profileId. Must be one of: ${Object.keys(PROPFIRM_PRESETS).join(', ')}`,
      });
    }

    const active = tradesRepo.getActivePosition(ctx.broker.mode);
    if (
      active &&
      (active.status === 'OPEN' ||
        active.status === 'PARTIALLY_CLOSED' ||
        active.status === 'CLOSING' ||
        active.status === 'CLOSING_IN_PROGRESS')
    ) {
      return sendJson(res, 409, {
        error: 'Cannot switch PropFirm profile while an active position is open',
      });
    }

    try {
      const walletBalance = await resolvePropFirmWalletBalance(ctx);
      settingsRepo.set('propfirm_profile', profileId);
      const status = ctx.propFirmRiskGuard.switchProfile(profileId, walletBalance);
      const config = ctx.propFirmRiskGuard.getProfileConfig();
      sendJson(res, 200, {
        success: true,
        profileId,
        config,
        status,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to switch PropFirm profile: ${msg}` });
    }
  });

  // 25. GET /api/propfirm/certificate — 5-cycle consistency certification status
  app.get('/api/propfirm/certificate', (req: Request, res: Response) => {
    if (!ctx.propFirmRiskGuard) {
      return sendJson(res, 503, { error: 'PropFirmRiskGuard not initialized' });
    }
    const query = (req.query || {}) as Record<string, string>;
    const format = String(query.format || 'json').trim().toLowerCase();
    if (format !== 'json' && format !== 'markdown') {
      return sendJson(res, 400, {
        error: `Invalid format '${format}'. Must be 'json' or 'markdown'.`,
      });
    }

    try {
      const certificate = ctx.propFirmRiskGuard.getCertificateStatus();
      if (format === 'markdown') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="upcomers-50k-certificate-${new Date().toISOString().slice(0, 10)}.md"`
        );
        res.end(formatPropFirmCertificateMarkdown(certificate));
        return;
      }
      sendJson(res, 200, certificate);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to retrieve prop firm certificate: ${msg}` });
    }
  });

  // 26. POST /api/propfirm/new-cycle — Start a new Upcomers $50K cycle when flat & eligible
  app.post('/api/propfirm/new-cycle', async (_req: Request, res: Response) => {
    if (!ctx.propFirmRiskGuard) {
      return sendJson(res, 503, { error: 'PropFirmRiskGuard not initialized' });
    }

    const apState = ctx.autoPilotManager?.getState();
    if (apState && IN_FLIGHT_AUTOPILOT_STATES.has(apState)) {
      return sendJson(res, 409, {
        error: 'Açıq mövqe və ya icra edilən əmr olduğu halda yeni dövrə başladılmır.',
        code: 'OPEN_POSITION_EXISTS',
      });
    }

    try {
      if (ctx.broker.mode === 'LOCAL_PAPER') {
        settingsRepo.set('paper_wallet_balance', { balance: 5000, currency: 'USDT' });
      }
      const walletBalance = await resolvePropFirmWalletBalance(ctx);
      const status = ctx.propFirmRiskGuard.startNewCycle(walletBalance);
      ctx.autoPilotManager?.clearPropFirmBlock();
      sendJson(res, 200, {
        ok: true,
        status,
        autoPilotState: ctx.autoPilotManager?.getState(),
      });
    } catch (err: unknown) {
      if (err instanceof PropFirmConflictError) {
        return sendJson(res, 409, { error: err.message, code: err.code });
      }
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to start new prop firm cycle: ${msg}` });
    }
  });

  // 26b. POST /api/paper/reset-balance — Reset LOCAL_PAPER wallet balance (default $5,000) when flat
  app.post('/api/paper/reset-balance', async (req: Request, res: Response) => {
    if (ctx.broker.mode !== 'LOCAL_PAPER') {
      return sendJson(res, 400, { error: 'Balance reset is only available in LOCAL_PAPER mode.' });
    }
    const tradesRepo = new TradesRepo(ctx.db);
    const active = tradesRepo.getActivePosition(ctx.broker.mode);
    if (active) {
      return sendJson(res, 409, {
        error: `Active position exists on ${active.symbol}. Close all positions before resetting paper balance.`,
        code: 'OPEN_POSITION_EXISTS',
      });
    }
    const rawBal = Number((req.body as { balanceUsd?: unknown } | undefined)?.balanceUsd);
    const targetBalance =
      Number.isFinite(rawBal) && rawBal > 0 && rawBal <= 1_000_000
        ? Math.round(rawBal * 10000) / 10000
        : 5000;
    settingsRepo.set('paper_wallet_balance', { balance: targetBalance, currency: 'USDT' });
    const account = await ctx.broker.getAccount();
    sendJson(res, 200, { ok: true, account });
  });

  // 27. POST /api/admin/clean-slate — Wipe historical trades, logs, cooldowns, and propfirm cycles
  app.post('/api/admin/clean-slate', async (_req: Request, res: Response) => {
    const tradesRepo = new TradesRepo(ctx.db);
    const active = tradesRepo.getActivePosition(ctx.broker.mode);
    if (active) {
      return sendJson(res, 409, {
        error: `Active position exists on ${active.symbol}. Close all positions before clean-slate reset.`,
        code: 'OPEN_POSITION_EXISTS',
      });
    }

    try {
      const tables = [
        'trades',
        'fills',
        'decision_logs',
        'execution_chase_logs',
        'pillar_telemetry',
        'pillar_telemetry_events',
        'factor_telemetry',
        'factor_telemetry_records',
        'gate_block_events',
        'propfirm_daily_snapshots',
        'propfirm_challenge_cycles',
        'slug_trades',
      ];
      for (const tbl of tables) {
        try {
          ctx.db.prepare(`DELETE FROM ${tbl}`).run();
        } catch {
          // Table may not exist in older schemas
        }
      }

      try {
        ctx.db
          .prepare(
            'UPDATE risk_state SET consecutive_losses = 0, cooldown_until = 0, cooldown_reason = NULL, session_net_pnl = 0, session_started_at = ?, updated_at = ?'
          )
          .run(Date.now(), Date.now());
      } catch {
        // Ignore if risk_state absent
      }

      try {
        ctx.db.prepare("DELETE FROM settings WHERE key = 'autopilot_cooldown_until'").run();
      } catch {
        // Ignore
      }

      let paperPositionWarning: string | undefined;
      if (ctx.broker.mode === 'LOCAL_PAPER') {
        const existingPaperBalance = settingsRepo.get<{ balance: number; currency: string }>('paper_wallet_balance');
        if (existingPaperBalance !== null) {
          settingsRepo.set('paper_wallet_balance', { balance: 5000, currency: 'USDT' });
        }
        const resettableAdapter = ctx.broker as unknown as { reset?: () => void };
        if (typeof resettableAdapter.reset === 'function') {
          resettableAdapter.reset();
        } else if (typeof ctx.broker.getAllPositions === 'function') {
          const paperPositions = await ctx.broker.getAllPositions().catch(() => []);
          if (paperPositions.some((p) => Math.abs(p.positionAmt) > 0)) {
            paperPositionWarning = 'In-memory paper positions remain open because adapter has no reset() method';
          }
        }
      }

      tradesRepo.invalidateActiveCache();

      if (ctx.broker?.mode === 'BYBIT_TESTNET' && ctx.bybitClient) {
        await adjustBybitDemoUsdt(ctx, 5000, true).catch(() => {});
      }

      let propFirmStatus = null;
      if (ctx.propFirmRiskGuard) {
        const walletBalance = await resolvePropFirmWalletBalance(ctx);
        propFirmStatus = ctx.propFirmRiskGuard.resetCleanSlate(walletBalance);
      }

      const resetNowMs = Date.now();
      ctx.autoPilotManager?.resetAllRuntimeLocks(resetNowMs);
      ctx.autoPilotManager?.clearPropFirmBlock();
      ctx.shadowArenaService?.resetAll();
      ctx.slugsService?.resetAll();
      ctx.parityRadarService?.onPromotionOrYolSwitch();
      ctx.marketRecorder?.recordStartupCheckpoint(resetNowMs);

      sendJson(res, 200, {
        ok: true,
        message: 'Clean slate completed',
        propFirmStatus,
        ...(paperPositionWarning ? { warning: paperPositionWarning } : {}),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Clean slate failed: ${msg}` });
    }
  });

  // 28. POST /api/admin/propfirm/purge-test-cycles — Keep only latest cycle renumbered to #1
  app.post('/api/admin/propfirm/purge-test-cycles', async (_req: Request, res: Response) => {
    try {
      const latest = ctx.db
        .prepare('SELECT id FROM propfirm_challenge_cycles ORDER BY cycle_number DESC LIMIT 1')
        .get() as { id: string } | undefined;

      if (latest?.id) {
        ctx.db.prepare('DELETE FROM propfirm_daily_snapshots WHERE cycle_id != ?').run(latest.id);
        ctx.db.prepare('DELETE FROM propfirm_challenge_cycles WHERE id != ?').run(latest.id);
        ctx.db.prepare('UPDATE propfirm_challenge_cycles SET cycle_number = 1 WHERE id = ?').run(latest.id);
      }

      let propFirmStatus = null;
      if (ctx.propFirmRiskGuard) {
        const walletBalance = await resolvePropFirmWalletBalance(ctx);
        propFirmStatus = ctx.propFirmRiskGuard.getStatus(walletBalance);
      }

      sendJson(res, 200, {
        ok: true,
        propFirmStatus,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Purge test cycles failed: ${msg}` });
    }
  });

  // 29. POST /api/admin/trades/:id/adjust — One-time admin correction for a CLOSED trade record
  app.post('/api/admin/trades/:id/adjust', (req: Request, res: Response) => {
    const tradeId = String(req.params?.id || '').trim();
    if (!tradeId) {
      return sendJson(res, 400, { error: 'Missing trade id' });
    }
    const existing = ctx.db.prepare('SELECT * FROM trades WHERE id = ?').get(tradeId) as
      | Record<string, unknown>
      | undefined;
    if (!existing) {
      return sendJson(res, 404, { error: 'Trade not found' });
    }
    if (existing.status !== 'CLOSED') {
      return sendJson(res, 409, { error: 'Only CLOSED trades can be adjusted' });
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const allowed = ['quantity', 'margin_usd', 'realized_pnl', 'fees_usd'] as const;
    const updates: string[] = [];
    const values: number[] = [];
    for (const key of allowed) {
      if (body[key] !== undefined) {
        const num = Number(body[key]);
        if (!Number.isFinite(num)) {
          return sendJson(res, 400, { error: `Invalid numeric value for ${key}` });
        }
        updates.push(`${key} = ?`);
        values.push(num);
      }
    }
    if (updates.length === 0) {
      return sendJson(res, 400, { error: 'No valid fields provided' });
    }
    ctx.db.prepare(`UPDATE trades SET ${updates.join(', ')} WHERE id = ?`).run(...values, tradeId);
    const updated = ctx.db.prepare('SELECT * FROM trades WHERE id = ?').get(tradeId);
    sendJson(res, 200, { ok: true, trade: updated });
  });

  // 34. GET /api/recorder/status — Live 10s Market Snapshot Recorder status
  app.get('/api/recorder/status', (_req: Request, res: Response) => {
    if (!ctx.marketRecorder) {
      return sendJson(res, 503, { error: 'MarketRecorder not initialized' });
    }
    sendJson(res, 200, ctx.marketRecorder.getStatus());
  });

  // 35. GET /api/recorder/download/:filename — Download recorded daily JSONL / JSONL.GZ file
  app.get('/api/recorder/download/:filename', (req: Request, res: Response) => {
    if (!ctx.marketRecorder) {
      return sendJson(res, 503, { error: 'MarketRecorder not initialized' });
    }
    const filename = String(req.params?.filename || '').trim();
    const filePath = ctx.marketRecorder.resolveDownloadFile(filename);
    if (!filePath) {
      return sendJson(res, 404, { error: 'Recorded file not found' });
    }
    try {
      res.statusCode = 200;
      res.setHeader(
        'Content-Type',
        filename.endsWith('.gz') ? 'application/gzip' : 'application/x-ndjson; charset=utf-8'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      fs.createReadStream(filePath).pipe(res);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to stream recorded file: ${msg}` });
    }
  });

  // 36. GET /api/shadow/leaderboard — Live Shadow Arena leaderboard vs v2.7 production
  app.get('/api/shadow/leaderboard', (req: Request, res: Response) => {
    if (!ctx.shadowArenaService) {
      return sendJson(res, 503, { error: 'ShadowArenaService not initialized' });
    }
    const query = (req.query || {}) as Record<string, string>;
    let regimeId: YolRegimeId | undefined;
    if (query.regimeId !== undefined && String(query.regimeId).trim() !== '') {
      const candidate = String(query.regimeId).trim();
      if (!isValidYolRegimeId(candidate)) {
        return sendJson(res, 400, { error: 'Invalid regimeId parameter' });
      }
      regimeId = candidate;
    }
    try {
      const brokerMode = ctx.broker.mode;
      const tradesRepo = new TradesRepo(ctx.db);
      const openLive = ctx.db
        .prepare("SELECT * FROM trades WHERE broker_mode = ? AND status != 'CLOSED'")
        .all(brokerMode) as unknown as import('@tradeos/shared').TradeRecord[];
      const liveTrades = [
        ...tradesRepo.listClosed(brokerMode, 500, 0),
        ...openLive,
      ];
      sendJson(
        res,
        200,
        ctx.shadowArenaService.getLeaderboard({ brokerMode, liveTrades, regimeId })
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to compute shadow leaderboard: ${msg}` });
    }
  });

  // 36b. GET /api/regime/status — 4-Yol adaptive regime status & per-regime summary
  app.get('/api/regime/status', (_req: Request, res: Response) => {
    if (!ctx.regimeChampionManager) {
      return sendJson(res, 503, { error: 'RegimeChampionManager not initialized' });
    }
    const status = ctx.regimeChampionManager.getStatus();
    if (ctx.slugsService) {
      const slugsService = ctx.slugsService;
      const syncedRegimes = status.regimes.map((r) => {
        const canliId = slugsService.getCanliVariantId(r.regimeId);
        const rows = slugsService.getLeaderboardStats(r.regimeId);
        const row =
          rows.find((s) => s.variantId === canliId) ??
          rows.find((s) => s.isLive) ??
          rows[0];
        if (!row) return r;
        const initialized =
          r.initialized || row.trades > 0 || (row.openCount ?? 0) > 0;
        return {
          ...r,
          initialized,
          championVariantId: row.variantId,
          championName: row.name,
          trades: row.trades,
          profitFactor: row.profitFactor,
          maxDrawdownUsd: row.maxDrawdownUsd,
          netPnlUsd: row.netPnlUsd,
        };
      });
      return sendJson(res, 200, { ...status, regimes: syncedRegimes });
    }
    sendJson(res, 200, status);
  });

  // 36c. POST /api/regime/override — Manually switch and/or pin/unpin active Yol (409 if not flat)
  app.post('/api/regime/override', (req: Request, res: Response) => {
    if (!ctx.regimeChampionManager) {
      return sendJson(res, 503, { error: 'RegimeChampionManager not initialized' });
    }
    const body = (req.body || {}) as { regimeId?: unknown; pin?: unknown };
    if (body.regimeId !== null && !isValidYolRegimeId(body.regimeId)) {
      return sendJson(res, 400, {
        error: 'regimeId must be null or one of YOL_1_BULL, YOL_2_BEAR, YOL_3_CHOP, YOL_4_PANIC',
      });
    }
    if (body.pin !== undefined && typeof body.pin !== 'boolean') {
      return sendJson(res, 400, { error: 'pin must be a boolean when provided' });
    }
    const result = ctx.regimeChampionManager.overrideRegime({
      regimeId: body.regimeId,
      pin: body.pin,
    });
    if (!result.ok) {
      return sendJson(res, result.statusCode, { error: result.error });
    }
    sendJson(res, 200, result);
  });

  // 37. GET /api/shadow/trades — List recent shadow trades optionally filtered by variantId
  app.get('/api/shadow/trades', (req: Request, res: Response) => {
    if (!ctx.shadowArenaService) {
      return sendJson(res, 503, { error: 'ShadowArenaService not initialized' });
    }
    const query = (req.query || {}) as Record<string, string>;
    const variantId = query.variantId ? String(query.variantId).trim() : undefined;
    const regimeId = query.regimeId ? String(query.regimeId).trim() : undefined;
    const rawLimit = query.limit !== undefined ? Number(query.limit) : 50;
    if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 500) {
      return sendJson(res, 400, { error: 'Invalid limit parameter (must be 1..500)' });
    }
    sendJson(res, 200, {
      trades: ctx.shadowArenaService.listTrades(
        variantId || undefined,
        Math.floor(rawLimit),
        (regimeId as any) || undefined
      ),
    });
  });

  // 38. POST /api/shadow/toggle — Enable or pause a shadow variant
  app.post('/api/shadow/toggle', (req: Request, res: Response) => {
    if (!ctx.shadowArenaService) {
      return sendJson(res, 503, { error: 'ShadowArenaService not initialized' });
    }
    const body = (req.body || {}) as { variantId?: unknown; enabled?: unknown };
    if (typeof body.variantId !== 'string' || !body.variantId.trim() || typeof body.enabled !== 'boolean') {
      return sendJson(res, 400, { error: 'Invalid body: variantId (string) and enabled (boolean) required' });
    }
    const variant = ctx.shadowArenaService.toggleVariant(body.variantId.trim(), body.enabled);
    if (!variant) {
      return sendJson(res, 404, { error: `Unknown shadow variant: ${body.variantId}` });
    }
    sendJson(res, 200, { ok: true, variant });
  });

  // 39. POST /api/shadow/reset — Global reset across all shadow variants & Slugs
  app.post('/api/shadow/reset', (_req: Request, res: Response) => {
    if (!ctx.shadowArenaService) {
      return sendJson(res, 503, { error: 'ShadowArenaService not initialized' });
    }
    const resetAt = ctx.shadowArenaService.resetAll();
    ctx.slugsService?.resetAll();
    ctx.marketRecorder?.recordStartupCheckpoint(Date.now());
    sendJson(res, 200, { ok: true, resetAt });
  });

  // 39b. GET /api/slugs/leaderboard — Unified Slugs leaderboard + Parity Radar status
  app.get('/api/slugs/leaderboard', (req: Request, res: Response) => {
    if (!ctx.slugsService) {
      return sendJson(res, 503, { error: 'SlugsService not initialized' });
    }
    const query = (req.query || {}) as { regimeId?: string };
    const activeYol = ctx.regimeChampionManager?.getStatus().activeYol ?? 'YOL_3_CHOP';
    const trimmedRegime = query.regimeId?.trim();
    if (trimmedRegime && !isValidYolRegimeId(trimmedRegime)) {
      return sendJson(res, 400, {
        error: 'Invalid regimeId parameter. Expected one of YOL_1_BULL, YOL_2_BEAR, YOL_3_CHOP, YOL_4_PANIC',
      });
    }
    const regimeId: YolRegimeId = trimmedRegime ? (trimmedRegime as YolRegimeId) : activeYol;
    const canliVariantId = ctx.slugsService.getCanliVariantId(regimeId);
    const parityRadar = ctx.parityRadarService?.getStatus() ?? {
      clean: true,
      driftDetected: false,
      tradeCountDelta: 0,
      netPnlDeltaUsd: 0,
      lastResyncAt: Date.now(),
      lastCheckedAt: Date.now(),
      frozenSince: null,
      reason: null,
    };
    sendJson(res, 200, {
      activeYol: regimeId,
      canliVariantId,
      parityRadar,
      slugs: ctx.slugsService.getLeaderboardStats(regimeId),
    });
  });

  // 39c. GET /api/slugs/trades — List slug_trades with optional executionMode & configEpoch filters
  app.get('/api/slugs/trades', (req: Request, res: Response) => {
    if (!ctx.slugsService) {
      return sendJson(res, 503, { error: 'SlugsService not initialized' });
    }
    const query = (req.query || {}) as {
      variantId?: string;
      executionMode?: 'LIVE' | 'VIRTUAL' | 'TWIN';
      configEpoch?: string;
      regimeId?: string;
      limit?: string;
    };
    const configEpoch = query.configEpoch !== undefined ? Number(query.configEpoch) : undefined;
    const limit = query.limit !== undefined ? Number(query.limit) : 200;
    const trades = ctx.slugsService.slugsRepo.listTrades({
      variantId: query.variantId?.trim() || undefined,
      executionMode: query.executionMode,
      configEpoch: Number.isFinite(configEpoch) ? configEpoch : undefined,
      regimeId: query.regimeId?.trim() || undefined,
      limit: Number.isFinite(limit) ? limit : 200,
    });
    sendJson(res, 200, { trades });
  });

  // 39d. POST /api/slugs/toggle — Enable/pause a Slug without bumping configEpoch
  app.post('/api/slugs/toggle', (req: Request, res: Response) => {
    if (!ctx.slugsService) {
      return sendJson(res, 503, { error: 'SlugsService not initialized' });
    }
    const body = (req.body || {}) as { variantId?: unknown; enabled?: unknown };
    if (typeof body.variantId !== 'string' || !body.variantId.trim() || typeof body.enabled !== 'boolean') {
      return sendJson(res, 400, { error: 'Invalid body: variantId (string) and enabled (boolean) required' });
    }
    const ok = ctx.slugsService.toggleSlug(body.variantId.trim(), body.enabled);
    if (!ok) {
      return sendJson(res, 404, { error: `Unknown Slug: ${body.variantId}` });
    }
    sendJson(res, 200, { ok: true, slug: ctx.slugsService.getSlugConfig(body.variantId.trim()) });
  });

  // 39e. POST /api/slugs/config — Audit parameter edit (validates bounds, bumps configEpoch, syncs CANLI)
  app.post('/api/slugs/config', (req: Request, res: Response) => {
    if (!ctx.slugsService) {
      return sendJson(res, 503, { error: 'SlugsService not initialized' });
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const validation = validateSlugConfigInput(body);
    if (!validation.ok) {
      return sendJson(res, 400, { error: validation.error });
    }
    const variantId = String(body.variantId).trim();
    const updated = ctx.slugsService.updateSlugConfig(variantId, {
      marginAllocationPct: typeof body.marginAllocationPct === 'number' ? body.marginAllocationPct : undefined,
      riskPct: typeof body.riskPct === 'number' ? body.riskPct : undefined,
      maxDailyTrades: typeof body.maxDailyTrades === 'number' ? body.maxDailyTrades : undefined,
      consensusThreshold: typeof body.consensusThreshold === 'number' ? body.consensusThreshold : undefined,
      slAtrMult: typeof body.slAtrMult === 'number' ? body.slAtrMult : undefined,
      tp1AtrMult: typeof body.tp1AtrMult === 'number' ? body.tp1AtrMult : undefined,
      tp2AtrMult: typeof body.tp2AtrMult === 'number' ? body.tp2AtrMult : undefined,
      tp1CloseRatio: typeof body.tp1CloseRatio === 'number' ? body.tp1CloseRatio : undefined,
    });
    if (!updated) {
      return sendJson(res, 404, { error: `Unknown Slug: ${variantId}` });
    }

    const activeYol = ctx.regimeChampionManager?.getStatus().activeYol ?? 'YOL_3_CHOP';
    let liveSyncDeferred = false;
    if (variantId === ctx.slugsService.getCanliVariantId(activeYol) && ctx.autoPilotManager) {
      const syncRes = ctx.autoPilotManager.updateConfigIfFlatOrDefer(mapSlugConfigToAutoPilot(updated));
      liveSyncDeferred = syncRes.deferred;
    }

    sendJson(res, 200, { ok: true, slug: updated, liveSyncDeferred });
  });

  // 39f. POST /api/slugs/parity/resync — Re-anchor TWIN to Live when Live + Bybit are flat
  app.post('/api/slugs/parity/resync', async (_req: Request, res: Response) => {
    if (!ctx.parityRadarService) {
      return sendJson(res, 503, { error: 'ParityRadarService not initialized' });
    }
    const result = await ctx.parityRadarService.resync();
    if (!result.ok) {
      return sendJson(res, result.statusCode, { error: result.error, parityRadar: result.parityRadar });
    }
    sendJson(res, 200, { ok: true, parityRadar: result.parityRadar });
  });

  // 40. POST /api/bybit/demo-balance — Adjust Bybit Demo Trading UTA balance to target USDT
  app.post('/api/bybit/demo-balance', async (req: Request, res: Response) => {
    if (ctx.broker?.mode !== 'BYBIT_TESTNET' || !ctx.bybitClient) {
      return sendJson(res, 400, { error: 'Bybit Demo balance adjustment requires BYBIT_TESTNET mode' });
    }
    try {
      const body = (req.body || {}) as { targetUsdt?: number; zeroNonUsdt?: boolean };
      const targetUsdt = typeof body.targetUsdt === 'number' && Number.isFinite(body.targetUsdt) && body.targetUsdt >= 0
        ? body.targetUsdt
        : 5000;
      const zeroNonUsdt = body.zeroNonUsdt !== false;
      const result = await adjustBybitDemoUsdt(ctx, targetUsdt, zeroNonUsdt);
      sendJson(res, 200, result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: `Failed to adjust Bybit Demo balance: ${msg}` });
    }
  });

  return app;
}

async function adjustBybitDemoUsdt(ctx: AppContext, targetUsdt: number, zeroNonUsdt: boolean) {
  const bybitClient = ctx.bybitClient!;
  const wallet = await bybitClient.getWalletBalance('UNIFIED');
  const coins: any[] = Array.isArray(wallet?.list?.[0]?.coin) ? wallet.list[0].coin : [];
  const usdtRow = coins.find((c) => c.coin === 'USDT');
  const currentUsdt = usdtRow ? parseFloat(usdtRow.walletBalance ?? '0') : 0;

  const demoSupportedCoins = new Set(['BTC', 'ETH', 'USDT', 'USDC']);
  const reduceItems: Array<{ coin: string; amountStr: string }> = [];
  const addItems: Array<{ coin: string; amountStr: string }> = [];

  if (zeroNonUsdt) {
    for (const row of coins) {
      const coinName = String(row.coin || '');
      if (coinName === 'USDT' || !demoSupportedCoins.has(coinName)) continue;
      const bal = parseFloat(row.walletBalance ?? '0');
      if (Number.isFinite(bal) && bal > 0.000001) {
        reduceItems.push({ coin: coinName, amountStr: String(bal) });
      }
    }
  }

  const deltaUsdt = Number((targetUsdt - currentUsdt).toFixed(2));
  if (deltaUsdt <= -1) {
    reduceItems.push({ coin: 'USDT', amountStr: String(Math.round(Math.abs(deltaUsdt))) });
  } else if (deltaUsdt >= 1) {
    addItems.push({ coin: 'USDT', amountStr: String(Math.round(deltaUsdt)) });
  }

  const adjustResults: unknown[] = [];
  if (reduceItems.length > 0) {
    adjustResults.push({ type: 'reduce', res: await bybitClient.adjustDemoMoney(1, reduceItems) });
  }
  if (addItems.length > 0) {
    adjustResults.push({ type: 'add', res: await bybitClient.adjustDemoMoney(0, addItems) });
  }

  const updatedAccount = await ctx.broker.getAccount();
  return {
    ok: true,
    previousUsdt: currentUsdt,
    targetUsdt,
    reduced: reduceItems,
    added: addItems,
    adjustResults,
    account: updatedAccount,
  };
}

/**
 * Creates and configures a Polka app with all endpoints.
 */
export function createRouter(ctx: AppContext): PolkaInstance {
  const app = polka();
  return registerRoutes(app, ctx);
}

export const createRoutes = registerRoutes;

/**
 * Validates POST /api/slugs/config bounds (returns 400 error if out of HyroTrader-safe range).
 */
export function validateSlugConfigInput(body: Record<string, unknown>): { ok: boolean; error?: string } {
  if (typeof body.variantId !== 'string' || !body.variantId.trim()) {
    return { ok: false, error: 'variantId (non-empty string) is required' };
  }
  if (body.marginAllocationPct !== undefined) {
    if (typeof body.marginAllocationPct !== 'number' || !Number.isFinite(body.marginAllocationPct) || body.marginAllocationPct < 5 || body.marginAllocationPct > 15) {
      return { ok: false, error: 'marginAllocationPct must be between 5 and 15' };
    }
  }
  if (body.riskPct !== undefined) {
    if (typeof body.riskPct !== 'number' || !Number.isFinite(body.riskPct) || body.riskPct < 0.25 || body.riskPct > 0.5) {
      return { ok: false, error: 'riskPct must be between 0.25 and 0.50' };
    }
  }
  if (body.maxDailyTrades !== undefined) {
    if (typeof body.maxDailyTrades !== 'number' || !Number.isInteger(body.maxDailyTrades) || body.maxDailyTrades < 10 || body.maxDailyTrades > 30) {
      return { ok: false, error: 'maxDailyTrades must be an integer between 10 and 30' };
    }
  }
  return { ok: true };
}
