# Live Shadow Arena (Multi-Variant Paper Execution Engine)

*   **Author:** fxbluster
*   **Status:** Draft
*   **Date:** 2026-12-07

--------------------------------------------------------------------------------

## Overview

Live Shadow Arena adds a lightweight parallel paper-execution runner inside the TradeOS-v2 server. While the primary `AutoPilotManager` trades the active production strategy (`v2.6`) on the Upcomers `$50K` challenge account, up to `4` isolated shadow strategy variants subscribe to the same live Binance WebSocket stream (`aggTrade`, `depth`, `markPrice`, `fundingRate`), evaluate entry/exit rules in real time, and record virtual trades and performance metrics (`Trades`, `Win Rate`, `Profit Factor`, `Max Drawdown`, `Net PnL`) into SQLite for side-by-side live comparison.

## The Problem

Historical `1m` Binance Vision backtests (`Kronos` and `Qütb Testi`) cannot reproduce tick-level live orderbook depth (`4Hz`), individual `aggTrade` VPIN/CVD updates, or live funding stream timing. On the `75.4`-hour `v2.6` window (`2026-12-04 00:34 -> 2026-12-07 03:59` Bakı), live `v2.6` executed `31` trades (`77.4%` WR, `PF 3.71`, `+$2,918.20`), whereas offline `1m` Kronos executed `19` trades (`73.7%` WR, `PF 1.40`, `+$351.96`). Because of this gap, offline backtests filter out catastrophic strategies over `30`-day Bear/Bull regimes, but cannot measure how competing candidate variants perform under actual live WebSocket microstructure without risking the active Upcomers account.

## Goals

*   **Zero Production Risk:** Run candidate strategy variants strictly in isolated virtual memory and separate shadow DB tables so they never place exchange/demo orders, never touch `PropFirmRiskGuard` / Upcomers Cycle state, and never block `AutoPilotManager`.
*   **Zero Extra Exchange Rate-Limit Load:** Feed all shadow variants from the existing `BinanceStreamsManager` WebSocket events and `MtfManager` candles without additional Binance REST polling.
*   **1:1 Live Microstructure Parity:** Each shadow variant uses the exact same `ConfluenceSnapshot` pillar outputs, `slTpGeometry` (`clusters` + `useClusterTp1`), position sizing (`targetRiskUsd / slDistPct`), and exit suite as production, differing only in its declared strategy parameter overrides. (`v26_control` mirrors production `maxConcurrentPositions = 1`; candidate variants can also test `maxConcurrentPositions = 3` using the `70 / 82 / 90` Tiered 3-Slot Gate.)
*   **Strict Storage & Memory Ceiling:** Bound concurrent active shadow variants (`max 4–5`) and persist only closed/open shadow trade rows and compact leaderboard stats so disk usage stays well below `5 MB` on Railway's `500 MB` `/data` volume.
*   **Live Comparison UI:** Expose a clean Shadow Arena leaderboard and per-variant trade drill-down in the frontend so the operator can compare `v2.6` vs candidate variants in real time.

## Non-Goals

*   **Replacing Historical 30-Day Backtesting:** Shadow Arena only evaluates forward live market data from the moment it starts; `Kronos` (`30d` Bear) and `Qütb Testi` (`30d` Bull) remain mandatory for regime survival screening.
*   **Automated Live Promotion:** Shadow Arena will not automatically switch or deploy a winning shadow variant onto the live Upcomers account; promotion remains an explicit operator decision.
*   **Full L2 Orderbook Matching Simulation:** Shadow variants simulate instant fills at live `markPrice` with `2 bps` fee assumptions rather than simulating `ChasingExecutionEngine` limit chasing or queue position; because `ChasingExecutionEngine` can abort or unwind micro-fills in thin books, `v26_control` trade counts may diverge slightly from live `v2.6`.

## Open Questions

None (initial variant presets and toggle/reset controls are locked in Technical Plan).

## Critical User Journeys (CUJs)

### CUJ 1: Parallel Live Shadow Evaluation

