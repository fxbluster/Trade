# Live vs. Slugs 1-to-1 Execution Parity Unification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate Live (`AutoPilotManager`) vs. Virtual (`SlugsService` / `TWIN`) execution divergence by routing both through one shared decision, sizing, chase/`IOC`-fallback, and exit kernel (`SlugExecutionEngine`), wiring real L2 depth and bucket-validated `15m` candles, fixing clean-slate reset ordering, and locking parity via automated dual-runner tests and permanent workspace/skill/UI guardrails.

**Architecture:** Separate trading decisions (`SlugExecutionEngine`) from live exchange operations (`AutoPilotManager`). Every variant keeps its own `SlugConfig` parameters while both Live and Virtual Slugs evaluate entries, sizing, chasing/`IOC` fallback, and exits through the same kernel, with `SLUGS_ENGINE_ENABLED=false` preserved as an emergency rollback flag and `ParityRadar` kept active to guard against physical Bybit exchange queue drift.

**Tech Stack:** TypeScript (`@tradeos/shared`, `@tradeos/server`, `@tradeos/web`), Node.js SQLite (`node:sqlite`), React / Tailwind CSS, Vitest (`npx vitest run`).

**Spec:** [docs/designs/slugs-live-execution-parity.md](../../designs/slugs-live-execution-parity.md)

## Global Constraints

- Leverage is fixed at `10x`; per-Slug `marginAllocationPct` is bounded `5%–15%`, `riskPct` is bounded `0.25%–0.50%`, `maxDailyTrades` is bounded `10–30`.
- Per-trade max-risk clamp is dynamic `accountSizeUsd * 0.005` (`$25.00` for `HYROTRADER_2STEP_5K` `$5,000`, `$250.00` for `$50,000`), never hardcoded to `$250`.
- `sizingBasisUsd` is `accountSizeUsd < 25_000 ? Math.min(walletBalance, accountSizeUsd) : walletBalance` in both Live and `SlugsService`.
- Standardized fee rates: `0.0002` maker (`2 bps`), `0.00055` taker (`5.5 bps`), including exit fees in `SlugExecutionEngine.closeManagedTrade`.
- `SLUGS_ENGINE_ENABLED=false` must cleanly bypass `Slugs` tick fan-out, `evaluateSlugsAutoPromotion`, and `AutoPilotManager` kernel delegation.
- Preserve all 23 existing assertions in `apps/server/src/__tests__/slugsParity.test.ts` (including per-Slug threshold `70` passing when global `consensusMet === false` at `75`, and `$25.00` HyroTrader `$5K` max risk).
- All JSON config writes must be UTF-8 without BOM; never run `git push` without explicit user confirmation.

## Review Focus

1. **7-pillar variants (`preset.pillarWeights === undefined`)**: `initializeAllSlugs()` must NOT overwrite `undefined` with 3-pillar weights `{ LIQ_CLUSTERS: 45, NATIVE_SMC: 35, CVD_ABSORPTION: 20 }` — tested in Task 3.
2. **Stale `15m` candle across a 15-minute boundary**: when `latest15m.time !== Math.floor(nowMs / 900_000) * 900`, `openPrice15m` must be `0` so the counter-impulse guard does not measure a 30-minute move — tested in Task 6.
3. **`VirtualBroker` `LIMIT IOC` when BBO gaps past `limitPrice` or L2 depth is absent**: `VirtualBroker.openOrder` must cancel (`status: 'CANCELED', executedQty: 0`) rather than filling at a worse price — tested in Task 1.
4. **Concurrent multi-symbol 4Hz burst on `SlugsService`**: a `BTCUSDT` microtask `await` must NOT drop a concurrent `SOLUSDT` tick on `TWIN` — tested in Task 3.
5. **Post-`STOP_LOSS` clean-slate reset**: `AutoPilotManager.resetAllRuntimeLocks(nowMs)` + `SlugsService.resetAll()` must clear both `300s` `slLockoutMs` and `180s` `reentryCooldownMs` so a signal `+15s` later enters on both Live and `TWIN` — tested in Task 6.

---

### Task 1: Shared Types, Per-Slug Consensus Gate, & `VirtualBroker` `LIMIT IOC` Price Guard

**Files:**
- Modify: `packages/shared/src/types.ts`
- Modify: `apps/server/src/quant/confluenceEngine.ts:785-813`
- Modify: `apps/server/src/exchange/virtualBroker.ts:308-360`
- Test: `apps/server/src/__tests__/slugsParity.test.ts`

