# Live vs. Slugs 1-to-1 Execution Parity Unification

*   **Author:** fxbluster
*   **Status:** Proposed
*   **Date:** 2026-12-20

--------------------------------------------------------------------------------

## Overview

TradeOS v2 runs 40 strategy variants (`Slugs`, 10 per market regime across `YOL_1_BULL`, `YOL_2_BEAR`, `YOL_3_CHOP`, and `YOL_4_PANIC`). Within the active regime, one variant (`CANLI`) trades real or demo capital on Bybit (`BybitAdapter`), while all 9 challenger variants and one virtual mirror of the active variant (`TWIN`) run against an in-memory simulated exchange (`VirtualBroker`).

The purpose of `Slugs` is to select and promote variants whose virtual results predict how they will behave on live funds. Today, Live (`AutoPilotManager`) and Virtual (`SlugsService` + `SlugExecutionEngine`) still execute through two separate decision and order-routing code paths. As a result, Live and `TWIN` enter different symbols, miss trades that Live takes, size positions differently, and drift beyond the `$15.00` `ParityRadar` threshold within hours of a clean reset.

This design eliminates the dual-brain split by routing both Live and Virtual execution through one shared entry, sizing, chasing/fallback, and exit decision pipeline, leaving the `BrokerAdapter` (`BybitAdapter` vs. `VirtualBroker`) as the only runtime boundary.

## The Problem

Even after aligning stop-loss/take-profit formulas, exit rules, and post-close cooldowns, a clean reset on `2026-12-19` diverged on the very first trade (`14:41:33 SOLUSDT SELL` on Live vs. `14:56:59 BTCUSDT SELL` on `TWIN`, reaching `$36.63` net PnL drift across 4 trades). Five concrete defect clusters in the dual-code-path implementation cause this divergence:

1.  **Broken Order-Book Feed to Virtual Slugs:** `apps/server/src/index.ts` casts `OrderFlowEngine` to call `getBestBidAsk()` and `getDepthSnapshot()`. Neither method exists on `OrderFlowEngine` (which exposes `getBids()`, `getAsks()`, and `getDepth()`). Because both optional calls evaluate to `undefined`, `SlugsService` receives a synthetic zero-spread quote (`bestBid = markPrice, bestAsk = markPrice`) and `depth = null` on every tick. When a `SELL` signal fires during a downward price move, `SlugsService` places an unsnapped `PostOnly (GTX)` limit order `+1 bps` above `markPrice`; as price falls, the synthetic bid never touches that limit price, and the virtual order cancels after 12 seconds.
2.  **Divergent Chasing & Missing `IOC` Taker Fallback in Virtual Slugs:** Live `AutoPilotManager` delegates chasing to `ChasingExecutionEngine` (`25s` timeout, `15` amendments, `0.20%` runaway cancel, tick-snapped BBO join, `snapQuantityToStep`), and when a chase times out with `score >= 75`, Live dispatches a marketable `LIMIT IOC` order (within a `0.25%` slippage cap). `SlugExecutionEngine.stepChase` runs a separate `12s` / `3`-reprice loop with unsnapped `1 bps` pricing, no `0.20%` runaway cancel, no `IOC` taker fallback, and no exit fee accounting — while `VirtualBroker.openOrder` ignores `req.limitPrice` on `LIMIT IOC` orders.
3.  **Permissive Consensus Gate, Stripped Preset Fields, & Split `15m` Impulse Veto:** `SlugsService.initializeAllSlugs()` drops `counterImpulseGuardPct`, `symbolMinScores`, `counterMomentumSellMinScore`, and per-variant exit/lockout fields from `REGIME_SHADOW_VARIANTS` (and overwrites `undefined` 7-pillar `pillarWeights` with 3-pillar weights). Meanwhile, `evaluateSlugConsensus` falls back to `snapshot.consensusBias` (`BULLISH` / `BEARISH`) even when `recommendedAction` is neutral `WAIT`, whereas `ConfluenceEngine` keeps an unmutated global `threshold = 75` in Slugs mode.
4.  **Split Position Sizing, Cluster TP1, & PropFirm/Event Guards:** Live runs `AdaptiveSizingEngine` (or `sizingBasisUsd = Math.min(walletBalance, propFirmAccountSizeUsd)` capped at `$5,000`), `PropFirmRiskGuard` dynamic `0.5%` max risk (`$25.00` on `$5K`), `refPrice = markPrice`, `liquidationEngine.projectClusters()` (`useClusterTp1`), `PropFirmRiskGuard.canOpenTrade()`, and `EconomicEventGuard` `EVENT_BLACKOUT_UNWIND`. `SlugsService` sizes off `refPrice = limitPrice` and uncapped `acct.equity`, omits clusters and event/PropFirm halts, and legacy background timers in `index.ts` still invoke `evaluateAutoPromotion()` without checking `ParityRadar`.
5.  **Incomplete Reset, Stale Balance Anchor, & Unserialized 4Hz Async Ticks:** `SlugsService.resetAll()` leaves `lastCloseAt`, `lastCloseAtBySymbol`, `lastSlAtBySymbol`, and `twinState` counters intact; `AutoPilotManager.resetCooldown()` leaves `lastExitTime` and `lastExitTimeBySymbol` intact; `POST /api/admin/clean-slate` anchors `TWIN` before adjusting Bybit Demo USDT; and `index.ts` fires unawaited `void slugsService.onMarketTick(...)` at 4Hz without per-instance FIFO serialization.

**Residual Physical Risk (What Code Unification Cannot Eliminate):** Even when Live and `TWIN` run 100% identical decision, sizing, chase, and `IOC` fallback code on identical real L2 quotes, `BybitAdapter` interacts with external exchange matching queues and network round-trips (`170–330ms`), whereas `VirtualBroker` simulates deterministic `200ms` latency in-process. A border-tick limit order can still fill on one venue and miss on the other. Therefore, `ParityRadar` drift detection and flat-state re-anchoring remain mandatory safety controls rather than something to delete.

## Goals

*   **Identical Signal & Veto Decisions:** Given the same `ConfluenceSnapshot`, bucket-validated `15m` open price, real L2 top-of-book, and runtime state, Live (`AutoPilotManager`) and `TWIN` (`SlugsService`) produce identical entry allow/block decisions across all gates (non-threshold vetoes, `recommendedAction`, per-Slug `consensusThreshold`, `pillarWeights`, `counterImpulseGuardPct`, `symbolMinScores`, `counterMomentumSellMinScore`, `reentryCooldownMs`, `slLockoutMs`, `shouldDeferEntry`, `PropFirmRiskGuard.canOpenTrade()`, and `0.15%` L2 staleness) while preserving all 40 presets' exact parameters in `initializeAllSlugs()`.
*   **Real L2 Order-Book Input & Unified Chase / `IOC` Taker Fallback:** Feed real `OrderFlowEngine.getDepth()` bids/asks (with `updatedAt`) into `SlugsService`, align `ChasingExecutionEngine` and `SlugExecutionEngine.stepChase` on identical parameters (`timeoutMs = 12_000`, `maxAmendments / maxReprices = 15`, `maxDeviationPct = 0.0020`, tick-snapped BBO join, `snapQuantityToStep`, weighted `score >= 75` `LIMIT IOC` fallback within `0.25%` anchor slippage, `0.0002` maker / `0.00055` taker fees including exit fees), and enforce `req.limitPrice` on `LIMIT IOC` inside `VirtualBroker`.
*   **Single Position-Sizing & SL/TP Geometry Calculation in Slugs Mode:** Route Live `AutoPilotManager` sizing through `SlugExecutionEngine.computeSizing` with dynamic `maxPerTradeRiskUsd = accountSizeUsd * 0.005` (`$25.00` on `$5,000` `HYROTRADER_2STEP_5K`, `$250.00` on `$50,000`), `sizingBasisUsd = accountSizeUsd < 25_000 ? Math.min(walletBalance, accountSizeUsd) : walletBalance`, `refPrice = markPrice`, and liquidation-cluster `TP1` parity in both Live and `SlugsService`.
*   **Deterministic Clean Reset, Promotion Wiring, & FIFO Per-Instance Tick Serialization:** Reset all Live and `Slugs`/`TWIN` lockout/cooldown counters after Bybit Demo balance adjustment inside `clean-slate`, serialize ticks per instance via FIFO promise chains (never dropping cross-symbol ticks), and route all 60s / 1h promotion and Yol-switch triggers through `evaluateSlugsAutoPromotion()` and `mapSlugConfigToAutoPilot()`.
*   **Automated Multi-Scenario Parity Gate:** Enforce a dual-runner test suite driving `AutoPilotManager` (on `VirtualBroker` with injectable chase clock) and `SlugsService (TWIN)` over identical tick streams (falling-market `IOC` fallback, `WAIT` with directional bias, `15m` counter-impulse, stale L2 BBO, and post-SL `resetAll()`), failing CI on any mismatch in trade count, symbol, side, `qty`, SL/TP, fees, or exit reason.
*   **Permanent Anti-Drift Guardrails Across Rules, Skills, and UI:** Codify the single-kernel invariant (`SlugExecutionEngine` owns all trading decisions; never add standalone entry/sizing/exit rules inside `AutoPilotManager`) in `AGENTS.md`, all workspace quant/audit skills (`.agents/skills/trade-quant-audit/SKILL.md`, `kronos-quant-lab`, `nasreddin-tusi`, `mikayil-musfiq`, `qutb-testi`), and a visible Parity Contract reminder strip in `apps/web/src/components/ShadowArenaPanel.tsx`.