*   **Given**: `AutoPilotManager` is running `v2.6` on the live server, and `ShadowArenaService` is enabled with `v2.6-CONTROL` plus candidate variants (`v2.7-A`, `v2.7-B`).
*   **When**: Live WebSocket events (`aggTrade`, `depth`, `markPrice`, `fundingRate`) arrive for `SOLUSDT`, `BTCUSDT`, `ETHUSDT`, and `XRPUSDT`.
*   **Then**: Each shadow variant updates its isolated `ConfluenceEngine` / `CvdEngine`, opens/manages virtual positions independently using `$175` Upcomers risk sizing (`$50K` scale), and persists closed trades to `shadow_trades` without touching live `trades` or `propfirm_challenge_cycles`.

### CUJ 2: Side-by-Side Leaderboard Inspection

*   **Given**: Shadow Arena has run for at least `1` closed trade across one or more variants.
*   **When**: The operator opens the `Kölgə Yarışı` (`SHADOW_ARENA`) workspace view in `App.tsx` (or queries `GET /api/shadow/leaderboard`).
*   **Then**: The system displays each variant's closed-trade metrics (`Trades`, `Wins/Losses`, `Win Rate %`, `Profit Factor`, `Max Drawdown ($)`, `Net PnL ($)` after fees), separate `unrealizedPnlUsd` and `openCount`, and the live `v2.6` production baseline (`activeBroker.mode`) over the exact same `started_at` window.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### 1. Data Flow & Zero-Overhead Stream Fan-Out

`ShadowArenaService` hooks directly into the existing live tick pipeline in `apps/server/src/index.ts` right after `ctx.confluenceEngine.evaluate(...)` and `autoPilotManager.onTick(sym, event.markPrice)`:

```mermaid
flowchart LR
    WS["BinanceStreamsManager\n(aggTrade, depth, markPrice, funding)"] --> REG["SymbolQuantRegistry\n(Shared MTF, SMC, CVD, OrderFlow)"]
    REG --> LIVE["AutoPilotManager\n(v2.6 Production -> trades table)"]
    REG --> ARENA["ShadowArenaService\n(Max 5 Virtual Variants)"]
    ARENA --> V0["v2.6-CONTROL (Shadow)"]
    ARENA --> V1["Variant A (e.g. R5-B)"]
    ARENA --> V2["Variant B (Custom)"]
    V0 & V1 & V2 --> DB["SQLite: shadow_variants & shadow_trades"]
    DB --> API["GET /api/shadow/leaderboard & /trades"]
    API --> UI["Web UI: Shadow Arena Tab / Leaderboard"]
```

*   **Shared Read-Only Market State:** `index.ts` passes `ShadowTickContext` (`{ symbol, markPrice, atr, candle15m, confluenceSnapshot, liquidationClusters, eventBlackoutActive, nowMs }`) directly into `shadowArenaService.onTick(ctx)`, avoiding redundant indicator or candle lookups.
*   **Stateless Signal Override Evaluation (Zero Extra `ConfluenceEngine`s):** Because `ConfluenceEngine.evaluate()` (`apps/server/src/quant/confluenceEngine.ts`) uses a discrete 4-vote sum and hardcodes `COUNTER_IMPULSE_GUARD` at `0.012` without accepting constructor overrides, `ShadowArenaService` does **not** spawn extra `ConfluenceEngine` or `AlphaRegistry` instances. Instead, a pure stateless helper `evaluateShadowSignalOverrides(ctx, variant)` re-evaluates entry eligibility from `ctx.confluenceSnapshot.pillars`, `ctx.candle15m.open`, and `ctx.markPrice` (applying custom `consensusThreshold`, custom `counterImpulseGuardPct`, and optional custom `pillarWeights` re-scoring without mutating any live engine).

### 2. Variant Configuration (`ShadowVariantConfig`) & Initial Launch Presets

Each registered variant declares an immutable `id` and overrides relative to `v2.6`:

