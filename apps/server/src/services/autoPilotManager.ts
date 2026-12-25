import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AutoPilotConfig,
  ConfluenceSnapshot,
  TradeRecord,
  WsServerMessage,
  TradeSide,
  TrailingStopState,
  BlockReason,
  SizingBreakdown,
  ChasingOrderState,
  AutoPilotState,
  FactorTelemetryEvent,
  FactorStateDetail,
  QuantConvictionArchetype,
  ChasingTelemetrySnapshot,
  SizingTelemetrySnapshot,
  MacroRegime,
} from '@tradeos/shared';
import {
  computeBreakevenPrice,
  DEFAULT_BE_BUFFER_PCT,
} from '@tradeos/shared';
import { computeSlTpLevels } from '../quant/slTpGeometry.js';
import { TradesRepo, SettingsRepo, ExecutionChaseLogsRepo, GateBlocksRepo } from '../db/sqlite.js';
import { TradeManager } from './tradeManager.js';
import {
  ExchangeDegradedError,
  PostOnlyRejectedError,
  type BrokerAdapter,
  type OrderExecutionResult,
  type PositionInfo,
} from '../exchange/broker.js';
import { DEFAULT_SYMBOL_RULES, snapPriceToTick } from '../exchange/binanceClient.js';
import {
  SlugExecutionEngine,
  createInitialSlugRuntimeState,
} from './slugExecutionEngine.js';
import type { ConfluenceEngine } from '../quant/confluenceEngine.js';
import type { AdaptiveSizingEngine } from '../quant/adaptiveSizingEngine.js';
import type { PropFirmRiskGuard } from '../quant/propFirmRiskGuard.js';
import type { ChasingExecutionEngine, CheckFillResult } from './chasingExecutionEngine.js';
import type { TwapExecutionSlicer } from './twapExecutionSlicer.js';
import type { AlertNotifier } from './alertNotifier.js';

export type { AutoPilotState };

export interface SymbolQuantContextLike {
  symbol: string;
  confluenceEngine: ConfluenceEngine;
}

export interface AutoPilotOrderDispatchEvent {
  symbol: string;
  side: TradeSide;
  action: 'EXECUTED' | 'FAILED';
  price: number;
  marginUsd: number;
  leverage: number;
  atr: number;
  tradeId?: string;
  errorMessage?: string;
  compositeScore?: number;
  pillarsJson?: string;
  macroRegime?: MacroRegime;
  macroVetoActive?: boolean;
  vetoReasonsJson?: string;
  factorTelemetryJson?: string | null;
  executionChaseJson?: string | null;
  sizingBreakdownJson?: string | null;
  noiseBandState?: number | boolean;
}

export interface AutoPilotManagerOptions {
  db: DatabaseSync;
  tradeManager: TradeManager;
  broker: BrokerAdapter;
  confluenceEngine: ConfluenceEngine;
  getMarkPrice: (symbol: string) => number;
  getAtr?: (symbol: string) => number;
  broadcastWs?: (msg: WsServerMessage) => void;
  config?: Partial<AutoPilotConfig>;
  adaptiveSizingEngine?: AdaptiveSizingEngine;
  propFirmRiskGuard?: PropFirmRiskGuard;
  chasingExecutionEngine?: ChasingExecutionEngine;
  twapExecutionSlicer?: TwapExecutionSlicer;
  executionChaseLogsRepo?: ExecutionChaseLogsRepo;
  alertNotifier?: AlertNotifier;
  onOrderDispatched?: (event: AutoPilotOrderDispatchEvent) => void;
  onTelemetryEvent?: (event: FactorTelemetryEvent) => void;
  onStateTransition?: (newState: AutoPilotState | string) => void;
  getSymbolQuantContext?: (symbol: string) => SymbolQuantContextLike | undefined;
  forEachQuantContext?: (cb: (ctx: SymbolQuantContextLike) => void) => void;
  watchlistSymbols?: string[];
  shouldDeferEntry?: (symbol: string, score: number) => boolean;
}

/**
 * AutoPilotManager — Autonomous Algorithmic State Machine
 *
 * Enforces:
 * - Synchronous PLACING_ORDER mutex to prevent 4Hz tick race conditions.
 * - Multi-pillar consensus confirmation (>= 4 of 7 confirming pillars, compositeScore >= 65).
 * - Marketable IOC limit execution with 0.10% slippage ceiling.
 * - Strict 10% maximum margin allocation and 10x leverage.
 * - Dynamic Breakeven migration at Math.max(1.5 * ATR, 0.25% profit).
 * - Opposite-confluence emergency early exit (persisting for >= 2 consecutive ticks).
 * - 180s mandatory re-entry symbol lockout.
 * - 60-minute consecutive loss circuit-breaker persisted in SQLite settings.
 */
export class AutoPilotManager {
  private db: DatabaseSync;
  private tradeManager: TradeManager;
  private broker: BrokerAdapter;
  private confluenceEngine: ConfluenceEngine;
  private getMarkPriceFn: (symbol: string) => number;
  private getAtrFn?: (symbol: string) => number;
  private broadcastWsFn?: (msg: WsServerMessage) => void;
  private onOrderDispatched?: (event: AutoPilotOrderDispatchEvent) => void;
  private onTelemetryEvent?: (event: FactorTelemetryEvent) => void;
  private onStateTransition?: (newState: AutoPilotState | string) => void;
  private getSymbolQuantContextFn?: (symbol: string) => SymbolQuantContextLike | undefined;
  private forEachQuantContextFn?: (cb: (ctx: SymbolQuantContextLike) => void) => void;
  private watchlistSymbols?: string[];
  private shouldDeferEntryFn?: (symbol: string, score: number) => boolean;

  private tradesRepo: TradesRepo;
  private settingsRepo: SettingsRepo;
  public readonly executionChaseLogsRepo: ExecutionChaseLogsRepo;
  public readonly adaptiveSizingEngine?: AdaptiveSizingEngine;
  public readonly propFirmRiskGuard?: PropFirmRiskGuard;
  public readonly chasingExecutionEngine?: ChasingExecutionEngine;
  public readonly twapExecutionSlicer?: TwapExecutionSlicer;
  private alertNotifier?: AlertNotifier;
  private latestSizingBreakdown: SizingBreakdown | null = null;
  private latestChasingState: ChasingOrderState | null = null;
  private activeEntryContext: {
    symbol: string;
    side: TradeSide;
    markPrice: number;
    notionalUsd: number;
    snapshot: ConfluenceSnapshot | null;
    sizing: SizingTelemetrySnapshot;
  } | null = null;
  private lastEmittedChaseKey: string | null = null;

  private state: AutoPilotState = 'IDLE';
  private blockReason: BlockReason | null = null;
  private statusMessage: string | null = null;
  private filledToday: number = 0;
  private cachedBalance: number = 0;

  private config: AutoPilotConfig = {
    enabled: false,
    consensusThreshold: 70,
    marginAllocationPct: 10, // Bounded 5..15% in Slugs mode
    riskPct: 0.35, // Bounded 0.25..0.50%
    leverage: 10, // Strict 10x
    oppositeExitEnabled: true,
    circuitBreakerConsecutiveLosses: 2,
    circuitBreakerCooldownMs: 60 * 60 * 1000, // 60 minutes
    maxDailyTrades: 8, // Default 8 until synced by active CANLI Slug (10..30)
    dailyDrawdownLimitPct: 2.0, // Default 2.0%
  };
  private deferredConfigUpdate: Partial<AutoPilotConfig> | null = null;
  private liveTradeProjectionCb?: (trade: TradeRecord) => void;

  private maxConcurrentPositions = 2;
  private openTradeId: string | null = null;
  private openTradeIds: Map<string, string> = new Map();
  private activeSymbol: string = 'SOLUSDT';
  private lastExitTime: number = 0;
  private lastExitTimeBySymbol: Map<string, number> = new Map();
  private lastSlAtBySymbol: Map<string, number> = new Map();
  private readonly slugKernel = new SlugExecutionEngine();
  private consecutiveLosses: number = 0;
  private cooldownUntil: number = 0;
  private oppositeConsensusTickCount: number = 0;
  private oppositeConsensusBySymbol: Map<string, number> = new Map();
  private oppositeFirstSeenAtBySymbol: Map<string, number> = new Map();
  private readonly oppositePersistenceMs = 60_000;
  private peakPriceByTrade: Map<string, number> = new Map();
  private worstPriceByTrade: Map<string, number> = new Map();
  private gateBlocksRepo: GateBlocksRepo;
  private lastGateBlockLogAt: Map<string, number> = new Map();
  private recordedClosedTradeIds: Set<string> = new Set();
  private handledClosedTradeIds: Set<string> = new Set();
  private isManagingPosition: boolean = false;
  private isManagingSymbol: Set<string> = new Set();
  private isPlacingEntry: boolean = false;
  private cycleStartedAtMs: number = 0;

  constructor(options: AutoPilotManagerOptions) {
    this.db = options.db;
    this.tradeManager = options.tradeManager;
    this.broker = options.broker;
    this.confluenceEngine = options.confluenceEngine;
    this.getMarkPriceFn = options.getMarkPrice;
    this.getAtrFn = options.getAtr;
    this.broadcastWsFn = options.broadcastWs;
    this.onOrderDispatched = options.onOrderDispatched;
    this.onTelemetryEvent = options.onTelemetryEvent;
    this.onStateTransition = options.onStateTransition;
    this.getSymbolQuantContextFn = options.getSymbolQuantContext;
    this.forEachQuantContextFn = options.forEachQuantContext;
    this.watchlistSymbols = options.watchlistSymbols ? [...options.watchlistSymbols] : undefined;
    this.shouldDeferEntryFn = options.shouldDeferEntry;
    this.adaptiveSizingEngine = options.adaptiveSizingEngine;
    this.propFirmRiskGuard = options.propFirmRiskGuard;
    this.chasingExecutionEngine = options.chasingExecutionEngine;
    this.twapExecutionSlicer = options.twapExecutionSlicer;
    this.alertNotifier = options.alertNotifier;
    this.executionChaseLogsRepo =
      options.executionChaseLogsRepo || new ExecutionChaseLogsRepo(this.db);

    this.tradesRepo = new TradesRepo(this.db);
    this.settingsRepo = new SettingsRepo(this.db);
    this.gateBlocksRepo = new GateBlocksRepo(this.db);

    if (this.chasingExecutionEngine) {
      this.chasingExecutionEngine.setOnStateUpdate((chaseState) => {
        this.latestChasingState = chaseState;
        this.broadcastStatus();

        if (chaseState.status !== 'FILLED') {
          const isRedundantPostAmend =
            chaseState.status === 'CHASING' &&
            chaseState.amendCount > 0 &&
            this.lastEmittedChaseKey === `${chaseState.orderId ?? ''}:${chaseState.amendCount}`;
          if (isRedundantPostAmend) {
            return;
          }
          if (chaseState.status === 'AMENDING') {
            this.lastEmittedChaseKey = `${chaseState.orderId ?? ''}:${chaseState.amendCount}`;
          }

          const ctx = this.activeEntryContext;
          const notionalUsd = ctx?.notionalUsd ?? 0;
          const chasingTelemetry = this.buildChasingTelemetry(chaseState, notionalUsd);
          const snap =
            ctx?.snapshot ??
            this.getConfluenceForSymbol(chaseState.symbol).getSnapshot(chaseState.symbol);
          const ev = this.buildTelemetryEvent(
            'ORDER_AMENDED',
            chaseState.symbol,
            chaseState.anchorPrice || ctx?.markPrice || this.getMarkPriceFn(chaseState.symbol),
            chaseState.side,
            snap,
            {
              chasingTelemetry,
              sizingTelemetry: ctx?.sizing,
            }
          );
          this.emitTelemetry(ev);
        }
      });
    }

    // Restore persisted Auto-Pilot config (including enabled state & margin cap) from SQLite
    const persistedConfig = this.settingsRepo.get<AutoPilotConfig>('autopilot_config');
    if (persistedConfig) {
      this.config = { ...this.config, ...persistedConfig };
      if (this.config.maxConcurrentPositions !== undefined) {
        this.maxConcurrentPositions = Math.max(
          1,
          Math.min(3, Math.floor(this.config.maxConcurrentPositions))
        );
      }
      this.confluenceEngine.setConsensusThreshold(this.config.consensusThreshold);
      this.forEachQuantContextFn?.((ctx) =>
        ctx.confluenceEngine.setConsensusThreshold(this.config.consensusThreshold)
      );
    }

    if (options.config) {
      this.updateConfig(options.config);
    }

    // Pre-warm cached balance from broker
    this.broker.getAccount().then((acc) => {
      if (acc && acc.walletBalance > 0) this.cachedBalance = acc.walletBalance;
    }).catch(() => {});

    // Restore persisted 60-minute cooldown from SQLite settings if active
    const persistedCooldown = this.settingsRepo.get<{ until: number }>('autopilot_cooldown_until');
    if (persistedCooldown && persistedCooldown.until > Date.now()) {
      this.cooldownUntil = persistedCooldown.until;
      this.state = 'COOLDOWN_ACTIVE';
    }
  }

  public getState(): AutoPilotState {
    this.evaluateCooldownExpiry();
    return this.state;
  }

  public getConfig(): AutoPilotConfig {
    return { ...this.config };
  }

  /**
   * Returns true only when AutoPilot has no in-flight entry/close/management
   * and zero active positions in DB (flat COOLDOWN_ACTIVE / BLOCKED_SESSION_TRADE_CAP still allow switching).
   */
  public isFlatAndIdleForSwitch(): boolean {
    if (this.isPlacingEntry || this.isManagingPosition) {
      return false;
    }
    if (
      this.state === 'PLACING_ORDER' ||
      this.state === 'LIMIT_CHASING' ||
      this.state === 'CLOSING'
    ) {
      return false;
    }
    return this.tradesRepo.getAllActivePositions(this.broker.mode).length === 0;
  }

  /**
   * Async flat verification combining AutoPilot state, SQLite active trades, and live exchange positions.
   */
  public async isExchangeAndAutoPilotFlat(): Promise<boolean> {
    if (!this.isFlatAndIdleForSwitch()) {
      return false;
    }
    try {
      if (this.broker.getAllPositions) {
        const positions = await this.broker.getAllPositions();
        if (positions.some((p) => Math.abs(p.positionAmt) > 1e-8)) {
          return false;
        }
      } else {
        const syms = this.watchlistSymbols?.length ? this.watchlistSymbols : [this.activeSymbol];
        for (const sym of syms) {
          const pos = await this.broker.getPosition(sym);
          if (pos && Math.abs(pos.positionAmt) > 1e-8) {
            return false;
          }
        }
      }
    } catch {
      return false;
    }
    return true;
  }

  public setLiveTradeProjectionCallback(cb: (trade: TradeRecord) => void): void {
    this.liveTradeProjectionCb = cb;
  }

  public getSizingBasisUsd(): number {
    const profileSize = this.propFirmRiskGuard?.getProfileConfig()?.accountSizeUsd ?? 5000;
    const base = this.cachedBalance > 0 ? this.cachedBalance : profileSize;
    return profileSize < 25_000 ? Math.min(base, profileSize) : base;
  }

  public updateConfigIfFlatOrDefer(partial: Partial<AutoPilotConfig>): { deferred: boolean } {
    if (!this.isFlatAndIdleForSwitch() || this.state === 'POSITION_OPEN') {
      this.deferredConfigUpdate = { ...(this.deferredConfigUpdate ?? {}), ...partial };
      return { deferred: true };
    }
    this.updateConfig(partial);
    return { deferred: false };
  }