## Non-Goals

*   Opening multiple Bybit subaccounts or executing challenger variants on real exchange order books.
*   Eliminating `ParityRadar` or guaranteeing zero dollar difference against real Bybit exchange slippage and queue priority over infinite horizons without periodic flat re-sync.
*   Changing `HyroTrader 2-Step ($5K)` risk bounds (`5%–15%` margin, `0.25%–0.50%` risk, `10x` leverage, `$25` per-trade max risk, `$250` daily / `$500` static max drawdown limits) or building a new Slug configuration edit modal/drawer in the web UI.

## Open Questions

*   None currently open; all defect clusters and target behaviors were verified against production telemetry and source code.

## Critical User Journeys (CUJs)

### CUJ 1: Fast Impulse Signal Where Maker Chase Times Out (`score >= 75`)

*   **Given**: Live (`AutoPilotManager`) and `TWIN` (`Yol 3.1`) are flat at `$5,000` equity with `consensusThreshold = 70`, real L2 BBO `60.07 / 60.08` within `0.15%` of `markPrice = 60.08`, and `SOLUSDT` emits `recommendedAction = 'STRONG_SELL'` with `pillarWeights`-weighted `score = 80`.
*   **When**: Both engines place a tick-snapped `PostOnly (GTX)` limit `SELL` order and `SOLUSDT` drops monotonically (`60.08 -> 60.03`, `< 0.20%` runaway deviation and `< 0.25%` IOC cap) across the `12s` chase window without touching the resting ask limit.
*   **Then**: At `12s` timeout, both Live and `TWIN` cancel the resting `GTX` order, trigger the weighted `score >= 75` `LIMIT IOC` taker fallback, fill `SOLUSDT SELL` with matching `qty`, SL, TP1, TP2, and `0.055%` taker fee, and stay on the same symbol and cooldown phase.

### CUJ 2: High-Score Directional Bias With Neutral `WAIT` or `15m` Counter-Impulse

*   **Given**: `BTCUSDT` has `compositeScore = 76` and `consensusBias = 'BEARISH'`, while either `recommendedAction === 'WAIT'` (with `blockReason === null`), `eventBlackoutActive === true`, a non-impulse `blockReason` is present, or the current bucket-validated `15m` candle already rallied `+1.4%` (`>= counterImpulseGuardPct` of `1.2%`).
*   **When**: Market ticks arrive at 4Hz across both `AutoPilotManager` and `SlugsService`.
*   **Then**: Both Live and all `Slugs` (including `TWIN`) reject the entry; zero virtual or live orders are placed.

### CUJ 3: Full Clean-Slate Reset Followed by Immediate Market Signal

*   **Given**: Both Live and `TWIN` previously hit a `STOP_LOSS` (`300s` `slLockoutMs`) or consecutive-loss cooldown (`60m`), and the operator runs `POST /api/admin/clean-slate`.
*   **When**: A valid `SOLUSDT SELL` signal arrives `15–30` seconds after the reset completes.
*   **Then**: Because `clean-slate` adjusts Bybit Demo USDT, refreshes cached balance, calls `AutoPilotManager.resetAllRuntimeLocks(nowMs)` and `SlugsService.resetAll()` (clearing `lastExitTime`, `lastExitTimeBySymbol`, `lastSlAtBySymbol`, and all `twinState` counters), and then re-anchors `ParityRadar`, both Live and `TWIN` evaluate and enter the `SOLUSDT SELL` signal together.

## Technical Plan (Architecture)

### 1. Component Boundary: Shared Stateless Decision Kernel + Live Operational Shell (Option A)

Every strategy variant (`3.1` through `3.10` in each Yol) retains its own distinct parameter set (`SlugConfig`: `consensusThreshold`, optional `pillarWeights` where `undefined` preserves 7-pillar composite scoring, `marginAllocationPct`, `riskPct`, `maxDailyTrades`, `slAtrMult`, `tp1AtrMult`, `tp2AtrMult`, `tp1CloseRatio`, `beTriggerAtrMult`, `beMinPct`, `reentryCooldownMs`, `slLockoutMs`, `oppositeExitEnabled`, `trailingGivebackEnabled`, `trailingGivebackPct`, `staleRecoveryEnabled`, `staleRecoveryBePct`, `timeDecayMs`, `counterImpulseGuardPct`, `allowedSymbols`, `symbolMinScores`, `minDirectionalVotes`, `counterMomentumSellMinScore`, `maxConcurrentPositions`, `requireProtectedForSlot2`, `slot2MinScore`).

To guarantee that any given `SlugConfig` produces identical entry, sizing, fallback, and exit decisions whether it runs in `Slugs` or as the promoted `CANLI` champion on Bybit, the architecture separates **Trading Decisions** from **Exchange Operations**:

*   **`SlugExecutionEngine` (Single Decision Kernel — `apps/server/src/services/slugExecutionEngine.ts`):** Pure, deterministic evaluator that takes `(SlugRuntimeState, SlugMarketTick)` and computes:
    1.  Weighted pillar score (`pillarWeights`, or raw `compositeScore` when `pillarWeights` is `undefined`) and structured entry gate evaluation (`evaluateEntryGate` returning `{ allowed, side, weightedScore, slotMarginMultiplier, blockReason }`),
    2.  L2 BBO staleness check (`|midBbo - markPrice| / markPrice <= 0.0015`),
    3.  SL / TP1 / TP2 levels (`computeSlTpLevels` delegating to `quant/slTpGeometry.ts` with liquidation clusters + `useClusterTp1`),
    4.  Slot-aware margin & risk-capped position sizing (`computeSizing` with dynamic `maxPerTradeRiskUsd = accountSizeUsd * 0.005` and `snapQuantityToStep`),
    5.  Maker `GTX` chase step + `0.20%` runaway cancel + weighted `score >= 75` `LIMIT IOC` taker fallback (`stepChase` sharing `computeMakerChasePrice` and `12_000ms` timeout / `15` amendments with `ChasingExecutionEngine`),
    6.  Open-position exit and stop-migration management (`manageOpenPosition`, including `EVENT_BLACKOUT_UNWIND` and exit fee accounting).
*   **`AutoPilotManager` (Live Bybit Operational Shell — `apps/server/src/services/autoPilotManager.ts`):** Preserves Bybit REST/WebSocket resilience (`/v5/order/history` lag lookup, `>= 30%` or `$50` partial-fill adoption, native Bybit SL/TP1/TP2 algo order sync, `TradesRepo` SQLite journal persistence, manual UI `1-Click Breakeven` / `Market Close`, and `PropFirmRiskGuard` floating-equity emergency halt), while delegating entry gating (`evaluateEntryGate`), sizing (`computeSizing`, bypassing `AdaptiveSizingEngine`), SL/TP geometry, and chase constants to the shared kernel whenever `process.env.SLUGS_ENGINE_ENABLED !== 'false'`.
*   **`SlugsService` (40-Slug + `TWIN` Orchestrator — `apps/server/src/services/slugsService.ts`):** Serializes ticks per instance via FIFO promise chains (`tickChains: Map<string, Promise<void>>`) so multi-symbol 4Hz bursts never race or drop peer symbols, and drives 9 virtual challengers + 1 `TWIN` of `CANLI` through `SlugExecutionEngine` against `VirtualBroker`.