*   `id`, `name`, `description`, `enabled`
*   `consensusThreshold`: number (default `70`)
*   `counterImpulseGuardPct`: number (default `0.012`)
*   `pillarWeights`: optional `Record<ConfluencePillarId, number>` override (stateless re-weighting of `baseSnapshot.pillars`)
*   `slAtrMult`, `tp1AtrMult`, `tp2AtrMult`: optional `SlTpGeometryInput` overrides passed to `computeSlTpLevels`
*   `staleRecoveryEnabled`: boolean (default `true`)
*   `maxConcurrentPositions`: number (`1` for `v26_control` matching `AutoPilotManager:159`; `3` optional for `70/82/90` Tiered 3-Slot Gate)
*   `leverage`: number (default `10`), `accountRiskUsd`: number (default `175`), `feeBps`: number (default `2` bps per side)

**Locked Initial Presets (`4` Variants):**
1. `v26_control` (`v2.6 Control`): `consensusThreshold: 70`, `counterImpulseGuardPct: 0.012`, `maxConcurrentPositions: 1`, `staleRecoveryEnabled: true`
2. `v27_3slot` (`v2.7 3-Slot Tiered`): `consensusThreshold: 70`, `counterImpulseGuardPct: 0.012`, `maxConcurrentPositions: 3` (`70 / 82 / 90` gate)
3. `v27_guard_09` (`v2.7 Tight Guard 0.9%`): `consensusThreshold: 70`, `counterImpulseGuardPct: 0.009`, `maxConcurrentPositions: 1`
4. `v27_high_conv` (`v2.7 High Conviction 75`): `consensusThreshold: 75`, `counterImpulseGuardPct: 0.012`, `maxConcurrentPositions: 1`

### 3. Virtual Execution & Exit Parity Engine

Each variant maintains isolated state (`openPositions: Map<string, ShadowOpenTrade>`, `consecutiveLosses`, `cooldownUntil`, `lastCloseAt`, `lastSlCloseAtBySym`) synced with SQLite on state transitions:

*   **Entry Gate:** Checks `enabled`, `openPositions.size < maxConcurrentPositions`, `nowMs >= cooldownUntil`, `300s` per-symbol `STOP_LOSS` lockout, `180s` normal re-entry lockout (`global` when `openPositions.size === 0`, `per-symbol` when `> 0`), `consensusMet` / `!blockReason` (after `evaluateShadowSignalOverrides`), `compositeScore >= slotThreshold` (`Slot 1: baseThreshold`, `Slot 2: max(baseThreshold + 12, 72)` with `slotMarginMultiplier = hasProtected ? 0.75 : 0.5`, `Slot 3: max(baseThreshold + 20, 80)` requiring `hasProtected` with `0.35`).
*   **Position Sizing & SL/TP:** Calls `computeSlTpLevels` (`apps/server/src/quant/slTpGeometry.ts`) passing `clusters` and `useClusterTp1: Boolean(ctx.confluenceSnapshot?.macroRegime)` with `priceDecimals = markPrice < 10 ? 4 : 2`. Sizes identically to `AutoPilotManager.executeAutoEntry`: `targetRiskUsd = accountRiskUsd * slotMarginMultiplier`, `riskCappedNotional = targetRiskUsd / slDistPct`, `qty = riskCappedNotional / markPrice` (capped at `$250` max risk per trade).
*   **Exit Suite (Full 10-Rule `AutoPilotManager` Parity):**
    1. `STOP_LOSS` (`markPrice` crosses `stopLoss`)
    2. `EVENT_BLACKOUT_UNWIND` (if `ctx.eventBlackoutActive` and profit `< 0.5 * atr`)
    3. `TP1` (`50%` partial close at `tp1`, records `partialRealizedPnlUsd`, sets `tp1Hit = 1`, moves remaining SL to `POST_TP1_ENTRY_LOCK` `+0.12%` **only if tighter than current SL**)
    4. `BREAKEVEN_NET_BUFFER` (when `!isBreakeven && profitPerUnit >= max(1.8 * atr, 0.85%)`, moves SL to `+0.35%` if tighter)
    5. `DYNAMIC_TRAILING_STOP` (when `!trailingActive && (tp1Hit || profitPerUnit >= 2.0 * atr)`, trails SL at `1.0 * atr` behind `peakPrice` above `+0.35%` floor)
    6. `TRAILING_GIVEBACK_HALF` (`35%` giveback once `peakMfe >= max(2.5 * atr, 1.10%)`)
    7. `TP2` (full exit of `remainingQty` at `tp2`)
    8. `STALE_RECOVERY_EXIT` (`status === 'OPEN'` only; `age >= 20m` + `maxAdverse >= max(0.5 * initialSlDist, 0.15%)` + recovered to `+0.12%`)
    9. `TIME_DECAY_EXIT` (`status === 'OPEN'` only; `age >= 8h` + `profit >= -0.25%` + `thesisLost`)
    10. `OPPOSITE_CONFLUENCE_REVERSAL` (`age >= 480s` + opposite `score >= 78` sustained for `>= 60s` and `>= 2` ticks + `0.15%` deadband)
