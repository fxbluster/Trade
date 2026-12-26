import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import polka, { type Request, type Response, type NextHandler } from 'polka';
import sirv from 'sirv';
import type {
  CockpitState,
  KlineCandle,
  TechnicalSummary,
  ExchangeHealth,
  BrokerMode,
  PropFirmProfileId,
} from '@tradeos/shared';
import { isLiveBrokerMode, PROPFIRM_PRESETS } from '@tradeos/shared';
import {
  PORT,
  HOST,
  DB_PATH,
  SESSION_TOKEN,
  EXCHANGE_FEED,
  BINANCE_DEMO_API_KEY,
  BINANCE_DEMO_API_SECRET,
  BYBIT_TESTNET_API_KEY,
  BYBIT_TESTNET_API_SECRET,
  BYBIT_LIVE_API_KEY,
  BYBIT_LIVE_API_SECRET,
  BYBIT_RECV_WINDOW,
  CRYPTOPANIC_API_KEY,
} from './config.js';
import {
  initializeDatabase,
  pruneTelemetryTables,
  TradesRepo,
  RiskStateRepo,
  SettingsRepo,
  DecisionLogsRepo,
  PillarTelemetryRepo,
  FactorTelemetryRepo,
  FactorTelemetryRecordsRepo,
  ExecutionChaseLogsRepo,
  PropFirmRepo,
  ShadowTradesRepo,
  GateBlocksRepo,
  RegimeRepo,
} from './db/sqlite.js';
import { DecisionAuditService, computeSpearmanIC } from './services/decisionAuditService.js';
import { PillarAttributionService } from './services/pillarAttributionService.js';
import { BinanceClient } from './exchange/binanceClient.js';
import { BinanceStreamsManager } from './exchange/binanceStreams.js';
import { BybitClient } from './exchange/bybitClient.js';
import { BybitStreamsManager } from './exchange/bybitStreams.js';
import type { MarketStreams } from './exchange/marketStreams.js';
import { BrokerFactory, type BrokerAdapter } from './exchange/broker.js';
import { LocalPaperAdapter, type PaperAlgoTriggerEvent, type PaperDepthSnapshot } from './exchange/localPaperAdapter.js';
import { CvdEngine } from './quant/cvd.js';
import { calculateIndicators } from './quant/indicators.js';
import { generateMentorBrief } from './quant/sokratMentor.js';
import { SentimentHarvester } from './quant/sentimentHarvester.js';
import { HierarchicalMtfManager } from './quant/hierarchicalMtfManager.js';
import { NativeSmcEngine } from './quant/nativeSmcEngine.js';
import { ConfluenceEngine } from './quant/confluenceEngine.js';
import { EconomicEventGuard } from './quant/economicEventGuard.js';
import { NoiseBandEngine } from './quant/noiseBandEngine.js';
import { AlphaRegistry } from './quant/alphaRegistry.js';
import {
  SymbolQuantRegistry,
  parseWatchlistSymbols,
} from './quant/symbolQuantRegistry.js';
import {
  evaluateAndTickShadowArena,
  resolveSymbolTickSize,
} from './quant/tickEvaluationProcessor.js';
import { AdaptiveSizingEngine } from './quant/adaptiveSizingEngine.js';
import { ChasingExecutionEngine } from './services/chasingExecutionEngine.js';
import { TwapExecutionSlicer } from './services/twapExecutionSlicer.js';
import { StrategyDecayEngine } from './quant/strategyDecayEngine.js';
import { PropFirmRiskGuard } from './quant/propFirmRiskGuard.js';
import { RegimeDetectorService } from './quant/regimeDetector.js';
import { AlertNotifier } from './services/alertNotifier.js';
import { TradeManager } from './services/tradeManager.js';
import { AutoPilotManager } from './services/autoPilotManager.js';
import { MarketRecorderService } from './services/marketRecorderService.js';
import { ShadowArenaService } from './services/shadowArenaService.js';
import { SlugsService } from './services/slugsService.js';
import { ParityRadarService } from './services/parityRadarService.js';
import { RegimeChampionManager, mapSlugConfigToAutoPilot } from './services/regimeChampionService.js';
import { PnlService } from './services/pnlService.js';
import { WsHub } from './api/wsHub.js';
import { registerRoutes } from './api/routes.js';

// Global crash prevention for unhandled async rejections and exceptions
process.on('unhandledRejection', (reason) => {
  console.error('[TradeOS v2] Unhandled Rejection:', reason);
});
process.on('uncaughtException', (error) => {
  console.error('[TradeOS v2] Uncaught Exception:', error);
});

// Safe environment loading
try {
  if (fs.existsSync('.env')) {
    process.loadEnvFile('.env');
  } else if (fs.existsSync(path.resolve(process.cwd(), '../../.env'))) {
    process.loadEnvFile(path.resolve(process.cwd(), '../../.env'));
  }
} catch {
  // Silent fallback if .env does not exist or was loaded by runner
}