**Interfaces:**
- Consumes: `ConfluenceSnapshot`, `OpenOrderRequest`, `OrderExecutionResult`
- Produces:
  - `SlugConfig.pillarWeights?: Partial<Record<ConfluencePillarId, number>>` (optional in `packages/shared/src/types.ts`)
  - `evaluateSlugConsensus(snapshot, consensusThreshold, minDirectionalVotes = 0): boolean` in `apps/server/src/quant/confluenceEngine.ts`
  - `VirtualBroker.openOrder(req)` enforcing `req.limitPrice` for `orderType === 'LIMIT' && timeInForce === 'IOC'`

- [ ] **Step 1: Write failing unit tests in `apps/server/src/__tests__/slugsParity.test.ts`**

Add tests asserting:
1. `evaluateSlugConsensus` returns `false` when `recommendedAction: 'WAIT'` and `consensusBias: 'BEARISH'` (`blockReason: null`, `compositeScore: 78`), returns `false` when `blockReason: 'MACRO_VETO'` or `eventBlackoutActive: true`, returns `true` when `blockReason: 'COUNTER_IMPULSE_GUARD'` + `recommendedAction: 'WAIT'` + `consensusBias: 'BEARISH'` + `compositeScore: 76` (so per-Slug `counterImpulseGuardPct` decides), and counts `pillars` with `bias === targetBias && score >= 60` for `minDirectionalVotes`.
2. `VirtualBroker.openOrder({ symbol: 'SOLUSDT', side: 'SELL', orderType: 'LIMIT', timeInForce: 'IOC', limitPrice: 60.00, marginUsd: 100, leverage: 10, quantity: 10 })` returns `status: 'CANCELED', executedQty: 0` when BBO is `59.90 / 59.95` (worse than `60.00`) and fills at `60.05` (`executedQty: 10`) when BBO is `60.05 / 60.08`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run apps/server/src/__tests__/slugsParity.test.ts`
Expected: FAIL on the new `WAIT` consensus and `VirtualBroker` `LIMIT IOC` limit-price assertions.

- [ ] **Step 3: Update `packages/shared/src/types.ts`, `confluenceEngine.ts`, and `virtualBroker.ts`**

1. In `packages/shared/src/types.ts`, change `pillarWeights` on `SlugConfig` to optional (`pillarWeights?: Partial<Record<ConfluencePillarId, number>>`).
2. In `apps/server/src/quant/confluenceEngine.ts` (`evaluateSlugConsensus`):
   - Reject if `!snapshot || snapshot.eventBlackoutActive`.
   - Reject if `snapshot.blockReason && snapshot.blockReason !== 'COUNTER_IMPULSE_GUARD'`.
   - Do **not** check `snapshot.consensusMet`.
   - Resolve direction strictly from `snapshot.recommendedAction ?? snapshot.action` (`BUY`/`STRONG_BUY` -> `BULLISH`, `SELL`/`STRONG_SELL` -> `BEARISH`); only recover direction from `snapshot.consensusBias` when `snapshot.blockReason === 'COUNTER_IMPULSE_GUARD'` forced `WAIT`.
   - Check `Number(snapshot.compositeScore ?? 0) >= consensusThreshold`.
   - When `minDirectionalVotes > 0`, count `snapshot.pillars?.filter(p => p.bias === targetBias && p.score >= 60).length` (falling back to `snapshot.directionalVotes ?? 0` only if `!snapshot.pillars || snapshot.pillars.length === 0`).
3. In `apps/server/src/exchange/virtualBroker.ts` (`openOrder`):
   - When `req.orderType === 'LIMIT' && tif === 'IOC' && Number.isFinite(req.limitPrice) && req.limitPrice > 0`:
     - If fresh L2 depth exists, filter levels to `<= req.limitPrice` (`BUY`) or `>= req.limitPrice` (`SELL`); if available depth at/within limit is `0`, return `{ orderId, clientOrderId, symbol: sym, side: req.side, status: 'CANCELED', executedQty: 0, avgPrice: 0 }`; otherwise fill up to `Math.min(qty, fillableQty)` at VWAP of qualifying levels.
     - If L2 depth is absent/stale, check `refFill = req.side === 'BUY' ? (mkt?.bbo.bestAsk ?? markPrice) : (mkt?.bbo.bestBid ?? markPrice)`; if `req.side === 'BUY' ? refFill > req.limitPrice : refFill < req.limitPrice`, return `status: 'CANCELED', executedQty: 0, avgPrice: 0`; otherwise fill at `refFill` (`isMaker = false`).

- [ ] **Step 4: Build `@tradeos/shared` and run tests**

Run: `npm --workspace=@tradeos/shared run build; if ($?) { npx vitest run apps/server/src/__tests__/slugsParity.test.ts }`
Expected: PASS (all existing 23 + new tests green).

- [ ] **Step 5: Commit**

```powershell
git add packages/shared/src/types.ts apps/server/src/quant/confluenceEngine.ts apps/server/src/exchange/virtualBroker.ts apps/server/src/__tests__/slugsParity.test.ts
git commit -m "fix(parity): enforce strict WAIT/blockReason consensus and VirtualBroker LIMIT IOC price bounds"
```

---

### Task 2: Shared Chasing Helper & `SlugExecutionEngine` Single Decision Kernel

**Files:**
- Modify: `apps/server/src/services/chasingExecutionEngine.ts`
- Modify: `apps/server/src/services/slugExecutionEngine.ts`
- Test: `apps/server/src/__tests__/slugsParity.test.ts`
- Test: `apps/server/src/services/__tests__/chasingExecutionEngine.test.ts`

**Interfaces:**
- Consumes: `evaluateSlugConsensus` (Task 1), `VirtualBroker` `LIMIT IOC` guard (Task 1), `snapPriceToTick` / `snapQuantityToStep`
- Produces:
  - `computeMakerChasePrice(side: TradeSide, bbo: { bestBid: number; bestAsk: number }, tickSize: number): number` exported from `chasingExecutionEngine.ts`
  - `ChasingExecutionEngine` with default `timeoutMs = 12_000`, `maxAmendments = 15`, `maxDeviationPct = 0.0020`, and optional `nowFn` / `sleepFn`
  - `SlugExecutionEngine.isL2BookStale(markPrice, bbo, hasRealL2): boolean`
  - `SlugExecutionEngine.evaluateEntryGate(state, snapshot, nowMs, opts): { allowed: boolean; side: TradeSide | null; weightedScore: number; slotMarginMultiplier: number; blockReason: string | null }`
  - `SlugExecutionEngine.computeSizing(params)` with dynamic `accountSizeUsd * 0.005` max-risk clamp and optional `stepSize`
  - `SlugExecutionEngine.stepChase(state, nowMs, markPrice, bbo, broker): Promise<{ status: 'IDLE' | 'PENDING' | 'FILLED' | 'CANCELED'; fillPrice?: number; qty?: number; isMaker?: boolean }>`
  - `SlugExecutionEngine.manageOpenPosition(...)` with `eventBlackoutDecision` + exit fee accounting (`0.00055` taker / `0.0002` maker)
  - `resetSlugRuntimeCounters(state: SlugRuntimeState, nowMs: number): void` exported from `slugExecutionEngine.ts`

- [ ] **Step 1: Write failing unit tests in `apps/server/src/__tests__/slugsParity.test.ts`**

Add tests asserting:
1. `evaluateEntryGate` blocks `SELL` when `openPrice15m = 100`, `markPrice = 101.4` (`+1.4% >= 1.2%` `counterImpulseGuardPct`) returning `blockReason: 'COUNTER_IMPULSE_GUARD'`, and allows when `openPrice15m = 0` (stale bucket).
2. `isL2BookStale(100, { bestBid: 100.20, bestAsk: 100.30 }, true)` returns `true` (`0.25% > 0.15%`).
3. `computeSizing({ sizingBasisUsd: 5000, accountSizeUsd: 5000, availableBalanceUsd: 5000, marginAllocationPct: 15, riskPct: 0.50, leverage: 10, refPrice: 100, stopLossPrice: 99 })` clamps risk to `<= $25.00` (`qty <= 25`).
4. `stepChase` cancels on `> 0.20%` runaway deviation without firing `IOC`; on `12_000ms` timeout with `score: 80` and `< 0.20%` deviation, cancels `GTX` and fills `LIMIT IOC` returning `{ status: 'FILLED', isMaker: false }`.
5. `closeManagedTrade` adds exit taker fee (`qty * exitPrice * 0.00055`) on `STOP_LOSS` and maker fee (`0.0002`) on `TP2`.
6. `resetSlugRuntimeCounters` clears `lastCloseAt`, `lastCloseAtBySymbol`, `lastSlAtBySymbol`, `dailyTradeCount`, `consecutiveLosses`, `cooldownUntil`, `openTrades`, and `pendingChase`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run apps/server/src/__tests__/slugsParity.test.ts`
Expected: FAIL (`evaluateEntryGate`, `isL2BookStale`, `resetSlugRuntimeCounters` not defined / old `stepChase` signature).