```mermaid
flowchart TD
    Tick["4Hz Market Tick (index.ts)"] --> Pre["Per-Symbol Pre-Compute: ConfluenceSnapshot + ATR + Bucket-Validated 15m Open + Real OrderFlowEngine.getDepth() + Clusters"]
    Pre --> LiveShell["AutoPilotManager (Live Shell - CANLI Config)"]
    Pre --> SlugsOrch["SlugsService (FIFO Per-Instance Tick Queue)"]
    LiveShell --> Kernel["SlugExecutionEngine (Single Decision, Sizing, Chase/IOC & Exit Kernel)"]
    SlugsOrch --> Kernel
    Kernel --> Bybit["BybitAdapter (Real / Testnet Exchange)"]
    Kernel --> TwinVB["VirtualBroker (TWIN of CANLI)"]
    Kernel --> ChalVB["VirtualBroker x9 (Challenger Variants with Own Configs)"]
    Bybit --> Radar["ParityRadarService (Compares Live vs TWIN, Freezes Promotion if Drift > $15)"]
    TwinVB --> Radar
```

### 2. Five Concrete Parity Mechanisms

#### A. Real L2 Order-Book, Bucket-Validated `15m` Open, & Cluster Wiring (`apps/server/src/index.ts`)

*   Remove the broken `as unknown as { getBestBidAsk?: ...; getDepthSnapshot?: ... }` cast on `ctx.confluenceEngine.orderFlowEngine`.
*   Call `const depth = ctx.confluenceEngine.orderFlowEngine.getDepth();` directly on the per-symbol quant context (`symbolQuantRegistry.getOrCreate(sym)`).
*   Extract `hasRealL2 = depth.bids.length > 0 && depth.asks.length > 0`, `bestBid = depth.bids[0]?.price ?? effectivePrice`, and `bestAsk = depth.asks[0]?.price ?? effectivePrice`, and pass `{ bids: depth.bids, asks: depth.asks, updatedAt: nowMs }` (matching `PaperDepthSnapshot`).
*   Compute `openPrice15m` from `mtfManager.getCandles(sym, '15m')` only if the latest candle's open timestamp matches the current 15-minute bucket (`Math.floor(nowMs / 900_000) * 900` seconds); otherwise pass `openPrice15m = 0` so stale candles never trigger false counter-impulse vetoes across candle boundaries.
*   Pass `effectivePrice` (not raw `event.markPrice`), `clusters = ctx.confluenceEngine.liquidationEngine.projectClusters(effectivePrice, 100_000_000)`, `eventBlackoutDecision`, `{ hasRealL2, openPrice15m }` into `slugsService.onMarketTick(...)` only when `process.env.SLUGS_ENGINE_ENABLED !== 'false'`.
*   Inside `SlugExecutionEngine`, enforce the same L2 staleness veto used by `AutoPilotManager`: if `hasRealL2` is true and `Math.abs(((bestBid + bestAsk) / 2) - markPrice) / markPrice > 0.0015`, abort entry placement for that tick (`L2_STALE`).

#### B. Unified Chasing, `LIMIT IOC` Taker Fallback, & Fee Accounting (`chasingExecutionEngine.ts`, `slugExecutionEngine.ts`, `virtualBroker.ts`)

*   Align chasing constants across both `ChasingExecutionEngine` (Live) and `SlugExecutionEngine.stepChase` (Virtual): `timeoutMs = 12_000`, `maxAmendments / maxReprices = 15`, `maxDeviationPct = 0.0020` (`0.20%` runaway cancel returning `CANCELED` *before* `IOC` fallback), shared `computeMakerChasePrice(side, bbo, tickSize)` (join BBO when spread `>= 2` ticks, step `1` tick passive when spread `< 2` ticks), and shared `snapPriceToTick` / `snapQuantityToStep` per-symbol precision.
*   In `SlugExecutionEngine.stepChase`, when `nowMs - chase.placedAt >= chase.timeoutMs` (`12_000 ms`):
    1.  Cancel the resting `GTX` order on `broker`.
    2.  Check `IOC` fallback eligibility using the **weighted** `chase.score >= 75` (matching `AutoPilotManager`, which also receives weighted `score` from `evaluateEntryGate`).
    3.  If eligible, compute `refBbo = chase.side === 'BUY' ? Math.max(bbo.bestAsk, markPrice) : Math.min(bbo.bestBid, markPrice)` and `iocLimitPrice = snapPriceToTick(chase.side === 'BUY' ? refBbo * 1.0010 : refBbo * 0.9990, tickSize)`.
    4.  Verify slippage from `chase.anchorPrice` (`markPrice` at chase start): `Math.abs(iocLimitPrice - chase.anchorPrice) / chase.anchorPrice <= 0.0025`.
    5.  Dispatch `broker.openOrder({ symbol, side, orderType: 'LIMIT', timeInForce: 'IOC', limitPrice: iocLimitPrice, marginUsd, leverage: chase.leverage, quantity: chase.qty })`.
*   In `VirtualBroker.openOrder`, enforce `req.limitPrice` for `orderType === 'LIMIT' && tif === 'IOC'`: walk only L2 levels `<= limitPrice` (`BUY`) or `>= limitPrice` (`SELL`), or when L2 depth is absent fill at `bbo.bestAsk` / `bbo.bestBid` only if within `limitPrice`; if no liquidity exists within `limitPrice`, return `{ status: 'CANCELED', executedQty: 0 }`.
*   Standardize fee accounting to `0.0002` maker / `0.00055` taker in both `AutoPilotManager` (`IOC` fallback) and `SlugsService` / `SlugExecutionEngine.closeManagedTrade` (adding exit taker fee `0.00055` on market/stop exits and maker fee `0.0002` on TP limit exits to `trade.fees_usd`).
*   Add optional injectable `nowFn` / `sleepFn` parameters to `ChasingExecutionEngine` so dual-runner unit tests run `12s` chases deterministically in milliseconds without real wall-clock waits.

#### C. Per-Slug Consensus, Preset Hydration, `WAIT` Veto, & `15m` Counter-Impulse (`confluenceEngine.ts`, `slugExecutionEngine.ts`, `slugsService.ts`, `autoPilotManager.ts`)

*   Fix `SlugsService.initializeAllSlugs()` to preserve every field from `REGIME_SHADOW_VARIANTS` (`counterImpulseGuardPct`, `symbolMinScores`, `counterMomentumSellMinScore`, `beTriggerAtrMult`, `beMinPct`, `timeDecayMs`, `staleRecoveryEnabled`, `staleRecoveryBePct`, `reentryCooldownMs`, `slLockoutMs`, `oppositeExitEnabled`, `trailingGivebackEnabled`, `trailingGivebackPct`), keep `pillarWeights` as `undefined` when a preset uses 7-pillar defaults (make `SlugConfig.pillarWeights` optional in `packages/shared/src/types.ts`), merge persisted `existing.config_json` overrides when `existing.edited_at !== null`, and backfill unedited (`edited_at === null`) SQLite `slugs.config_json` rows on boot.
*   Update `evaluateSlugConsensus` (`apps/server/src/quant/confluenceEngine.ts`):
    1.  Do **not** gate on global `snapshot.consensusMet` (which reflects unmutated global `threshold = 75` and would break `Yol 3.1` at `70`, custom `pillarWeights` variants, and existing `slugsParity.test.ts:314-330`).
    2.  Reject immediately if `snapshot.eventBlackoutActive` is true or if `snapshot.blockReason` is set to any reason **other than** `'COUNTER_IMPULSE_GUARD'` (which is evaluated per-Slug via `state.config.counterImpulseGuardPct`).
    3.  Require `recommendedAction` (or test-fixture `action`) in `{'BUY', 'STRONG_BUY', 'SELL', 'STRONG_SELL'}`. Only when `snapshot.blockReason === 'COUNTER_IMPULSE_GUARD'` forced `recommendedAction = 'WAIT'` may direction be recovered from `snapshot.consensusBias` (`BULLISH` -> `BUY`, `BEARISH` -> `SELL`); neutral `WAIT` snapshots (`blockReason == null`) always return `false`.
    4.  Evaluate `minDirectionalVotes` by counting `snapshot.pillars` where `p.bias === targetBias && p.score >= 60` (falling back to `snapshot.directionalVotes` only when `pillars` is empty in unit-test stubs).