  public getOpenTradeId(): string | null {
    return this.openTradeId;
  }

  public getStatusPayload() {
    const cooldownRemainingSec =
      this.cooldownUntil > Date.now()
        ? Math.ceil((this.cooldownUntil - Date.now()) / 1000)
        : 0;
    return {
      state: this.getState(),
      config: this.getConfig(),
      openTradeId: this.openTradeId,
      filledToday: this.filledToday,
      maxDailyTrades: this.config.maxDailyTrades,
      cooldownRemainingSec,
      blockReason: this.blockReason,
      message: this.statusMessage ?? undefined,
      ...(this.watchlistSymbols ? { watchlistSymbols: this.watchlistSymbols } : {}),
    };
  }

  private getConfluenceForSymbol(symbol: string): ConfluenceEngine {
    return this.getSymbolQuantContextFn?.(symbol)?.confluenceEngine ?? this.confluenceEngine;
  }

  private getGlobalFilledTradeCountToday(brokerMode: string, startOfDayMs: number): number {
    const stmt = this.db.prepare(`
      SELECT COUNT(*) as count FROM trades
      WHERE broker_mode = ? AND opened_at >= ?
        AND (exit_reason IS NULL OR exit_reason NOT IN ('ORPHAN_MANUAL_CLOSE', 'CLEANUP_TINY_PARTIAL', 'USER_CLEAN_SLATE'))
    `);
    const row = stmt.get(brokerMode, startOfDayMs) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  public updateConfig(partial: Partial<AutoPilotConfig>): void {
    const slugsEnabled = process.env.SLUGS_ENGINE_ENABLED !== 'false';
    if (partial.enabled !== undefined) this.config.enabled = partial.enabled;
    if (partial.consensusThreshold !== undefined) {
      this.config.consensusThreshold =
        partial.consensusThreshold >= 20
          ? Math.max(50, Math.min(95, partial.consensusThreshold))
          : Math.max(1, Math.min(7, partial.consensusThreshold));
      if (!slugsEnabled) {
        this.confluenceEngine.setConsensusThreshold(this.config.consensusThreshold);
        this.forEachQuantContextFn?.((ctx) =>
          ctx.confluenceEngine.setConsensusThreshold(this.config.consensusThreshold)
        );
      }
    }
    if (partial.marginAllocationPct !== undefined) {
      this.config.marginAllocationPct = slugsEnabled
        ? Math.min(15.0, Math.max(5.0, partial.marginAllocationPct))
        : Math.min(20.0, Math.max(1.0, partial.marginAllocationPct));
    }
    if (partial.riskPct !== undefined) {
      this.config.riskPct = Math.min(0.5, Math.max(0.25, partial.riskPct));
    }
    if (partial.leverage !== undefined) {
      this.config.leverage = Math.max(1, Math.min(10, partial.leverage));
    }
    if (partial.oppositeExitEnabled !== undefined) {
      this.config.oppositeExitEnabled = partial.oppositeExitEnabled;
    }
    if (partial.circuitBreakerConsecutiveLosses !== undefined) {
      this.config.circuitBreakerConsecutiveLosses = partial.circuitBreakerConsecutiveLosses;
    }
    if (partial.circuitBreakerCooldownMs !== undefined) {
      this.config.circuitBreakerCooldownMs = partial.circuitBreakerCooldownMs;
    }
    if (partial.maxDailyTrades !== undefined) {
      this.config.maxDailyTrades = Math.max(1, Math.min(50, partial.maxDailyTrades));
    }
    if (partial.dailyDrawdownLimitPct !== undefined) {
      this.config.dailyDrawdownLimitPct = Math.max(0.5, Math.min(10.0, partial.dailyDrawdownLimitPct));
    }
    if ('slAtrMult' in partial) {
      this.config.slAtrMult =
        partial.slAtrMult !== undefined ? Math.max(0.5, Math.min(5.0, partial.slAtrMult)) : undefined;
    }
    if ('tp1AtrMult' in partial) {
      this.config.tp1AtrMult =
        partial.tp1AtrMult !== undefined ? Math.max(0.5, Math.min(10.0, partial.tp1AtrMult)) : undefined;
    }
    if ('tp2AtrMult' in partial) {
      this.config.tp2AtrMult =
        partial.tp2AtrMult !== undefined ? Math.max(1.0, Math.min(15.0, partial.tp2AtrMult)) : undefined;
    }
    if ('beTriggerAtrMult' in partial) {
      this.config.beTriggerAtrMult =
        partial.beTriggerAtrMult !== undefined ? Math.max(0.3, Math.min(5.0, partial.beTriggerAtrMult)) : undefined;
    }
    if ('beMinPct' in partial) {
      this.config.beMinPct =
        partial.beMinPct !== undefined ? Math.max(0.0005, Math.min(0.05, partial.beMinPct)) : undefined;
    }
    if ('timeDecayMs' in partial) {
      this.config.timeDecayMs =
        partial.timeDecayMs !== undefined ? Math.max(60_000, partial.timeDecayMs) : undefined;
    }
    if (partial.counterImpulseGuardPct !== undefined) {
      this.config.counterImpulseGuardPct = Math.max(0.001, Math.min(0.1, partial.counterImpulseGuardPct));
    }
    if ('counterMomentumSellMinScore' in partial) {
      this.config.counterMomentumSellMinScore =
        partial.counterMomentumSellMinScore !== undefined
          ? Math.max(50, Math.min(95, partial.counterMomentumSellMinScore))
          : undefined;
    }
    if (partial.maxConcurrentPositions !== undefined) {
      const clamped = Math.max(1, Math.min(3, Math.floor(partial.maxConcurrentPositions)));
      this.config.maxConcurrentPositions = clamped;
      this.maxConcurrentPositions = clamped;
    }
    if ('requireProtectedForSlot2' in partial) {
      this.config.requireProtectedForSlot2 = partial.requireProtectedForSlot2;
    }
    if ('slot2MinScore' in partial) {
      this.config.slot2MinScore =
        partial.slot2MinScore !== undefined ? Math.max(50, Math.min(95, partial.slot2MinScore)) : undefined;
    }
    if ('symbolMinScores' in partial) {
      this.config.symbolMinScores = partial.symbolMinScores ? { ...partial.symbolMinScores } : undefined;
    }
    if ('allowedSymbols' in partial) {
      this.config.allowedSymbols = partial.allowedSymbols ? [...partial.allowedSymbols] : undefined;
    }
    if ('minDirectionalVotes' in partial) {
      this.config.minDirectionalVotes =
        partial.minDirectionalVotes !== undefined
          ? Math.max(1, Math.min(7, Math.floor(partial.minDirectionalVotes)))
          : undefined;
    }
    if ('tp1CloseRatio' in partial) {
      this.config.tp1CloseRatio =
        partial.tp1CloseRatio !== undefined ? Math.max(0.1, Math.min(0.9, partial.tp1CloseRatio)) : undefined;
    }
    if ('pillarWeights' in partial) {
      this.config.pillarWeights = partial.pillarWeights ? { ...partial.pillarWeights } : undefined;
    }
    if ('staleRecoveryEnabled' in partial) {
      this.config.staleRecoveryEnabled = partial.staleRecoveryEnabled;
    }
    if ('staleRecoveryBePct' in partial) {
      this.config.staleRecoveryBePct =
        partial.staleRecoveryBePct !== undefined
          ? Math.max(0.0001, Math.min(0.02, partial.staleRecoveryBePct))
          : undefined;
    }

    try {
      this.settingsRepo.set('autopilot_config', this.config);
    } catch {}

    this.broadcastStatus();
  }

  public setEnabled(enabled: boolean): void {
    const prevState = this.state;
    this.config.enabled = enabled;
    if (!enabled && this.state === 'COOLDOWN_ACTIVE') {
      // Keep cooldown state intact
    } else if (!enabled && this.state !== 'POSITION_OPEN') {
      this.state = 'IDLE';
    }

    try {
      this.settingsRepo.set('autopilot_config', this.config);
    } catch {}

    this.broadcastStatus();
    if (prevState !== this.state) {
      this.emitStateTransition(this.state);
    }
  }

  public setActiveSymbol(symbol: string): void {
    this.activeSymbol = symbol.toUpperCase().trim();
  }

  public setAlertNotifier(notifier: AlertNotifier): void {
    this.alertNotifier = notifier;
  }

  public setBroker(broker: BrokerAdapter): void {
    this.broker = broker;
    this.chasingExecutionEngine?.setBroker?.(broker);
    this.cachedBalance = 0;
    this.broker
      .getAccount()
      .then((acc) => {
        if (acc && acc.walletBalance > 0) {
          this.cachedBalance = acc.walletBalance;
        }
      })
      .catch(() => {});
  }

  public isCooldownActive(): boolean {
    this.evaluateCooldownExpiry();
    return this.cooldownUntil > Date.now();
  }

  public getCooldownUntil(): number {
    this.evaluateCooldownExpiry();
    return this.cooldownUntil;
  }

  public resetCooldown(): void {
    this.cooldownUntil = 0;
    this.consecutiveLosses = 0;
    this.settingsRepo.delete('autopilot_cooldown_until');
    const prevState = this.state;
    if (this.state === 'COOLDOWN_ACTIVE') {
      this.state = 'IDLE';
      this.blockReason = null;
      this.statusMessage = null;
    }
    this.broadcastStatus();
    if (prevState !== this.state) {
      this.emitStateTransition(this.state);
    }
  }

  public clearPropFirmBlock(): void {
    const prevState = this.state;
    this.blockReason = null;
    this.statusMessage = null;
    this.cooldownUntil = 0;
    try {
      this.settingsRepo.set('autopilot_cooldown_until', { until: 0 });
    } catch {}
    this.consecutiveLosses = 0;
    this.lastExitTime = 0;
    this.cycleStartedAtMs = Date.now();
    if (this.state === 'COOLDOWN_ACTIVE' || this.state === 'BLOCKED_SESSION_TRADE_CAP') {
      this.state = 'IDLE';
    }
    this.broadcastStatus();
    if (prevState !== this.state) {
      this.emitStateTransition(this.state);
    }
  }

  public resetAllRuntimeLocks(nowMs: number = Date.now()): void {
    this.lastExitTime = 0;
    this.lastExitTimeBySymbol.clear();
    this.lastSlAtBySymbol.clear();
    this.oppositeConsensusBySymbol.clear();
    this.oppositeFirstSeenAtBySymbol.clear();
    this.oppositeConsensusTickCount = 0;
    this.peakPriceByTrade.clear();
    this.worstPriceByTrade.clear();
    this.openTradeIds.clear();
    this.recordedClosedTradeIds.clear();
    this.handledClosedTradeIds.clear();
    this.consecutiveLosses = 0;
    this.cooldownUntil = 0;
    this.cycleStartedAtMs = nowMs;
    try {
      this.settingsRepo.delete('autopilot_cooldown_until');
    } catch {}
    const hasActiveDbPosition = this.tradesRepo.getActivePositions(this.broker.mode).length > 0;
    if (
      this.state === 'COOLDOWN_ACTIVE' ||
      this.state === 'BLOCKED_SESSION_TRADE_CAP' ||
      (this.state === 'POSITION_OPEN' && !hasActiveDbPosition)
    ) {
      this.state = 'IDLE';
      this.blockReason = null;
      this.statusMessage = null;
      this.broadcastStatus();
      this.emitStateTransition('IDLE');
    }
  }

  public getCooldownRemainingSec(): number {
    const diff = this.cooldownUntil - Date.now();
    return diff > 0 ? Math.ceil(diff / 1000) : 0;
  }

  public getTrailingStopState(symbol: string): TrailingStopState | null {
    const sym = symbol.toUpperCase().trim();
    const active = this.tradesRepo.getActivePosition(this.broker.mode, sym);
    if (!active) return null;
    const atr = this.getAtrFn ? this.getAtrFn(sym) : active.entry_price * 0.005;
    const peakPrice = active.peak_price ?? active.entry_price;
    const peakMfe = active.peak_mfe ?? 0;
    const activeFlag = active.trailing_stop_active === 1;
    const activationMfeThreshold = Math.max(2.5 * atr, active.entry_price * 0.011);
    const floor =
      active.side === 'BUY'
        ? peakPrice - 0.35 * peakMfe
        : peakPrice + 0.35 * peakMfe;

    return {
      enabled: true,
      active: activeFlag,
      peakPrice,
      peakMfe,
      activationMfeThreshold,
      givebackFloorPrice: Number(floor.toFixed(2)),
    };
  }

  private evaluateCooldownExpiry(): void {
    if (this.cooldownUntil > 0 && Date.now() >= this.cooldownUntil) {
      this.cooldownUntil = 0;
      this.consecutiveLosses = 0;
      this.settingsRepo.set('autopilot_cooldown_until', { until: 0 });
      if (this.state === 'COOLDOWN_ACTIVE') {
        this.state = 'IDLE';
        this.broadcastStatus();
        this.emitStateTransition('IDLE');
      }
    }
  }

  private emitStateTransition(newState: AutoPilotState): void {
    try {
      this.onStateTransition?.(newState);
    } catch {
      // Tolerated listener failure
    }
  }

  private emitTelemetry(event: FactorTelemetryEvent): void {
    try {
      this.onTelemetryEvent?.(event);
    } catch {
      // Tolerated listener failure
    }
  }

  private mapConvictionArchetype(score: number): QuantConvictionArchetype {
    if (score >= 95) return 'A_PLUS_INSTITUTIONAL';
    if (score >= 85) return 'HIGH_CONVICTION_CORE';
    if (score >= 75) return 'STANDARD_INSTITUTIONAL';
    if (score >= 70) return 'EXPLORATORY_PROBE';
    return 'SUB_THRESHOLD';
  }

  private mapChasingStatus(status: ChasingOrderState['status']): ChasingTelemetrySnapshot['status'] {
    switch (status) {
      case 'FILLED':
        return 'FILLED';
      case 'CANCELLED':
        return 'CANCELED';
      case 'TIMEOUT':
      case 'FAILED':
        return 'ABORTED';
      case 'CHASING':
      case 'AMENDING':
        return 'AMENDING';
      default:
        return 'PENDING';
    }
  }

  private buildChasingTelemetry(
    chaseState: ChasingOrderState,
    notionalUsd: number,
    overrides: Partial<ChasingTelemetrySnapshot> = {}
  ): ChasingTelemetrySnapshot {
    const tickSize = this.chasingExecutionEngine?.getTickSize?.() ?? 0.01;
    const spreadPennyJumps =
      tickSize > 0
        ? Math.max(0, Math.round(Math.abs(chaseState.currentLimitPrice - chaseState.anchorPrice) / tickSize))
        : 0;
    const defaultFee = Number((notionalUsd * 0.0002).toFixed(4));
    const defaultSaved = Number((notionalUsd * 0.0003).toFixed(4));

    return {
      orderId: chaseState.orderId ?? undefined,
      status: this.mapChasingStatus(chaseState.status),
      anchorMarkPrice: chaseState.anchorPrice,
      currentLimitPrice: chaseState.currentLimitPrice,
      spreadPennyJumps,
      amendmentCount: chaseState.amendCount,
      durationMs: Math.max(0, Date.now() - chaseState.startTime),
      realizedFeeUsd: defaultFee,
      feeSavedVsTakerUsd: chaseState.feeSavedUsd > 0 ? chaseState.feeSavedUsd : defaultSaved,
      ...overrides,
    };
  }

  private buildSizingTelemetry(
    sizing: SizingBreakdown | null,
    marginUsd: number,
    marginAllocationPct: number,
    horizon?: { atr15m: number; entryPrice: number; stopLoss: number; tp1: number }
  ): SizingTelemetrySnapshot {
    const horizonFields: Partial<SizingTelemetrySnapshot> =
      horizon && horizon.entryPrice > 0
        ? (() => {
            const slPct = Number(
              ((Math.abs(horizon.entryPrice - horizon.stopLoss) / horizon.entryPrice) * 100).toFixed(2)
            );
            const tp1Pct = Number(
              ((Math.abs(horizon.tp1 - horizon.entryPrice) / horizon.entryPrice) * 100).toFixed(2)
            );
            return {
              horizonMode: 'DUAL_15M_1M' as const,
              atr15m: Number(horizon.atr15m.toFixed(4)),
              slPct,
              tp1Pct,
              expectedFeeToTp1Pct:
                tp1Pct > 0 ? Number(((0.07 / tp1Pct) * 100).toFixed(2)) : undefined,
            };
          })()
        : {};
    if (sizing) {
      return {
        allocatedMarginUsd: sizing.marginUsd,
        allocatedMarginPct: Number((sizing.finalMarginPct * 100).toFixed(2)),
        baseConvictionMargin: sizing.rawMarginPct,
        quarterKellyMultiplier: sizing.kellyDampener,
        volatilityParityMultiplier: sizing.volatilityParity,
        circuitBreakerMultiplier: sizing.circuitMultiplier,
        solvencyAirbagOk: sizing.solvencyAirbagOk,
        ...horizonFields,
      };
    }
    return {
      allocatedMarginUsd: marginUsd,
      allocatedMarginPct: Number(marginAllocationPct.toFixed(2)),
      baseConvictionMargin: Number((marginAllocationPct / 100).toFixed(4)),
      quarterKellyMultiplier: 1,
      volatilityParityMultiplier: 1,
      circuitBreakerMultiplier: 1,
      solvencyAirbagOk: true,
      ...horizonFields,
    };
  }

  private buildTelemetryEvent(
    triggerType: FactorTelemetryEvent['triggerType'],
    symbol: string,
    markPrice: number,
    side: TradeSide | 'NEUTRAL',
    snapshot: ConfluenceSnapshot | null | undefined,
    extra: {
      chasingTelemetry?: ChasingTelemetrySnapshot;
      sizingTelemetry?: SizingTelemetrySnapshot;
    } = {}
  ): FactorTelemetryEvent {
    const base = snapshot?.telemetryEvent;
    const compositeScore = base?.compositeScore ?? snapshot?.compositeScore ?? 75;
    const activeFactors: FactorStateDetail[] = base?.activeFactors
      ? base.activeFactors.map((f) => ({ ...f }))
      : (snapshot?.factorDetails ?? [])
          .filter((d) => !d.isCollinear)
          .map((d) => ({
            factorId: d.factorId,
            name: d.name,
            bias: d.bias,
            rawAlpha: d.rawAlpha,
            orthogonalAlpha: d.orthogonalAlpha,
            effectiveWeight: d.posteriorWeight,
            isCollinear: false,
            confidence: d.confidence,
            summaryText: `${d.bias} α=${d.orthogonalAlpha.toFixed(2)}`,
          }));
    const collinearFactors: string[] = base?.collinearFactors
      ? [...base.collinearFactors]
      : (snapshot?.factorDetails ?? []).filter((d) => d.isCollinear).map((d) => d.name);

    return {
      timestamp: Date.now(),
      symbol: symbol.toUpperCase(),
      triggerType,
      markPrice,
      compositeScore,
      convictionArchetype: base?.convictionArchetype ?? this.mapConvictionArchetype(compositeScore),
      consensusSide: side,
      noiseBandActive: Boolean(base?.noiseBandActive ?? snapshot?.noiseBandActive ?? snapshot?.noiseBand?.active),
      macroVetoActive: Boolean(base?.macroVetoActive ?? snapshot?.macroVetoActive),
      ...(base?.macroVetoReason ? { macroVetoReason: base.macroVetoReason } : {}),
      activeFactors,
      collinearFactors,
      ...(extra.chasingTelemetry ? { chasingTelemetry: extra.chasingTelemetry } : {}),
      ...(extra.sizingTelemetry ? { sizingTelemetry: extra.sizingTelemetry } : {}),
    };
  }

  private broadcastStatus(): void {
    if (!this.broadcastWsFn) return;
    try {
      this.broadcastWsFn({
        type: 'AUTOPILOT_STATUS' as any,
        data: {
          state: this.state,
          config: this.getConfig(),
          openTradeId: this.openTradeId,
          cooldownRemainingSec: this.getCooldownRemainingSec(),
          blockReason: this.blockReason,
          message: this.statusMessage ?? undefined,
          filledToday: this.filledToday,
          maxDailyTrades: this.config.maxDailyTrades ?? 8,
          chasingOrder: this.latestChasingState ?? undefined,
          sizingBreakdown: this.latestSizingBreakdown ?? undefined,
        },
      } as any);
    } catch {
      // Tolerated
    }
  }

  /**
   * Synchronizes openTradeIds and openTradeId from SQLite active positions.
   */
  private syncOpenTradesFromDb(): TradeRecord[] {
    const activeTrades: TradeRecord[] =
      typeof (this.tradesRepo as any).getActivePositions === 'function'
        ? (this.tradesRepo as any).getActivePositions(this.broker.mode)
        : (() => {
            const single = this.tradesRepo.getActivePosition(this.broker.mode);
            return single ? [single] : [];
          })();

    this.openTradeIds.clear();
    for (const t of activeTrades) {
      if (t && t.symbol) {
        this.openTradeIds.set(t.symbol.toUpperCase(), t.id);
      }
    }
    this.openTradeId = activeTrades.length > 0 ? activeTrades[0].id : null;
    return activeTrades;
  }

  /**
   * Main evaluation loop called on every price tick (<= 4Hz).
   * Supports up to 3 tiered concurrent positions across distinct symbols.
   */
  private tryRecordGateBlock(
    sym: string,
    markPrice: number,
    gateReason: string,
    blockingSymbols: string | null = null
  ): void {
    try {
      const snap = this.getConfluenceForSymbol(sym).getSnapshot(sym);
      if (!snap) return;
      const side =
        snap.recommendedAction === 'BUY' || snap.recommendedAction === 'STRONG_BUY'
          ? 'BUY'
          : snap.recommendedAction === 'SELL' || snap.recommendedAction === 'STRONG_SELL'
            ? 'SELL'
            : snap.consensusBias === 'BEARISH'
              ? 'SELL'
              : snap.consensusBias === 'BULLISH'
                ? 'BUY'
                : null;
      if (!side) return;
      const nowMs = Date.now();
      const key = `${sym}:${gateReason}`;
      if (nowMs - (this.lastGateBlockLogAt.get(key) ?? 0) < 60_000) return;
      this.lastGateBlockLogAt.set(key, nowMs);
      this.gateBlocksRepo.insert({
        source: 'LIVE',
        symbol: sym,
        side,
        score: snap.compositeScore ?? 0,
        gate_reason: gateReason,
        blocking_symbols: blockingSymbols,
        price: markPrice,
        timestamp: nowMs,
      });
    } catch {
      // Non-fatal telemetry write
    }
  }

  public async onTick(symbol: string, markPrice: number): Promise<void> {
    const sym = symbol.toUpperCase().trim();
    this.evaluateCooldownExpiry();

    if (!this.config.enabled) return;
    if (this.isCooldownActive()) {
      this.tryRecordGateBlock(sym, markPrice, 'COOLDOWN_ACTIVE');
      return;
    }
    if (this.state === 'CLOSING') return;

    const prevTradeIdForSym = this.openTradeIds.get(sym);
    const activeTrades = this.syncOpenTradesFromDb();

    // Detect external close (e.g. manual/exchange close) for the ticking symbol
    if (prevTradeIdForSym && !activeTrades.some((t) => t.id === prevTradeIdForSym)) {
      const closedTrade = this.tradesRepo.getById(prevTradeIdForSym);
      this.handlePositionClosed(closedTrade);
      return;
    }

    // Anti-gambling risk_state cooldown applies strictly to manual entries, never AutoPilot.

    // Position Management Branch: manage the open trade for THIS symbol without blocking other symbols
    const existingForSym = activeTrades.find((t) => t.symbol.toUpperCase() === sym);
    if (existingForSym) {
      if (this.state !== 'LIMIT_CHASING' && !this.isPlacingEntry) {
        this.state = 'POSITION_OPEN';
      }
      if (this.isManagingSymbol.has(sym)) return;
      this.isManagingSymbol.add(sym);
      this.isManagingPosition = true;
      try {
        await this.manageOpenPosition(sym, markPrice, existingForSym.id);
      } finally {
        this.isManagingSymbol.delete(sym);
        this.isManagingPosition = this.isManagingSymbol.size > 0;
      }
      return;
    }

    // Synchronous entry mutex: only 1 entry placement/chasing in flight at a time
    if (this.isPlacingEntry || this.state === 'PLACING_ORDER' || this.state === 'LIMIT_CHASING') {
      return;
    }

    // Max concurrent positions cap (3 distinct symbols)
    if (activeTrades.length >= this.maxConcurrentPositions) {
      const blockers = activeTrades.map((t) => t.symbol).join(',');
      this.tryRecordGateBlock(sym, markPrice, `LOCKED_BY_${blockers}`, blockers);
      return;
    }

    // Synchronous state latch: allow evaluation when IDLE, BLOCKED_SESSION_TRADE_CAP, or POSITION_OPEN (for Slot 2/3)
    if (
      this.state !== 'IDLE' &&
      this.state !== 'BLOCKED_SESSION_TRADE_CAP' &&
      this.state !== 'POSITION_OPEN'
    ) {
      return;
    }

    // [DEF-08 / ARCH-17] Per-symbol & global re-entry lockout:
    // - 300s per-symbol lockout after STOP_LOSS / WATCHDOG_STOP_LOSS (prevents 2.3s whipsaw flips)
    // - 180s normal re-entry lockout (global when 0 open, per-symbol when other positions are open)
    const nowMs = Date.now();
    const slLockoutMs = (this.config as { slLockoutMs?: number }).slLockoutMs ?? 300_000;
    try {
      const recentClosed = this.tradesRepo.listClosed(this.broker.mode, 1, 0, sym)[0];
      if (
        slLockoutMs > 0 &&
        recentClosed &&
        recentClosed.closed_at &&
        (recentClosed.exit_reason === 'STOP_LOSS' ||
          recentClosed.exit_reason === 'WATCHDOG_STOP_LOSS') &&
        nowMs - recentClosed.closed_at < slLockoutMs
      ) {
        this.tryRecordGateBlock(sym, markPrice, 'SL_LOCKOUT');
        return;
      }
    } catch {
      // Tolerate if repo query unavailable in minimal mocks
    }
    const reentryMs = (this.config as { reentryCooldownMs?: number }).reentryCooldownMs ?? 180_000;
    if (reentryMs > 0) {
      if (activeTrades.length === 0) {
        if (nowMs - this.lastExitTime < reentryMs) {
          this.tryRecordGateBlock(sym, markPrice, 'REENTRY_LOCKOUT');
          return;
        }
      } else {
        const symLastExit = this.lastExitTimeBySymbol.get(sym) ?? 0;
        if (nowMs - symLastExit < reentryMs) {
          this.tryRecordGateBlock(sym, markPrice, 'REENTRY_LOCKOUT');
          return;
        }
      }
    }

    // 0. Upcomers Prop Firm Challenge Risk Guard Pre-Entry Gate
    if (this.propFirmRiskGuard) {
      const guardCheck = this.propFirmRiskGuard.canOpenTrade();
      if (!guardCheck.allowed) {
        const nextBlockReason: BlockReason =
          guardCheck.reason === 'UPCOMERS_DAILY_HALT' ||
          guardCheck.reason === 'UPCOMERS_TRAILING_HALT' ||
          guardCheck.reason === 'CYCLE_TERMINAL'
            ? guardCheck.reason
            : 'BLOCKED_DAILY_MAX_LOSS';
        const nextMsg =
          guardCheck.details ??
          `Upcomers Risk Guard blocked entry (${guardCheck.reason ?? 'HALTED'})`;
        if (this.blockReason !== nextBlockReason || this.statusMessage !== nextMsg) {
          this.blockReason = nextBlockReason;
          this.statusMessage = nextMsg;
          console.warn(`[AutoPilot PropFirm Guard] Entry vetoed: ${nextBlockReason} — ${nextMsg}`);
          this.broadcastStatus();
        }
        return;
      } else if (
        this.blockReason === 'UPCOMERS_DAILY_HALT' ||
        this.blockReason === 'UPCOMERS_TRAILING_HALT' ||
        this.blockReason === 'CYCLE_TERMINAL'
      ) {
        this.clearPropFirmBlock();
      }
    }

    const nowUtc = new Date();
    const startOfUtcDay = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate());
    const tradeCountStartMs = this.propFirmRiskGuard
      ? Math.max(startOfUtcDay, this.cycleStartedAtMs)
      : startOfUtcDay;

    // 1. Session Trade Cap: Max N filled round-trip trades per calendar day (UTC) across all symbols [CUJ 4 / DEF-12]
    const maxTrades = this.config.maxDailyTrades ?? 8;
    this.filledToday = this.getGlobalFilledTradeCountToday(this.broker.mode, tradeCountStartMs);
    if (this.filledToday >= maxTrades) {
      if (this.state !== 'BLOCKED_SESSION_TRADE_CAP') {
        this.state = 'BLOCKED_SESSION_TRADE_CAP';
        this.blockReason = 'BLOCKED_SESSION_TRADE_CAP';
        this.statusMessage = `Session Cap Reached (${this.filledToday}/${maxTrades} trades) - Halted`;
        this.broadcastStatus();
      }
      return;
    } else if (this.state === 'BLOCKED_SESSION_TRADE_CAP') {
      this.state = 'IDLE';
      this.blockReason = null;
      this.statusMessage = null;
      this.broadcastStatus();
    }

    // 2. Proactive Daily Mark-to-Market Drawdown Ceiling (Synchronous Pre-Check) [CUJ 5 / DEF-13]
    // Skipped when PropFirmRiskGuard is active (Upcomers -$1,250 / -$2,500 buffers govern drawdown).
    if (!this.propFirmRiskGuard) {
      const dailyStats = this.tradesRepo.getDailyRealizedPnl(this.broker.mode, startOfUtcDay);
      const balance = this.cachedBalance > 0 ? this.cachedBalance : 1000;
      const drawdownLimitPct = (this.config.dailyDrawdownLimitPct ?? 2.0) / 100;
      const maxDrawdownUsd = balance * drawdownLimitPct;

      if (balance > 0 && maxDrawdownUsd > 0 && dailyStats.netPnl <= -maxDrawdownUsd) {
        const tomorrowUtc = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() + 1);
        if (this.cooldownUntil < tomorrowUtc) {
          this.cooldownUntil = tomorrowUtc;
          this.settingsRepo.set('autopilot_cooldown_until', { until: this.cooldownUntil });
        }
        this.state = 'COOLDOWN_ACTIVE';
        this.blockReason = 'BLOCKED_DAILY_MAX_LOSS';
        this.statusMessage = `Daily Drawdown Limit (-${(drawdownLimitPct * 100).toFixed(1)}%) Reached ($${Math.abs(dailyStats.netPnl).toFixed(2)} loss >= $${maxDrawdownUsd.toFixed(2)} limit) - Cooldown Active`;
        this.broadcastStatus();
        return;
      }
    }