- [ ] **Step 3: Implement changes in `chasingExecutionEngine.ts` and `slugExecutionEngine.ts`**

1. In `apps/server/src/services/chasingExecutionEngine.ts`:
   - Set default `timeoutMs = 12_000` (keep `maxAmendments = 15`, `maxDeviationPct = 0.0020`).
   - Export `computeMakerChasePrice(side, bbo, tickSize)` implementing the existing 0-tick (spread `>= 2 * tickSize`) / 1-tick passive (spread `< 2 * tickSize`) snapped pricing and call it inside `chase()`.
   - Add optional `nowFn?: () => number` and `sleepFn?: (ms: number) => Promise<void>` constructor options (defaulting to `Date.now` and `setTimeout`).
2. In `apps/server/src/services/slugExecutionEngine.ts`:
   - Implement `isL2BookStale`, `evaluateEntryGate` (and have `canEvaluateEntry` return `this.evaluateEntryGate(...).allowed`), dynamic `accountSizeUsd * 0.005` clamp + optional `snapQuantityToStep` in `computeSizing`, `0.20%` runaway cancel + `12s` `score >= 75` `LIMIT IOC` fallback in `stepChase`, `eventBlackoutDecision` handling + exit fees in `manageOpenPosition` / `closeManagedTrade`, and export `resetSlugRuntimeCounters`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run apps/server/src/__tests__/slugsParity.test.ts apps/server/src/services/__tests__/chasingExecutionEngine.test.ts`
Expected: PASS (note: if any existing test in `chasingExecutionEngine.test.ts` explicitly asserts the old `25_000` default timeout, update that expectation to `12_000` per spec).

- [ ] **Step 5: Commit**

```powershell
git add apps/server/src/services/chasingExecutionEngine.ts apps/server/src/services/slugExecutionEngine.ts apps/server/src/__tests__/slugsParity.test.ts apps/server/src/services/__tests__/chasingExecutionEngine.test.ts
git commit -m "feat(parity): unify SlugExecutionEngine entry gate, $25 dynamic risk clamp, 12s IOC fallback, and exit fees"
```

---

### Task 3: `SlugsService` Full Preset Hydration, FIFO Tick Queue, & Unified Sizing/Chase/Reset

**Files:**
- Modify: `apps/server/src/services/slugsService.ts`
- Test: `apps/server/src/__tests__/slugsParity.test.ts`

**Interfaces:**
- Consumes: `evaluateEntryGate`, `isL2BookStale`, `stepChase(..., markPrice, bbo, vb)`, `resetSlugRuntimeCounters` (Task 2), `computeMakerChasePrice` (Task 2)
- Produces:
  - `SlugsService` constructor accepting `canOpenPropFirmTrade?: () => boolean`
  - `SlugsService.onMarketTick(symbol, markPrice, atr, bbo, depth, snapshot, nowMs, extra?)` returning `Promise<void>` serialized via per-instance FIFO `tickChains`
  - `SlugsService.initializeAllSlugs()` preserving all `ShadowVariantConfig` preset fields + `undefined` 7-pillar `pillarWeights` + backfilling unedited SQLite rows

- [ ] **Step 1: Write failing unit tests in `apps/server/src/__tests__/slugsParity.test.ts`**

Add tests asserting:
1. After `new SlugsService(db)`, `Yol 3.1` has `counterImpulseGuardPct === 0.012`, `Yol 3.2` has `symbolMinScores.XRPUSDT === 76` and `pillarWeights === undefined` (7-pillar preserved, not overwritten with 3-pillar weights).
2. Firing two concurrent `onMarketTick` calls (`BTCUSDT` and `SOLUSDT`) in the same turn processes **both** symbols sequentially on `TWIN` without dropping `SOLUSDT`.
3. `resetAll()` and `discardTwin()` clear `twinState`'s `lastCloseAt`, `lastCloseAtBySymbol`, `lastSlAtBySymbol`, `dailyTradeCount`, `consecutiveLosses`, and `cooldownUntil`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run apps/server/src/__tests__/slugsParity.test.ts`
Expected: FAIL on preset hydration (`counterImpulseGuardPct` is `undefined`, `Yol 3.2` has 3-pillar `pillarWeights`) and `twinState` counter reset.