*   Add `evaluateEntryGate(state, snapshot, nowMs, opts)` to `SlugExecutionEngine` returning `{ allowed: boolean; side: TradeSide | null; weightedScore: number; slotMarginMultiplier: number; blockReason: string | null }` (with `canEvaluateEntry` wrapping `.allowed`): computes weighted `score`, checks `slLockoutMs`, `reentryCooldownMs`, `counterImpulseGuardPct`, `symbolMinScores`, `allowedSymbols`, `counterMomentumSellMinScore`, Slot-2/Slot-3 thresholds and protection (`is_breakeven === 1 || trailing_stop_active === 1 || tp1_hit === 1`), and `evaluateSlugConsensus`.
*   In `AutoPilotManager.onTick` (when `SLUGS_ENGINE_ENABLED !== 'false'`), replace the duplicated inline gate checks and global `if (!snapshot.consensusMet) return;` pre-check with `this.slugKernel.evaluateEntryGate(...)`, logging `res.blockReason` to `GateBlocksRepo`, tracking `lastSlAtBySymbol` in memory (hydrated from post-`cycleStartedAtMs` closed `STOP_LOSS` / `WATCHDOG_STOP_LOSS` rows and updated in `handlePositionClosed`), and mapping `TradeRecord.status === 'PARTIALLY_CLOSED'` to `tp1_hit: 1`.

#### D. Unified Position Sizing, Cluster TP1, & PropFirm / Event Blackout Guards (`slugExecutionEngine.ts`, `slugsService.ts`, `autoPilotManager.ts`)

*   Replace the hardcoded `$250` clamp with dynamic `maxPerTradeRiskUsd = params.maxPerTradeRiskUsd ?? Number((accountSizeUsd * 0.005).toFixed(2))` (`$25.00` on `$5,000` `HYROTRADER_2STEP_5K`, `$250.00` on `$50,000` `UPCOMERS_50K`), matching `PropFirmRiskGuard` (`propFirmRiskGuard.ts:53`).
*   Use identical `sizingBasisUsd = accountSizeUsd < 25_000 ? Math.min(walletBalance, accountSizeUsd) : walletBalance` and `refPrice = markPrice` in both `AutoPilotManager.executeAutoEntry` (bypassing `AdaptiveSizingEngine` when `SLUGS_ENGINE_ENABLED !== 'false'`) and `SlugsService.tickSlugInstance`.
*   Pass `clusters` and `useClusterTp1: Boolean(snapshot?.macroRegime)` into `SlugExecutionEngine.computeSlTpLevels` in both Live and `SlugsService`, and wire `canOpenPropFirmTrade` (pre-entry halt when Live PropFirm guard halts) and `EconomicEventGuard` blackout unwind (`EVENT_BLACKOUT_UNWIND`) into `SlugsService` / `SlugExecutionEngine.manageOpenPosition`.

#### E. Complete Clean-Slate Reset, Promotion Wiring, & FIFO Per-Instance Tick Queue (`slugsService.ts`, `autoPilotManager.ts`, `routes.ts`, `regimeChampionService.ts`)

*   Export `resetSlugRuntimeCounters(state: SlugRuntimeState, nowMs: number)` clearing `openTrades`, `pendingChase`, `dailyTradeCount`, `dailyUtcDate`, `consecutiveLosses`, `cooldownUntil`, `lastCloseAt`, `lastCloseAtBySymbol`, and `lastSlAtBySymbol`; invoke it on every state in `this.states` and on `this.twinState` inside `resetAll()`, `syncTwinToCanli()` (always fresh empty maps/zeroed counters on `twinState`), and `discardTwin()`.
*   Add `AutoPilotManager.resetAllRuntimeLocks(nowMs)` clearing `lastExitTime`, `lastExitTimeBySymbol`, `lastSlAtBySymbol`, `oppositeConsensusBySymbol`, `oppositeFirstSeenAtBySymbol`, `peakPriceByTrade`, `worstPriceByTrade`, `consecutiveLosses`, `cooldownUntil`, and updating `cycleStartedAtMs = nowMs`.
*   In `POST /api/admin/clean-slate` (`apps/server/src/api/routes.ts`), enforce strict ordering: (1) wipe DB tables, (2) call `adjustBybitDemoUsdt(ctx, 5005, true)` and refresh `autoPilotManager` cached balance, (3) call `autoPilotManager.resetAllRuntimeLocks(nowMs)` and `slugsService.resetAll()`, (4) call `parityRadarService.onPromotionOrYolSwitch()` so `TWIN` anchors to the fresh post-reset balance.
*   Replace drop-on-contention `inFlightKeys` with a per-instance FIFO promise queue (`private readonly tickChains = new Map<string, Promise<void>>()`) keyed by `${mode}:${st.config.variantId}` so concurrent multi-symbol 4Hz ticks execute sequentially without ever dropping peer symbols.
*   Route the 60s interval (`index.ts:805-811`) and 1h candle-close promotion checks (`index.ts:1137`) to `regimeChampionManager.evaluateSlugsAutoPromotion()` when `SLUGS_ENGINE_ENABLED !== 'false'`, and update `RegimeChampionManager.switchRegime()` / `initializeActiveRegime()` to call `slugsService.setCanliVariantId(yol, champId)` and apply `mapSlugConfigToAutoPilot(slugCfg)`.

### 3. Permanent Institutional Guardrails (Preventing Future Drift)

To ensure future edits by humans or AI agents never re-introduce split logic inside `AutoPilotManager`:

1.  **Workspace Rule (`AGENTS.md`):** Add a top-level mandatory section **"Single-Kernel Parity Rule (`SlugExecutionEngine` = Sole Trading Brain)"** stating that any change to entry filters, pillar weighting, SL/TP geometry, position sizing, chase/`IOC` fallback, cooldowns, or exit logic **MUST** be implemented in `SlugExecutionEngine` (and `SlugConfig` + `mapSlugConfigToAutoPilot` if per-variant) — never hardcoded solely inside `AutoPilotManager` — and **MUST** pass `npx vitest run apps/server/src/__tests__/slugsParity.test.ts`.
2.  **Quant & Audit Skills Synchronization:** Embed the exact same pre-flight and post-edit parity checklist into:
    *   `.agents/skills/trade-quant-audit/SKILL.md`
    *   `.agents/skills/kronos-quant-lab/SKILL.md`
    *   `.agents/skills/nasreddin-tusi/SKILL.md`
    *   `.agents/skills/mikayil-musfiq/SKILL.md`
    *   `.agents/skills/qutb-testi/SKILL.md`
3.  **Web UI Parity Contract Reminder (`apps/web/src/components/ShadowArenaPanel.tsx`):** Display a compact, persistent Parity Contract strip directly beneath the `Slugs` top header adjacent to the `ParityRadar` badge reminding the operator: *"Ortaq Mühərrik Qaydası: Bütün variantlar öz parametrləri ilə eyni SlugExecutionEngine nüvəsində işləyir; CANLI sətri birbaşa virtual TWIN nəticəsini göstərir və CANLI–TWIN sapması > $15 olarsa avtomatik dəyişmə dondurulur."*
4.  **CI Regression Lock (`apps/server/src/__tests__/slugsParity.test.ts`):** Add end-to-end dual-runner parity tests that instantiate a real `AutoPilotManager` (backed by a `VirtualBroker` instance and deterministic `ChasingExecutionEngine`) alongside `SlugsService (TWIN)` (backed by its `VirtualBroker` instance) and feed identical multi-symbol tick streams covering all 5 failure modes. Any future edit made only to `AutoPilotManager` or only to `SlugExecutionEngine` immediately breaks this test.

## Alternatives Considered

### Alternative A: Full Single-Class Orchestrator Replacing `AutoPilotManager`