    // Evaluate Confluence Consensus
    const snapshot = this.getConfluenceForSymbol(sym).getSnapshot(sym);
    if (!snapshot) {
      return;
    }

    const useSlugsKernel = process.env.SLUGS_ENGINE_ENABLED !== 'false';
    let side: TradeSide | null = null;
    let score = snapshot.compositeScore ?? 0;
    let slotMarginMultiplier = 1.0;

    if (useSlugsKernel) {
      // Bucket-validated 15m candle open (returns 0 if latest 15m candle belongs to previous bucket)
      const candles15m = this.getConfluenceForSymbol(sym).mtfManager?.getCandles(sym, '15m');
      const latest15m =
        candles15m && candles15m.length > 0 ? candles15m[candles15m.length - 1] : undefined;
      const current15mBucketSec = Math.floor(nowMs / 900_000) * 900;
      const openPrice15m =
        latest15m && latest15m.time === current15mBucketSec ? latest15m.open : 0;

      // Hydrate lastSlAtBySymbol from post-cycleStartedAtMs closed SL rows if absent in memory
      if (!this.lastSlAtBySymbol.has(sym)) {
        try {
          const recentClosed = this.tradesRepo.listClosed(this.broker.mode, 1, 0, sym)[0];
          if (
            recentClosed?.closed_at &&
            recentClosed.closed_at >= this.cycleStartedAtMs &&
            (recentClosed.exit_reason === 'STOP_LOSS' ||
              recentClosed.exit_reason === 'WATCHDOG_STOP_LOSS')
          ) {
            this.lastSlAtBySymbol.set(sym, recentClosed.closed_at);
          }
        } catch {}
      }

      const transientState = createInitialSlugRuntimeState({
        variantId: 'live_canli',
        regimeId: 'YOL_3_CHOP',
        consensusThreshold: this.config.consensusThreshold ?? 70,
        marginAllocationPct: this.config.marginAllocationPct ?? 10,
        riskPct: this.config.riskPct ?? 0.35,
        maxDailyTrades: this.config.maxDailyTrades ?? 20,
        tp1CloseRatio: this.config.tp1CloseRatio ?? 0.5,
        slAtrMult: this.config.slAtrMult ?? 2.0,
        tp1AtrMult: this.config.tp1AtrMult ?? 3.0,
        tp2AtrMult: this.config.tp2AtrMult ?? 5.5,
        nowMs,
      });
      transientState.config = {
        ...transientState.config,
        enabled: this.config.enabled,
        pillarWeights: this.config.pillarWeights ? { ...this.config.pillarWeights } : undefined,
        allowedSymbols: this.config.allowedSymbols ? [...this.config.allowedSymbols] : undefined,
        counterImpulseGuardPct: this.config.counterImpulseGuardPct,
        symbolMinScores: this.config.symbolMinScores ? { ...this.config.symbolMinScores } : undefined,
        minDirectionalVotes: this.config.minDirectionalVotes,
        counterMomentumSellMinScore: this.config.counterMomentumSellMinScore,
        macroCounterTrendMinScore: this.config.macroCounterTrendMinScore,
        maxConcurrentPositions: this.config.maxConcurrentPositions ?? this.maxConcurrentPositions,
        requireProtectedForSlot2: this.config.requireProtectedForSlot2 ?? true,
        slot2MinScore: this.config.slot2MinScore,
        reentryCooldownMs: this.config.reentryCooldownMs ?? 180_000,
        slLockoutMs: this.config.slLockoutMs ?? 300_000,
      };
      transientState.dailyTradeCount = this.filledToday;
      transientState.cooldownUntil = this.cooldownUntil;
      transientState.lastCloseAt = this.lastExitTime;
      transientState.lastCloseAtBySymbol = this.lastExitTimeBySymbol;
      transientState.lastSlAtBySymbol = this.lastSlAtBySymbol;
      for (const tr of activeTrades) {
        transientState.openTrades.set(tr.id, {
          id: tr.id,
          variant_id: 'live_canli',
          symbol: tr.symbol,
          side: tr.side,
          status: tr.status === 'PARTIALLY_CLOSED' ? 'PARTIALLY_CLOSED' : 'OPEN',
          entry_price: tr.entry_price,
          exit_price: tr.exit_price ?? null,
          initial_stop_loss: tr.initial_stop_loss ?? tr.stop_loss ?? 0,
          stop_loss: tr.stop_loss ?? 0,
          tp1: tr.tp1 ?? 0,
          tp2: tr.tp2 ?? 0,
          qty: tr.quantity,
          remaining_qty: tr.remaining_qty,
          atr: 0,
          tp1_hit: tr.status === 'PARTIALLY_CLOSED' ? 1 : 0,
          is_breakeven: tr.is_breakeven ?? 0,
          trailing_stop_active: tr.trailing_stop_active ?? 0,
          peak_price: tr.peak_price ?? tr.entry_price,
          peak_mfe: tr.peak_mfe ?? 0,
          worst_price: tr.worst_price ?? tr.entry_price,
          partial_realized_pnl_usd: 0,
          realized_pnl_usd: tr.realized_pnl ?? 0,
          fees_usd: tr.fees_usd ?? 0,
          exit_reason: tr.exit_reason ?? null,
          score: tr.score ?? 0,
          opened_at: tr.opened_at ?? nowMs,
          closed_at: tr.closed_at ?? null,
          configEpoch: 1,
        });
      }

      const gate = this.slugKernel.evaluateEntryGate(transientState, snapshot, nowMs, {
        markPrice,
        openPrice15m,
        propFirmAllowed: true,
      });
      if (!gate.allowed || !gate.side) {
        if (gate.blockReason && gate.blockReason !== 'NO_ACTIONABLE_SIGNAL' && gate.blockReason !== 'CONSENSUS_NOT_MET') {
          this.tryRecordGateBlock(sym, markPrice, gate.blockReason);
        }
        return;
      }
      side = gate.side;
      score = gate.weightedScore;
      slotMarginMultiplier = gate.slotMarginMultiplier;

      if (this.shouldDeferEntryFn?.(sym, score)) {
        this.tryRecordGateBlock(sym, markPrice, 'DEFERRED_TO_PEER');
        return;
      }
    } else {
      if (!snapshot.consensusMet) {
        return;
      }
      if (snapshot.blockReason) {
        this.tryRecordGateBlock(sym, markPrice, snapshot.blockReason);
        return;
      }

      if (snapshot.recommendedAction === 'BUY' || snapshot.recommendedAction === 'STRONG_BUY') {
        side = 'BUY';
      } else if (snapshot.recommendedAction === 'SELL' || snapshot.recommendedAction === 'STRONG_SELL') {
        side = 'SELL';
      }

      if (!side) return;

      if (this.config.pillarWeights && snapshot.pillars.length > 0) {
        let wSum = 0;
        let totalW = 0;
        for (const p of snapshot.pillars) {
          const w = this.config.pillarWeights[p.id] ?? 0;
          if (w > 0) {
            wSum += p.score * w;
            totalW += w;
          }
        }
        if (totalW > 0) {
          score = Number((wSum / totalW).toFixed(1));
        }
      }

      if (this.config.counterImpulseGuardPct !== undefined) {
        const candles15m = this.getConfluenceForSymbol(sym).mtfManager?.getCandles(sym, '15m');
        const latest15m =
          candles15m && candles15m.length > 0 ? candles15m[candles15m.length - 1] : undefined;
        const openPrice15m = latest15m?.open ?? 0;
        if (openPrice15m > 0) {
          const impulsePct = (markPrice - openPrice15m) / openPrice15m;
          const isCounterImpulse =
            (side === 'SELL' && impulsePct >= this.config.counterImpulseGuardPct) ||
            (side === 'BUY' && impulsePct <= -this.config.counterImpulseGuardPct);
          if (isCounterImpulse) {
            this.tryRecordGateBlock(sym, markPrice, 'COUNTER_IMPULSE_GUARD');
            return;
          }
        }
      }

      const symMinScore = this.config.symbolMinScores?.[sym.toUpperCase()];
      if (symMinScore !== undefined && score < symMinScore) {
        this.tryRecordGateBlock(sym, markPrice, `SYMBOL_MIN_SCORE_${sym.toUpperCase()}`);
        return;
      }

      if (this.config.allowedSymbols && this.config.allowedSymbols.length > 0) {
        if (!this.config.allowedSymbols.includes(sym.toUpperCase())) {
          this.tryRecordGateBlock(sym, markPrice, 'SYMBOL_NOT_ALLOWED');
          return;
        }
      }

      if (this.config.minDirectionalVotes && this.config.minDirectionalVotes > 1) {
        const targetBias = side === 'BUY' ? 'BULLISH' : 'BEARISH';
        const matchingVotes = (snapshot.pillars ?? []).filter(
          (p) => p.bias === targetBias && p.score >= 60
        ).length;
        if (matchingVotes < this.config.minDirectionalVotes) {
          this.tryRecordGateBlock(sym, markPrice, 'MIN_DIRECTIONAL_VOTES');
          return;
        }
      }

      if (this.config.counterMomentumSellMinScore !== undefined && side === 'SELL') {
        const pillars = snapshot.pillars ?? [];
        const momPillar = pillars.find((p) => p.id === 'MOMENTUM_RVOL');
        const cvdPillar = pillars.find((p) => p.id === 'CVD_ABSORPTION');
        if (momPillar?.bias === 'BULLISH' && cvdPillar?.bias !== 'BEARISH') {
          if (score < this.config.counterMomentumSellMinScore) {
            this.tryRecordGateBlock(sym, markPrice, 'ANTI_IMPULSE_SELL_BLOCKED');
            return;
          }
        }
      }

      if (this.shouldDeferEntryFn?.(sym, score)) {
        this.tryRecordGateBlock(sym, markPrice, 'DEFERRED_TO_PEER');
        return;
      }

      // [ARCH-09] Tiered 3-Slot Concurrency Gate across distinct symbols
      const activeCount = activeTrades.length;
      const baseThreshold = this.config.consensusThreshold ?? 70;
      if (activeCount === 1) {
        const slot2MinScore = this.config.slot2MinScore ?? Math.max(baseThreshold + 2, 72);
        if (score < slot2MinScore) {
          this.tryRecordGateBlock(sym, markPrice, 'SLOT2_SCORE');
          return;
        }
        const requireProtected = this.config.requireProtectedForSlot2 ?? true;
        if (requireProtected) {
          const hasProtected = activeTrades.some((t) => t.is_breakeven === 1 || t.trailing_stop_active === 1);
          if (!hasProtected) {
            this.tryRecordGateBlock(sym, markPrice, 'WAIT_SLOT1_PROTECTED');
            return;
          }
        }
        slotMarginMultiplier = 0.75;
      } else if (activeCount === 2) {
        const slot3MinScore = Math.max(baseThreshold + 20, 80);
        if (score < slot3MinScore) {
          return;
        }
        const hasProtected = activeTrades.some((t) => t.is_breakeven === 1 || t.trailing_stop_active === 1);
        if (!hasProtected) {
          return;
        }
        slotMarginMultiplier = 0.35;
      }
    }