*   **Circuit Breaker Rule:** On trade close, `netPnl = realizedPnlUsd - feesUsd`. If `netPnl < 0`, `consecutiveLosses++` (triggers `60m` `cooldownUntil` at `>= 2`); if `netPnl >= 0` (including BE/TP1 winners), `consecutiveLosses = 0`.

### 4. Isolated SQLite Storage (`sqlite.ts`)

Two dedicated tables keep shadow data strictly separated from live `trades`:

*   `shadow_variants`: `(id TEXT PRIMARY KEY, name TEXT, config_json TEXT, enabled INTEGER, started_at INTEGER, reset_at INTEGER, consecutive_losses INTEGER, cooldown_until INTEGER, last_close_at INTEGER, last_sl_close_by_sym_json TEXT)`
*   `shadow_trades`: `(id TEXT PRIMARY KEY, variant_id TEXT, symbol TEXT, side TEXT, status TEXT, entry_price REAL, exit_price REAL, initial_stop_loss REAL, stop_loss REAL, tp1 REAL, tp2 REAL, qty REAL, remaining_qty REAL, tp1_hit INTEGER, is_breakeven INTEGER, trailing_stop_active INTEGER, peak_price REAL, peak_mfe REAL, worst_price REAL, partial_realized_pnl_usd REAL, realized_pnl_usd REAL, fees_usd REAL, exit_reason TEXT, score REAL, opened_at INTEGER, closed_at INTEGER)`
*   **Disk & Lock Safety:** `ShadowTradesRepo` persists state immediately on `OPEN`, `TP1`, `BE`, `TRAILING_ACTIVE`, and `CLOSED`, while throttling `peak_price`/`peak_mfe`/`worst_price` writes to `>= 5s` (plus shutdown flush) to prevent `4Hz` SQLite lock contention. Both tables are added to `fullCopyTables` in `compactDatabaseViaTmp()`, and `pruneTelemetryTables(db)` prunes closed `shadow_trades` older than `30` days.

### 5. API Endpoints, Aggregation & Frontend UI

*   `GET /api/shadow/leaderboard`: Returns `{ startedAt, liveBaseline, variants }`. All stats (`trades`, `wins`, `losses`, `winRate`, `profitFactor`, `maxDrawdownUsd`, `netPnlUsd`) are computed strictly over `CLOSED` trades using `netPnl = realized_pnl_usd - fees_usd` (`winRate` counts `netPnl > 0`; `maxDrawdownUsd` uses `calculateMaxDrawdownUsd` on closed cumulative equity). `openCount` and `unrealizedPnlUsd` (including `PARTIALLY_CLOSED` floating PnL) are reported separately. `liveBaseline` queries `trades` for `activeBroker.mode` over the shared `startedAt` window.
*   `GET /api/shadow/trades`: Query params `variantId` (optional; returns all variants if omitted), `limit` (default `50`, max `100`), sorted by `COALESCE(closed_at, opened_at) DESC`. Returns `{ trades: ShadowTradeRecord[] }` (`400` on invalid `limit`).
*   `POST /api/shadow/toggle`: Body `{ variantId: string, enabled: boolean }`. Returns `{ ok: true, variant }` (`400` on invalid body, `404` on unknown `variantId`).
*   `POST /api/shadow/reset`: Body `{}` (global reset across all variants to keep `liveBaseline` window aligned). Clears `shadow_trades`, resets `consecutive_losses = 0` / `cooldown_until = 0`, updates `started_at` & `reset_at` to `Date.now()`, and returns `{ ok: true, resetAt }`.
*   **Web UI (`ShadowArenaPanel.tsx`):** Mounted in `App.tsx` when `activeWorkspaceView === 'SHADOW_ARENA'` (via `WorkspaceNavBar.tsx` + `useUiStore.ts`). Uses `apiClient.ts` (`fetchAuthenticatedResponse`) with `5s` polling while the `SHADOW_ARENA` tab is active.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A: Multiple `AutoPilotManager` + `LocalPaperBroker` Instances