*   **Pros**: Eliminates `AutoPilotManager`'s outer orchestration loop entirely so Live (`BybitAdapter`) and Virtual (`VirtualBroker`) share the exact same async tick runner class.
*   **Cons**: Requires migrating ~2,700 lines of live Bybit operational recovery (`/v5/order/history` lag polling, `>= 30%` or `$50` partial-fill adoption, native exchange SL/TP1/TP2 algo order reconciliation, and manual UI `1-Click Breakeven` / `Market Close` state transitions) into a new class, creating high live-order regression risk.
*   **Reason for Rejection**: Rejected by author: Delegating all trading, sizing, chase/`IOC` fallback, and exit decisions to `SlugExecutionEngine` while preserving `AutoPilotManager`'s battle-tested Bybit exchange shell achieves identical decision parity without risking orphaned live exchange positions; future drift is prevented via `AGENTS.md`, quant/audit skill checklists, UI Parity Contract reminders, and `slugsParity.test.ts`.

### Alternative B: Executing All 10 Challenger Variants Directly on Real Bybit Orders

*   **Pros**: Uses real exchange order-book matching for every variant rather than `VirtualBroker` simulation.
*   **Cons**: A single Bybit Futures account merges orders on the same symbol into one net position (causing one variant's stop-loss or take-profit to close another variant's position), while running 10 separate accounts requires `10x` capital (`$50,000` for a `$5,000` challenge), 10 API credentials, and `10x` real trading fees (violating HyroTrader single-account rules).
*   **Reason for Rejection**: Rejected by author: Incompatible with single-account prop-firm challenges and prohibitive in capital and fee cost.

### Alternative C: Running 11 Independent `AutoPilotManager` Instances Against SQLite

*   **Pros**: Reuses `AutoPilotManager` unmodified for virtual challengers and `TWIN`.
*   **Cons**: At `4Hz` across `4` symbols (`16` market ticks/sec `x 11` instances = `~176` instance evaluations/sec), `11` instances execute `~500+` synchronous SQLite reads/writes per second against `TradesRepo` and `SettingsRepo`, blocking the Node.js event loop and colliding on shared settings keys.
*   **Reason for Rejection**: Rejected by author: Pre-computing per-symbol `ConfluenceSnapshot`, `ATR`, `15m` open, and L2 depth once per tick and evaluating in-memory `SlugRuntimeState` maps avoids synchronous SQLite contention and shared-key collisions.

### Alternative D: Hiding the `CANLI` Virtual Twin (Copying Live Results Into Slugs UI)

*   **Pros**: Displays zero visual difference between `Fon Hesabı` and the `CANLI` row in `Slugs`.
*   **Cons**: Masks real-vs-virtual engine bugs instead of exposing them; when a virtual challenger wins promotion and moves to Live, hidden virtual engine differences cause unexpected live losses.
*   **Reason for Rejection**: Rejected by author: The `CANLI` row in `Slugs` must display virtual `TWIN` results directly while `ParityRadar` continuously measures Live-vs-`TWIN` delta so engine parity is visibly proven at all times.

--------------------------------------------------------------------------------

## Risks & Mitigations

*   **Exchange Queue & Network Latency Drift (Live vs. `VirtualBroker`):** Real Bybit matching queues and `170–330ms` REST latency can still fill or reject a borderline `PostOnly (GTX)` order differently from `VirtualBroker`'s deterministic `200ms` ACK simulation. *Mitigation:* `ParityRadarService` remains active, freezing auto-promotion whenever Live-vs-`TWIN` net PnL drift exceeds `$15.00` until flat re-sync (`POST /api/slugs/parity/resync`).
*   **Stale `15m` Candle Boundary & Boot Warmup:** Before the first `15m` WebSocket kline arrives after a 15-minute boundary or server boot, the last cached candle belongs to the previous 15-minute bucket. *Mitigation:* Validate that `latest15m.time === Math.floor(nowMs / 900_000) * 900` before computing `openPrice15m` (returning `0` to skip the guard if stale) in both Live and `SlugsService`.
*   **FIFO Promise Queue Backpressure Under Slow Ticks:** If a bug ever caused an unhandled rejection inside `tickChains`, a variant's promise chain could stall. *Mitigation:* Wrap every queued tick in `.catch(() => {})` inside `tickChains` and keep virtual tick execution strictly in-memory (`O(1)` when flat/open, writing SQLite only on state transitions).
*   **Emergency Rollback Coupling:** Toggling `SLUGS_ENGINE_ENABLED=false` during a production incident must cleanly revert to legacy `AutoPilotManager` behavior. *Mitigation:* Gate `index.ts` (`slugsService.onMarketTick` and `evaluateSlugsAutoPromotion`) and `AutoPilotManager` (`evaluateEntryGate` and `computeSizing` delegation) behind `process.env.SLUGS_ENGINE_ENABLED !== 'false'`.

## Non-Functional Requirements

*   **Performance & Event-Loop Latency**: Per-symbol market indicators (`ConfluenceSnapshot`, `ATR`, bucket-validated `15m` candle open, `OrderFlowEngine.getDepth()`, liquidation clusters) are computed once per tick (`16` ticks/sec across `4` symbols) and shared across Live + 10 active-Yol Slugs + `TWIN`. Virtual tick evaluation stays purely in-memory, writing to SQLite (`slug_trades`) only when a position opens, changes SL/BE/TP1 status, or closes.
*   **PropFirm Risk & Capital Safety**: All variants and Live enforce `HyroTrader 2-Step ($5K)` bounds (`10x` leverage, `5%–15%` margin allocation, `0.25%–0.50%` risk per trade, dynamic `0.5%` = `$25.00` max per-trade risk clamp, `$250` daily drawdown halt, `$500` static max drawdown halt).
*   **Rollout & Rollback**: `SLUGS_ENGINE_ENABLED=false` cleanly disables `Slugs` tick fan-out, `evaluateSlugsAutoPromotion`, and `AutoPilotManager` kernel delegation as an immediate emergency rollback flag.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `packages/shared/src/types.ts` (Modify)

*   **Type / Scope**: Shared Contract Types (`SlugConfig`)
*   **Rationale**: Allows 7-pillar challenger presets (`preset.pillarWeights === undefined`) to keep `pillarWeights?: Partial<Record<ConfluencePillarId, number>>` optional instead of forcing 3-pillar weights on boot.
*   **Proposed Changes**:
    *   Change `pillarWeights` on `SlugConfig` from required to optional (`pillarWeights?: Partial<Record<ConfluencePillarId, number>>`).

#### 2. `apps/server/src/index.ts` (Modify)

*   **Type / Scope**: Server Bootstrap, Market Tick Fan-Out, & Promotion Timers
*   **Rationale**: Replaces the non-existent `getBestBidAsk()` / `getDepthSnapshot()` calls with real `OrderFlowEngine.getDepth()`, forwards bucket-validated `openPrice15m` + liquidation clusters + `effectivePrice` + `PropFirmRiskGuard.canOpenTrade()`, gates `Slugs` fan-out on `SLUGS_ENGINE_ENABLED !== 'false'`, and routes 60s / 1h promotion checks to `evaluateSlugsAutoPromotion()`.
*   **Proposed Changes**:
    *   Wire `canOpenPropFirmTrade: () => propFirmRiskGuard.canOpenTrade().allowed` into `new SlugsService(db, { ... })`.
    *   In the market tick handler around lines `1012–1026`, guard `slugsService.onMarketTick(...)` with `if (process.env.SLUGS_ENGINE_ENABLED !== 'false')`.
    *   Retrieve real L2 depth via `const depth = ctx.confluenceEngine.orderFlowEngine.getDepth();`, derive `hasRealL2 = depth.bids.length > 0 && depth.asks.length > 0`, `bestBid = depth.bids[0]?.price ?? effectivePrice`, `bestAsk = depth.asks[0]?.price ?? effectivePrice`, and pass `{ bids: depth.bids, asks: depth.asks, updatedAt: nowMs }`.
    *   Compute bucket-validated `openPrice15m`: read the latest `15m` candle from `mtfManager.getCandles(sym, '15m')` and use `latest15m.open` only when `latest15m.time === Math.floor(nowMs / 900_000) * 900`; otherwise `0`.
    *   Project clusters once via `ctx.confluenceEngine.liquidationEngine.projectClusters(effectivePrice, 100_000_000)` and check `ctx.confluenceEngine.economicEventGuard.isBlackoutActive()`, forwarding `{ hasRealL2, openPrice15m, clusters, eventBlackoutActive: blackout.active, evaluateBlackoutPosition }` into `slugsService.onMarketTick(sym, effectivePrice, atr ?? 0, ...)`.
    *   In the 60s `regimePromoTimer` (`lines 805–811`) and 1h candle-close hook (`line 1137`), call `await regimeChampionManager.evaluateSlugsAutoPromotion()` when `process.env.SLUGS_ENGINE_ENABLED !== 'false'` (falling back to legacy `evaluateAutoPromotion()` only when disabled).