- [ ] **Step 3: Update `apps/server/src/services/slugsService.ts`**

1. In `initializeAllSlugs()`: copy every `ShadowVariantConfig` field (`counterImpulseGuardPct`, `symbolMinScores`, `counterMomentumSellMinScore`, `beTriggerAtrMult`, `beMinPct`, `timeDecayMs`, `staleRecoveryEnabled`, `staleRecoveryBePct`, `reentryCooldownMs`, `slLockoutMs`, `oppositeExitEnabled`, `trailingGivebackEnabled`, `trailingGivebackPct`, `pillarWeights: preset.pillarWeights ? { ...preset.pillarWeights } : undefined`); if `existing && existing.edited_at !== null`, merge persisted `existing.config_json` overrides; if `existing && existing.edited_at === null`, backfill `slugs.config_json` in SQLite.
2. Add `private readonly tickChains = new Map<string, Promise<void>>()` and wrap each `tickSlugInstance` call in FIFO `.then(...)` chained by `${mode}:${st.config.variantId}` (swallowing individual errors with `.catch(() => {})` so a chain never stalls) and `await Promise.all(...)` in `onMarketTick`.
3. In `tickSlugInstance`: use `evaluateEntryGate`, `gate.weightedScore` for `shouldDeferEntryFn` and `pendingChase.score`, `isL2BookStale`, `computeMakerChasePrice` (`maxReprices: 15`, `timeoutMs: 12_000`, `anchorPrice: markPrice`, `leverage`, `tickSize`, `clusters`), `refPrice: markPrice`, `sizingBasisUsd = accountSizeUsd < 25_000 ? Math.min(acct.walletBalance, accountSizeUsd) : acct.walletBalance`, `clusters` + `useClusterTp1: Boolean(snapshot?.macroRegime)` in `computeSlTpLevels`, and `chaseRes.isMaker ?? true` in `recordFilledVirtualEntry`.
4. Call `resetSlugRuntimeCounters` in `resetAll()`, `syncTwinToCanli()`, and `discardTwin()`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run apps/server/src/__tests__/slugsParity.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add apps/server/src/services/slugsService.ts apps/server/src/__tests__/slugsParity.test.ts
git commit -m "fix(slugs): hydrate full preset fields, add FIFO tick queue, and unify sizing/chase/reset"
```

---

### Task 4: `AutoPilotManager` Single-Kernel Delegation & Full Lockout Reset

**Files:**
- Modify: `apps/server/src/services/autoPilotManager.ts`
- Test: `apps/server/src/__tests__/slugsParity.test.ts`

**Interfaces:**
- Consumes: `SlugExecutionEngine.evaluateEntryGate`, `SlugExecutionEngine.computeSizing` (Task 2)
- Produces:
  - `AutoPilotManager.onTick(symbol, markPrice)` delegating entry gating to `this.slugKernel.evaluateEntryGate(...)` when `process.env.SLUGS_ENGINE_ENABLED !== 'false'`
  - `AutoPilotManager.executeAutoEntry(...)` delegating sizing to `this.slugKernel.computeSizing(...)`, using weighted score for `IOC` fallback, and recording `0.00055` taker fee
  - `AutoPilotManager.resetAllRuntimeLocks(nowMs?: number): void`

- [ ] **Step 1: Write failing unit tests in `apps/server/src/__tests__/slugsParity.test.ts`**

Add tests asserting:
1. When `AutoPilotManager` has `consensusThreshold: 70` and `ConfluenceEngine` emits `compositeScore: 73, consensusMet: false, recommendedAction: 'BUY'`, `AutoPilotManager` enters under `SLUGS_ENGINE_ENABLED !== 'false'` (matching `TWIN`).
2. After a closed `STOP_LOSS` on `SOLUSDT`, `autoPilot.resetAllRuntimeLocks(nowMs)` clears `lastExitTime`, `lastExitTimeBySymbol`, `lastSlAtBySymbol`, `consecutiveLosses`, and `cooldownUntil`, allowing entry `15s` later.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run apps/server/src/__tests__/slugsParity.test.ts`
Expected: FAIL (`resetAllRuntimeLocks` not defined / `AutoPilotManager` still blocks on global `consensusMet === false`).