*   **Pros**: Reuses `AutoPilotManager` entry, sizing, and exit methods without a separate virtual runner.
*   **Cons**: `AutoPilotManager` writes directly to `trades`, mutates `PropFirmRiskGuard`, persists `autopilot_cooldown_until` in `settings`, and triggers exchange/broker reconciliation loops.
*   **Reason for Rejection**: Rejected by author: tight coupling to live SQLite tables and `PropFirmRiskGuard` creates unacceptable risk of corrupting the active Upcomers challenge state.

### Alternative B: Separate Railway Microservice with Independent Binance Streams

*   **Pros**: Full process and memory isolation from the production trading server.
*   **Cons**: Opens duplicate Binance WebSocket and REST warmup connections from the same Railway egress IP (increasing `429`/`418` rate-limit risk), doubles RAM usage, and requires separate deployment and cross-service database synchronization.
*   **Reason for Rejection**: Rejected by author: unnecessary hosting overhead and duplicate Binance rate-limit exposure when an in-process stream fan-out requires zero extra exchange calls.

### Alternative C: Offline Replay Only via `MarketRecorderService`

*   **Pros**: Zero live evaluation CPU overhead on the production server.
*   **Cons**: Requires downloading daily `.jsonl.gz` files and running offline scripts manually; provides no real-time side-by-side dashboard leaderboard and uses `10s` slices instead of `4Hz` live `markPrice` ticks.
*   **Reason for Rejection**: Rejected by author: `MarketRecorderService` remains useful for forensic offline replays, but does not provide continuous live dashboard comparison against `v2.6`.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Isolation & Safety:** `ShadowArenaService` catches all internal exceptions per tick so a shadow variant error never blocks or crashes `AutoPilotManager`. Shadow execution is strictly in-memory + `shadow_*` tables; no broker adapter methods are ever invoked.
*   **Performance & Memory:** Maximum `5` active variants simultaneously. All variants reuse the already-computed `ConfluenceSnapshot` via stateless `evaluateShadowSignalOverrides`, adding zero extra `ConfluenceEngine` or `AlphaRegistry` instances.
*   **Storage Footprint (`500 MB` Railway `/data`):** `shadow_trades` rows older than `30` days are pruned by `pruneTelemetryTables(db)` every `6` hours, keeping total shadow DB size under `1 MB`.
*   **Authentication:** All `/api/shadow/*` endpoints inherit the existing `requireSessionToken` Bearer authentication middleware in `apps/server/src/api/routes.ts`.
*   **Rollout & Rollback:** Controlled by `SHADOW_ARENA_ENABLED` env flag (default `true`). Setting `SHADOW_ARENA_ENABLED=false` disables tick evaluation without altering live trading.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `packages/shared/src/types.ts` (Modify)

*   **Type / Scope**: Shared TypeScript Contracts (`@tradeos/shared`).
*   **Proposed Changes**: Add `ShadowVariantConfig`, `ShadowTradeRecord`, `ShadowVariantStats`, and `ShadowLeaderboardResponse` interfaces (covering `variantId`, `name`, `trades`, `wins`, `losses`, `winRate`, `profitFactor`, `maxDrawdownUsd`, `netPnlUsd`, `openCount`, `startedAt`, `enabled`, plus the `liveBaseline` summary row). Rationale: ensures strict type parity between server API responses and the web UI.