#### 3. `apps/server/src/quant/confluenceEngine.ts` (Modify)

*   **Type / Scope**: Confluence Consensus Evaluator (`evaluateSlugConsensus`)
*   **Rationale**: Preserves per-Slug `consensusThreshold` (such as `Yol 3.1` at `70` while global `ConfluenceEngine` stays at `75`) and existing `slugsParity.test.ts:314-330`, while blocking neutral `WAIT`, `eventBlackoutActive`, and non-impulse `blockReason` vetoes.
*   **Proposed Changes**:
    *   In `evaluateSlugConsensus` (`lines 785–813`), do **not** check global `snapshot.consensusMet`; instead return `false` if `snapshot.eventBlackoutActive` or if `snapshot.blockReason` is set to any value other than `'COUNTER_IMPULSE_GUARD'`.
    *   Require `recommendedAction` (or test-fixture `action`) in `{'BUY', 'STRONG_BUY', 'SELL', 'STRONG_SELL'}`. Only when `snapshot.blockReason === 'COUNTER_IMPULSE_GUARD'` forced `recommendedAction = 'WAIT'` may direction be recovered from `snapshot.consensusBias` (`BULLISH` / `BEARISH`); neutral `WAIT` snapshots always return `false`.
    *   When `minDirectionalVotes > 0`, count `snapshot.pillars` where `p.bias === targetBias && p.score >= 60` (falling back to `snapshot.directionalVotes` only when `pillars` is empty).

#### 4. `apps/server/src/services/chasingExecutionEngine.ts` (Modify)

*   **Type / Scope**: Shared Maker Chase Pricing Helper & Live Chasing Constants
*   **Rationale**: Aligns Live chasing timeout (`12_000ms`), `0.20%` runaway cancel, and BBO tick-snapping with `SlugExecutionEngine.stepChase`, and supports deterministic virtual-clock parity tests.
*   **Proposed Changes**:
    *   Change default `timeoutMs` from `25_000` to `12_000` (keeping `maxAmendments = 15` and `maxDeviationPct = 0.0020`).
    *   Export `computeMakerChasePrice(side: TradeSide, bbo: { bestBid: number; bestAsk: number }, tickSize: number): number` (joining BBO when spread `>= 2 * tickSize`, stepping `1` tick passive when spread `< 2 * tickSize`, snapped via `snapPriceToTick`) and reuse it inside `ChasingExecutionEngine.chase()`.
    *   Accept optional `nowFn?: () => number` and `sleepFn?: (ms: number) => Promise<void>` in `ChasingExecutionEngine` constructor/options for deterministic dual-runner tests.

#### 5. `apps/server/src/exchange/virtualBroker.ts` (Modify)

*   **Type / Scope**: Virtual Broker Adapter (`LIMIT IOC` Price Protection)
*   **Rationale**: Ensures `VirtualBroker.openOrder` honors `req.limitPrice` on `LIMIT IOC` orders instead of filling unconditionally across worse L2 levels or applying a `15 bps` stale fallback past `10 bps` `iocLimitPrice`.
*   **Proposed Changes**:
    *   In `openOrder` (`lines 320–344`), when `req.orderType === 'LIMIT' && tif === 'IOC'` and `req.limitPrice` is finite and `> 0`:
        *   If L2 depth is present and fresh, walk only levels `<= req.limitPrice` (`BUY`) or `>= req.limitPrice` (`SELL`); if fillable quantity is `0`, return `{ status: 'CANCELED', executedQty: 0, avgPrice: 0 }`.
        *   If L2 depth is absent/stale, check top-of-book `refFill = side === 'BUY' ? bbo.bestAsk : bbo.bestBid`; fill at `refFill` only if `side === 'BUY' ? refFill <= req.limitPrice : refFill >= req.limitPrice`, otherwise return `{ status: 'CANCELED', executedQty: 0, avgPrice: 0 }`.

#### 6. `apps/server/src/services/slugExecutionEngine.ts` (Modify)

*   **Type / Scope**: Shared Decision, Sizing, Chase/`IOC` Fallback, and Exit Kernel
*   **Rationale**: Consolidates structured entry gate evaluation (`evaluateEntryGate`), `15m` counter-impulse, `0.15%` L2 staleness, dynamic `0.5%` per-trade risk clamp (`$25` on `$5K`), `stepChase` (`12s` / `15` reprices / `0.20%` runaway cancel / weighted `score >= 75` `LIMIT IOC` fallback), exit fee accounting, `EVENT_BLACKOUT_UNWIND`, and `resetSlugRuntimeCounters` into one shared engine.
*   **Proposed Changes**:
    *   Extend `PendingChaseState` with `anchorPrice: number`, `leverage: number`, `tickSize: number`, and `clusters?: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>`.
    *   Extend `SlugMarketTick` with `hasRealL2?: boolean`, `openPrice15m?: number`, `eventBlackoutDecision?: 'HOLD' | 'MOVE_TO_BREAKEVEN' | 'UNWIND' | null`.
    *   Add `isL2BookStale(markPrice: number, bbo?: VirtualBbo, hasRealL2?: boolean): boolean` returning `true` when `hasRealL2` is true, `markPrice > 0`, and `Math.abs(((bbo.bestBid + bbo.bestAsk) / 2) - markPrice) / markPrice > 0.0015`.
    *   Add `evaluateEntryGate(state, snapshot, nowMs, opts?: { markPrice?: number; openPrice15m?: number; propFirmAllowed?: boolean }): { allowed: boolean; side: TradeSide | null; weightedScore: number; slotMarginMultiplier: number; blockReason: string | null }` (with `canEvaluateEntry` delegating to `.allowed`):
        *   Compute `weightedScore` from `state.config.pillarWeights` when defined, else `snapshot.compositeScore ?? 0`.
        *   Check enabled, `propFirmAllowed`, `cooldownUntil`, daily limit, `maxConcurrentPositions`, Slot-2/Slot-3 protection (`is_breakeven === 1 || trailing_stop_active === 1 || tp1_hit === 1`) and score thresholds, `slLockoutMs`, `reentryCooldownMs`, `allowedSymbols`, `symbolMinScores`, `counterImpulseGuardPct` (using bucket-validated `openPrice15m`), `counterMomentumSellMinScore`, and `evaluateSlugConsensus`.
    *   Update `computeSizing(params)` to accept `accountSizeUsd?: number`, `maxPerTradeRiskUsd?: number`, and `stepSize?: number`, applying dynamic `maxRisk = params.maxPerTradeRiskUsd ?? Number(((params.accountSizeUsd ?? params.sizingBasisUsd) * 0.005).toFixed(2))` (`$25.00` on `$5,000`) and snapping `qty` via `snapQuantityToStep` when `stepSize` is provided.
    *   Update `stepChase(state, nowMs, markPrice, bbo, broker)`:
        *   Return `{ status: 'IDLE' | 'PENDING' | 'FILLED' | 'CANCELED', fillPrice?: number, qty?: number, isMaker?: boolean }`.
        *   Use shared `computeMakerChasePrice(chase.side, bbo, chase.tickSize)` on reprices (up to `maxReprices = 15`).
        *   Enforce `0.20%` runaway cancel (`Math.abs(targetLimit - chase.anchorPrice) / chase.anchorPrice > 0.0020` -> cancel and return `{ status: 'CANCELED' }`, skipping `IOC` fallback just like `ChasingExecutionEngine`).
        *   At `timeoutMs` (`12_000 ms`), cancel resting `GTX`; if `chase.score >= 75`, compute tick-snapped `iocLimitPrice` (`refBbo * 1.0010` / `0.9990`), verify `<= 0.25%` slippage from `chase.anchorPrice`, submit `LIMIT IOC` to `broker.openOrder`, and return `{ status: 'FILLED', fillPrice, qty, isMaker: false }` on fill.
    *   Update `manageOpenPosition` to handle `tick.eventBlackoutDecision` (`MOVE_TO_BREAKEVEN` / `UNWIND` -> `EVENT_BLACKOUT_UNWIND`) and update `closeManagedTrade` to add exit fees (`0.00055` taker on market/stop exits, `0.0002` maker on TP limit exits) into `trade.fees_usd`.
    *   Export `resetSlugRuntimeCounters(state: SlugRuntimeState, nowMs: number): void`.