- [ ] **Step 3: Update `apps/server/src/services/autoPilotManager.ts`**

1. Add `private readonly slugKernel = new SlugExecutionEngine()` and `private lastSlAtBySymbol = new Map<string, number>()` (updated in `handlePositionClosed` when `exit_reason` is `STOP_LOSS` or `WATCHDOG_STOP_LOSS`).
2. In `onTick`, when `process.env.SLUGS_ENGINE_ENABLED !== 'false'`:
   - Compute bucket-validated `openPrice15m` from `mtfManager.getCandles(sym, '15m')` (`latest15m.time === Math.floor(nowMs / 900_000) * 900 ? latest15m.open : 0`).
   - Build transient `SlugRuntimeState` from `this.config`, `activeTrades` (mapping `status === 'PARTIALLY_CLOSED'` -> `tp1_hit: 1`), `this.filledToday`, `this.cooldownUntil`, `this.lastExitTime`, `this.lastExitTimeBySymbol`, and `this.lastSlAtBySymbol` (hydrated from post-`cycleStartedAtMs` closed `STOP_LOSS`/`WATCHDOG_STOP_LOSS` rows).
   - Call `this.slugKernel.evaluateEntryGate(transientState, snapshot, nowMs, { markPrice, openPrice15m, propFirmAllowed: true })` (after PropFirm pre-check), log `gate.blockReason` via `this.tryRecordGateBlock(...)` when `!gate.allowed`, and pass `gate.weightedScore` to `shouldDeferEntryFn` and `executeAutoEntry`.