#### 2. `apps/server/src/db/sqlite.ts` (Modify)

*   **Type / Scope**: SQLite Schema & Repository Layer.
*   **Proposed Changes**:
    *   In `initializeDatabase`: create `shadow_variants` and `shadow_trades` tables (with full partial-close, exit-state, and circuit-breaker columns, indexed on `(variant_id, closed_at)`).
    *   Add `shadow_variants` and `shadow_trades` to `fullCopyTables` in `compactDatabaseViaTmp` so `>100 MB` compaction preserves shadow history.
    *   Add `ShadowTradesRepo` class (`upsertVariant`, `listVariants`, `setVariantEnabled`, `updateVariantCircuitBreaker`, `insertTrade`, `updateTrade`, `listOpenTrades`, `listClosedTrades`, `clearAllTrades`, `pruneOldShadowTrades`).
    *   Extend `pruneTelemetryTables(db, nowMs)` to purge closed `shadow_trades` older than `30` days.
    *   Rationale: keeps shadow persistence isolated from `trades` and `propfirm_challenge_cycles` while respecting the `500 MB` disk limit.

#### 3. `apps/server/src/quant/slTpGeometry.ts` (Modify)

*   **Type / Scope**: Shared SL/TP Geometry Helper.
*   **Proposed Changes**: Add optional `slAtrMult`, `tp1AtrMult`, and `tp2AtrMult` fields to `SlTpGeometryInput` (defaulting to existing `2.0 / 3.0 / 4.5` values) so shadow variants can test geometry overrides without duplicating `computeSlTpLevels`. Rationale: keeps production and shadow SL/TP math unified.

#### 4. `apps/server/src/services/shadowArenaService.ts` (Create)

*   **Type / Scope**: Server Quant/Execution Service.
*   **Proposed Changes**:
    *   Implement `ShadowArenaService` managing the `4` locked initial presets (`v26_control`, `v27_3slot`, `v27_guard_09`, `v27_high_conv`, extensible up to `5`).
    *   Expose `onTick(ctx: ShadowTickContext): void` executing stateless signal overrides, `AutoPilotManager` sizing (`targetRiskUsd / slDistPct` + `clusters` + `useClusterTp1`), and all `10` live exit/SL rules with monotonicity and `status === 'OPEN'` guards.
    *   Expose `getLeaderboard(liveBaselineFn)`, `listTrades(variantId, limit)`, `toggleVariant(variantId, enabled)`, `resetAll()`, and `flushPendingState()` (for shutdown).
    *   Restore open `shadow_trades` (`remaining_qty`, `tp1_hit`, `is_breakeven`, `trailing_stop_active`, `peak_price`, `peak_mfe`, `worst_price`) and variant circuit-breaker state from SQLite on boot.
    *   Rationale: provides 1:1 live microstructure parity without touching `AutoPilotManager`.

#### 5. `apps/server/src/index.ts` (Modify)

*   **Type / Scope**: Server Bootstrap & Live Event Wiring.
*   **Proposed Changes**:
    *   Instantiate `ShadowArenaService` after `symbolQuantRegistry` and `tradesRepo` using `ShadowTradesRepo`.
    *   Call `shadowArenaService.onTick(ctx)` inside `streamsManager.onMarkPrice` right after `autoPilotManager.onTick(...)`, passing already-computed `confluenceSnapshot`, `candle15m`, `atr`, `liquidationClusters`, and `eventBlackoutActive`.
    *   Pass `shadowArenaService` into `registerRoutes(app, { ... })`, call `shadowArenaService.flushPendingState()` in `close()`, and return it from `bootstrapServer()`.
    *   Rationale: feeds every live `markPrice` tick and `ConfluenceSnapshot` to all active shadow variants with zero extra Binance requests.

#### 6. `apps/server/src/api/routes.ts` (Modify)

*   **Type / Scope**: HTTP REST API (`Polka`).
*   **Proposed Changes**:
    *   Add `shadowArenaService?: ShadowArenaService` to `AppContext`.
    *   Add `GET /api/shadow/leaderboard`, `GET /api/shadow/trades`, `POST /api/shadow/toggle`, and `POST /api/shadow/reset` with strict `400`/`404` validation.
    *   Rationale: exposes leaderboard metrics, per-variant trades, and operator controls to the web UI.