#### 7. `apps/server/src/services/slugsService.ts` (Modify)

*   **Type / Scope**: 40-Slug + `TWIN` Orchestrator
*   **Rationale**: Hydrates all preset fields in `initializeAllSlugs()`, serializes 4Hz ticks per instance via FIFO promise chains without dropping peer symbols, enforces unified `sizingBasisUsd` / `refPrice` / clusters / weighted score / PropFirm halt, isolates `twinState` counters, and performs full counter wipes on reset/re-sync.
*   **Proposed Changes**:
    *   Update `initializeAllSlugs()` to copy every `ShadowVariantConfig` preset field into `SlugConfig`, keep `pillarWeights` `undefined` when a preset omits it, merge persisted `existing.config_json` overrides when `existing.edited_at !== null`, and backfill unedited (`edited_at === null`) SQLite `slugs.config_json` rows on boot.
    *   Replace drop-on-contention locking with `private readonly tickChains = new Map<string, Promise<void>>()` keyed by `${mode}:${st.config.variantId}` so concurrent multi-symbol ticks execute sequentially in arrival order.
    *   Accept `canOpenPropFirmTrade?: () => boolean` in constructor options and accept `extra?: { hasRealL2?: boolean; openPrice15m?: number; clusters?: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>; eventBlackoutDecision?: 'HOLD' | 'MOVE_TO_BREAKEVEN' | 'UNWIND' | null }` in `onMarketTick`.
    *   In `tickSlugInstance`:
        *   Pass `markPrice` into `stepChase`, pass `chaseRes.isMaker ?? true` into `recordFilledVirtualEntry`, and pass `clusters` + `useClusterTp1: Boolean(snapshot?.macroRegime)` into `computeSlTpLevels`.
        *   Call `evaluateEntryGate(st, snapshot, nowMs, { markPrice, openPrice15m: extra?.openPrice15m, propFirmAllowed: mode === 'TWIN' ? this.canOpenPropFirmTradeFn() : true })`, pass `gate.weightedScore` into `shouldDeferEntryFn` and `pendingChase.score`, and abort entry placement if `isL2BookStale(...)` is true.
        *   Size using `refPrice: markPrice`, `accountSizeUsd = this.getAccountSizeUsdFn()`, and `sizingBasisUsd = accountSizeUsd < 25_000 ? Math.min(acct.walletBalance, accountSizeUsd) : acct.walletBalance`.
        *   Place passive `GTX` orders using shared `computeMakerChasePrice(side, bbo, tickSize)` with `maxReprices: 15`, `timeoutMs: 12_000`, `anchorPrice: markPrice`, and `leverage: st.config.leverage`.
    *   In `syncTwinToCanli()`, `discardTwin()`, and `resetAll()`, call `resetSlugRuntimeCounters` so `this.twinState` always owns fresh, isolated zeroed counters/maps.

#### 8. `apps/server/src/services/autoPilotManager.ts` (Modify)

*   **Type / Scope**: Live Exchange Operational Shell
*   **Rationale**: Routes Live entry gating and position sizing through `this.slugKernel` (`SlugExecutionEngine`) when `SLUGS_ENGINE_ENABLED !== 'false'`, aligns `IOC` fallback weighted score and `0.055%` taker fee, adds `resetAllRuntimeLocks(nowMs)` for clean-slate parity, and tracks `lastSlAtBySymbol` in memory.
*   **Proposed Changes**:
    *   Instantiate `private readonly slugKernel = new SlugExecutionEngine()` and `private lastSlAtBySymbol = new Map<string, number>()`.
    *   In `onTick` (`lines 897–1214`), when `process.env.SLUGS_ENGINE_ENABLED !== 'false'`:
        *   Build a transient `SlugRuntimeState` from `this.config`, `activeTrades` (mapping `status === 'PARTIALLY_CLOSED'` -> `tp1_hit: 1`), `this.filledToday`, `this.cooldownUntil`, `this.lastExitTime`, `this.lastExitTimeBySymbol`, and `this.lastSlAtBySymbol` (hydrated from post-`cycleStartedAtMs` closed `STOP_LOSS`/`WATCHDOG_STOP_LOSS` rows).
        *   Delegate entry eligibility to `this.slugKernel.evaluateEntryGate(transientState, snapshot, nowMs, { markPrice, openPrice15m, propFirmAllowed })` (replacing global `if (!snapshot.consensusMet) return;` and duplicated inline gates), recording `gate.blockReason` via `this.tryRecordGateBlock(...)` when blocked and passing `gate.weightedScore` into `shouldDeferEntryFn` and `executeAutoEntry`.
    *   In `executeAutoEntry`, when `process.env.SLUGS_ENGINE_ENABLED !== 'false'`:
        *   Skip `this.adaptiveSizingEngine` and compute `qty`, `marginUsd`, `notionalUsd`, and `marginAllocationPct` via `this.slugKernel.computeSizing(...)` using `sizingBasisUsd`, `accountSizeUsd`, `refPrice: markPrice`, `stopLossPrice: stopLoss`, `slotMarginMultiplier`, and symbol `stepSize`.
        *   Use the passed `weightedScore` for the `score >= 75` `IOC` fallback check and record `0.00055` taker fee rate on `IOC` fallback fills.
    *   Add `public resetAllRuntimeLocks(nowMs: number = Date.now()): void` clearing `lastExitTime`, `lastExitTimeBySymbol`, `lastSlAtBySymbol`, `oppositeConsensusBySymbol`, `oppositeFirstSeenAtBySymbol`, `peakPriceByTrade`, `worstPriceByTrade`, `consecutiveLosses`, `cooldownUntil`, and setting `cycleStartedAtMs = nowMs`.

#### 9. `apps/server/src/services/regimeChampionService.ts` (Modify)

*   **Type / Scope**: Yol Switching & Champion Promotion Coordinator
*   **Rationale**: Keeps `SlugsService` `canliVariantId` and `AutoPilotManager` config synchronized via `mapSlugConfigToAutoPilot` on every Yol switch and boot initialization.
*   **Proposed Changes**:
    *   In `initializeActiveRegime()` and `switchRegime()`, when `process.env.SLUGS_ENGINE_ENABLED !== 'false'` and `this.deps.slugsService` is present, call `this.deps.slugsService.setCanliVariantId(targetYol, incomingChampId)` and apply `mapSlugConfigToAutoPilot(slugCfg)` to `AutoPilotManager`.

#### 10. `apps/server/src/api/routes.ts` (Modify)

*   **Type / Scope**: Admin Clean-Slate Reset Ordering
*   **Rationale**: Ensures `POST /api/admin/clean-slate` adjusts Bybit Demo USDT and refreshes cached wallet balance *before* clearing runtime locks and re-anchoring `ParityRadar` / `TWIN`.
*   **Proposed Changes**:
    *   In `POST /api/admin/clean-slate` (`lines 1378–1395`), reorder post-wipe calls to: (1) `await adjustBybitDemoUsdt(ctx, 5005, true)` (in `BYBIT_TESTNET`) and refresh `walletBalance` + `autoPilotManager` cached balance, (2) `ctx.autoPilotManager?.resetAllRuntimeLocks(nowMs)` + `ctx.autoPilotManager?.clearPropFirmBlock()`, (3) `ctx.slugsService?.resetAll()`, (4) `ctx.parityRadarService?.onPromotionOrYolSwitch()`.

#### 11. `apps/web/src/components/ShadowArenaPanel.tsx` (Modify)