export async function bootstrapServer(): Promise<{
  server: http.Server;
  wsHub: WsHub;
  tradeManager: TradeManager;
  db: ReturnType<typeof initializeDatabase>;
  streamsManager: MarketStreams;
  confluenceEngine: ConfluenceEngine;
  autoPilotManager: AutoPilotManager;
  sentimentHarvester: SentimentHarvester;
  mtfManager: HierarchicalMtfManager;
  smcEngine: NativeSmcEngine;
  decisionAuditService: DecisionAuditService;
  pillarAttributionService: PillarAttributionService;
  economicEventGuard: EconomicEventGuard;
  noiseBandEngine: NoiseBandEngine;
  alphaRegistry?: AlphaRegistry;
  adaptiveSizingEngine?: AdaptiveSizingEngine;
  chasingExecutionEngine?: ChasingExecutionEngine;
  twapExecutionSlicer?: TwapExecutionSlicer;
  strategyDecayEngine?: StrategyDecayEngine;
  factorTelemetryRepo?: FactorTelemetryRepo;
  executionChaseLogsRepo?: ExecutionChaseLogsRepo;
  propFirmRiskGuard: PropFirmRiskGuard;
  marketRecorder: MarketRecorderService;
  shadowArenaService: ShadowArenaService;
  slugsService: SlugsService;
  parityRadarService: ParityRadarService;
  regimeChampionManager: RegimeChampionManager;
  close: () => Promise<void>;
}> {
  // 1. Initialize SQLite WAL Database Engine
  const db = initializeDatabase(DB_PATH);
  const tradesRepo = new TradesRepo(db);
  const riskRepo = new RiskStateRepo(db);
  const decisionLogsRepo = new DecisionLogsRepo(db);
  const pillarRepo = new PillarTelemetryRepo(db);
  const factorTelemetryRepo = new FactorTelemetryRepo(db);
  const factorTelemetryRecordsRepo = new FactorTelemetryRecordsRepo(db);
  const executionChaseLogsRepo = new ExecutionChaseLogsRepo(db);
  const propFirmRepo = new PropFirmRepo(db);
  const shadowTradesRepo = new ShadowTradesRepo(db);
  const gateBlocksRepo = new GateBlocksRepo(db);
  const regimeRepo = new RegimeRepo(db);
  const shadowArenaService = new ShadowArenaService(
    shadowTradesRepo,
    undefined,
    process.env.SHADOW_ARENA_ENABLED !== 'false',
    gateBlocksRepo
  );
  let wsHub: WsHub | null = null;
  const alertNotifier = new AlertNotifier();
  const settingsRepo = new SettingsRepo(db);
  const savedProfileId = settingsRepo.get<PropFirmProfileId>('propfirm_profile');
  const initialProfileConfig =
    savedProfileId && savedProfileId in PROPFIRM_PRESETS
      ? PROPFIRM_PRESETS[savedProfileId]
      : PROPFIRM_PRESETS.UPCOMERS_50K;
  const propFirmRiskGuard = new PropFirmRiskGuard(
    propFirmRepo,
    initialProfileConfig,
    (st) => wsHub?.broadcastPropFirmStatus(st)
  );
  shadowArenaService.setPropFirmAccountSizeProvider(
    () => propFirmRiskGuard.getConfig().accountSizeUsd
  );
  shadowArenaService.setPropFirmCanTradeProvider(
    () => propFirmRiskGuard.getStatus().canTrade
  );
  const shouldDeferToHigherPeer = (sym: string, myScore: number): boolean => {
    const now = Date.now();
    for (const peer of watchlistSymbols) {
      if (peer === sym) continue;
      const pSnap = symbolQuantRegistry.getLatestSnapshot(peer);
      const pTs = latestSnapshotAtMap.get(peer) ?? 0;
      if (!pSnap || now - pTs > 2_500) continue;
      if (!pSnap.consensusMet || pSnap.blockReason) continue;
      const pScore = pSnap.compositeScore ?? 0;
      if (pScore > myScore || (pScore === myScore && peer < sym)) {
        return true;
      }
    }
    return false;
  };
  const slugsService = new SlugsService(db, {
    getAccountSizeUsd: () => propFirmRiskGuard.getConfig().accountSizeUsd,
    shouldDeferEntry: shouldDeferToHigherPeer,
    canOpenPropFirmTrade: () => propFirmRiskGuard.canOpenTrade().allowed,
  });
  const decisionAuditService = new DecisionAuditService(decisionLogsRepo, pillarRepo, {
    factorTelemetryRecordsRepo,
    executionChaseLogsRepo,
    onTelemetryEvent: (ev) => wsHub?.broadcastFactorTelemetry(ev),
  });
  const pillarAttributionService = new PillarAttributionService(pillarRepo);

  const persistedBrokerMode = settingsRepo.get<{ mode?: BrokerMode } | BrokerMode>('broker_mode');
  const savedBrokerMode =
    typeof persistedBrokerMode === 'string'
      ? persistedBrokerMode
      : persistedBrokerMode?.mode;
  const initialBrokerMode: BrokerMode =
    EXCHANGE_FEED === 'bybit'
      ? savedBrokerMode === 'LOCAL_PAPER' ||
        savedBrokerMode === 'BYBIT_TESTNET' ||
        savedBrokerMode === 'BYBIT_LIVE'
        ? savedBrokerMode
        : process.env.BROKER_MODE === 'LOCAL_PAPER'
          ? 'LOCAL_PAPER'
          : process.env.BROKER_MODE === 'BYBIT_LIVE'
            ? 'BYBIT_LIVE'
            : 'BYBIT_TESTNET'
      : savedBrokerMode === 'LOCAL_PAPER' || savedBrokerMode === 'BINANCE_DEMO'
        ? savedBrokerMode
        : process.env.BROKER_MODE === 'LOCAL_PAPER'
          ? 'LOCAL_PAPER'
          : 'BINANCE_DEMO';

  const logger = {
    error: (obj: unknown, msg?: string) => console.error(msg, obj),
    warn: (obj: unknown, msg?: string) => console.warn(msg, obj),
    info: (obj: unknown, msg?: string) => console.log(msg, obj),
  };

  // 2. Initialize Exchange REST Client & Market Streams based on EXCHANGE_FEED
  const client: BinanceClient | null =
    EXCHANGE_FEED === 'binance'
      ? new BinanceClient({
          apiKey: BINANCE_DEMO_API_KEY,
          apiSecret: BINANCE_DEMO_API_SECRET,
          onIpBan: (retryAfterSec, statusCode) => {
            void alertNotifier.notifyCriticalEvent(
              'BINANCE_IP_BAN_418',
              `Binance HTTP ${statusCode} rate-limit / IP ban triggered (retryAfter=${retryAfterSec}s)`,
              { statusCode, retryAfterSec }
            );
          },
        })
      : null;

  const bybitIsTestnet = initialBrokerMode !== 'BYBIT_LIVE';
  const bybitClient: BybitClient | null =
    EXCHANGE_FEED === 'bybit'
      ? new BybitClient({
          isTestnet: bybitIsTestnet,
          apiKey: bybitIsTestnet ? BYBIT_TESTNET_API_KEY : BYBIT_LIVE_API_KEY,
          apiSecret: bybitIsTestnet ? BYBIT_TESTNET_API_SECRET : BYBIT_LIVE_API_SECRET,
          recvWindow: BYBIT_RECV_WINDOW,
          onRateLimit: (retryAfterSec, statusCode) => {
            void alertNotifier.notifyCriticalEvent(
              'BYBIT_RATE_LIMIT',
              `Bybit HTTP ${statusCode} rate-limit triggered (retryAfter=${retryAfterSec}s)`,
              { statusCode, retryAfterSec }
            );
          },
        })
      : null;

  if (bybitClient) {
    await bybitClient.syncServerTime().catch((err) => {
      logger.warn({ err }, 'Bybit server time sync failed; using local clock');
    });
    await bybitClient.getInstrumentsInfo().catch((err) => {
      logger.warn({ err }, 'Bybit instruments-info preload failed; using defaults');
    });
  }

  const recoveryClient = (bybitClient ?? client)!;
  decisionAuditService.recoverDowntimeGaps(recoveryClient).catch((err) => {
    logger.error({ err }, 'Failed to recover downtime shadow gaps');
  });

  await pillarAttributionService.recoverDowntimeGaps(recoveryClient).catch((err) => {
    logger.error({ err }, 'Failed to recover downtime pillar gaps');
  });

  const latestDepthMap = new Map<string, PaperDepthSnapshot>();
  const broker = BrokerFactory.getAdapter(initialBrokerMode, {
    client: client ?? undefined,
    bybitClient: bybitClient ?? undefined,
    db,
    getDepthForSymbol: (sym) => latestDepthMap.get(sym.toUpperCase()),
  });
  let activeBroker = broker;

  // Remove legacy 2026-11-26 orphan backfill rows if present so clean-slate resets stay clean
  try {
    db.prepare(
      "DELETE FROM trades WHERE id IN ('ext_sol_4251709215', 'ext_eth_16882141598', 'ext_xrp_3551007916')"
    ).run();
    tradesRepo.invalidateActiveCache();
  } catch {
    // Ignore if table not ready
  }

  propFirmRiskGuard.setOnCriticalTransition((ev) => {
    if (!isLiveBrokerMode(activeBroker.mode)) return;
    void alertNotifier.notifyCriticalEvent(
      ev.reason,
      `Upcomers $50K ${ev.reason}: ${ev.prevStatus} -> ${ev.nextStatus}`,
      {
        cycleId: ev.status.cycle.id,
        cycleNumber: ev.status.cycle.cycleNumber,
        currentEquityUsd: ev.status.cycle.currentEquityUsd,
        dailyPnlUsd: ev.status.dailyPnlUsd,
      }
    );
  });

  // 3. State and Cache Management
  const watchlistSymbols = parseWatchlistSymbols(process.env.AUTOPILOT_SYMBOLS);
  const watchlistSet = new Set(watchlistSymbols);
  let activeSymbol = watchlistSymbols[0] || 'SOLUSDT';
  let lastWalletBalanceUsd = 0;
  let lastSyncedBrokerRealizedPnlUsd: number | null = null;
  let lastPropFirmEvalAt = 0;
  let lastTelemetryPruneAt = Date.now();
  const markPriceMap = new Map<string, number>(watchlistSymbols.map((s) => [s, 0]));
  const fundingRateMap = new Map<string, { rate: number | null; nextTime: number | null }>();
  const candleHistoryMap = new Map<string, KlineCandle[]>();
  const vwap15mMap = new Map<string, number>();
  const latestSnapshotAtMap = new Map<string, number>();

  // 4. Initialize Exchange Public & User Streams Manager
  const streamsManager: MarketStreams =
    EXCHANGE_FEED === 'bybit'
      ? new BybitStreamsManager({ client: bybitClient! })
      : new BinanceStreamsManager({ client: client! });

  // 5. Initialize Polka App and HTTP Server
  const app = polka();
  const server = http.createServer(app.handler);

  // 6. Build Cockpit State Snapshot
  const buildCockpitState = async (symbol: string = activeSymbol): Promise<CockpitState> => {
    const sym = symbol.toUpperCase();
    let markPrice = markPriceMap.get(sym) || 0;
    if (markPrice === 0) {
      try {
        const mpData = await streamsManager.getMarkPrice(sym);
        markPrice = mpData?.markPrice || 0;
        if (markPrice > 0) {
          markPriceMap.set(sym, markPrice);
        }
      } catch {}
    }
    const funding = fundingRateMap.get(sym) || { rate: null, nextTime: null };

    const account = await activeBroker.getAccount().catch(() => ({
      walletBalance: 0,
      equity: 0,
      availableBalance: 0,
      unrealizedPnl: 0,
      currency: 'USDT',
    }));
    if (Number.isFinite(account.walletBalance) && account.walletBalance > 0) {
      lastWalletBalanceUsd = account.walletBalance;
    }
    if (isLiveBrokerMode(activeBroker.mode) && typeof pnlService !== 'undefined') {
      try {
        const pnl = await pnlService.getPnlSummary(sym);
        lastSyncedBrokerRealizedPnlUsd = Number(
          (pnl.today.realizedPnl + pnl.today.commission + pnl.today.funding).toFixed(2)
        );
      } catch {}
    }

    let activePosition = tradesRepo.getActivePositionCached(activeBroker.mode, sym);
    if (activePosition) {
      try {
        const livePos = await activeBroker.getPosition(sym);
        if (livePos && livePos.entryPrice > 0 && Math.abs(livePos.entryPrice - activePosition.entry_price) > 0.0001) {
          tradesRepo.update(activePosition.id, { entry_price: Number(livePos.entryPrice.toFixed(4)) });
          activePosition = tradesRepo.getById(activePosition.id)!;
        }
      } catch {}
    }
    const openOrders = await activeBroker.getOpenOrders(sym).catch(() => []);

    const candles = candleHistoryMap.get(sym) || [];
    const indicators = calculateIndicators(candles, resolveSymbolTickSize(sym));
    const cvdSnapshot = symbolQuantRegistry.getOrCreate(sym).cvdEngine.getSnapshot();

    const currentRisk = riskRepo.get(activeBroker.mode) || {
      broker_mode: activeBroker.mode,
      consecutive_losses: 0,
      cooldown_until: 0,
      cooldown_reason: null,
      session_net_pnl: 0,
      session_started_at: Date.now(),
      updated_at: Date.now(),
    };

    const sokrat = generateMentorBrief(
      {
        indicators,
        markPrice,
      },
      currentRisk
    );

    const isConnected = streamsManager.isConnected();
    const exchangeHealth: ExchangeHealth = client?.isBanned()
      ? 'BANNED'
      : streamsManager.isRateLimited()
        ? 'DEGRADED'
        : isConnected
          ? 'HEALTHY'
          : 'DEGRADED';

    const activePositions = tradesRepo.getAllActivePositions(activeBroker.mode);
    const trackedSymbols = new Set(activePositions.map((t) => t.symbol.toUpperCase()));
    const rawExchangePositions =
      typeof activeBroker.getAllPositions === 'function'
        ? await activeBroker.getAllPositions().catch(() => [])
        : [];
    const exchangePositions = rawExchangePositions.map((p) => ({
      symbol: p.symbol,
      positionAmt: p.positionAmt,
      entryPrice: p.entryPrice,
      markPrice: p.markPrice,
      unRealizedProfit: p.unRealizedProfit,
      leverage: p.leverage,
      tracked: trackedSymbols.has(p.symbol.toUpperCase()),
    }));

    return {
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
      cvd: cvdSnapshot,
      risk: currentRisk,
      sokrat,
      exchangeHealth,
      brokerMode: activeBroker.mode,
    };
  };

  // 7a. Initialize Institutional Quantitative Engine Subsystems
  const mtfManager = new HierarchicalMtfManager();
  const smcEngine = new NativeSmcEngine();
  const sentimentHarvester = new SentimentHarvester(CRYPTOPANIC_API_KEY);
  sentimentHarvester.start();

  const economicEventGuard = new EconomicEventGuard(db);

  // Next-Gen Modular Quant Architecture: Per-Symbol SymbolQuantRegistry
  const symbolQuantRegistry = new SymbolQuantRegistry({
    mtfManager,
    smcEngine,
    sentimentHarvester,
    economicEventGuard,
  });
  for (const sym of watchlistSymbols) {
    symbolQuantRegistry.getOrCreate(sym);
  }
  await symbolQuantRegistry.initializeAll(db);

  const defaultQuantCtx = symbolQuantRegistry.getOrCreate(activeSymbol);
  const cvdEngine = defaultQuantCtx.cvdEngine;
  const noiseBandEngine = defaultQuantCtx.noiseBandEngine;
  const alphaRegistry = defaultQuantCtx.alphaRegistry;
  const confluenceEngine = defaultQuantCtx.confluenceEngine;

  const marketRecorder = new MarketRecorderService({
    dir: path.join(path.dirname(DB_PATH), 'market-recorder'),
    sliceMs: 1_000,
    depthIntervalMs: 5_000,
    retentionDays: process.env.RECORDER_R2_URL ? 3 : 14,
    maxTotalBytes: 100 * 1024 * 1024,
    depthLevels: 10,
    cloudUrl: process.env.RECORDER_R2_URL,
    cloudKey: process.env.RECORDER_R2_KEY,
    enabled: process.env.NODE_ENV !== 'test',
    getContextSnapshot: (sym) => {
      const depth = latestDepthMap.get(sym);
      const qCtx = symbolQuantRegistry.get(sym);
      const toPairs = (lvls?: Array<unknown>): Array<[number, number]> | undefined =>
        lvls
          ?.slice(0, 10)
          .map((l): [number, number] =>
            Array.isArray(l)
              ? [Number(l[0]), Number(l[1])]
              : [Number((l as any).price), Number((l as any).qty ?? (l as any).quantity ?? 0)]
          )
          .filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q));
      const sentEval = sentimentHarvester.evaluate();
      const nowRecMs = Date.now();
      return {
        markPrice: markPriceMap.get(sym) ?? null,
        fundingRate: fundingRateMap.get(sym)?.rate ?? null,
        bids: toPairs(depth?.bids),
        asks: toPairs(depth?.asks),
        vpin: qCtx?.confluenceEngine.orderFlowEngine.getMicrostructureMetrics().vpin ?? null,
        cvd: qCtx?.cvdEngine.getSnapshot(nowRecMs).cvd ?? null,
        eventBlackout: economicEventGuard.isBlackoutActive(nowRecMs).active,
        sentimentScore: sentEval.score,
        sentimentBias:
          sentEval.bias === 'BULLISH' || sentEval.bias === 'BEARISH' ? sentEval.bias : 'NEUTRAL',
        compositeScore: qCtx?.confluenceEngine.getSnapshot(sym)?.compositeScore ?? null,
        economicEvents: economicEventGuard.getUpcomingEvents(168, nowRecMs - 24 * 3600_000),
      };
    },
    getCheckpointSnapshot: (tsMs) => {
      const symbols: Record<string, any> = {};
      for (const sym of watchlistSymbols) {
        const qCtx = symbolQuantRegistry.get(sym);
        if (!qCtx) continue;
        symbols[sym] = {
          candles1m: mtfManager.getCandles(sym, '1m'),
          candles15m: mtfManager.getCandles(sym, '15m'),
          candles1h: mtfManager.getCandles(sym, '1h'),
          last1hUpdate: mtfManager.getLast1hUpdate(sym),
          cvd: qCtx.cvdEngine.exportState(),
          orderFlow: qCtx.confluenceEngine.orderFlowEngine.exportState(),
          smc: smcEngine.exportState(sym) ?? undefined,
          alphaRegistry: qCtx.alphaRegistry.exportState(),
        };
      }
      return {
        type: 'checkpoint',
        t: tsMs,
        symbols,
      };
    },
  });
  marketRecorder.start();

  // Strategy Decay Engine & CUSUM drift detection (v2.21 empirical 71% core + 29% CVD/L2/Sentiment)
  const strategyDecayEngine = new StrategyDecayEngine();
  strategyDecayEngine.registerFactor('MACRO_REGIME', 0.25);
  strategyDecayEngine.registerFactor('NATIVE_SMC', 0.22);
  strategyDecayEngine.registerFactor('CVD_ABSORPTION', 0.19);
  strategyDecayEngine.registerFactor('MOMENTUM_RVOL', 0.14);
  strategyDecayEngine.registerFactor('ORDER_FLOW_L2', 0.10);
  strategyDecayEngine.registerFactor('LIQ_CLUSTERS', 0.05);
  strategyDecayEngine.registerFactor('SENTIMENT_MACRO', 0.05);

  let autoPilotManagerRef: AutoPilotManager | null = null;
  let regimeChampionManagerRef: RegimeChampionManager | null = null;

  const prewarmSymbolKlines = (sym: string): void => {
    const ctx = symbolQuantRegistry.getOrCreate(sym);

    // Pre-warm 1m candle history (500 candles) for smooth chart & indicator feeds
    streamsManager.getHistoricalKlines(sym, '1m', 500).then((klines) => {
      if (Array.isArray(klines) && klines.length > 0) {
        candleHistoryMap.set(sym, klines);
        mtfManager.setInitialCandles(sym, '1m', klines);
        ctx.alphaRegistry.warmup(klines);
      }
    }).catch(() => {});

    // Pre-warm 15m candle history via REST (1000 candles) for SMC, Intermediate Structure & NoiseBandEngine
    streamsManager.getHistoricalKlines(sym, '15m', 1000).then((klines) => {
      if (Array.isArray(klines) && klines.length > 0) {
        mtfManager.setInitialCandles(sym, '15m', klines);
        smcEngine.onCandleClosed(sym, '15m', klines);
        ctx.noiseBandEngine.loadKlines(klines);
        vwap15mMap.set(sym, ctx.noiseBandEngine.calculateVWAP(klines));
        ctx.alphaRegistry.warmup(klines);
      }
    }).catch(() => {});

    // Pre-warm 1h candle history via REST (200 candles) for Macro Directional Regime
    streamsManager.getHistoricalKlines(sym, '1h', 200).then((klines) => {
      if (Array.isArray(klines) && klines.length > 0) {
        mtfManager.setInitialCandles(sym, '1h', klines);
        ctx.alphaRegistry.warmup(klines);
      }
    }).catch(() => {});
  };

  const switchActiveSymbol = (sym: string): void => {
    const nextSymbol = sym.trim().toUpperCase();
    if (!nextSymbol) return;
    const prevSymbol = activeSymbol;

    if (prevSymbol !== nextSymbol && !watchlistSet.has(prevSymbol)) {
      const prevOpen = tradesRepo.getActivePositionCached(activeBroker.mode, prevSymbol);
      if (!prevOpen) {
        streamsManager.unsubscribeSymbol(prevSymbol);
      }
    }

    activeSymbol = nextSymbol;
    autoPilotManagerRef?.setActiveSymbol(nextSymbol);

    if (watchlistSet.has(nextSymbol) && candleHistoryMap.has(nextSymbol)) {
      void buildCockpitState(nextSymbol)
        .then((snapshot) => {
          createdWsHub.broadcast({ type: 'SNAPSHOT', data: snapshot });
        })
        .catch(() => {});
      return;
    }

    const nextCtx = symbolQuantRegistry.getOrCreate(nextSymbol);
    nextCtx.cvdEngine.reset(nextSymbol);
    mtfManager.reset(nextSymbol);
    smcEngine.reset(nextSymbol);
    nextCtx.confluenceEngine.reset(nextSymbol);
    streamsManager.subscribeSymbol(nextSymbol);
    prewarmSymbolKlines(nextSymbol);
  };

  // 7b. Initialize WebSocket Hub on /ws
  const createdWsHub = new WsHub({
    server,
    path: '/ws',
    sessionToken: SESSION_TOKEN,
    getSnapshot: (sym) => buildCockpitState(sym || activeSymbol),
    getAutoPilotStatus: () => autoPilotManagerRef?.getStatusPayload() ?? null,
    onSubscribeSymbol: (sym) => switchActiveSymbol(sym),
  });
  wsHub = createdWsHub;

  let projectLiveTradeToSlugs: ((trade: import('@tradeos/shared').TradeRecord) => void) | null = null;

  // 8. Initialize TradeManager Atomic Orchestrator
  const tradeManager = new TradeManager({
    db,
    broker: activeBroker,
    brokerMode: activeBroker.mode,
    propFirmRiskGuard,
    alertNotifier,
    getMarkPrice: (sym) => markPriceMap.get(sym) || 0,
    broadcastWs: (msg) => wsHub?.broadcast(msg),
    onTradeOpened: (trade) => {
      void alertNotifier.notifyTradeOpened(trade);
    },
    onTradeClosed: (trade) => {
      if (isLiveBrokerMode(trade.broker_mode)) {
        const realizedNetPnlUsd = Number(
          ((trade.realized_pnl ?? 0) - (trade.fees_usd ?? 0)).toFixed(2)
        );
        propFirmRiskGuard.recordTradeClosed({
          tradeId: trade.id,
          realizedNetPnlUsd,
          liveWalletBalanceUsd: lastWalletBalanceUsd,
        });
      }
      projectLiveTradeToSlugs?.(trade);
      autoPilotManagerRef?.notifyExternalTradeClosed(trade);
      void alertNotifier.notifyTradeClosed(trade);
    },
  });

  // Next-Gen Execution & Sizing Engines
  const adaptiveSizingEngine = new AdaptiveSizingEngine();
  const chasingExecutionEngine = new ChasingExecutionEngine(activeBroker);
  const twapExecutionSlicer = new TwapExecutionSlicer(chasingExecutionEngine);

  // 8b. Initialize Autonomous Auto-Pilot Manager
  const autoPilotManager = new AutoPilotManager({
    db,
    tradeManager,
    broker: activeBroker,
    confluenceEngine,
    adaptiveSizingEngine,
    propFirmRiskGuard,
    chasingExecutionEngine,
    twapExecutionSlicer,
    executionChaseLogsRepo,
    getSymbolQuantContext: (s) => symbolQuantRegistry.get(s),
    forEachQuantContext: (cb) => symbolQuantRegistry.getAll().forEach(cb),
    watchlistSymbols,
    alertNotifier,
    getMarkPrice: (sym) => markPriceMap.get(sym) || 0,
    getAtr: (sym) => {
      const tickSize = resolveSymbolTickSize(sym);
      const candles15m = mtfManager.getCandles(sym, '15m');
      const ind15m = candles15m.length >= 15 ? calculateIndicators(candles15m, tickSize) : null;
      if (ind15m?.atr14 && ind15m.atr14 > 0) return ind15m.atr14;
      const candles = candleHistoryMap.get(sym) || [];
      const ind = calculateIndicators(candles, tickSize);
      return ind?.atr14 || (markPriceMap.get(sym) || 100) * 0.005;
    },
    broadcastWs: (msg) => wsHub?.broadcast(msg),
    onOrderDispatched: (event) => decisionAuditService.recordExecution(event),
    onTelemetryEvent: (ev) => {
      decisionAuditService.recordFactorTelemetry(ev);
    },
    onStateTransition: (newState) => {
      if (newState === 'IDLE') {
        strategyDecayEngine.flushPendingWeightsIfIdle(newState, (w) =>
          symbolQuantRegistry.applyCalibratedWeights(w)
        );
      }
      if (
        newState === 'IDLE' ||
        newState === 'COOLDOWN_ACTIVE' ||
        newState === 'BLOCKED_SESSION_TRADE_CAP'
      ) {
        regimeChampionManagerRef?.onAutoPilotFlat();
      }
    },
    shouldDeferEntry: (sym, myScore) => {
      const now = Date.now();
      for (const peer of watchlistSymbols) {
        if (peer === sym) continue;
        const pSnap = symbolQuantRegistry.getLatestSnapshot(peer);
        const pTs = latestSnapshotAtMap.get(peer) ?? 0;
        if (!pSnap || now - pTs > 2_500) continue;
        if (!pSnap.consensusMet || pSnap.blockReason) continue;
        const pScore = pSnap.compositeScore ?? 0;
        if (pScore > myScore || (pScore === myScore && peer < sym)) {
          return true;
        }
      }
      return false;
    },
  });
  autoPilotManagerRef = autoPilotManager;

  const parityRadarService = new ParityRadarService({
    slugsRepo: slugsService.slugsRepo,
    settingsRepo,
    isExchangeAndAutoPilotFlat: () => autoPilotManager.isExchangeAndAutoPilotFlat(),
    getLiveSizingBasisUsd: () => autoPilotManager.getSizingBasisUsd(),
    onDiscardTwin: () => slugsService.discardTwin(),
    onAnchorTwinBalance: (bal) => slugsService.anchorTwinBalance(bal),
    onRecordCheckpoint: (ts) => marketRecorder.recordStartupCheckpoint(ts),
    getLiveCooldownUntil: () => autoPilotManager.getCooldownUntil(),
    onSyncTwinCooldown: (untilMs) => slugsService.syncTwinCooldown(untilMs),
  });

  projectLiveTradeToSlugs = (trade) => {
    const activeYol = regimeChampionManagerRef?.getStatus().activeYol ?? 'YOL_3_CHOP';
    const canliId = slugsService.getCanliVariantId(activeYol);
    const canliCfg = slugsService.getSlugConfig(canliId);
    const entryPrice = trade.entry_price ?? 0;
    const stopLoss = trade.stop_loss ?? 0;
    slugsService.slugsRepo.upsertLiveProjectionTrade(
      {
        id: `live_${trade.id}`,
        variant_id: canliId,
        regime_id: activeYol,
        symbol: trade.symbol,
        side: trade.side,
        status: trade.status === 'CLOSED' ? 'CLOSED' : 'OPEN',
        entry_price: entryPrice,
        exit_price: trade.exit_price ?? null,
        initial_stop_loss: trade.initial_stop_loss ?? stopLoss,
        stop_loss: stopLoss,
        tp1: trade.tp1 ?? entryPrice,
        tp2: trade.tp2 ?? entryPrice,
        qty: trade.quantity,
        remaining_qty: trade.remaining_qty,
        atr: 0,
        tp1_hit: 0,
        is_breakeven: trade.is_breakeven ?? 0,
        trailing_stop_active: trade.trailing_stop_active ?? 0,
        peak_price: trade.peak_price ?? entryPrice,
        peak_mfe: trade.peak_mfe ?? 0,
        worst_price: trade.worst_price ?? entryPrice,
        partial_realized_pnl_usd: 0,
        realized_pnl_usd: trade.realized_pnl ?? 0,
        fees_usd: trade.fees_usd ?? 0,
        exit_reason: trade.exit_reason ?? null,
        score: trade.score ?? 0,
        opened_at: trade.opened_at,
        closed_at: trade.closed_at ?? null,
      },
      activeYol,
      canliCfg?.configEpoch ?? 1
    );
    if (trade.status === 'CLOSED') {
      parityRadarService.evaluate(canliId, canliCfg?.configEpoch ?? 1);
    }
  };
  autoPilotManager.setLiveTradeProjectionCallback(projectLiveTradeToSlugs);

  const regimeDetector = new RegimeDetectorService(settingsRepo);
  const regimeChampionManager = new RegimeChampionManager({
    db,
    regimeDetector,
    regimeRepo,
    shadowTradesRepo,
    shadowArenaService,
    autoPilotManager,
    slugsService,
    parityRadarService,
    getAccountSizeUsd: () => propFirmRiskGuard.getConfig().accountSizeUsd,
    settingsRepo,
    onStatusChange: (status) => wsHub?.broadcastRegimeStatus(status),
  });
  regimeChampionManagerRef = regimeChampionManager;
  const bootYol = regimeChampionManager.getStatus().activeYol;
  const bootChampId =
    regimeChampionManager.getStatus().regimes.find((r) => r.regimeId === bootYol)?.championVariantId ??
    slugsService.getCanliVariantId(bootYol);
  slugsService.setActiveRegime(bootYol);
  slugsService.setCanliVariantId(bootYol, bootChampId);
  const bootSlugCfg = slugsService.getSlugConfig(bootChampId);
  if (bootSlugCfg && process.env.SLUGS_ENGINE_ENABLED !== 'false') {
    autoPilotManager.updateConfig(mapSlugConfigToAutoPilot(bootSlugCfg));
  }

  const regimePromoTimer = setInterval(() => {
    try {
      if (process.env.SLUGS_ENGINE_ENABLED !== 'false') {
        void regimeChampionManager.evaluateSlugsAutoPromotion();
      } else {
        regimeChampionManager.evaluateAutoPromotion();
      }
    } catch (err) {
      console.warn('[RegimeChampion] Periodic auto-promotion check failed:', err);
    }
  }, 60_000);

  const wirePaperAdapterCallbacks = (adapter: BrokerAdapter): void => {
    if (
      adapter.mode !== 'LOCAL_PAPER' ||
      typeof (adapter as LocalPaperAdapter).setOnAlgoTrigger !== 'function'
    ) {
      return;
    }

    if (typeof (adapter as LocalPaperAdapter).setMarketDataProviders === 'function') {
      (adapter as LocalPaperAdapter).setMarketDataProviders({
        getDepthForSymbol: (sym) => latestDepthMap.get(sym.toUpperCase()),
        getFundingRateForSymbol: (sym) => fundingRateMap.get(sym.toUpperCase())?.rate ?? null,
      });
    }

    (adapter as LocalPaperAdapter).setOnAlgoTrigger(async (ev: PaperAlgoTriggerEvent) => {
      const activeTrade = tradesRepo.getActivePositionCached('LOCAL_PAPER', ev.symbol);
      let leg: 'sl' | 'tp1' | 'tp2' = 'sl';
      if (ev.orderType === 'TAKE_PROFIT_MARKET') {
        if (activeTrade?.tp2_algo_id === ev.algoId || ev.clientAlgoId?.endsWith('_tp2')) {
          leg = 'tp2';
        } else {
          leg = 'tp1';
        }
      }

      const clientOrderId =
        ev.clientAlgoId || (activeTrade ? `tos_${activeTrade.id}_${leg}` : '');

      if (typeof (tradeManager as any).processOcoFill === 'function') {
        await (tradeManager as any).processOcoFill({
          symbol: ev.symbol,
          leg,
          algoId: ev.algoId,
          clientAlgoId: clientOrderId,
          side: ev.side,
          fillPrice: ev.fillPrice,
          executedQty: ev.executedQty,
        });
      } else {
        await tradeManager.handleOrderTradeUpdate({
          symbol: ev.symbol,
          clientOrderId,
          orderId: ev.algoId,
          algoId: ev.algoId,
          tradeId: `paper_algo_${ev.algoId}_${Date.now()}`,
          lastFilledPrice: ev.fillPrice,
          lastFilledQty: ev.executedQty,
          side: ev.side,
          commission: Number((ev.fillPrice * ev.executedQty * 0.0005).toFixed(4)),
          commissionAsset: 'USDT',
          tradeTime: Date.now(),
        });
      }

      if (activeTrade) {
        const updatedTrade = tradesRepo.getById(activeTrade.id);
        if (updatedTrade && updatedTrade.status === 'CLOSED') {
          (autoPilotManager as any).handlePositionClosed?.(updatedTrade);
        }
      }
    });
  };

  wirePaperAdapterCallbacks(activeBroker);

  if (process.env.AUTOPILOT_AUTO_START === 'true') {
    const currentCfg = autoPilotManager.getConfig();
    autoPilotManager.updateConfig({
      enabled: true,
      consensusThreshold: currentCfg.consensusThreshold >= 20 ? currentCfg.consensusThreshold : 70,
      maxDailyTrades: (currentCfg.maxDailyTrades ?? 0) >= 10 ? currentCfg.maxDailyTrades : 10,
    });
  }

  // 8c. Initialize Multi-Period PnL Performance Service
  const pnlService = new PnlService(
    db,
    tradesRepo,
    client,
    (sym) => markPriceMap.get(sym) || 0,
    () => ({
      mode: activeBroker.mode,
      getAccount: async () => {
        const acc = await activeBroker.getAccount();
        if (acc && Number.isFinite(acc.walletBalance) && acc.walletBalance > 0) {
          lastWalletBalanceUsd = acc.walletBalance;
        }
        return acc;
      },
    })
  );

  const lastTickTelemetryAt = new Map<string, number>();

  // 9. Wire Stream Events to TradeManager, CvdEngine, and WsHub
  const lastPriceMap = new Map<string, number>();
  streamsManager.onMarkPrice((event) => {
    const sym = event.symbol.toUpperCase();
    if (!watchlistSet.has(sym) && sym !== activeSymbol) return;
    const nowMs = Date.now();
    const effectivePrice =
      activeBroker.mode === 'LOCAL_PAPER'
        ? (lastPriceMap.get(sym) || event.markPrice)
        : event.markPrice;
    markPriceMap.set(sym, effectivePrice);
    fundingRateMap.set(sym, {
      rate: event.fundingRate,
      nextTime: event.nextFundingTime,
    });
    marketRecorder.recordMarkPrice(
      sym,
      event.markPrice,
      event.time && event.time > 0 ? event.time : nowMs
    );

    if (activeBroker.mode === 'LOCAL_PAPER' && 'onMarkPriceTick' in activeBroker) {
      (activeBroker as any).onMarkPriceTick(sym, effectivePrice, nowMs);
    }

    // Throttled tick broadcast (<= 4Hz)
    const candles = candleHistoryMap.get(sym) || [];
    let latestCandle = candles[candles.length - 1];
    if (latestCandle) {
      const p = effectivePrice;
      latestCandle = {
        ...latestCandle,
        high: Math.max(latestCandle.high, p),
        low: Math.min(latestCandle.low, p),
        close: p,
      };
      candles[candles.length - 1] = latestCandle;
    } else {
      latestCandle = {
        time: Math.floor(event.time / 1000),
        open: effectivePrice,
        high: effectivePrice,
        low: effectivePrice,
        close: effectivePrice,
        volume: 0,
      };
      candleHistoryMap.set(sym, [latestCandle]);
    }

    const ctx = symbolQuantRegistry.getOrCreate(sym);
    const cvdSnap = ctx.cvdEngine.getSnapshot(nowMs);

    if (sym === activeSymbol) {
      const activePos = tradesRepo.getActivePositionCached(activeBroker.mode, sym);
      let uPnl = 0;
      if (activePos && activePos.remaining_qty > 0) {
        uPnl =
          activePos.side === 'BUY'
            ? (effectivePrice - activePos.entry_price) * activePos.remaining_qty
            : (activePos.entry_price - effectivePrice) * activePos.remaining_qty;
      }

      createdWsHub.broadcastTick({
        symbol: sym,
        markPrice: effectivePrice,
        candle: latestCandle,
        cvd: cvdSnap.cvd,
        unrealizedPnl: Number(uPnl.toFixed(4)),
      });
    }

    // Unified 6+1 Confluence Matrix Evaluation & Shadow Arena Tick
    const rollingVwap15m = vwap15mMap.get(sym) ?? event.markPrice;
    const evalFundingRate = fundingRateMap.get(sym)?.rate ?? undefined;
    const evalRes = evaluateAndTickShadowArena(
      {
        symbol: sym,
        evalPrice: event.markPrice,
        nowMs,
        ctx,
        mtfManager,
        vwap: rollingVwap15m,
        fundingRate: evalFundingRate,
        candles1mFallback: candles,
      },
      shadowArenaService,
      {
        shouldDeferEntry: (s, myScore, ts = nowMs) => {
          for (const peer of watchlistSymbols) {
            if (peer === s) continue;
            const pSnap = symbolQuantRegistry.getLatestSnapshot(peer);
            const pTs = latestSnapshotAtMap.get(peer) ?? 0;
            if (!pSnap || ts - pTs > 2_500) continue;
            if (!pSnap.consensusMet || pSnap.blockReason) continue;
            const pScore = pSnap.compositeScore ?? 0;
            if (pScore > myScore || (pScore === myScore && peer < s)) {
              return true;
            }
          }
          return false;
        },
      }
    )!;
    const confluenceSnapshot = evalRes.snapshot;
    latestSnapshotAtMap.set(sym, nowMs);
    if (sym === activeSymbol) {
      createdWsHub.broadcastConfluence(confluenceSnapshot);
    }

    const atr = evalRes.atr;
    if (process.env.SLUGS_ENGINE_ENABLED !== 'false') {
      const depthRaw = ctx.confluenceEngine.orderFlowEngine.getDepth();
      const hasRealL2 = depthRaw.bids.length > 0 && depthRaw.asks.length > 0;
      const symTick = resolveSymbolTickSize(sym);
      const bestBid = hasRealL2 ? depthRaw.bids[0].price : Math.max(symTick, effectivePrice - symTick);
      const bestAsk = hasRealL2 ? depthRaw.asks[0].price : effectivePrice + symTick;
      const depthSnap = hasRealL2
        ? { bids: depthRaw.bids, asks: depthRaw.asks, updatedAt: nowMs }
        : null;

      const candles15m = mtfManager.getCandles(sym, '15m');
      const latest15m =
        candles15m && candles15m.length > 0 ? candles15m[candles15m.length - 1] : undefined;
      const current15mBucketSec = Math.floor(nowMs / 900_000) * 900;
      const openPrice15m =
        latest15m && latest15m.time === current15mBucketSec ? latest15m.open : 0;

      const clusters = ctx.confluenceEngine.liquidationEngine.projectClusters(
        effectivePrice,
        100_000_000
      );
      const blackout = ctx.confluenceEngine.economicEventGuard.isBlackoutActive();
      const eventBlackoutDecision = blackout.active ? 'UNWIND' : null;

      void slugsService.onMarketTick(
        sym,
        effectivePrice,
        atr ?? 0,
        { bestBid, bestAsk },
        depthSnap,
        confluenceSnapshot ?? null,
        nowMs,
        {
          hasRealL2,
          openPrice15m,
          clusters,
          eventBlackoutDecision,
        }
      );
    }
    if (nowMs - lastTelemetryPruneAt >= 6 * 3600_000) {
      lastTelemetryPruneAt = nowMs;
      try { pruneTelemetryTables(db, lastTelemetryPruneAt); } catch {}
    }
    try {
      decisionAuditService.evaluateSnapshot(confluenceSnapshot, atr, event.markPrice);
      if (confluenceSnapshot.telemetryEvent) {
        const te = confluenceSnapshot.telemetryEvent;
        if (te.compositeScore < 70) {
          decisionAuditService.recordFactorTelemetry({
            ...te,
            triggerType: 'SUB_THRESHOLD_IMPULSE',
          });
        } else if (!autoPilotManager.getConfig().enabled || !confluenceSnapshot.consensusMet) {
          const key = `${te.symbol}:${te.consensusSide}`;
          if (nowMs - (lastTickTelemetryAt.get(key) ?? 0) >= 180_000) {
            lastTickTelemetryAt.set(key, nowMs);
            decisionAuditService.recordFactorTelemetry(te);
          }
        }
      }
      pillarAttributionService.evaluateTick(
        sym,
        event.markPrice,
        atr,
        confluenceSnapshot,
        latestCandle
      );
    } catch {
      // Telemetry DB write must never block AutoPilot execution
    }

    // Autonomous Auto-Pilot Tick Evaluation & Live Prop Firm Equity Watchdog
    autoPilotManager
      .onTick(sym, event.markPrice)
      .catch(() => {})
      .finally(() => {
        if (!isLiveBrokerMode(activeBroker.mode)) return;
        const nowPropFirmTs = Date.now();
        if (nowPropFirmTs - lastPropFirmEvalAt >= 500) {
          lastPropFirmEvalAt = nowPropFirmTs;
          const openPos = tradesRepo.getActivePositionCached(activeBroker.mode, sym);
          let liveUnrealizedPnl = 0;
          if (openPos && openPos.remaining_qty > 0) {
            const rawFloating =
              openPos.side === 'BUY'
                ? (event.markPrice - openPos.entry_price) * openPos.remaining_qty
                : (openPos.entry_price - event.markPrice) * openPos.remaining_qty;
            liveUnrealizedPnl = Number(
              (rawFloating + (openPos.realized_pnl ?? 0) - (openPos.fees_usd ?? 0)).toFixed(2)
            );
          }
          propFirmRiskGuard.evaluateLiveEquity({
            realizedCyclePnlUsd: propFirmRiskGuard.getCurrentRealizedCyclePnl(),
            unrealizedPnlUsd: liveUnrealizedPnl,
            liveWalletBalanceUsd: lastWalletBalanceUsd,
            hasOpenPosition: Boolean(openPos),
            nowMs: nowPropFirmTs,
          });
        }
      });
  });

  streamsManager.onKline((event) => {
    const sym = event.symbol.toUpperCase();
    if (!watchlistSet.has(sym) && sym !== activeSymbol) return;
    const nowMs = Date.now();
    const interval = event.interval;
    const ctx = symbolQuantRegistry.getOrCreate(sym);

    // Feed MTF Manager ring buffers for 1m, 15m, and 1h
    if (interval === '1m' || interval === '15m' || interval === '1h') {
      mtfManager.updateCandle(sym, interval as any, event.candle, event.isFinal, nowMs);
    }

    if (event.isFinal) {
      ctx.alphaRegistry.onCandleClosed(event.candle, interval);
      if (interval === '1m' || interval === '15m' || interval === '1h') {
        marketRecorder.recordKlineClose(sym, interval, event.candle, nowMs);
      }
    }

    if (interval === '1m') {
      const existing = candleHistoryMap.get(sym) || [];
      if (existing.length === 0) {
        candleHistoryMap.set(sym, [event.candle]);
      } else {
        const lastIdx = existing.length - 1;
        if (existing[lastIdx]!.time === event.candle.time) {
          existing[lastIdx] = event.candle;
        } else {
          existing.push(event.candle);
          if (existing.length > 500) existing.shift();
        }
      }
    }

    // Trigger SMC closed-candle geometry updates on confirmed 15m/1h candle close
    if (event.isFinal && (interval === '15m' || interval === '1h')) {
      const closedCandles = mtfManager.getCandles(sym, interval as any);
      smcEngine.onCandleClosed(sym, interval, closedCandles, nowMs);
      if (interval === '15m') {
        ctx.noiseBandEngine.loadKlines(closedCandles);
        vwap15mMap.set(sym, ctx.noiseBandEngine.calculateVWAP(closedCandles));
      }
      if (interval === '1h' && sym === 'BTCUSDT') {
        regimeChampionManager.onClosed1hCandle(event.candle, closedCandles);
        if (process.env.SLUGS_ENGINE_ENABLED !== 'false') {
          void regimeChampionManager.evaluateSlugsAutoPromotion();
        } else {
          regimeChampionManager.evaluateAutoPromotion();
        }
      }
    }

    // Trigger Decision Audit shadow tracking on confirmed 1m candle close
    if (event.isFinal && interval === '1m') {
      decisionAuditService.onCandleClose(sym, event.candle);
      pillarAttributionService.onClosedCandle(sym, event.candle);

      const latestSnapshot = symbolQuantRegistry.getLatestSnapshot(sym);
      if (latestSnapshot && latestSnapshot.factorDetails && latestSnapshot.factorDetails.length > 0) {
        const records = latestSnapshot.factorDetails.map((f) => ({
          timestamp: Date.now(),
          symbol: sym,
          factor_id: f.factorId,
          raw_alpha: f.rawAlpha,
          orthogonal_alpha: f.orthogonalAlpha,
          confidence: f.confidence,
          uncertainty: Number((1 - f.confidence).toFixed(4)),
          weight: f.posteriorWeight,
        }));
        try {
          factorTelemetryRepo.insertBatch(records);
        } catch (err) {
          logger.error({ err }, 'Failed to persist factor telemetry batch');
        }

        const candleReturnSign = event.candle.close >= event.candle.open ? 1 : -1;
        for (const f of latestSnapshot.factorDetails) {
          let observation = f.orthogonalAlpha * candleReturnSign;
          try {
            const settled = factorTelemetryRecordsRepo.getSettledByFactor(f.factorId, 60);
            if (settled.length >= 2) {
              const predictions: number[] = [];
              const outcomes: number[] = [];
              for (const row of settled) {
                const sideSign = row.consensus_side === 'SELL' ? -1 : 1;
                const mfe =
                  row.post_1h_mfe ??
                  row.post_15m_mfe ??
                  row.post_5m_mfe ??
                  row.post_1m_mfe ??
                  0;
                const mae =
                  row.post_1h_mae ??
                  row.post_15m_mae ??
                  row.post_5m_mae ??
                  row.post_1m_mae ??
                  0;
                predictions.push(sideSign * row.orthogonal_alpha);
                outcomes.push(mfe - Math.abs(mae));
              }
              observation = computeSpearmanIC(predictions, outcomes);
            }
          } catch {}

          try {
            strategyDecayEngine.updateFactor(f.factorId, observation);
          } catch {}
        }

        strategyDecayEngine.flushPendingWeightsIfIdle(autoPilotManager.getState(), (w) =>
          symbolQuantRegistry.applyCalibratedWeights(w)
        );
      }
    }
  });

  streamsManager.onDepth((event) => {
    const sym = event.symbol ? event.symbol.toUpperCase() : activeSymbol;
    if (!watchlistSet.has(sym) && sym !== activeSymbol) return;
    const nowMs = Date.now();
    latestDepthMap.set(sym, {
      bids: event.bids,
      asks: event.asks,
      updatedAt: nowMs,
    });
    symbolQuantRegistry.getOrCreate(sym).confluenceEngine.orderFlowEngine.updateDepth(
      event.bids,
      event.asks,
      nowMs
    );
  });

  streamsManager.onAggTrade((event) => {
    const sym = event.symbol.toUpperCase();
    if (!watchlistSet.has(sym) && sym !== activeSymbol) return;
    if (event.price > 0) {
      lastPriceMap.set(sym, event.price);
      if (activeBroker.mode === 'LOCAL_PAPER' && 'onMarkPriceTick' in activeBroker) {
        markPriceMap.set(sym, event.price);
        (activeBroker as any).onMarkPriceTick(sym, event.price);
      }
    }
    const ctx = symbolQuantRegistry.getOrCreate(sym);
    ctx.cvdEngine.processTrade({
      p: event.price,
      q: event.qty,
      m: event.isBuyerMaker,
      s: sym,
      T: event.time,
    });
    ctx.confluenceEngine.orderFlowEngine.processTrade(
      event.qty,
      event.isBuyerMaker,
      event.time,
      event.price
    );
    marketRecorder.recordAggTrade(sym, event.price, event.qty, event.isBuyerMaker, event.time);
  });

  streamsManager.onUserData((event) => {
    tradeManager.handleOrderTradeUpdate(event).catch(() => {});
  });

  streamsManager.onReconcile(() => {
    tradeManager.reconcileWithExchange().catch(() => {});
  });

  // 10. Register REST API Endpoints
  registerRoutes(app, {
    tradeManager,
    decisionAuditService,
    pillarAttributionService,
    pnlService,
    propFirmRiskGuard,
    getPropFirmWalletBalance: () => lastWalletBalanceUsd,
    get broker() {
      return activeBroker;
    },
    set broker(b) {
      activeBroker = b;
    },
    onBrokerModeChange: (newAdapter) => {
      activeBroker = newAdapter;
      wirePaperAdapterCallbacks(newAdapter);
      tradesRepo.invalidateActiveCache();
      autoPilotManager.setBroker(newAdapter);
      newAdapter
        .getAccount()
        .then((acc) => {
          if (acc && Number.isFinite(acc.walletBalance) && acc.walletBalance > 0) {
            lastWalletBalanceUsd = acc.walletBalance;
          }
        })
        .catch(() => null);
    },
    db,
    binanceClient: client ?? undefined,
    bybitClient: bybitClient ?? undefined,
    exchangeFeed: EXCHANGE_FEED,
    streamsManager,
    cvdEngine,
    confluenceEngine,
    getConfluenceSnapshot: (sym) => symbolQuantRegistry.getLatestSnapshot(sym),
    getCvdSnapshot: (sym) => symbolQuantRegistry.get(sym)?.cvdEngine.getSnapshot() ?? null,
    getConfluenceEngine: (sym) => symbolQuantRegistry.get(sym)?.confluenceEngine,
    gateBlocksRepo,
    watchlistSymbols,
    autoPilotManager,
    marketRecorder,
    shadowArenaService,
    slugsService,
    parityRadarService,
    regimeChampionManager,
    activeSymbol,
    getActiveSymbol: () => activeSymbol,
    getMarkPrice: (sym) => markPriceMap.get(sym) || 0,
    getFunding: (sym) => fundingRateMap.get(sym) || { rate: null, nextTime: null },
    setActiveSymbol: (sym) => switchActiveSymbol(sym),
    getIndicators: (sym) => {
      const candles = candleHistoryMap.get(sym) || [];
      return calculateIndicators(candles, resolveSymbolTickSize(sym));
    },
    getKlines: async (sym, interval, limit, startTime, endTime) => {
      try {
        const klines = await streamsManager.getHistoricalKlines(sym, interval, limit, startTime, endTime);
        if (Array.isArray(klines) && klines.length > 0) {
          return klines;
        }
      } catch (err) {
        console.warn('streamsManager getHistoricalKlines failed:', err);
      }
      return candleHistoryMap.get(sym) || [];
    },
  });

  // 11. Static SPA Hosting with sirv
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const webDistCandidates = [
    path.resolve(process.cwd(), 'apps/web/dist'),
    path.resolve(process.cwd(), '../web/dist'),
    path.resolve(__dirname, '../../web/dist'),
    path.resolve(__dirname, '../../../apps/web/dist'),
  ];
  const webDistPath = webDistCandidates.find((c) => fs.existsSync(c)) || webDistCandidates[0];

  if (fs.existsSync(webDistPath)) {
    const serveStatic = sirv(webDistPath, {
      single: true,
      setHeaders: (res, pathname) => {
        if (pathname.endsWith('.html') || pathname === '/') {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        }
      },
    });
    app.use((req: Request, res: Response, next: NextHandler) => {
      if (req.url && (req.url.startsWith('/api') || req.url.startsWith('/ws'))) {
        return next();
      }
      serveStatic(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse, next);
    });
  }

  // 12. Bind Exclusively to 127.0.0.1:3400 (Localhost Security Bound)
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(PORT, HOST, () => {
      console.log(`[TradeOS v2] Server running strictly on http://${HOST}:${PORT}`);
      resolve();
    });
  });

  // Start Binance WebSocket streams for all watchlist symbols
  await streamsManager.start(watchlistSymbols);

  // Seed live wallet balance cache once on startup for PropFirmRiskGuard HUD
  activeBroker
    .getAccount()
    .then((acc) => {
      if (acc && Number.isFinite(acc.walletBalance) && acc.walletBalance > 0) {
        lastWalletBalanceUsd = acc.walletBalance;
        if (isLiveBrokerMode(activeBroker.mode)) {
          wsHub?.broadcastPropFirmStatus(propFirmRiskGuard.getStatus(lastWalletBalanceUsd));
        }
      }
    })
    .catch(() => null);

  // Pre-load 200 historical klines for immediate indicator warmup across 1m, 15m, and 1h
  const fetchBootKlines = async (sym: string, interval: string, limit: number = 200): Promise<KlineCandle[]> => {
    try {
      const klines = await streamsManager.getHistoricalKlines(sym, interval, limit);
      if (Array.isArray(klines) && klines.length > 0) {
        return klines;
      }
    } catch {}
    return [];
  };

  // Staggered boot preloader across all watchlist symbols (250ms per symbol)
  for (let i = 0; i < watchlistSymbols.length; i++) {
    const sym = watchlistSymbols[i]!;
    if (i > 0) {
      await new Promise((r) => setTimeout(r, 250));
    }
    const ctx = symbolQuantRegistry.getOrCreate(sym);

    try {
      const mpData = await streamsManager.getMarkPrice(sym);
      const p = mpData?.markPrice ?? 0;
      if (p > 0) markPriceMap.set(sym, p);
    } catch {}

    try {
      const candles1m = await fetchBootKlines(sym, '1m', 200);
      if (candles1m.length > 0) {
        candleHistoryMap.set(sym, candles1m);
        mtfManager.setInitialCandles(sym, '1m', candles1m);
        ctx.alphaRegistry.warmup(candles1m);
        console.log(`[BOOT] Preloaded ${candles1m.length} 1m candles for ${sym}. Indicators fully warmed up!`);
      }

      const candles15m = await fetchBootKlines(sym, '15m', 1000);
      if (candles15m.length > 0) {
        mtfManager.setInitialCandles(sym, '15m', candles15m);
        smcEngine.onCandleClosed(sym, '15m', candles15m);
        ctx.noiseBandEngine.loadKlines(candles15m);
        vwap15mMap.set(sym, ctx.noiseBandEngine.calculateVWAP(candles15m));
        ctx.alphaRegistry.warmup(candles15m);
        console.log(`[BOOT] Preloaded ${candles15m.length} 15m candles for ${sym}. Native SMC & NoiseBandEngine initialized!`);
      }

      const candles1h = await fetchBootKlines(sym, '1h', 200);
      if (candles1h.length > 0) {
        mtfManager.setInitialCandles(sym, '1h', candles1h);
        ctx.alphaRegistry.warmup(candles1h);
        if (sym === 'BTCUSDT') {
          regimeDetector.warmup(candles1h);
          wsHub?.broadcastRegimeStatus(regimeChampionManager.getStatus());
        }
        console.log(`[BOOT] Preloaded ${candles1h.length} 1h candles for ${sym}. Macro Regime & ADX initialized!`);
      }
    } catch (err: any) {
      console.warn(`[BOOT] Failed to preload historical klines for ${sym}: ${err.message}`);
    }

    try {
      const depthData = await streamsManager.getInitialDepth(sym, 20);
      if (depthData.bids.length > 0 || depthData.asks.length > 0) {
        latestDepthMap.set(sym.toUpperCase(), {
          bids: depthData.bids,
          asks: depthData.asks,
          updatedAt: Date.now(),
        });
        ctx.confluenceEngine.orderFlowEngine.updateDepth(depthData.bids, depthData.asks);
        console.log(`[BOOT] Preloaded initial L2 depth for ${sym}.`);
      }
    } catch (err: any) {
      console.warn(`[BOOT] Failed to preload L2 depth for ${sym}: ${err.message}`);
    }
  }

  // Record startup State Checkpoint now that MTF candles, SMC, NoiseBand, and L2 depth are hydrated
  marketRecorder.recordStartupCheckpoint(Date.now());

  // Start hourly economic event calendar ingestion cron and fetch initial events
  await economicEventGuard.fetchCalendar().catch((err: any) => {
    console.warn('[BOOT] Initial economic calendar fetch failed, using DB cache:', err?.message || err);
  });
  economicEventGuard.startCron();
  console.log(`[BOOT] EconomicEventGuard loaded. ${economicEventGuard.getUpcomingEvents(168).length} events tracked.`);

  // Schedule hourly 7-day sub-threshold impulse pruning
  const impulsePruneTimer = setInterval(() => {
    try {
      decisionAuditService.pruneExpiredImpulses(7);
    } catch {}
  }, 3_600_000);
  if (typeof impulsePruneTimer.unref === 'function') {
    impulsePruneTimer.unref();
  }

  // Graceful shutdown helper
  const close = async () => {
    clearInterval(impulsePruneTimer);
    try {
      decisionAuditService.dispose();
    } catch {}
    try {
      await strategyDecayEngine.dispose();
    } catch {}
    try {
      for (const ctx of symbolQuantRegistry.getAll()) {
        await ctx.alphaRegistry.teardown();
      }
    } catch {}
    try {
      economicEventGuard.stopCron();
    } catch {}
    try {
      pillarAttributionService.destroy();
    } catch {}
    try {
      sentimentHarvester.stop();
    } catch {}
    try {
      clearInterval(regimePromoTimer);
    } catch {}
    try {
      shadowArenaService.flushPendingState();
    } catch {}
    try {
      // Checkpoint SQLite WAL synchronously before async network teardowns so SIGKILL cannot drop recent trades
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {}
    try {
      await marketRecorder.stop();
    } catch {}
    try {
      await streamsManager.stop();
    } catch {}
    try {
      await createdWsHub.close();
    } catch {}
    try {
      db.close();
    } catch {}
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return {
    server,
    wsHub: createdWsHub,
    tradeManager,
    db,
    streamsManager,
    confluenceEngine,
    autoPilotManager,
    sentimentHarvester,
    mtfManager,
    smcEngine,
    decisionAuditService,
    pillarAttributionService,
    economicEventGuard,
    noiseBandEngine,
    alphaRegistry,
    adaptiveSizingEngine,
    chasingExecutionEngine,
    twapExecutionSlicer,
    strategyDecayEngine,
    factorTelemetryRepo,
    executionChaseLogsRepo,
    propFirmRiskGuard,
    marketRecorder,
    shadowArenaService,
    slugsService,
    parityRadarService,
    regimeChampionManager,
    close,
  };
}

// Auto-start if invoked directly via node/tsx
const isMainModule =
  process.argv[1] &&
  (process.argv[1].endsWith('index.ts') || process.argv[1].endsWith('index.js'));

if (isMainModule) {
  bootstrapServer()
    .then(({ close }) => {
      const shutdown = async () => {
        console.log('\n[TradeOS v2] Gracefully shutting down server...');
        await close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[TradeOS v2] Fatal bootstrap error:', err);
      process.exit(1);
    });
}