#### 7. `apps/web/src/lib/apiClient.ts` (Modify)

*   **Type / Scope**: Frontend Authenticated API Client.
*   **Proposed Changes**: Add `getShadowLeaderboard()`, `getShadowTrades(variantId?, limit?)`, `toggleShadowVariant(variantId, enabled)`, and `resetShadowArena()` using `fetchAuthenticatedResponse` (attaching Bearer token and handling `PinRequiredError`). Rationale: raw `fetch()` fails session authentication in production.

#### 8. `apps/web/src/store/useUiStore.ts` (Modify)

*   **Type / Scope**: Frontend UI State Store (`Zustand`).
*   **Proposed Changes**: Extend `WorkspaceViewType` union to `'TRADING' | 'PROPFIRM' | 'QUANT' | 'SHADOW_ARENA'` and update `isValidWorkspaceView` so `SHADOW_ARENA` persists across reloads without falling back to `'TRADING'`. Rationale: required for TypeScript compilation and tab routing.

#### 9. `apps/web/src/components/ShadowArenaPanel.tsx` (Create)

*   **Type / Scope**: React UI Component.
*   **Proposed Changes**: Render the Shadow Arena leaderboard table comparing the live `v2.6` baseline and each shadow variant (`Trades`, `W/L`, `WR%`, `PF`, `Max DD`, `Net PnL`, `Open`, `Unrealized PnL`), variant pause/resume toggle, global reset button, and clickable per-variant trade log, polling `/api/shadow/leaderboard` every `5s` while active. Rationale: gives the operator immediate live visibility into competing variants.

#### 10. `apps/web/src/components/WorkspaceNavBar.tsx` & `apps/web/src/App.tsx` (Modify)

*   **Type / Scope**: Web Navigation & Tab Routing.
*   **Proposed Changes**: Add a `Kölgə Yarışı` (`SHADOW_ARENA`) navigation tab in `WorkspaceNavBar.tsx` (using `useUiStore`) and mount `<ShadowArenaPanel />` in `App.tsx` when `activeWorkspaceView === 'SHADOW_ARENA'`. Rationale: integrates Shadow Arena cleanly alongside `Ticarət`, `Fon Hesabı ($50K)`, and `Kvant & Loqlar`.

#### 11. `apps/server/src/services/__tests__/shadowArenaService.test.ts` (Create)

*   **Type / Scope**: Unit & Parity Tests (`Vitest`).
*   **Proposed Changes**:
    *   Verify `v26_control` opens virtual trades on `consensusMet` and respects `3-Slot` score thresholds (`70/82/90`), `300s` SL lockout, and `2`-loss `60m` circuit breaker.
    *   Verify `TP1` (`50%` partial + `+0.12%` SL lock), `BE +0.35%`, `TRAILING_GIVEBACK_HALF`, `STALE_RECOVERY_EXIT`, and `TIME_DECAY_EXIT` PnL/fee math.
    *   Verify SQLite persistence/restore across service restart and `toggle` / `reset` isolation (zero writes to `trades` table).

### Verification Plan

*   **Compilation/Build:** `npx tsc --noEmit` and `npm run build` across `packages/shared`, `apps/server`, and `apps/web` must exit `0` with zero type errors.
*   **Unit Tests:** `npx vitest run apps/server/src/services/__tests__/shadowArenaService.test.ts` and existing `apps/server/src/services/__tests__/autoPilotManager.test.ts` + `apps/server/src/quant/__tests__/robustnessGate.test.ts` must pass `100%`.
*   **Live Verification:** After Railway deployment, verify `GET /api/shadow/leaderboard` returns `v26_control` + candidate variants and `GET /api/health` remains `HEALTHY` with `wsConnected: true`.

--------------------------------------------------------------------------------

<!-- Provenance: Indicates initial structural drafting via EGM. -->

*Drafted with EGM*