3. In `executeAutoEntry`, when `process.env.SLUGS_ENGINE_ENABLED !== 'false'`, bypass `this.adaptiveSizingEngine` and call `this.slugKernel.computeSizing(...)` with `sizingBasisUsd`, `accountSizeUsd`, `availableBalanceUsd: account.availableBalance`, `refPrice: markPrice`, `stopLossPrice: stopLoss`, `slotMarginMultiplier`, and symbol `stepSize`; use `weightedScore` for `score >= 75` `IOC` fallback and `0.00055` taker fee rate.
4. Implement `public resetAllRuntimeLocks(nowMs: number = Date.now()): void` clearing `lastExitTime = 0`, `lastExitTimeBySymbol.clear()`, `lastSlAtBySymbol.clear()`, `oppositeConsensusBySymbol.clear()`, `oppositeFirstSeenAtBySymbol.clear()`, `peakPriceByTrade.clear()`, `worstPriceByTrade.clear()`, `consecutiveLosses = 0`, `cooldownUntil = 0`, `cycleStartedAtMs = nowMs`, and clearing persisted `autopilot_cooldown_until`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run apps/server/src/__tests__/slugsParity.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add apps/server/src/services/autoPilotManager.ts apps/server/src/__tests__/slugsParity.test.ts
git commit -m "feat(autopilot): delegate entry gate and sizing to SlugExecutionEngine and add resetAllRuntimeLocks"
```

---

### Task 5: Real L2 Depth / `15m` Wiring, Promotion Sync, & Atomic `clean-slate` Ordering

**Files:**
- Modify: `apps/server/src/index.ts`
- Modify: `apps/server/src/services/regimeChampionService.ts`
- Modify: `apps/server/src/api/routes.ts`
- Test: `apps/server/src/services/__tests__/regimeChampionService.test.ts`
- Test: `apps/server/src/api/__tests__/routes.test.ts`

**Interfaces:**
- Consumes: `SlugsService` `extra` tick fields & `canOpenPropFirmTrade` (Task 3), `AutoPilotManager.resetAllRuntimeLocks` (Task 4)
- Produces:
  - Real `orderFlowEngine.getDepth()` + bucket-validated `openPrice15m` + `clusters` + `effectivePrice` fan-out in `index.ts` gated by `SLUGS_ENGINE_ENABLED !== 'false'`
  - 60s / 1h `evaluateSlugsAutoPromotion()` routing and `setCanliVariantId` + `mapSlugConfigToAutoPilot` sync in `regimeChampionService.ts`
  - Correct post-balance-adjust reset ordering in `POST /api/admin/clean-slate`

- [ ] **Step 1: Update `apps/server/src/index.ts`, `regimeChampionService.ts`, and `routes.ts`**

1. In `apps/server/src/index.ts`:
   - Pass `canOpenPropFirmTrade: () => propFirmRiskGuard.canOpenTrade().allowed` to `new SlugsService(db, { ... })`.
   - Around lines `1012–1026`, remove the broken `as unknown` cast (`getBestBidAsk`/`getDepthSnapshot`), call `ctx.confluenceEngine.orderFlowEngine.getDepth()`, compute `hasRealL2`, `bestBid`, `bestAsk`, `updatedAt: nowMs`, bucket-validated `openPrice15m`, `clusters = ctx.confluenceEngine.liquidationEngine.projectClusters(effectivePrice, 100_000_000)`, and `eventBlackoutDecision`, and invoke `slugsService.onMarketTick(sym, effectivePrice, ...)` only when `process.env.SLUGS_ENGINE_ENABLED !== 'false'`.
   - At the 60s interval (`lines 805–811`) and 1h candle-close hook (`line 1137`), call `await regimeChampionManager.evaluateSlugsAutoPromotion()` when `process.env.SLUGS_ENGINE_ENABLED !== 'false'`.
2. In `apps/server/src/services/regimeChampionService.ts`:
   - In `initializeActiveRegime()` and `switchRegime()`, when `process.env.SLUGS_ENGINE_ENABLED !== 'false'` and `this.deps.slugsService` is present, call `this.deps.slugsService.setCanliVariantId(targetYol, champId)` and apply `mapSlugConfigToAutoPilot(slugCfg)` to `AutoPilotManager`.
3. In `apps/server/src/api/routes.ts` (`POST /api/admin/clean-slate`):
   - Run `adjustBybitDemoUsdt(ctx, 5005, true)` and refresh `walletBalance` + `autoPilotManager` balance **first**, then `autoPilotManager.resetAllRuntimeLocks(nowMs)` + `clearPropFirmBlock()`, then `slugsService.resetAll()`, and **finally** `parityRadarService.onPromotionOrYolSwitch()`.

- [ ] **Step 2: Build server and run verification tests**

Run: `npm --workspace=@tradeos/server run build; if ($?) { npx vitest run apps/server/src/services/__tests__/regimeChampionService.test.ts apps/server/src/api/__tests__/routes.test.ts apps/server/src/api/__tests__/propFirmRoutes.test.ts }`
Expected: PASS (`Exit code: 0`).

- [ ] **Step 3: Commit**

```powershell
git add apps/server/src/index.ts apps/server/src/services/regimeChampionService.ts apps/server/src/api/routes.ts
git commit -m "fix(server): wire real L2 depth and 15m bucket open to Slugs, sync Yol promotions, and fix clean-slate order"
```

---

### Task 6: Dual-Runner End-to-End Live vs. `TWIN` Parity Test Suite

**Files:**
- Modify: `apps/server/src/__tests__/slugsParity.test.ts`

**Interfaces:**
- Consumes: `AutoPilotManager` (Task 4), `ChasingExecutionEngine` with injectable clock (Task 2), `SlugsService` (Task 3), `VirtualBroker` (Task 1)
- Produces: 5 dual-runner parity scenarios verifying Live (`AutoPilotManager` on `VirtualBroker`) === `SlugsService (TWIN)` on identical tick streams

- [ ] **Step 1: Add the 5 dual-runner parity scenarios to `apps/server/src/__tests__/slugsParity.test.ts`**

Create a shared helper that instantiates `AutoPilotManager` (backed by a `VirtualBroker` + `ChasingExecutionEngine` with virtual clock) and `SlugsService (TWIN)` (backed by its `VirtualBroker`) with identical `Yol 3.1` config and `$5,000` balance, and verify exact match on:
1. **Scenario 1 — Monotonic Drop `IOC` Fallback (`weightedScore >= 75`)**: Both place `GTX`, time out at `12s`, fill `LIMIT IOC` on `SOLUSDT SELL` with matching `qty`, `stop_loss`, `tp1`, `tp2`, and `0.055%` taker fee.
2. **Scenario 2 — Neutral `WAIT` With `BEARISH` Bias & Non-Impulse `blockReason` / `eventBlackoutActive`**: Both open `0` trades.
3. **Scenario 3 — `15m` `counterImpulseGuardPct` (`1.2%`) + Stale Bucket**: Both block `SELL` during a `+1.4%` current-bucket rally, and both allow when the `15m` candle timestamp is from the previous bucket (`openPrice15m = 0`).
4. **Scenario 4 — Stale L2 BBO (`> 0.15%` mid divergence)**: Both abort chase placement (`0` trades).
5. **Scenario 5 — Post-SL Clean-Slate Reset (`+15s` signal)**: After a `STOP_LOSS`, `resetAllRuntimeLocks` + `resetAll()` unlocks both so a `+15s` signal opens identically on both Live and `TWIN`.

- [ ] **Step 2: Run full parity & server test suite**

Run: `npx vitest run apps/server/src/__tests__/slugsParity.test.ts apps/server/src/services/__tests__/regimeChampionService.test.ts apps/server/src/services/__tests__/chasingExecutionEngine.test.ts apps/server/src/api/__tests__/propFirmRoutes.test.ts apps/server/src/api/__tests__/routes.test.ts`
Expected: PASS (100% green).

- [ ] **Step 3: Commit**

```powershell
git add apps/server/src/__tests__/slugsParity.test.ts
git commit -m "test(parity): add 5 dual-runner Live vs TWIN end-to-end parity scenarios"
```

---

### Task 7: Web UI Parity Contract Banner & Permanent Rules / Skills Guardrails

**Files:**
- Modify: `apps/web/src/components/ShadowArenaPanel.tsx`
- Modify: `AGENTS.md`
- Modify: `.agents/skills/trade-quant-audit/SKILL.md`
- Modify: `.agents/skills/kronos-quant-lab/SKILL.md`
- Modify: `.agents/skills/nasreddin-tusi/SKILL.md`
- Modify: `.agents/skills/mikayil-musfiq/SKILL.md`
- Modify: `.agents/skills/qutb-testi/SKILL.md`

**Interfaces:**
- Consumes: `parityRadar` state in `ShadowArenaPanel.tsx`
- Produces: Persistent Parity Contract strip in `ShadowArenaPanel.tsx` + Single-Kernel Parity Rule across `AGENTS.md` and all 5 quant/audit skills

- [ ] **Step 1: Add compact Parity Contract reminder strip to `apps/web/src/components/ShadowArenaPanel.tsx`**

Directly beneath the `Slugs` top header bar adjacent to the `ParityRadar` badge, render a compact banner displaying:
`"Ortaq Mühərrik Qaydası: Bütün variantlar öz parametrləri ilə eyni SlugExecutionEngine nüvəsində işləyir; CANLI sətri birbaşa virtual TWIN nəticəsini göstərir və CANLI–TWIN sapması > $15 olarsa avtomatik dəyişmə dondurulur."`

- [ ] **Step 2: Add the Single-Kernel Live & Slugs Parity Rule to `AGENTS.md` and all 5 quant/audit skills**

1. In `AGENTS.md`, add a top-level section **"Single-Kernel Live & Slugs Parity Rule (`SlugExecutionEngine`)"** requiring all entry, pillar weighting, SL/TP, sizing, chase/`IOC`, cooldown, and exit changes to be implemented in `SlugExecutionEngine` (plus `SlugConfig` + `mapSlugConfigToAutoPilot` if per-variant) — never solely in `AutoPilotManager` — and requiring `npx vitest run apps/server/src/__tests__/slugsParity.test.ts` to pass before commit/deploy.
2. Embed the matching pre-flight/post-edit parity check in `.agents/skills/trade-quant-audit/SKILL.md`, `kronos-quant-lab/SKILL.md`, `nasreddin-tusi/SKILL.md`, `mikayil-musfiq/SKILL.md`, and `qutb-testi/SKILL.md`.

- [ ] **Step 3: Run full workspace build & static typecheck**

Run: `npm --workspace=@tradeos/shared run build; if ($?) { npm --workspace=@tradeos/server run build }; if ($?) { npm --workspace=@tradeos/web run build }; if ($?) { npm run check }`
Expected: PASS (`Exit code: 0`, 0 TypeScript errors across all workspaces).

- [ ] **Step 4: Commit**

```powershell
git add apps/web/src/components/ShadowArenaPanel.tsx AGENTS.md .agents/skills/trade-quant-audit/SKILL.md .agents/skills/kronos-quant-lab/SKILL.md .agents/skills/nasreddin-tusi/SKILL.md .agents/skills/mikayil-musfiq/SKILL.md .agents/skills/qutb-testi/SKILL.md
git commit -m "docs(parity): add UI Parity Contract banner and Single-Kernel parity rules to AGENTS.md and quant skills"
```