*   **Type / Scope**: Web Frontend (`Slugs` Dashboard)
*   **Rationale**: Renders the persistent Parity Contract reminder directly in the actual `Slugs` UI component imported by `App.tsx` (whereas `SlugsPanel.tsx` is only a 1-line barrel re-export).
*   **Proposed Changes**:
    *   Render a compact, persistent Parity Contract strip directly beneath the `Slugs` top header bar adjacent to the `ParityRadar` badge stating that all variants run their own individual `SlugConfig` rules on the shared `SlugExecutionEngine` kernel, the `CANLI` row shows virtual `TWIN` results directly, and `ParityRadar` freezes automatic promotion whenever Live-vs-`TWIN` net PnL delta exceeds `$15.00`.

#### 12. `apps/server/src/__tests__/slugsParity.test.ts` (Modify)

*   **Type / Scope**: Automated Dual-Runner Parity Test Suite
*   **Rationale**: Creates an automated CI lock that fails immediately if any future change causes `AutoPilotManager` and `SlugsService (TWIN)` to diverge on entries, sizing, fallbacks, resets, or exits.
*   **Proposed Changes**:
    *   Preserve all existing 23 assertions (including per-Slug `evaluateSlugConsensus(mockSnapshot, 70) === true` when global `consensusMet === false` at `lines 314–330` and `$25.00` HyroTrader `$5K` max-risk assertion at `lines 332–344`).
    *   Add 5 new end-to-end dual-runner parity test cases driving `AutoPilotManager` (wired to a `VirtualBroker` instance and deterministic `ChasingExecutionEngine` with injectable clock) alongside `SlugsService (TWIN)` over identical multi-tick sequences:
        1.  **Monotonic Drop `IOC` Fallback (`weightedScore >= 75`)**: Verifies resting `GTX` times out after `12s` and both Live and `TWIN` execute `LIMIT IOC` on the same symbol with matching `qty`, SL/TP (cluster-aware), and `0.055%` taker fee (and that `VirtualBroker` cancels `LIMIT IOC` if BBO crosses past `limitPrice`).
        2.  **Neutral `WAIT` With `BEARISH` Bias & Non-Impulse `blockReason` / `eventBlackoutActive`**: Verifies zero trades open on both Live and `TWIN`.
        3.  **`15m` `counterImpulseGuardPct` Veto (`1.2%`)**: Verifies hydrated `Yol 3.1` on both Live and `TWIN` blocks a `SELL` signal during a `+1.4%` current-bucket 15-minute rally (while allowing stale-bucket candles to bypass).
        4.  **Stale L2 BBO (`> 0.15%` mid divergence)**: Verifies both Live and `TWIN` abort chase placement.
        5.  **Post-SL Clean-Slate Reset Immediate Signal**: Verifies that after a `STOP_LOSS` (`300s` `slLockoutMs`) followed by `resetAllRuntimeLocks` + `resetAll()`, a signal arriving `15s` later opens identically on both Live and `TWIN`.

#### 13. `AGENTS.md` (Modify)

*   **Type / Scope**: Workspace-Wide Mandatory Agent Rules
*   **Rationale**: Prevents future AI sessions from adding standalone entry, sizing, chase, cooldown, or exit rules exclusively inside `AutoPilotManager`.
*   **Proposed Changes**:
    *   Add a top-level rule **"Single-Kernel Live & Slugs Parity Rule (`SlugExecutionEngine`)"** requiring every trading-logic modification to live in `SlugExecutionEngine` (plus `SlugConfig` and `mapSlugConfigToAutoPilot` when per-variant) and requiring `npx vitest run apps/server/src/__tests__/slugsParity.test.ts` to pass before any commit or deploy.

#### 14. `.agents/skills/trade-quant-audit/SKILL.md` (Modify)

*   **Type / Scope**: Live & Historical Quant Audit Skill
*   **Rationale**: Ensures every live audit checks `ParityRadar` (`Live` vs `TWIN`) first and routes any proposed rule change through `SlugExecutionEngine` + `SlugConfig` rather than `AutoPilotManager` alone.
*   **Proposed Changes**:
    *   Add a mandatory **"Live vs. Slugs Single-Kernel Parity Check"** step requiring audits to inspect `/api/slugs/leaderboard` (`parityRadar`) alongside `/api/journal` and prohibiting `AutoPilotManager`-only logic patches.

#### 15. `.agents/skills/kronos-quant-lab/SKILL.md` (Modify)

*   **Type / Scope**: Kronos Historical Full-Matrix Replay & Gate Skill
*   **Rationale**: Keeps historical replay validation aligned with the single `SlugExecutionEngine` kernel before live deployment.
*   **Proposed Changes**:
    *   Add a pre-deployment gate requiring any strategy or exit rule validated in Kronos to be implemented in `SlugExecutionEngine` (`SlugConfig` + `mapSlugConfigToAutoPilot`) and verified via `slugsParity.test.ts`.

#### 16. `.agents/skills/nasreddin-tusi/SKILL.md` (Modify)

*   **Type / Scope**: Automated Hypothesis Tournament Skill
*   **Rationale**: Ensures tournament champion traits promoted to production never bypass `SlugExecutionEngine`.
*   **Proposed Changes**:
    *   Add an explicit deployment invariant stating that synthesized Champion parameters and rules must map cleanly through `SlugConfig`, `SlugExecutionEngine`, and `mapSlugConfigToAutoPilot`, passing `slugsParity.test.ts`.

#### 17. `.agents/skills/mikayil-musfiq/SKILL.md` (Modify)

*   **Type / Scope**: Opposite-Regime Hypothesis Tournament Skill
*   **Rationale**: Enforces the same single-kernel parity invariant on opposite-regime tournament champions.
*   **Proposed Changes**:
    *   Add the `SlugExecutionEngine` + `slugsParity.test.ts` single-kernel requirement to the live-deployment approval checklist.

#### 18. `.agents/skills/qutb-testi/SKILL.md` (Modify)

*   **Type / Scope**: Adversarial Opposite-Regime Stress-Test Skill
*   **Rationale**: Ensures root-cause fixes proposed after a `Qütb Testi` audit are never applied exclusively to `AutoPilotManager`.
*   **Proposed Changes**:
    *   Add the `SlugExecutionEngine` single-kernel parity rule and `slugsParity.test.ts` verification command to the remediation checklist.

### Verification Plan

*   **Compilation/Build**:
    *   `npm --workspace=@tradeos/shared run build`
    *   `npm --workspace=@tradeos/server run build`
    *   `npm --workspace=@tradeos/web run build`
*   **Unit Tests**:
    *   `npx vitest run apps/server/src/__tests__/slugsParity.test.ts` (must pass 100%, including all 23 existing assertions + 5 new dual-runner parity scenarios)
    *   `npx vitest run apps/server/src/services/__tests__/regimeChampionService.test.ts apps/server/src/services/__tests__/chasingExecutionEngine.test.ts apps/server/src/api/__tests__/propFirmRoutes.test.ts apps/server/src/api/__tests__/routes.test.ts`
*   **Static Analysis & Linting**:
    *   `npm run check` (`tsc --noEmit` across workspaces with zero errors)
*   **Test Coverage Requirement**:
    *   100% pass rate on `slugsParity.test.ts` covering all 5 parity failure modes (`IOC` fallback + `VirtualBroker` limit check, neutral `WAIT` / blackout veto, `15m` counter-impulse + bucket validation, `> 0.15%` stale L2 abort, post-SL clean-slate reset) and dynamic `$25` (`$5K`) risk clamp.
*   **E2E/Integration (Post-Approval Release Runbook)**:
    *   After user-confirmed `git push origin master` (plus `AGENTS.md` Quant Memory / `STRATEGY_MILESTONES` logging as required on live execution deploys), verify Railway deployment `SUCCESS` and `GET /api/health` (`ok: true`, `exchangeHealth: "HEALTHY"`).
    *   Close any open Bybit Testnet positions, run `POST /api/admin/clean-slate` (which adjusts Bybit Demo USDT to `$5,005`, resets Live + `Slugs`/`TWIN`, and re-anchors `ParityRadar`) and `POST /api/admin/propfirm/purge-test-cycles`, and verify `GET /api/propfirm/status` (`cycleNumber: 1`, `startingBalanceUsd: 5000`, `currentEquityUsd: 5000`), `GET /api/journal` (`0` trades), and `GET /api/slugs/leaderboard` (`parityRadar.clean: true`, `driftDetected: false`, `0` trades across all Slugs).

--------------------------------------------------------------------------------

<!-- Provenance: Indicates initial structural drafting via EGM. -->

*Drafted with EGM*