    // SYNCHRONOUS MUTEX LATCH: Immediately lock entry placement to prevent 4Hz tick race conditions
    this.isPlacingEntry = true;
    this.state = 'PLACING_ORDER';
    this.broadcastStatus();

    try {
      await this.executeAutoEntry(sym, side, markPrice, slotMarginMultiplier, score);
    } catch (err) {
      const remaining = this.syncOpenTradesFromDb();
      this.state = remaining.length > 0 ? 'POSITION_OPEN' : 'IDLE';
      this.broadcastStatus();
    } finally {
      this.isPlacingEntry = false;
      const remaining = this.syncOpenTradesFromDb();
      if (remaining.length > 0 && this.state === 'IDLE') {
        this.state = 'POSITION_OPEN';
        this.broadcastStatus();
      }
    }
  }

  /**
   * Executes algorithmic bracket entry with IOC marketable limit pricing or Maker Limit Chasing.
   */
  private async executeAutoEntry(
    symbol: string,
    side: TradeSide,
    markPrice: number,
    slotMarginMultiplier: number = 1.0,
    weightedScoreOverride?: number
  ): Promise<void> {
    const leverage = this.config.leverage || 10;
    const atr = this.getAtrFn ? this.getAtrFn(symbol) : markPrice * 0.005;
    const limitPrice = Number(
      (side === 'BUY' ? markPrice * 1.0010 : markPrice * 0.9990).toFixed(2)
    );
    let marginUsd = 0;
    let marginAllocationPct = this.config.marginAllocationPct;

    try {
      // [DEF-02] Atomic global 1-position guard: check BOTH DB open positions and exchangePositions
      const sameSymbolActive = this.tradesRepo.getActivePosition(this.broker.mode, symbol);
      const currentActive = this.syncOpenTradesFromDb();

      let openExchangePositions: PositionInfo[] = [];
      try {
        if (typeof this.broker.getAllPositions === 'function') {
          const allExPos = await this.broker.getAllPositions();
          openExchangePositions = allExPos.filter((p) => Math.abs(p.positionAmt) > 1e-8);
        } else if (typeof this.broker.getPosition === 'function') {
          const symExPos = await this.broker.getPosition(symbol);
          if (symExPos && Math.abs(symExPos.positionAmt) > 1e-8) {
            openExchangePositions = [symExPos];
          }
        }
      } catch (posCheckErr: any) {
        this.state = currentActive.length > 0 ? 'POSITION_OPEN' : 'IDLE';
        this.broadcastStatus();
        this.onOrderDispatched?.({
          symbol,
          side,
          action: 'FAILED',
          price: markPrice,
          marginUsd: 0,
          leverage,
          atr,
          errorMessage: `ERR_EXCHANGE_POSITION_CHECK_FAILED: ${posCheckErr?.message || posCheckErr}`,
        });
        return;
      }

      if (
        sameSymbolActive ||
        currentActive.length >= this.maxConcurrentPositions ||
        openExchangePositions.length >= this.maxConcurrentPositions
      ) {
        this.state = 'POSITION_OPEN';
        this.broadcastStatus();
        const existingSym =
          sameSymbolActive?.symbol ??
          currentActive[0]?.symbol ??
          openExchangePositions[0]?.symbol ??
          symbol;
        this.onOrderDispatched?.({
          symbol,
          side,
          action: 'FAILED',
          price: markPrice,
          marginUsd: 0,
          leverage,
          atr,
          errorMessage: sameSymbolActive
            ? `ERR_POSITION_EXISTS: Active position already open on ${sameSymbolActive.symbol}`
            : `ERR_MAX_CONCURRENT_POSITIONS: Global 1-position limit active (existing: ${existingSym})`,
        });
        return;
      }

      const account = await this.broker.getAccount();
      const balance = account.walletBalance;
      this.cachedBalance = balance;

      if (balance <= 0) {
        this.state = 'IDLE';
        this.onOrderDispatched?.({
          symbol,
          side,
          action: 'FAILED',
          price: limitPrice,
          marginUsd: 0,
          leverage,
          atr,
          errorMessage: 'Insufficient balance: walletBalance <= 0',
        });
        return;
      }

      // Daily Mark-to-Market Drawdown Ceiling: Hard halt if session net loss >= dailyDrawdownLimitPct of wallet equity [CUJ 5 / DEF-13]
      // Skipped when PropFirmRiskGuard is active (Upcomers -$1,250 / -$2,500 buffers govern drawdown).
      if (!this.propFirmRiskGuard) {
        const nowUtc = new Date();
        const startOfUtcDay = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate());
        const dailyStats = this.tradesRepo.getDailyRealizedPnl(this.broker.mode, startOfUtcDay);
        const drawdownLimitPct = (this.config.dailyDrawdownLimitPct ?? 2.0) / 100;
        const maxDrawdownUsd = balance * drawdownLimitPct;
        if (dailyStats.netPnl <= -maxDrawdownUsd && maxDrawdownUsd > 0) {
          const tomorrowUtc = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() + 1);
          this.cooldownUntil = tomorrowUtc;
          this.settingsRepo.set('autopilot_cooldown_until', { until: this.cooldownUntil });
          this.state = 'COOLDOWN_ACTIVE';
          this.blockReason = 'BLOCKED_DAILY_MAX_LOSS';
          this.statusMessage = `Daily Drawdown Limit (-${(drawdownLimitPct * 100).toFixed(1)}%) Reached ($${Math.abs(dailyStats.netPnl).toFixed(2)} loss >= $${maxDrawdownUsd.toFixed(2)} limit) - Cooldown Active`;
          this.broadcastStatus();
          this.onOrderDispatched?.({
            symbol,
            side,
            action: 'FAILED',
            price: limitPrice,
            marginUsd: 0,
            leverage,
            atr,
            errorMessage: 'BLOCKED_DAILY_MAX_LOSS: Daily drawdown ceiling of 2% equity reached',
          });
          return;
        }
      }

      const isPropFirmDemoActive = Boolean(this.propFirmRiskGuard);
      const propFirmAccountSizeUsd = this.propFirmRiskGuard?.getConfig().accountSizeUsd;
      // For sub-$25K challenges (e.g. HyroTrader $5K, 1:1 unscaled), cap sizing basis to the challenge
      // account size so a larger demo wallet never over-sizes trades against the $5K daily loss limit.
      const sizingBasisUsd =
        propFirmAccountSizeUsd !== undefined && propFirmAccountSizeUsd < 25_000
          ? Math.min(balance, propFirmAccountSizeUsd)
          : balance;

      const snapshot = this.getConfluenceForSymbol(symbol).getSnapshot(symbol);
      const score = weightedScoreOverride ?? snapshot?.compositeScore ?? 75;
      const useSlugsSizing = process.env.SLUGS_ENGINE_ENABLED !== 'false';

      const refPrice = markPrice;
      const { stopLoss, tp1, tp2 } = this.computeSlTpLevels(
        refPrice,
        side,
        atr,
        leverage,
        symbol,
        snapshot
      );

      let notionalUsd = 0;
      let targetQty = 0;

      if (useSlugsSizing) {
        const symUpper = symbol.toUpperCase();
        const stepSize =
          this.chasingExecutionEngine?.resolveStepSize?.(symUpper) ??
          DEFAULT_SYMBOL_RULES[symUpper]?.stepSize ??
          0.001;
        const sized = this.slugKernel.computeSizing({
          sizingBasisUsd,
          accountSizeUsd: propFirmAccountSizeUsd ?? sizingBasisUsd,
          availableBalanceUsd: account.availableBalance,
          marginAllocationPct: this.config.marginAllocationPct,
          riskPct: this.config.riskPct ?? 0.35,
          leverage,
          refPrice,
          stopLossPrice: stopLoss,
          slotMarginMultiplier,
          stepSize,
        });
        if (sized.blockedReason === 'AIRBAG_RESERVE') {
          this.state = 'IDLE';
          this.blockReason = 'BLOCKED_AIRBAG_VIOLATION';
          this.statusMessage = 'Hard Solvency Airbag: Available balance < 20% of wallet equity';
          this.broadcastStatus();
          return;
        }
        if (sized.qty <= 0 || sized.marginUsd < 5.0) {
          this.state = this.openTradeIds.size > 0 ? 'POSITION_OPEN' : 'IDLE';
          return;
        }
        targetQty = sized.qty;
        marginUsd = sized.marginUsd;
        notionalUsd = sized.notionalUsd;
        marginAllocationPct = sized.marginAllocationPct;
      } else {
        if (this.adaptiveSizingEngine) {
          const sizing = this.adaptiveSizingEngine.calculateSizing({
            confluenceScore: score,
            walletBalance: balance,
            availableBalance: account.availableBalance,
            sizingBasisBalance: sizingBasisUsd < balance ? sizingBasisUsd : undefined,
            leverage,
            atr14: atr,
            consecutiveLosses: this.consecutiveLosses,
          });
          this.latestSizingBreakdown = sizing;

          if (!sizing.solvencyAirbagOk) {
            this.state = 'IDLE';
            this.blockReason = 'BLOCKED_AIRBAG_VIOLATION';
            this.statusMessage = 'Hard Solvency Airbag: Available balance < 20% of wallet equity';
            this.broadcastStatus();
            this.onOrderDispatched?.({
              symbol,
              side,
              action: 'FAILED',
              price: limitPrice,
              marginUsd: 0,
              leverage,
              atr,
              errorMessage: 'BLOCKED_AIRBAG_VIOLATION: Available balance below 20% wallet equity reserve',
            });
            return;
          }

          if (sizing.finalMarginPct <= 0 || sizing.marginUsd < 5.0) {
            this.state = this.openTradeIds.size > 0 ? 'POSITION_OPEN' : 'IDLE';
            return;
          }

          marginUsd = Number((sizing.marginUsd * slotMarginMultiplier).toFixed(2));
          marginAllocationPct = Number((sizing.finalMarginPct * 100 * slotMarginMultiplier).toFixed(2));
          if (marginUsd < 5.0) {
            this.state = this.openTradeIds.size > 0 ? 'POSITION_OPEN' : 'IDLE';
            return;
          }
        } else {
          const maxMarginPct = Math.min(20.0, this.config.marginAllocationPct);
          const targetMarginUsd = Number(((sizingBasisUsd * maxMarginPct * slotMarginMultiplier) / 100).toFixed(2));
          const realWalletSpendable = isPropFirmDemoActive
            ? Math.max(0, Number((account.availableBalance - balance * 0.20).toFixed(2)))
            : account.availableBalance;
          marginUsd = Math.min(targetMarginUsd, realWalletSpendable);
          marginAllocationPct = Number((maxMarginPct * slotMarginMultiplier).toFixed(2));

          if (marginUsd < 5.0) {
            this.state = this.openTradeIds.size > 0 ? 'POSITION_OPEN' : 'IDLE';
            return;
          }
        }

        const slDistPct = refPrice > 0 ? Math.abs(refPrice - stopLoss) / refPrice : 0.008;
        const riskPct = this.config.riskPct ?? 0.35;
        const targetRiskUsd = Math.max(10, sizingBasisUsd * (riskPct / 100));
        const riskCappedNotional = slDistPct > 0 ? targetRiskUsd / slDistPct : marginUsd * leverage;
        notionalUsd = Math.min(marginUsd * leverage, riskCappedNotional);
        if (notionalUsd < marginUsd * leverage) {
          marginUsd = Number((notionalUsd / leverage).toFixed(2));
          if (sizingBasisUsd > 0) {
            marginAllocationPct = Number(((marginUsd / sizingBasisUsd) * 100).toFixed(2));
          }
        }
        targetQty = Number((notionalUsd / markPrice).toFixed(4));
      }

      // Upcomers $250/trade max risk quantity clamp (fail-closed if <= 0)
      if (this.propFirmRiskGuard) {
        const clamped = this.propFirmRiskGuard.clampEntryQuantity({
          desiredQty: targetQty,
          entryPrice: refPrice,
          stopLossPrice: stopLoss,
        });
        if (clamped.qty <= 0) {
          this.state = 'IDLE';
          this.activeEntryContext = null;
          this.broadcastStatus();
          this.emitStateTransition('IDLE');
          this.onOrderDispatched?.({
            symbol,
            side,
            action: 'FAILED',
            price: refPrice,
            marginUsd: 0,
            leverage,
            atr,
            errorMessage:
              'UPCOMERS_RISK_CLAMP_ZERO_QTY: Invalid or zero stop-loss distance failed $250 max risk clamp',
            compositeScore: snapshot?.compositeScore,
            pillarsJson: snapshot?.pillars ? JSON.stringify(snapshot.pillars) : undefined,
            macroRegime: snapshot?.macroRegime,
            macroVetoActive: snapshot?.macroVetoActive,
          });
          return;
        }
        if (clamped.clampedByRisk) {
          targetQty = clamped.qty;
          notionalUsd = Number((targetQty * refPrice).toFixed(2));
          marginUsd = Number((notionalUsd / leverage).toFixed(2));
          if (sizingBasisUsd > 0) {
            marginAllocationPct = Number(((marginUsd / sizingBasisUsd) * 100).toFixed(2));
          }
        }
      }

      const sizingTelemetry = this.buildSizingTelemetry(
        this.adaptiveSizingEngine ? this.latestSizingBreakdown : null,
        marginUsd,
        marginAllocationPct
      );
      this.activeEntryContext = {
        symbol,
        side,
        markPrice,
        notionalUsd,
        snapshot: snapshot ?? null,
        sizing: sizingTelemetry,
      };
      this.lastEmittedChaseKey = null;

      const signalConfirmedEvent = this.buildTelemetryEvent(
        'SIGNAL_CONFIRMED',
        symbol,
        markPrice,
        side,
        snapshot,
        { sizingTelemetry }
      );
      this.emitTelemetry(signalConfirmedEvent);

      const serializedFactorTelemetry = JSON.stringify(signalConfirmedEvent.activeFactors);
      const serializedSizingBreakdown = JSON.stringify(sizingTelemetry);
      const noiseBandState = signalConfirmedEvent.noiseBandActive ? 1 : 0;

      if (this.chasingExecutionEngine) {
        this.state = 'LIMIT_CHASING';
        this.broadcastStatus();

        const tradeId = crypto.randomBytes(8).toString('hex');
        const startTime = Date.now();
        let executedQty = 0;
        let effectivePrice = markPrice;
        let amendCount = 0;
        let finalStatus = 'FILLED';
        let lastPlacedOrderId: string | null = null;
        let entryOrderId: string | null = null;

        const getDepth = async () => {
          const orderFlow = this.getConfluenceForSymbol(symbol).orderFlowEngine;
          const bids = orderFlow.getBids();
          const asks = orderFlow.getAsks();
          if (bids.length > 0 && asks.length > 0) {
            return { bestBid: bids[0].price, bestAsk: asks[0].price };
          }
          return { bestBid: markPrice - 0.01, bestAsk: markPrice + 0.01 };
        };

        const checkFill = async (orderId: string): Promise<CheckFillResult> => {
          if (typeof this.broker.getOrder !== 'function') {
            await this.broker.cancelOrder(symbol, orderId, false).catch(() => {});
            return { status: 'TERMINAL', reason: 'GET_ORDER_UNSUPPORTED' };
          }

          let order: OrderExecutionResult | null = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              order = await this.broker.getOrder(symbol, orderId);
              break;
            } catch (err) {
              if (err instanceof PostOnlyRejectedError) {
                throw err;
              }
              if (err instanceof ExchangeDegradedError && attempt === 0) {
                await new Promise((r) => setTimeout(r, 100));
                continue;
              }
              await this.broker.cancelOrder(symbol, orderId, false).catch(() => {});
              return {
                status: 'TERMINAL',
                reason: err instanceof ExchangeDegradedError ? 'EXCHANGE_DEGRADED' : 'GET_ORDER_ERROR',
              };
            }
          }

          if (!order) {
            return { status: 'TERMINAL', reason: 'NOT_FOUND' };
          }

          const orderStatus = String(order.status || '').toUpperCase();
          if (orderStatus === 'FILLED' && order.executedQty > 0) {
            return {
              status: 'FILLED',
              fillPrice: order.avgPrice > 0 ? order.avgPrice : effectivePrice,
              fillQty: order.executedQty,
            };
          }

          if (
            orderStatus === 'CANCELED' ||
            orderStatus === 'CANCELLED' ||
            orderStatus === 'EXPIRED' ||
            orderStatus === 'REJECTED'
          ) {
            if (order.executedQty > 0) {
              return {
                status: 'FILLED',
                fillPrice: order.avgPrice > 0 ? order.avgPrice : effectivePrice,
                fillQty: order.executedQty,
              };
            }
            return { status: 'TERMINAL', reason: orderStatus };
          }

          // [ARCH-12] Align partial-fill acceptance with dust guard: accept >= 30% targetQty or >= $50 margin
          const partialMarginUsd = order.avgPrice > 0 ? (order.executedQty * order.avgPrice) / leverage : 0;
          if (orderStatus === 'PARTIALLY_FILLED' && (order.executedQty >= targetQty * 0.30 || partialMarginUsd >= 50)) {
            await this.broker.cancelOrder(symbol, orderId, false).catch(() => {});
            return {
              status: 'FILLED',
              fillPrice: order.avgPrice > 0 ? order.avgPrice : effectivePrice,
              fillQty: order.executedQty,
            };
          }

          // While PARTIALLY_FILLED (< 30% filled and < $50 margin) or NEW, keep chasing so the full targetQty can fill;
          // if chase() later hits timeout/maxAmendments/deviation, cancelAndCheckPartialFill adopts executedQty.
          return null;
        };

        const placeOrder = async (price: number, qty?: number, sliceClientOrderId?: string) => {
          effectivePrice = price;
          const orderQty = qty ?? targetQty;
          const res = await this.broker.openOrder({
            symbol,
            side,
            orderType: 'LIMIT',
            timeInForce: 'GTX',
            limitPrice: price,
            marginUsd: (orderQty * price) / leverage,
            leverage,
            quantity: orderQty,
            clientOrderId: sliceClientOrderId ?? `tos_${tradeId}_ent`,
          });
          lastPlacedOrderId = res.orderId;
          return res.orderId;
        };

        let filledViaIocFallback = false;

        // [DEF-10 / ARCH-05] L2 depth staleness guard: if orderFlowEngine BBO diverges > 0.15% from markPrice,
        // skip/abort cleanly instead of burning 307ms CANCELED chases.
        const orderFlowForStaleCheck = this.getConfluenceForSymbol(symbol).orderFlowEngine;
        const preBids = orderFlowForStaleCheck.getBids();
        const preAsks = orderFlowForStaleCheck.getAsks();
        let isL2Stale = false;
        if (preBids.length > 0 && preAsks.length > 0 && markPrice > 0) {
          const midBbo = (preBids[0].price + preAsks[0].price) / 2;
          const bboDivergencePct = Math.abs(midBbo - markPrice) / markPrice;
          if (bboDivergencePct > 0.0015) {
            isL2Stale = true;
            finalStatus = 'ABORTED';
            executedQty = 0;
            amendCount = 0;
            console.warn(
              `[AutoPilot] L2 depth stale on ${symbol}: BBO mid=${midBbo} diverges ${(bboDivergencePct * 100).toFixed(3)}% from mark=${markPrice} (>0.15%). Aborting chase.`
            );
          }
        }

        if (!isL2Stale && notionalUsd >= 5000 && this.twapExecutionSlicer) {
          const twapResult = await this.twapExecutionSlicer.execute({
            symbol,
            side,
            totalQty: targetQty,
            anchorPrice: markPrice,
            tradeId,
            getDepth,
            checkFill,
            placeOrder,
          });
          executedQty = twapResult.filledQty;
          finalStatus =
            twapResult.status === 'COMPLETED' ||
            (twapResult.status === 'PARTIAL' && twapResult.filledQty > 0)
              ? 'FILLED'
              : twapResult.status;
          amendCount = twapResult.slices.length;
          const filledSlice = twapResult.slices.find((s) => s.status === 'FILLED' && s.orderId);
          entryOrderId = filledSlice?.orderId ?? lastPlacedOrderId;
        } else if (!isL2Stale) {
          const micro = (
            this.getConfluenceForSymbol(symbol).orderFlowEngine as
              | { getMicrostructureMetrics?: () => { kylesLambda: number; kylesLambdaP90: number } }
              | undefined
          )?.getMicrostructureMetrics?.();
          const chaseResult = await this.chasingExecutionEngine.chase({
            symbol,
            side,
            quantity: targetQty,
            anchorPrice: markPrice,
            getDepth,
            checkFill,
            placeOrder: (price) => placeOrder(price, targetQty),
            kylesLambda: micro?.kylesLambda,
            kylesLambdaP90: micro?.kylesLambdaP90,
          });
          finalStatus = chaseResult.status;
          amendCount = chaseResult.amendCount;
          executedQty = chaseResult.fillQty ?? 0;
          if (chaseResult.fillPrice) effectivePrice = chaseResult.fillPrice;
          entryOrderId = chaseResult.orderId || lastPlacedOrderId;
        }

        // [DEF-01 / ARCH-01] Controlled IOC/Taker fallback if chasing times out and compositeScore >= 75
        if (finalStatus === 'TIMEOUT' && executedQty <= 0 && score >= 75) {
          try {
            const freshDepth = await getDepth().catch(() => ({
              bestBid: markPrice,
              bestAsk: markPrice,
            }));
            const symTickSize = this.chasingExecutionEngine.getTickSize?.(symbol) ?? 0.01;
            const refBbo =
              side === 'BUY'
                ? Math.max(freshDepth.bestAsk, markPrice)
                : Math.min(freshDepth.bestBid, markPrice);
            const iocLimitPrice = snapPriceToTick(
              side === 'BUY' ? refBbo * 1.0010 : refBbo * 0.9990,
              symTickSize
            );
            const slippageFromAnchor =
              markPrice > 0 ? Math.abs(iocLimitPrice - markPrice) / markPrice : 0;

            if (slippageFromAnchor <= 0.0025 && iocLimitPrice > 0) {
              const iocRes = await this.broker.openOrder({
                symbol,
                side,
                orderType: 'LIMIT',
                timeInForce: 'IOC',
                limitPrice: iocLimitPrice,
                marginUsd: (targetQty * iocLimitPrice) / leverage,
                leverage,
                quantity: targetQty,
                clientOrderId: `tos_${tradeId}_ioc`,
              });
              if (iocRes.executedQty > 0) {
                executedQty = iocRes.executedQty;
                effectivePrice = iocRes.avgPrice > 0 ? iocRes.avgPrice : iocLimitPrice;
                entryOrderId = iocRes.orderId || entryOrderId;
                finalStatus = 'FILLED';
                filledViaIocFallback = true;
              }
            }
          } catch (iocErr) {
            console.warn(`[AutoPilot] IOC fallback failed on ${symbol}:`, iocErr);
          }
        }

        const chaseDurationMs = Date.now() - startTime;

        if (finalStatus !== 'FILLED' || executedQty <= 0) {
          // Safety net: Bybit /v5/order/history can lag 150-300ms after a PostOnly cancel race or IOC fill.
          // Check live exchange positions before declaring FAILED so a filled position is never orphaned.
          const liveFallbackPos = await this.broker.getPosition(symbol).catch(() => null);
          if (liveFallbackPos && Math.abs(liveFallbackPos.positionAmt) > 0 && !this.tradesRepo.getActivePosition(this.broker.mode, symbol)) {
            executedQty = Math.abs(liveFallbackPos.positionAmt);
            effectivePrice = liveFallbackPos.entryPrice > 0 ? liveFallbackPos.entryPrice : effectivePrice;
            finalStatus = 'FILLED';
          }
        }

        const actualNotionalUsd = executedQty > 0 ? executedQty * effectivePrice : notionalUsd;
        const feeSavedUsd = filledViaIocFallback
          ? 0
          : Number((actualNotionalUsd * 0.0003).toFixed(4));

        this.executionChaseLogsRepo.insert({
          trade_id: tradeId,
          symbol,
          anchor_price: markPrice,
          amend_count: amendCount,
          duration_ms: chaseDurationMs,
          final_status: finalStatus,
          effective_price: effectivePrice,
          fee_saved_usd: finalStatus === 'FILLED' ? feeSavedUsd : 0,
          created_at: Date.now(),
        });

        const tickSize = this.chasingExecutionEngine.getTickSize?.(symbol) ?? 0.01;
        const spreadPennyJumps =
          tickSize > 0
            ? Math.max(0, Math.round(Math.abs(effectivePrice - markPrice) / tickSize))
            : 0;
        const entryFeeRate = filledViaIocFallback ? 0.00055 : 0.0002;
        const realizedFeeUsd = Number((actualNotionalUsd * entryFeeRate).toFixed(4));
        const finalChasingTelemetry: ChasingTelemetrySnapshot = {
          orderId: entryOrderId ?? this.latestChasingState?.orderId ?? tradeId,
          status:
            finalStatus === 'FILLED'
              ? 'FILLED'
              : finalStatus === 'CANCELLED'
                ? 'CANCELED'
                : 'ABORTED',
          anchorMarkPrice: markPrice,
          currentLimitPrice: effectivePrice,
          spreadPennyJumps,
          amendmentCount: amendCount,
          durationMs: chaseDurationMs,
          realizedFeeUsd: finalStatus === 'FILLED' ? realizedFeeUsd : 0,
          feeSavedVsTakerUsd: finalStatus === 'FILLED' ? feeSavedUsd : 0,
        };
        const serializedChaseTelemetry = JSON.stringify(finalChasingTelemetry);

        if (finalStatus !== 'FILLED' || executedQty <= 0) {
          const remaining = this.syncOpenTradesFromDb();
          const nextState: AutoPilotState = remaining.length > 0 ? 'POSITION_OPEN' : 'IDLE';
          this.state = nextState;
          this.activeEntryContext = null;
          this.broadcastStatus();
          this.emitStateTransition(nextState);
          this.onOrderDispatched?.({
            symbol,
            side,
            action: 'FAILED',
            price: effectivePrice,
            marginUsd,
            leverage,
            atr,
            errorMessage: `Maker Limit Chasing ended with status: ${finalStatus}`,
            compositeScore: snapshot?.compositeScore,
            pillarsJson: snapshot?.pillars ? JSON.stringify(snapshot.pillars) : undefined,
            macroRegime: snapshot?.macroRegime,
            macroVetoActive: snapshot?.macroVetoActive,
            factorTelemetryJson: serializedFactorTelemetry,
            executionChaseJson: serializedChaseTelemetry,
            sizingBreakdownJson: serializedSizingBreakdown,
            noiseBandState,
          });
          return;
        }

        const oppositeSide: TradeSide = side === 'BUY' ? 'SELL' : 'BUY';
        const bePrice = computeBreakevenPrice(effectivePrice, side);

        const actualMarginUsd =
          executedQty > 0 && effectivePrice > 0
            ? Number(((executedQty * effectivePrice) / leverage).toFixed(2))
            : marginUsd;

        // [ARCH-04 / ARCH-10] Micro-fill dust unwind guard: avoid bleeding commissions on tiny partial fills (< $50 margin & < 25% targetQty)
        if (actualMarginUsd < 50 && executedQty < targetQty * 0.25) {
          console.warn(
            `[AutoPilot] Micro-fill dust guard triggered on ${symbol}: actualMarginUsd=$${actualMarginUsd}, executedQty=${executedQty} < 25% of targetQty=${targetQty}. Unwinding cleanly.`
          );
          try {
            // Close full symbol remainder (omit qty) so rounding dust like 0.02 SOL is not left behind
            await this.broker.closePosition(symbol);
          } catch (unwindErr) {
            console.warn('[AutoPilot] Micro-fill dust unwind failed:', unwindErr);
          }
          // [ARCH-10] 5-minute per-symbol cooldown (180s base + 120s offset = 300s) to stop rapid dust churn
          this.lastExitTimeBySymbol.set(symbol.toUpperCase(), Date.now() + 120_000);
          const remaining = this.syncOpenTradesFromDb();
          const nextState: AutoPilotState = remaining.length > 0 ? 'POSITION_OPEN' : 'IDLE';
          this.state = nextState;
          this.activeEntryContext = null;
          this.broadcastStatus();
          this.emitStateTransition(nextState);
          this.onOrderDispatched?.({
            symbol,
            side,
            action: 'FAILED',
            price: effectivePrice,
            marginUsd: actualMarginUsd,
            leverage,
            atr,
            errorMessage: `Micro-fill dust unwind: actualMarginUsd=$${actualMarginUsd} (<$50) & executedQty=${executedQty} (<25% target)`,
            compositeScore: snapshot?.compositeScore,
            pillarsJson: snapshot?.pillars ? JSON.stringify(snapshot.pillars) : undefined,
            macroRegime: snapshot?.macroRegime,
            macroVetoActive: snapshot?.macroVetoActive,
            factorTelemetryJson: serializedFactorTelemetry,
            executionChaseJson: serializedChaseTelemetry,
            sizingBreakdownJson: serializedSizingBreakdown,
            noiseBandState,
          });
          return;
        }

        // [ARCH-06] Re-anchor SL/TP1/TP2 on actual Maker Limit Chasing fill price (effectivePrice)
        const {
          stopLoss: anchoredStopLoss,
          tp1: anchoredTp1,
          tp2: anchoredTp2,
        } = this.computeSlTpLevels(effectivePrice, side, atr, leverage, symbol, snapshot);

        const tradeRecord: TradeRecord = {
          id: tradeId,
          symbol,
          broker_mode: this.broker.mode,
          side,
          status: 'OPEN',
          entry_price: effectivePrice,
          exit_price: null,
          quantity: executedQty,
          remaining_qty: executedQty,
          leverage,
          margin_usd: actualMarginUsd,
          stop_loss: anchoredStopLoss,
          initial_stop_loss: anchoredStopLoss,
          tp1: anchoredTp1,
          tp2: anchoredTp2,
          be_price: bePrice,
          is_breakeven: 0,
          peak_price: effectivePrice,
          peak_mfe: 0,
          worst_price: effectivePrice,
          score: this.activeEntryContext?.snapshot?.compositeScore ?? null,
          trailing_stop_active: 0,
          client_order_id: `tos_${tradeId}_ent`,
          client_sl_id: `tos_${tradeId}_sl`,
          client_tp1_id: `tos_${tradeId}_tp1`,
          client_tp2_id: `tos_${tradeId}_tp2`,
          entry_order_id: entryOrderId,
          sl_algo_id: null,
          tp1_algo_id: null,
          tp2_algo_id: null,
          realized_pnl: 0,
          fees_usd: realizedFeeUsd,
          exit_reason: null,
          opened_at: Date.now(),
          closed_at: null,
        };

        this.tradesRepo.insert(tradeRecord);
        this.openTradeIds.set(symbol.toUpperCase(), tradeId);
        this.openTradeId = tradeId;

        let slAlgoId: string | null = null;
        let tp1AlgoId: string | null = null;
        let tp2AlgoId: string | null = null;

        try {
          const slRes = await this.broker.createAlgoOrder({
            symbol,
            side: oppositeSide,
            type: 'STOP_MARKET',
            triggerPrice: anchoredStopLoss,
            quantity: executedQty,
            clientAlgoId: `tos_${tradeId}_sl`,
            reduceOnly: true,
          });
          slAlgoId = slRes.algoId;
          this.tradesRepo.update(tradeId, { sl_algo_id: slAlgoId });
        } catch (slErr) {
          console.warn('[AutoPilot] Critical: SL Algo creation failed, emergency unwinding position:', slErr);
          this.state = 'CLOSING';
          this.tradesRepo.update(tradeId, { status: 'CLOSING_IN_PROGRESS' });
          this.broadcastStatus();
          void this.alertNotifier?.notifyCriticalEvent(
            'SL_PLACEMENT_FAILED_EMERGENCY_UNWIND',
            `AutoPilot SL algo placement failed on ${symbol}; emergency market unwind triggered.`,
            {
              tradeId,
              symbol,
              side,
              executedQty,
              error: slErr instanceof Error ? slErr.message : String(slErr),
            }
          );
          try {
            await this.tradeManager.closePosition(symbol, 'SL_PLACEMENT_FAILED_EMERGENCY_UNWIND');
          } finally {
            const updated = this.tradesRepo.getById(tradeId);
            this.handlePositionClosed(updated);
          }
          return;
        }

        const tp1Ratio = this.config.tp1CloseRatio ?? 0.5;
        const tp1Qty = Number((executedQty * tp1Ratio).toFixed(4));
        const tp2Qty = Number(Math.max(0, executedQty - tp1Qty).toFixed(4));
        try {
          const tp1Res = await this.broker.createAlgoOrder({
            symbol,
            side: oppositeSide,
            type: 'TAKE_PROFIT_MARKET',
            triggerPrice: anchoredTp1,
            quantity: tp1Qty,
            clientAlgoId: `tos_${tradeId}_tp1`,
            reduceOnly: true,
          });
          tp1AlgoId = tp1Res.algoId;
          this.tradesRepo.update(tradeId, { tp1_algo_id: tp1AlgoId });
        } catch {}

        try {
          const tp2Res = await this.broker.createAlgoOrder({
            symbol,
            side: oppositeSide,
            type: 'TAKE_PROFIT_MARKET',
            triggerPrice: anchoredTp2,
            quantity: tp2Qty,
            clientAlgoId: `tos_${tradeId}_tp2`,
            reduceOnly: true,
          });
          tp2AlgoId = tp2Res.algoId;
          this.tradesRepo.update(tradeId, { tp2_algo_id: tp2AlgoId });
        } catch {}

        this.state = 'POSITION_OPEN';
        this.oppositeConsensusTickCount = 0;
        this.broadcastStatus();
        this.emitStateTransition('POSITION_OPEN');

        const persistedTrade = this.tradesRepo.getById(tradeId) ?? tradeRecord;
        void this.alertNotifier?.notifyTradeOpened(persistedTrade);
        this.liveTradeProjectionCb?.(persistedTrade);

        const postFillSizingTelemetry = this.buildSizingTelemetry(
          this.adaptiveSizingEngine ? this.latestSizingBreakdown : null,
          actualMarginUsd,
          marginAllocationPct,
          { atr15m: atr, entryPrice: effectivePrice, stopLoss: anchoredStopLoss, tp1: anchoredTp1 }
        );
        const postFillSerializedSizing = JSON.stringify(postFillSizingTelemetry);

        const enteredEvent = this.buildTelemetryEvent(
          'POSITION_ENTERED',
          symbol,
          effectivePrice,
          side,
          snapshot,
          {
            chasingTelemetry: finalChasingTelemetry,
            sizingTelemetry: postFillSizingTelemetry,
          }
        );
        this.emitTelemetry(enteredEvent);

        this.onOrderDispatched?.({
          symbol,
          side,
          action: 'EXECUTED',
          price: effectivePrice,
          marginUsd: actualMarginUsd,
          leverage,
          atr,
          tradeId,
          compositeScore: snapshot?.compositeScore,
          pillarsJson: snapshot?.pillars ? JSON.stringify(snapshot.pillars) : undefined,
          macroRegime: snapshot?.macroRegime,
          macroVetoActive: snapshot?.macroVetoActive,
          factorTelemetryJson: serializedFactorTelemetry,
          executionChaseJson: serializedChaseTelemetry,
          sizingBreakdownJson: postFillSerializedSizing,
          noiseBandState,
        });
      } else {
        const trade = await this.tradeManager.openPosition({
          symbol,
          side,
          orderType: 'MARKET',
          marginUsd,
          leverage,
          stopLoss,
          tp1,
          tp2,
          marginAllocationPct,
          isAutoPilot: true,
        } as any);

        const fillEntryPrice = trade.entry_price || markPrice;
        this.tradesRepo.update(trade.id, {
          peak_price: fillEntryPrice,
          peak_mfe: 0,
          worst_price: fillEntryPrice,
          score: this.activeEntryContext?.snapshot?.compositeScore ?? null,
          trailing_stop_active: 0,
        });

        this.openTradeIds.set(symbol.toUpperCase(), trade.id);
        this.openTradeId = trade.id;
        this.state = 'POSITION_OPEN';
        this.oppositeConsensusBySymbol.set(symbol.toUpperCase(), 0);
        this.oppositeConsensusTickCount = 0;
        this.broadcastStatus();
        this.emitStateTransition('POSITION_OPEN');

        const marketSizingTelemetry = this.buildSizingTelemetry(
          this.adaptiveSizingEngine ? this.latestSizingBreakdown : null,
          marginUsd,
          marginAllocationPct,
          { atr15m: atr, entryPrice: fillEntryPrice, stopLoss, tp1 }
        );
        const marketSerializedSizing = JSON.stringify(marketSizingTelemetry);

        const marketChasingTelemetry: ChasingTelemetrySnapshot = {
          orderId: trade.entry_order_id ?? trade.id,
          status: 'FILLED',
          anchorMarkPrice: markPrice,
          currentLimitPrice: fillEntryPrice,
          spreadPennyJumps: 0,
          amendmentCount: 0,
          durationMs: 0,
          realizedFeeUsd: Number((marginUsd * leverage * 0.0005).toFixed(4)),
          feeSavedVsTakerUsd: 0,
        };

        const enteredEvent = this.buildTelemetryEvent(
          'POSITION_ENTERED',
          symbol,
          fillEntryPrice,
          side,
          snapshot,
          {
            chasingTelemetry: marketChasingTelemetry,
            sizingTelemetry: marketSizingTelemetry,
          }
        );
        this.emitTelemetry(enteredEvent);

        this.onOrderDispatched?.({
          symbol,
          side,
          action: 'EXECUTED',
          price: fillEntryPrice,
          marginUsd,
          leverage,
          atr,
          tradeId: trade.id,
          compositeScore: snapshot?.compositeScore,
          pillarsJson: snapshot?.pillars ? JSON.stringify(snapshot.pillars) : undefined,
          macroRegime: snapshot?.macroRegime,
          macroVetoActive: snapshot?.macroVetoActive,
          factorTelemetryJson: serializedFactorTelemetry,
          executionChaseJson: JSON.stringify(marketChasingTelemetry),
          sizingBreakdownJson: marketSerializedSizing,
          noiseBandState,
        });
      }
    } catch (err: any) {
      this.state = 'IDLE';
      this.openTradeId = null;
      this.activeEntryContext = null;
      this.broadcastStatus();
      this.emitStateTransition('IDLE');

      const errorMessage = err instanceof Error ? err.message : String(err);
      const snap = this.getConfluenceForSymbol(symbol).getSnapshot(symbol);
      const abortedChaseTelemetry: ChasingTelemetrySnapshot = {
        status: 'ABORTED',
        anchorMarkPrice: markPrice,
        currentLimitPrice: markPrice,
        spreadPennyJumps: 0,
        amendmentCount: 0,
        durationMs: 0,
        realizedFeeUsd: 0,
        feeSavedVsTakerUsd: 0,
      };
      this.onOrderDispatched?.({
        symbol,
        side,
        action: 'FAILED',
        price: markPrice,
        marginUsd,
        leverage,
        atr,
        errorMessage,
        compositeScore: snap?.compositeScore,
        pillarsJson: snap?.pillars ? JSON.stringify(snap.pillars) : undefined,
        macroRegime: snap?.macroRegime,
        macroVetoActive: snap?.macroVetoActive,
        factorTelemetryJson: snap?.telemetryEvent?.activeFactors
          ? JSON.stringify(snap.telemetryEvent.activeFactors)
          : null,
        executionChaseJson: JSON.stringify(abortedChaseTelemetry),
        sizingBreakdownJson: this.latestSizingBreakdown
          ? JSON.stringify(this.buildSizingTelemetry(this.latestSizingBreakdown, marginUsd, marginAllocationPct))
          : null,
        noiseBandState: snap?.noiseBandActive || snap?.noiseBand?.active ? 1 : 0,
      });
    }
  }

  /**
   * Monitors open position: evaluates dynamic breakeven and 2-tick opposite exit.
   */
  private async manageOpenPosition(symbol: string, markPrice: number, tradeIdOverride?: string): Promise<void> {
    if (this.state === 'CLOSING') return;
    const symUpper = symbol.toUpperCase();
    const tradeId = tradeIdOverride ?? this.openTradeIds.get(symUpper) ?? this.openTradeId;
    if (!tradeId) return;

    const trade = this.tradesRepo.getById(tradeId);

    // Case 1: Position is closed
    if (!trade || trade.status === 'CLOSED') {
      this.handlePositionClosed(trade);
      return;
    }

    // Case 1b: Upcomers Intra-Tick Floating Drawdown & Target Watchdog ($1,250 Daily / $2,500 Trailing / +$2,500 Target)
    if (this.propFirmRiskGuard) {
      const qty = trade.remaining_qty > 0 ? trade.remaining_qty : trade.quantity;
      const rawUnrealizedPnl =
        trade.side === 'BUY'
          ? (markPrice - trade.entry_price) * qty
          : (trade.entry_price - markPrice) * qty;
      const unrealizedPnlUsd = Number(
        (rawUnrealizedPnl + (trade.realized_pnl ?? 0) - (trade.fees_usd ?? 0)).toFixed(2)
      );
      const estimatedCloseFeeUsd = Number((markPrice * qty * 0.0005).toFixed(2));
      const evalResult = this.propFirmRiskGuard.evaluateLiveEquity({
        realizedCyclePnlUsd: this.propFirmRiskGuard.getCurrentRealizedCyclePnl(),
        unrealizedPnlUsd,
        liveWalletBalanceUsd: this.cachedBalance,
        hasOpenPosition: true,
        estimatedCloseFeeUsd,
      });

      if (evalResult.emergencyExitReason) {
        const exitReason = evalResult.emergencyExitReason;
        console.warn(
          `[AutoPilot PropFirm Guard] ${exitReason} triggered on ${symbol} (floating=${unrealizedPnlUsd.toFixed(2)}). Closing position.`
        );
        const prevStatus = trade.status;
        this.state = 'CLOSING';
        this.blockReason = exitReason === 'PROPFIRM_TARGET_REACHED' ? null : exitReason;
        this.statusMessage =
          exitReason === 'PROPFIRM_TARGET_REACHED'
            ? 'Upcomers $50K hədəfinə çatıldı — mənfəəti sabitləmək üçün mövqe bağlanır'
            : `Upcomers Risk Guard Halt (${exitReason}) — emergency closing position`;
        this.tradesRepo.update(trade.id, { status: 'CLOSING_IN_PROGRESS' });
        this.broadcastStatus();
        try {
          await this.tradeManager.closePosition(symbol, exitReason);
        } catch {
          const current = this.tradesRepo.getById(trade.id);
          if (current && current.status !== 'CLOSED') {
            this.tradesRepo.update(trade.id, { status: prevStatus });
            this.state = 'POSITION_OPEN';
            this.blockReason = null;
            this.statusMessage = null;
            this.broadcastStatus();
            return;
          }
        }
        const updated = this.tradesRepo.getById(tradeId);
        if (!updated || updated.status === 'CLOSED') {
          this.handlePositionClosed(updated);
        }
        return;
      }
    }

    if (trade.stop_loss && trade.stop_loss > 0) {
      if (trade.side === 'BUY' && markPrice <= trade.stop_loss * 0.9997) {
        console.warn(`[AutoPilot Watchdog] Long markPrice ${markPrice} <= SL ${trade.stop_loss} (-0.03% buffer). Emergency closing.`);
        this.state = 'CLOSING';
        this.tradesRepo.update(trade.id, { status: 'CLOSING_IN_PROGRESS' });
        this.broadcastStatus();
        try {
          await this.tradeManager.closePosition(symbol, 'WATCHDOG_STOP_LOSS');
        } finally {
          const updated = this.tradesRepo.getById(tradeId);
          this.handlePositionClosed(updated);
        }
        return;
      }
      if (trade.side === 'SELL' && markPrice >= trade.stop_loss * 1.0003) {
        console.warn(`[AutoPilot Watchdog] Short markPrice ${markPrice} >= SL ${trade.stop_loss} (+0.03% buffer). Emergency closing.`);
        this.state = 'CLOSING';
        this.tradesRepo.update(trade.id, { status: 'CLOSING_IN_PROGRESS' });
        this.broadcastStatus();
        try {
          await this.tradeManager.closePosition(symbol, 'WATCHDOG_STOP_LOSS');
        } finally {
          const updated = this.tradesRepo.getById(tradeId);
          this.handlePositionClosed(updated);
        }
        return;
      }
    }

    // Case 2: Auto-Breakeven migration at Math.max(1.5 * ATR, 0.25% profit)
    const atr = this.getAtrFn ? this.getAtrFn(symbol) : trade.entry_price * 0.005;
    const profitPerUnit =
      trade.side === 'BUY' ? markPrice - trade.entry_price : trade.entry_price - markPrice;

    // [DEF-07 / ARCH-05] Minimum SL level that guarantees >= +0.15% net profit after round-trip fees + watchdog slippage (>= 0.35% from entry)
    const minNetProfitSl =
      trade.side === 'BUY'
        ? Number((trade.entry_price * 1.0035).toFixed(4))
        : Number((trade.entry_price * 0.9965).toFixed(4));

    // Case 2a: High-Impact Economic Event Blackout Window Unwind (CUJ 3)
    const eventGuard = this.getConfluenceForSymbol(symbol).economicEventGuard;
    const blackout = eventGuard.isBlackoutActive();
    if (blackout.active) {
      const decision = eventGuard.evaluateOpenPositionAtBlackout({
        entryPrice: trade.entry_price,
        markPrice,
        side: trade.side,
        feeBufferPct: 0.0035,
      });

      if (decision === 'MOVE_TO_BREAKEVEN' && trade.is_breakeven === 0) {
        try {
          await this.tradeManager.moveToBreakeven(symbol);
          this.tradesRepo.update(trade.id, { is_breakeven: 1 });
          trade.is_breakeven = 1;
          if (typeof this.tradeManager.updateStopLoss === 'function') {
            try {
              await this.tradeManager.updateStopLoss(symbol, minNetProfitSl, 'BREAKEVEN_NET_BUFFER');
              trade.stop_loss = minNetProfitSl;
            } catch {
              // Tolerated if markPrice is too close to minNetProfitSl
            }
          }
        } catch {}
      } else if (decision === 'UNWIND') {
        this.state = 'CLOSING';
        this.tradesRepo.update(trade.id, { status: 'CLOSING_IN_PROGRESS' });
        this.broadcastStatus();
        try {
          await this.tradeManager.closePosition(symbol, 'EVENT_BLACKOUT_UNWIND');
        } finally {
          const updated = this.tradesRepo.getById(tradeId);
          this.handlePositionClosed(updated);
        }
        return;
      }
    }

    if (trade.is_breakeven === 0) {
      // [v2.20] Move SL to BE+fee buffer at max(beTriggerAtrMult * 15m ATR, beMinPct profit); exchange TP1 (1.00%) handles 50% partial fill.
      const beTriggerAtrMult = this.config.beTriggerAtrMult ?? 1.8;
      const beMinPct = this.config.beMinPct ?? 0.0085;
      const triggerThreshold = Math.max(beTriggerAtrMult * atr, trade.entry_price * beMinPct);

      if (profitPerUnit >= triggerThreshold) {
        try {
          await this.tradeManager.moveToBreakeven(symbol);
          this.tradesRepo.update(trade.id, { is_breakeven: 1 });
          trade.is_breakeven = 1;
          if (typeof this.tradeManager.updateStopLoss === 'function') {
            try {
              await this.tradeManager.updateStopLoss(symbol, minNetProfitSl, 'BREAKEVEN_NET_BUFFER');
              trade.stop_loss = minNetProfitSl;
            } catch {
              // Tolerated if broker rejected or already tighter
            }
          }
        } catch {
          // Tolerated if buffer not yet reached or broker rejected
        }
      }
    }

    // Post-TP1 Protection: Once TP1 has filled 50% (PARTIALLY_CLOSED), move remaining 50% SL
    // to entry + 0.12% fee buffer (if tighter than current SL) so a TP1 winner never ends in net loss
    // even on IOC taker entries (0.10% round-trip fees).
    if (trade.status === 'PARTIALLY_CLOSED') {
      const postTp1Sl = Number(
        (trade.side === 'BUY' ? trade.entry_price * 1.0012 : trade.entry_price * 0.9988).toFixed(4)
      );
      const currentSl = trade.stop_loss ?? (trade.side === 'BUY' ? 0 : Infinity);
      const improves =
        trade.side === 'BUY'
          ? postTp1Sl > currentSl && postTp1Sl < markPrice
          : postTp1Sl < currentSl && postTp1Sl > markPrice;
      if (improves && typeof this.tradeManager.updateStopLoss === 'function') {
        try {
          await this.tradeManager.updateStopLoss(symbol, postTp1Sl, 'POST_TP1_ENTRY_LOCK');
          trade.stop_loss = postTp1Sl;
        } catch {
          // Tolerated if broker rejected or markPrice already crossed
        }
      }
    }

    // Case 2b: Dynamic "Giveback-Half" Trailing Stop for Runners & Post-TP1 Positions [CUJ 1]
    let updatedPeak = false;
    let peakPrice = trade.peak_price ?? trade.entry_price;
    let peakMfe = trade.peak_mfe ?? 0;
    let trailingActive = trade.trailing_stop_active === 1;

    if (trade.side === 'BUY') {
      const currentMfe = markPrice - trade.entry_price;
      if (trade.peak_price === null || trade.peak_price === undefined || markPrice > peakPrice) {
        peakPrice = markPrice;
        peakMfe = Math.max(0, currentMfe);
        updatedPeak = true;
      }
    } else {
      const currentMfe = trade.entry_price - markPrice;
      if (trade.peak_price === null || trade.peak_price === undefined || markPrice < peakPrice) {
        peakPrice = markPrice;
        peakMfe = Math.max(0, currentMfe);
        updatedPeak = true;
      }
    }

    // [v2.20] Trailing stop activation floor: require at least max(2.5x ATR, 1.10% MFE) strictly above TP1 (1.00%).
    const minTrailActivationMfe = Math.max(2.5 * atr, trade.entry_price * 0.011);

    if (!trailingActive && peakMfe >= minTrailActivationMfe) {
      trailingActive = true;
      updatedPeak = true;
    }

    if (updatedPeak) {
      this.tradesRepo.update(trade.id, {
        peak_price: peakPrice,
        peak_mfe: peakMfe,
        trailing_stop_active: trailingActive ? 1 : 0,
      });
      trade.peak_price = peakPrice;
      trade.peak_mfe = peakMfe;
      trade.trailing_stop_active = trailingActive ? 1 : 0;
    }

    // Giveback Trigger: Pullback >= givebackPct (default 35%) MFE once activated above 2.5x ATR / 1.10% floor
    const givebackEnabled = (this.config as { trailingGivebackEnabled?: boolean }).trailingGivebackEnabled !== false;
    const givebackPct = (this.config as { trailingGivebackPct?: number }).trailingGivebackPct ?? 0.35;
    if (givebackEnabled && trailingActive && peakMfe >= minTrailActivationMfe) {
      const givebackThreshold = givebackPct * peakMfe;
      const isGivebackTriggered =
        trade.side === 'BUY'
          ? markPrice <= peakPrice - givebackThreshold
          : markPrice >= peakPrice + givebackThreshold;

      if (isGivebackTriggered) {
        this.state = 'CLOSING';
        this.tradesRepo.update(trade.id, { status: 'CLOSING_IN_PROGRESS' });
        this.broadcastStatus();
        try {
          await this.tradeManager.closePosition(symbol, 'TRAILING_GIVEBACK_HALF');
        } finally {
          const updated = this.tradesRepo.getById(tradeId);
          this.handlePositionClosed(updated);
        }
        return;
      }
    }

    // Case 2b: Dynamic Trailing Stop for Runners & Extended In-Profit Positions [DEF-03]
    // Activated once TP1 has executed (status === 'PARTIALLY_CLOSED') OR profit reaches >= 2.0x ATR
    if (trade.side === 'BUY') {
      const currentPeak = this.peakPriceByTrade.get(trade.id) ?? trade.entry_price;
      if (markPrice > currentPeak) {
        this.peakPriceByTrade.set(trade.id, markPrice);
      }
    } else {
      const currentTrough = this.peakPriceByTrade.get(trade.id) ?? trade.entry_price;
      if (markPrice < currentTrough) {
        this.peakPriceByTrade.set(trade.id, markPrice);
      }
    }

    const trackedExtreme = this.peakPriceByTrade.get(trade.id) ?? markPrice;

    if (!trailingActive && (trade.status === 'PARTIALLY_CLOSED' || profitPerUnit >= 2.0 * atr)) {
      const trailDist = 1.0 * atr;
      if (trade.side === 'BUY') {
        const candidateSl = Number((trackedExtreme - trailDist).toFixed(4));
        const currentSl = trade.stop_loss ?? 0;
        // [DEF-07 / ARCH-05] Never move trailing SL into a zone that yields negative net PnL after fees+slippage.
        // Require candidateSl >= minNetProfitSl (>= 0.35% from entry), improving current SL by >= 0.1*ATR.
        if (
          candidateSl >= minNetProfitSl &&
          candidateSl > currentSl + 0.1 * atr &&
          candidateSl < markPrice - 0.2 * atr
        ) {
          try {
            await this.tradeManager.updateStopLoss(symbol, candidateSl, 'DYNAMIC_TRAILING_STOP');
            trade.stop_loss = candidateSl;
            if (trade.is_breakeven === 0) {
              this.tradesRepo.update(trade.id, { is_breakeven: 1 });
              trade.is_breakeven = 1;
            }
          } catch {
            // Tolerated
          }
        }
      } else {
        const candidateSl = Number((trackedExtreme + trailDist).toFixed(4));
        const currentSl = trade.stop_loss ?? Infinity;
        // [DEF-07 / ARCH-05] Require candidateSl <= minNetProfitSl (>= 0.35% from entry in short favor).
        if (
          candidateSl <= minNetProfitSl &&
          candidateSl < currentSl - 0.1 * atr &&
          candidateSl > markPrice + 0.2 * atr
        ) {
          try {
            await this.tradeManager.updateStopLoss(symbol, candidateSl, 'DYNAMIC_TRAILING_STOP');
            trade.stop_loss = candidateSl;
            if (trade.is_breakeven === 0) {
              this.tradesRepo.update(trade.id, { is_breakeven: 1 });
              trade.is_breakeven = 1;
            }
          } catch {
            // Tolerated
          }
        }
      }
    }

    // Track worst_price (MAE) across ALL open ticks (including first 480s)
    let trackedWorstPrice = trade.worst_price ?? trade.entry_price;
    if (trade.status === 'OPEN' && trade.opened_at && trade.opened_at > 0) {
      const prevWorst = this.worstPriceByTrade.get(trade.id) ?? trade.worst_price ?? trade.entry_price;
      trackedWorstPrice =
        trade.side === 'BUY' ? Math.min(prevWorst, markPrice) : Math.max(prevWorst, markPrice);
      if (trackedWorstPrice !== prevWorst || !this.worstPriceByTrade.has(trade.id)) {
        this.worstPriceByTrade.set(trade.id, trackedWorstPrice);
        if (trackedWorstPrice !== prevWorst) {
          this.tradesRepo.update(trade.id, { worst_price: trackedWorstPrice });
          trade.worst_price = trackedWorstPrice;
        }
      }
    }

    // Case 3: Opposite-Confluence Exit (v2.20: 480s hold guard, >= 78 opposite conviction for 60s, 0.15% deadband)
    if (this.config.oppositeExitEnabled) {
      const nowMs = Date.now();
      const tradeAgeMs = nowMs - (trade.opened_at ?? 0);
      if (tradeAgeMs < 480_000) {
        this.oppositeConsensusBySymbol.set(symUpper, 0);
        this.oppositeFirstSeenAtBySymbol.delete(symUpper);
        this.oppositeConsensusTickCount = 0;
        return;
      }
      const snapshot = this.getConfluenceForSymbol(symbol).getSnapshot(symbol);
      const minOppositeConviction = 78;
      const oppositeConviction = snapshot?.compositeScore ?? 0;
      const oppositeBias = trade.side === 'BUY' ? 'BEARISH' : 'BULLISH';
      const isOpposite =
        snapshot &&
        snapshot.consensusMet &&
        oppositeConviction >= minOppositeConviction &&
        snapshot.consensusBias === oppositeBias;

      const macroFlipped = Boolean(
        snapshot &&
          ((trade.side === 'BUY' && snapshot.macroRegime === 'MACRO_BEARISH') ||
            (trade.side === 'SELL' && snapshot.macroRegime === 'MACRO_BULLISH'))
      );
      const smcPillar = snapshot?.pillars?.find((p) => p.id === 'NATIVE_SMC');
      const smcFlipped = Boolean(smcPillar?.confirmed === true && smcPillar.bias === oppositeBias);
      const inDeadbandWithoutFlip =
        Math.abs(profitPerUnit) < trade.entry_price * 0.0015 && !macroFlipped && !smcFlipped;

      if (isOpposite && !inDeadbandWithoutFlip) {
        const nextCount = (this.oppositeConsensusBySymbol.get(symUpper) ?? 0) + 1;
        this.oppositeConsensusBySymbol.set(symUpper, nextCount);
        const firstSeenAt = this.oppositeFirstSeenAtBySymbol.get(symUpper) ?? nowMs;
        this.oppositeFirstSeenAtBySymbol.set(symUpper, firstSeenAt);
        this.oppositeConsensusTickCount = nextCount;
        if (nextCount >= 2 && nowMs - firstSeenAt >= this.oppositePersistenceMs) {
          // Trigger emergency early close
          this.state = 'CLOSING';
          this.broadcastStatus();
          try {
            await this.tradeManager.closePosition(symbol, 'OPPOSITE_CONFLUENCE_REVERSAL');
          } finally {
            const updated = this.tradesRepo.getById(tradeId);
            this.handlePositionClosed(updated);
          }
          return;
        }
      } else {
        this.oppositeConsensusBySymbol.set(symUpper, 0);
        this.oppositeFirstSeenAtBySymbol.delete(symUpper);
        this.oppositeConsensusTickCount = 0;
      }
    }

    // Case 4: Stale Recovery Breakeven (20m+) & Time-Decay Exit (40m+) when TP1 has not hit
    if (trade.status === 'OPEN' && trade.opened_at && trade.opened_at > 0) {
      const worstPrice = trackedWorstPrice;

      const nowMs = Date.now();
      const tradeAgeMs = nowMs - trade.opened_at;
      const refSl =
        trade.initial_stop_loss && trade.initial_stop_loss > 0
          ? trade.initial_stop_loss
          : trade.stop_loss;
      const slDist =
        refSl && refSl > 0
          ? Math.abs(trade.entry_price - refSl)
          : trade.entry_price * 0.01;
      const maxAdverseDist =
        trade.side === 'BUY'
          ? Math.max(0, trade.entry_price - worstPrice)
          : Math.max(0, worstPrice - trade.entry_price);
      const staleBePct = this.config.staleRecoveryBePct ?? 0.0045;
      const feeSafeBePrice =
        trade.side === 'BUY' ? trade.entry_price * (1 + staleBePct) : trade.entry_price * (1 - staleBePct);
      const recoveredToFeeSafeBe =
        trade.side === 'BUY' ? markPrice >= feeSafeBePrice : markPrice <= feeSafeBePrice;

      if (
        this.config.staleRecoveryEnabled !== false &&
        tradeAgeMs >= 20 * 60_000 &&
        maxAdverseDist >= Math.max(slDist * 0.5, trade.entry_price * 0.0015) &&
        recoveredToFeeSafeBe
      ) {
        this.state = 'CLOSING';
        this.tradesRepo.update(trade.id, { status: 'CLOSING_IN_PROGRESS' });
        this.broadcastStatus();
        try {
          await this.tradeManager.closePosition(symbol, 'STALE_RECOVERY_EXIT');
        } finally {
          const updated = this.tradesRepo.getById(tradeId);
          this.handlePositionClosed(updated);
        }
        return;
      }

      const timeDecayMs = this.config.timeDecayMs ?? 8 * 60 * 60_000;
      if (tradeAgeMs >= timeDecayMs && profitPerUnit >= -trade.entry_price * 0.0025) {
        const snapshot = this.getConfluenceForSymbol(symbol).getSnapshot(symbol);
        const thesisLost =
          snapshot &&
          (!snapshot.consensusMet ||
            snapshot.compositeScore < 55 ||
            (trade.side === 'BUY' && snapshot.consensusBias !== 'BULLISH') ||
            (trade.side === 'SELL' && snapshot.consensusBias !== 'BEARISH'));
        if (thesisLost) {
          this.state = 'CLOSING';
          this.tradesRepo.update(trade.id, { status: 'CLOSING_IN_PROGRESS' });
          this.broadcastStatus();
          try {
            await this.tradeManager.closePosition(symbol, 'TIME_DECAY_EXIT');
          } finally {
            const updated = this.tradesRepo.getById(tradeId);
            this.handlePositionClosed(updated);
          }
          return;
        }
      }
    }
  }

  /**
   * Idempotent external close notification (e.g. exchange-triggered SL/TP handled by TradeManager)
   * so consecutiveLosses, Circuit Breaker cooldown, lastSlAtBySymbol, and lastExitTime stay in 1:1
   * parity with SlugExecutionEngine.
   */
  public notifyExternalTradeClosed(trade: TradeRecord | null): void {
    if (!trade || trade.status !== 'CLOSED') return;
    if (trade.id && this.handledClosedTradeIds.has(trade.id)) return;
    this.handlePositionClosed(trade);
  }

  /**
   * Post-exit handling: evaluates consecutive losses, circuit breaker, and 180s re-entry lockout.
   */
  private handlePositionClosed(trade: TradeRecord | null): void {
    if (trade?.id && this.handledClosedTradeIds.has(trade.id)) {
      return;
    }
    if (trade?.id && trade.status === 'CLOSED') {
      this.handledClosedTradeIds.add(trade.id);
    }

    if (
      this.propFirmRiskGuard &&
      trade &&
      trade.status === 'CLOSED' &&
      !this.recordedClosedTradeIds.has(trade.id)
    ) {
      this.recordedClosedTradeIds.add(trade.id);
      const realizedNetPnlUsd = Number(
        ((trade.realized_pnl ?? 0) - (trade.fees_usd ?? 0)).toFixed(2)
      );
      this.propFirmRiskGuard.recordTradeClosed({
        tradeId: trade.id,
        realizedNetPnlUsd,
        liveWalletBalanceUsd: this.cachedBalance,
      });
    }

    if (trade && trade.status === 'CLOSED') {
      void this.alertNotifier?.notifyTradeClosed(trade);
      this.liveTradeProjectionCb?.(trade);
      if (
        trade.symbol &&
        (trade.exit_reason === 'STOP_LOSS' || trade.exit_reason === 'WATCHDOG_STOP_LOSS')
      ) {
        this.lastSlAtBySymbol.set(trade.symbol.toUpperCase(), trade.closed_at ?? Date.now());
      }
    }

    this.statusMessage = null;
    const isLoss = trade ? (trade.realized_pnl - (trade.fees_usd ?? 0)) < 0 : false;

    if (isLoss) {
      this.consecutiveLosses++;
      if (this.consecutiveLosses >= this.config.circuitBreakerConsecutiveLosses) {
        // Trigger 60-minute circuit-breaker cooldown
        this.cooldownUntil = Date.now() + this.config.circuitBreakerCooldownMs;
        this.settingsRepo.set('autopilot_cooldown_until', { until: this.cooldownUntil });
        this.state = 'COOLDOWN_ACTIVE';
      } else {
        this.state = 'IDLE';
      }
    } else {
      this.consecutiveLosses = 0;
      this.state = 'IDLE';
    }
    if (this.deferredConfigUpdate && this.isFlatAndIdleForSwitch()) {
      const pending = this.deferredConfigUpdate;
      this.deferredConfigUpdate = null;
      this.updateConfig(pending);
    }

    const sym = (trade?.symbol ?? this.activeEntryContext?.symbol ?? this.activeSymbol).toUpperCase();
    const exitPrice = trade?.exit_price ?? this.getMarkPriceFn(sym);
    const side = trade?.side ?? this.activeEntryContext?.side ?? 'NEUTRAL';
    const snap = this.getConfluenceForSymbol(sym).getSnapshot(sym) ?? this.activeEntryContext?.snapshot;
    const exitedEvent = this.buildTelemetryEvent(
      'POSITION_EXITED',
      sym,
      exitPrice,
      side,
      snap,
      {
        sizingTelemetry: this.activeEntryContext?.sizing,
      }
    );
    this.emitTelemetry(exitedEvent);

    this.activeEntryContext = null;
    this.lastEmittedChaseKey = null;
    const nowMs = Date.now();
    this.lastExitTime = nowMs;
    this.lastExitTimeBySymbol.set(sym, nowMs);
    this.openTradeIds.delete(sym);
    this.oppositeConsensusBySymbol.delete(sym);
    this.oppositeFirstSeenAtBySymbol.delete(sym);
    if (trade?.id) {
      this.peakPriceByTrade.delete(trade.id);
      this.worstPriceByTrade.delete(trade.id);
    }
    const remainingTrades = this.syncOpenTradesFromDb().filter((t) => t.id !== trade?.id);
    if (trade?.id) {
      this.openTradeIds.delete(sym);
      this.openTradeId = remainingTrades.length > 0 ? remainingTrades[0].id : null;
    }
    this.oppositeConsensusTickCount = 0;
    if (this.state !== 'COOLDOWN_ACTIVE') {
      this.state = remainingTrades.length > 0 ? 'POSITION_OPEN' : 'IDLE';
    }
    this.broadcastStatus();
    this.emitStateTransition(this.state);
  }

  /**
   * Computes Dead-SL armor clamped stop-loss and dynamic TP1/TP2 anchored on a given price.
   */
  private computeSlTpLevels(
    anchorPrice: number,
    side: TradeSide,
    atr: number,
    leverage: number,
    symbol: string,
    snapshot?: ConfluenceSnapshot | null
  ): { stopLoss: number; tp1: number; tp2: number } {
    const clusters = this.getConfluenceForSymbol(symbol).liquidationEngine.projectClusters(anchorPrice, 100_000_000);
    return computeSlTpLevels({
      anchorPrice,
      side,
      atr,
      leverage,
      clusters,
      useClusterTp1: Boolean(snapshot?.macroRegime),
      slAtrMult: this.config.slAtrMult,
      tp1AtrMult: this.config.tp1AtrMult,
      tp2AtrMult: this.config.tp2AtrMult,
    });
  }
}
