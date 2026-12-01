# TradeOS v2.20 — Dual-Horizon Forward-Looking Quant & Telemetry Overhaul

*   **Author:** fxbluster
*   **Status:** Implemented
*   **Date:** 2026-12-01

--------------------------------------------------------------------------------

## Overview

TradeOS currently operates in a mixed-timeframe loop where directional macro/structure pillars use `15m`/`1h` data, while `AutoPilotManager` stop-loss/take-profit sizing (`getAtr` callback) and `MOMENTUM_RVOL` (`calculateIndicators`) run on `1m` candles. Because `1m` ATR is small (`0.1%–0.2%`), `computeSlTpLevels` repeatedly clamps to the `0.50%` SL floor, while `AdaptiveSizingEngine` sizes solely by margin allocation (`5%–30%` of wallet, yielding `$2,500–$15,000` notional at `10x` leverage regardless of SL width), and `manageOpenPosition` exits prematurely on `1m` order-flow noise (`OPPOSITE_CONFLUENCE_REVERSAL`), causing round-trip commissions (`0.07%`, `$4.76–$7.39`) to exceed gross PnL.

This design transitions TradeOS into the **v2.20 era** by separating **horizon forecasting** (`30–60 minute` directional edge on `15m`/`1h` pillars, `15m ATR` risk sizing with explicit `1%` wallet-risk notional capping, and `AlphaRegistry` / `StrategyDecayEngine` alignment) from **sniper entry execution** (`OrderFlow L2` + `1m` maker chasing), while unifying the `DecisionLogRecord` / `SizingTelemetrySnapshot` schema and updating workspace quant skills (`.agents/skills/trade-quant-audit/SKILL.md`).

## The Problem

1. **Timeframe Mismatch in Risk & Momentum (`1m` vs `15m`):**
   - `index.ts` passes `1m` `calculateIndicators(candles, 0.01)` into `ConfluenceEngine` (`MOMENTUM_RVOL`), `DecisionAuditService`, `PillarAttributionService`, and the `AutoPilotManagerOptions.getAtr` callback.
   - `computeSlTpLevels` clamps to `minSlPct = 0.005` (`0.50%`) and `0.30%` `TP1` targets where `0.07%`–`0.10%` fees consume `23%–33%` of gross profit.
2. **Margin-Only Sizing:**
   - `AdaptiveSizingEngine.calculateSizing()` allocates `5%–30%` margin (`$2,500–$15,000` notional at `10x`) without a `riskUsd / slDistPct` cap, so widening SL alone does not shrink position size or fee drag.
3. **Production Scoring Owned by `AlphaRegistry` & `StrategyDecayEngine`:**
   - `CALIBRATED_CONFLUENCE_WEIGHTS` only runs in the legacy fallback; production `compositeScore` comes from `AlphaRegistry` (which lacks `MOMENTUM_RVOL` / `SENTIMENT_MACRO` and whose weights are overwritten on `IDLE` by `StrategyDecayEngine`).
4. **Hyperactive Early Exit (`OPPOSITE_CONFLUENCE_REVERSAL`) & Skill/Telemetry Gaps:**
   - After `120s`, `30s` of opposite `60s` order-flow flicker triggers a market close (`0.05%` taker fee), locking in `-$4` to `-$7` fee losses on negligible (`-$0.35`) price movement.
   - `SizingTelemetrySnapshot` and `.agents/skills/trade-quant-audit/SKILL.md` lack `horizonMode`, `atr15m`, and `expectedFeeToTp1Pct` audit checks.

## Goals

*   **G1 — 30–60m Forward-Looking Sizing & Targets:** Base `AutoPilotManagerOptions.getAtr`, `MOMENTUM_RVOL`, `LIQ_CLUSTERS`, `DecisionAuditService`, and `PillarAttributionService` on `15m` indicators/ATR; set `minSlPct = 1.00%`, `TP1 >= 1.00%` (`>= 1:1` R:R), and `TP2 >= 2.20%`; add risk-based notional capping (`min(marginAllocNotional, (walletBalance * 0.01) / slDistPct)`) so `$5,000` wallet `1%` risk (`$50`) caps notional to `~$4,000–$5,000` (`$2.80–$3.50` fees) and fee-to-TP1 ratio stays at `7%–10%`.
*   **G2 — Dual-Horizon Signal Separation (`AlphaRegistry` + Fallback):** Align `AlphaRegistry` + `StrategyDecayEngine` priors and `CALIBRATED_CONFLUENCE_WEIGHTS` (all weights `>= 0.05` to respect `MIN_CALIBRATED_WEIGHT = 0.05`) to give `MACRO_REGIME (1h, 25%)`, `NATIVE_SMC (15m, 22%)`, `MOMENTUM_RVOL (15m, 14%)`, and `LIQ_CLUSTERS (10%)` `71%` weight, while scoping `CVD_ABSORPTION (14%)`, `ORDER_FLOW_L2 (10%)`, and `SENTIMENT_MACRO (5%)` to `29%` entry/sentiment timing.
*   **G3 — Patient Exit Discipline:** Raise `OPPOSITE_CONFLUENCE_REVERSAL` minimum hold guard from `120s` to `480s` (`8m`), require `>= 78` opposite score sustained for `60s`, and enforce a `0.15%` deadband unless `15m NATIVE_SMC` or `1h MACRO_REGIME` flipped.
*   **G4 — Complete Telemetry, Logging & Skills for v2.20:** Extend `SizingTelemetrySnapshot` and `FactorEvaluationContext` (`packages/shared/src/contracts.ts`), align `DecisionAuditService` (`DecisionLogRecord`, `FACTOR_DISPLAY_NAMES`) and `TradeJournalPanel` (`v2.20` era divider), and update `.agents/skills/trade-quant-audit/SKILL.md`.

## Non-Goals

*   **NG1:** Multi-day swing trading (`4h`/`1d` holds); the target horizon remains intraday `30–60 minutes` (bounded by `STALE_RECOVERY_EXIT` / `TIME_DECAY_EXIT`).
*   **NG2:** Changing the exchange adapter or Upcomers `$50K` PropFirm limits (`$1,250` daily, `$2,500` trailing, `$250` `clampEntryQuantity` in `propFirmRiskGuard.ts` — a `$50` real risk trade corresponds to `$500` scaled PropFirm impact, well under the `$1,250` daily halt).
*   **NG3:** Rewriting the TradingView/Lightweight-Charts UI layout.

## Resolved Decisions

*   **Version Naming (`v2.20`):** Adopted `v2.20` (monotonic after `v2.14`).
*   **SL / TP1 / TP2 Calibration:** Locked `minSlPct = 0.010` (`1.00%`), `TP1 >= 1.00%` (`max(1.0 * effectiveAtr, anchorPrice * 0.010)` for `>= 1:1` R:R), and `TP2 >= 2.20%` (`max(2.5 * effectiveAtr, Math.abs(tp1 - anchorPrice) * 2, anchorPrice * 0.022)`).

## Critical User Journeys (CUJs)

### CUJ 1: Forward-Looking 15m Signal + 1m Sniper Entry
*   **Given**: `AutoPilotManager` is armed in `LOCAL_PAPER` or `BINANCE_DEMO` mode with `15m` and `1h` candles synced from Binance Mainnet.
*   **When**: `1h MACRO_REGIME`, `15m NATIVE_SMC`, `15m MOMENTUM_RVOL`, and `LIQ_CLUSTERS` align on a `30–60m` directional bias (`>= 68` score) and `ORDER_FLOW_L2`/`CVD` confirm entry timing.
*   **Then**: `computeSlTpLevels` uses `15m ATR(14)` with `1.00%` SL floor, risk-based notional capping (`(walletBalance * 0.01) / slDistPct`) sizes the trade to `~$4,000–$5,000` (`$2.80–$3.50` round-trip fee), and executes a Maker Limit Chase entry.

### CUJ 2: Noise-Resistant Open Position Management
*   **Given**: A position is open for `< 8 minutes` and experiences a brief `1m` pullback (`-0.15%`) with transient `60s` opposite order-flow.
*   **When**: `manageOpenPosition` evaluates `OPPOSITE_CONFLUENCE_REVERSAL`.
*   **Then**: The trade is NOT closed prematurely for a fee loss; it remains protected by the wider `1.00%+` SL until either `TP1` (`1.00%+`) is reached, `8m+` sustained thesis reversal (`>= 78` for `60s`) occurs, or `STALE_RECOVERY_EXIT` / `TIME_DECAY_EXIT` triggers.

### CUJ 3: v2.20 Telemetry, Logging & Quant Audit
*   **Given**: Trades and blocked setups run under `v2.20`.
*   **When**: The operator inspects `DecisionLogRecord` / `Agent Logları`, `TradeJournalPanel`, or runs the `trade-quant-audit` skill.
*   **Then**: Every entry's `sizingBreakdownJson` logs `horizonMode: 'DUAL_15M_1M'`, `atr15m`, `slPct`, `tp1Pct`, and `expectedFeeToTp1Pct` cleanly post-fill.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### 1. Dual-Horizon Separation (`15m/1h` Forecast vs `1m/OrderFlow` Execution)

```text
  Binance Mainnet WS (fstream.binance.com)
   ├── 1h & 15m Candles ──▶ MACRO_REGIME (25%) + NATIVE_SMC (22%) + MOMENTUM_RVOL (14%) + LIQ_CLUSTERS (10%)
   │                         └── [71% Forward-Looking 30–60m Core + 15m ATR(14) Risk Sizing]
   └── 1m / L2 / aggTrade ─▶ CVD_ABSORPTION (14%) + ORDER_FLOW_L2 (10%) + SENTIMENT_MACRO (5%)
                             └── [29% Sniper Entry Trigger, Maker Limit Chasing (0.02% fee) & Sentiment]
```

1. **15m ATR & 15m Momentum Feed (`apps/server/src/index.ts`, `confluenceEngine.ts`):**
   - Guard warmup: compute `ind15m = candles15m.length >= 15 ? calculateIndicators(candles15m, 0.01) : null`.
   - Pass `indicators15m: ind15m` into `ConfluenceEngine.evaluate(...)` and `FactorEvaluationContext` so `MOMENTUM_RVOL` uses `ind15m` whenever `Boolean(ind15m && ind15m.rsi14 !== null && ind15m.macd !== null)`, falling back to `1m` `indicators` during bars `15..34` while `15m` MACD warms up.
   - Update `AutoPilotManagerOptions.getAtr(sym)`, `DecisionAuditService.evaluateSnapshot(...)`, and `PillarAttributionService.evaluateTick(...)` to consume `ind15m?.atr14 ?? ind1m?.atr14 ?? (markPriceMap.get(sym) || 100) * 0.005`.
   - Update `effectiveLiqAtr14` in `confluenceEngine.ts` to prioritize `atr14ForNoiseBand` (`15m` ATR) ahead of `indicators?.atr14` (`1m` ATR). Keep `buildCockpitState` / UI chart indicators on `1m` for live candle display.
2. **Production `AlphaRegistry` + `StrategyDecayEngine` + Fallback Weights (`factors/*`, `symbolQuantRegistry.ts`, `confluenceEngine.ts`, `index.ts`):**
   - Create `MomentumRvolFactor` (`apps/server/src/quant/factors/momentumRvolFactor.ts`) and `SentimentMacroFactor` (`apps/server/src/quant/factors/sentimentMacroFactor.ts`) implementing `IAlphaFactor` (exported via `apps/server/src/quant/factors/index.ts`), and extend `FactorEvaluationContext` (`contracts.ts`) with `indicators15m?: TechnicalSummary | null` and `sentimentEvaluation?: SentimentEvaluation | null`.
   - Set all weights `>= 0.05` (matching `MIN_CALIBRATED_WEIGHT = 0.05` in `alphaRegistry.ts` and `strategyDecayEngine.ts`): `MACRO_REGIME: 0.25`, `NATIVE_SMC: 0.22`, `MOMENTUM_RVOL: 0.14`, `LIQ_CLUSTERS: 0.10`, `CVD_ABSORPTION: 0.14`, `ORDER_FLOW_L2: 0.10`, `SENTIMENT_MACRO: 0.05` (`71%` core / `29%` entry-sentiment).
   - Replace `FundingArbitrageFactor` and `CrossExchangeSweepFactor` in `SymbolQuantRegistry` (`symbolQuantRegistry.ts`) and `StrategyDecayEngine` (`index.ts:357-363`) with `MomentumRvolFactor (0.14)` and `SentimentMacroFactor (0.05)`, and update `CALIBRATED_CONFLUENCE_WEIGHTS` (`confluenceEngine.ts`) identically.
3. **Risk-Based Notional Cap + Wider SL/TP Geometry (`autoPilotManager.ts`):**
   - In `computeSlTpLevels`: set `minSlPct = 0.010` (`1.00%`), `minTp1Dist = Math.max(0.8 * effectiveAtr, anchorPrice * 0.010)`, `tp1` reward = `Math.max(1.0 * effectiveAtr, anchorPrice * 0.010)`, and `tp2` reward = `Math.max(2.5 * effectiveAtr, Math.abs(tp1 - anchorPrice) * 2, anchorPrice * 0.022)`.
   - In `executeAutoEntry`: compute `slDistPct = Math.abs(refPrice - stopLoss) / refPrice`; set `targetRiskUsd = walletBalance * 0.01` (`$50` real risk on `$5,000`), and cap `desiredNotional = Math.min(marginAllocNotional, targetRiskUsd / slDistPct)` (so `$50 / 0.010 = $5,000` max notional, `~$2.80–$3.50` fee).
   - Decouple `takePartialProfit(0.5)` from `Auto-Breakeven` (`0.85%`) so `Auto-BE` at `Math.max(1.8 * atr, trade.entry_price * 0.0085)` only moves SL to `minNetProfitSl` (`0.35%`) while letting exchange `TP1` (`1.00%`) handle the 50% partial fill. Set `minTrailActivationMfe` (`getTrailingStopState` and `manageOpenPosition`) to `Math.max(2.5 * atr, trade.entry_price * 0.011)` (`1.10%`, strictly above `TP1`), `postTp1Sl` (allowing tightening even if `is_breakeven === 1` when `currentSl` is worse than `postTp1Sl`) and `STALE_RECOVERY_EXIT` `feeSafeBePrice` to `0.12%` (`1.0012` / `0.9988`), and `STALE_RECOVERY_EXIT` fallback `slDist` to `trade.entry_price * 0.010`.
4. **Patient Open-Position Exits (`autoPilotManager.ts`):**
   - Set `oppositePersistenceMs = 60_000` (`60s`), minimum hold guard = `480_000ms` (`8m`), and `minOppositeConviction = 78` (removing the dead `< 180_000` ternary).
   - Skip `OPPOSITE_CONFLUENCE_REVERSAL` when `Math.abs(profitPerUnit) < trade.entry_price * 0.0015` **unless** `macroFlipped || smcFlipped`, where:
     - `macroFlipped = (trade.side === 'BUY' && snapshot.macroRegime === 'MACRO_BEARISH') || (trade.side === 'SELL' && snapshot.macroRegime === 'MACRO_BULLISH')` (`RANGING` / `DEGRADED` do not count as flipped);
     - `smcFlipped = smcPillar?.confirmed === true && smcPillar.bias === oppositeBias`.
   - When skipped by the `0.15%` deadband, reset `oppositeFirstSeenAtBySymbol` and `oppositeConsensusBySymbol` so the `60s` confirmation must re-accrue if price later leaves the deadband.

### 2. Telemetry, Logging & Quant Skills Hygiene (`v2.20` Era)

1. **Typed Telemetry & Post-Fill Anchoring (`packages/shared/src/contracts.ts`, `autoPilotManager.ts`):**
   - Extend `SizingTelemetrySnapshot` with optional fields: `horizonMode?: 'DUAL_15M_1M'`, `atr15m?: number`, `slPct?: number`, `tp1Pct?: number`, `expectedFeeToTp1Pct?: number` (stored as percentage points, e.g. `slPct = 1.00`, `tp1Pct = 1.00`, `expectedFeeToTp1Pct = Number(((0.07 / tp1Pct) * 100).toFixed(2))` = `7.00`).
   - Re-compute `sizingBreakdownJson` post-fill in **both** the `chasingExecutionEngine` branch (`effectivePrice`, `anchoredStopLoss`, `anchoredTp1`) and the `else` (`MARKET`) branch (`fillEntryPrice`, `stopLoss`, `tp1`) before inserting `DecisionLogRecord` / emitting `POSITION_ENTERED`.
2. **Shadow Alignment (`apps/server/src/services/decisionAuditService.ts`):**
   - In `DecisionAuditService.evaluateSnapshot(snapshot, atr, markPrice)`, clamp `shadow_sl` and `shadow_tp` distance to `Math.max(1.5 * atr, markPrice * 0.010)` so blocked-setup shadow evaluations match live `v2.20` `1.00%` brackets, and add `MOMENTUM_RVOL` and `SENTIMENT_MACRO` to `FACTOR_DISPLAY_NAMES`.
3. **Quant Audit Skill (`.agents/skills/trade-quant-audit/SKILL.md`):**
   - Add `v2.20 Dual-Horizon & Fee-Drag Audit` checklist: `fees_usd / |gross_pnl|` alert (`> 0.35`), `15m ATR` & `SL >= 1.00%` verification, `OPPOSITE_CONFLUENCE_REVERSAL` hold-time floor (`>= 480s`), and `AlphaRegistry` `15m`/`1h` IC/IR health.
4. **Journal Era Divider (`apps/web/src/components/TradeJournalPanel.tsx`):**
   - Prepend `v2.20` to `STRATEGY_MILESTONES` following the existing convention (Azerbaijani `summary`, UTC+4 `timeLabel`, deploy `timestampMs`).

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A: Pure `1h` Swing Engine (Drop `1m` & `OrderFlow` Entirely)
*   **Pros**: Maximum noise immunity; very low trade frequency and minimal fee drag (`< 3%` of TP1).
*   **Cons**: Slow entry fills, missed intraday reversals, and idle capital during range-bound sessions; `OrderFlowEngine` and `ChasingExecutionEngine` lose their edge.
*   **Reason for Rejection**: Rejected by author: the goal is a `30–60 minute` intraday horizon with precise `1m`/L2 entry timing, not multi-hour or multi-day swing holding.

### Alternative B: Keep `1m` ATR Sizing and Only Raise `OPPOSITE_CONFLUENCE_REVERSAL` Hold Guard
*   **Pros**: Minimal 1-line change in `AutoPilotManager`.
*   **Cons**: `1m` ATR still forces `computeSlTpLevels` onto the `0.50%` SL floor (`$10,000` notional, `$7` fees) and `MOMENTUM_RVOL` still fires on `1m` noise, so trades continue getting stopped out by normal `15m` volatility.
*   **Reason for Rejection**: Rejected by author: fixing exit patience without fixing `15m` ATR sizing, risk-based notional capping, and `15m` momentum leaves the root cause of oversized notional and fee drag intact.

### Alternative C: Raise Maker-Only Exit (`POST_ONLY` Limit Close) on Reversals
*   **Pros**: Saves `0.03%` per exit (`0.02%` maker vs `0.05%` taker).
*   **Cons**: On fast adverse reversals (`OPPOSITE_CONFLUENCE_REVERSAL`), resting limit exits risk non-fill and larger slippage losses.
*   **Reason for Rejection**: Rejected by author: safety exits must remain guaranteed Market/Taker fills; fee drag is solved by risk-capped notional (`~$4,000–$5,000`) and reducing premature exits rather than risking unfilled emergency exits.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Warmup & Fallback:** On server boot, if `mtfManager.getCandles(sym, '15m')` has `< 15` bars (for ATR) or `< 34` bars (where `ind15m.macd === null`), `getAtr` and `evaluateMomentumRvol` / `MomentumRvolFactor` fall back to `1m` indicators until `15m` warmup completes.
*   **PropFirm Compliance:** Upcomers `$50K` limits remain unchanged (`$1,250` daily, `$2,500` trailing, `$250` `clampEntryQuantity`); `targetRiskUsd = walletBalance * 0.01` (`$50` real = `$500` scaled) remains under half of the `$1,250` daily halt.
*   **Rollback:** Weight and SL/TP floor constants are isolated in `confluenceEngine.ts`, `symbolQuantRegistry.ts`, and `autoPilotManager.ts`. Rollback is triggered if live telemetry over `7` consecutive closed trades shows negative net expectancy or `< 1` trade per `24h` across the watchlist.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `packages/shared/src/contracts.ts` (Modify)
*   **Type / Scope**: Shared TypeScript contracts.
*   **Proposed Changes**:
    - Extend `SizingTelemetrySnapshot` with optional fields: `horizonMode?: 'DUAL_15M_1M'`, `atr15m?: number`, `slPct?: number`, `tp1Pct?: number`, `expectedFeeToTp1Pct?: number`.
    - Extend `FactorEvaluationContext` with `indicators15m?: TechnicalSummary | null` and `sentimentEvaluation?: { score: number; bias: ConfluenceBias; confirmed: boolean; valueText: string } | null`.

#### 2. `apps/server/src/quant/factors/momentumRvolFactor.ts`, `sentimentMacroFactor.ts`, & `index.ts` (Create / Modify)
*   **Type / Scope**: `IAlphaFactor` implementations for `AlphaRegistry`.
*   **Proposed Changes**:
    - Create `MomentumRvolFactor` (`id: 'MOMENTUM_RVOL'`, `defaultWeight: 0.14`, `halfLifeMs: 1_800_000`): computes normalized `rawAlpha` / `confidence` from `context.indicators15m` when `Boolean(context.indicators15m && context.indicators15m.rsi14 !== null && context.indicators15m.macd !== null)`, else falls back to `context.indicators`.
    - Create `SentimentMacroFactor` (`id: 'SENTIMENT_MACRO'`, `defaultWeight: 0.05`, `halfLifeMs: 3_600_000`): converts `context.sentimentEvaluation` (`score`, `bias`, `confirmed`) into normalized `rawAlpha` / `confidence`.
    - Export both from `apps/server/src/quant/factors/index.ts`.

#### 3. `apps/server/src/index.ts` (Modify)
*   **Type / Scope**: Server orchestration & market-data wiring.
*   **Proposed Changes**:
    - Compute `ind15m = candles15m.length >= 15 ? calculateIndicators(candles15m, 0.01) : null` in `onMarkPrice`.
    - Pass `indicators15m: ind15m` to `ctx.confluenceEngine.evaluate(...)`.
    - Pass `atr15m = ind15m?.atr14 ?? ind?.atr14 ?? (markPriceMap.get(sym) || event.markPrice || 100) * 0.005` into `decisionAuditService.evaluateSnapshot(...)`, `pillarAttributionService.evaluateTick(...)`, and `AutoPilotManagerOptions.getAtr(sym)`.
    - Update `StrategyDecayEngine` `registerFactor` priors (`index.ts:357-363`) to: `MACRO_REGIME: 0.25`, `NATIVE_SMC: 0.22`, `MOMENTUM_RVOL: 0.14`, `LIQ_CLUSTERS: 0.10`, `CVD_ABSORPTION: 0.14`, `ORDER_FLOW_L2: 0.10`, `SENTIMENT_MACRO: 0.05`.

#### 4. `apps/server/src/quant/confluenceEngine.ts` & `apps/server/src/quant/symbolQuantRegistry.ts` (Modify)
*   **Type / Scope**: 7-pillar quant confluence & live `AlphaRegistry` factor wiring.
*   **Proposed Changes**:
    - Update `CALIBRATED_CONFLUENCE_WEIGHTS` to `{ MACRO_REGIME: 0.25, NATIVE_SMC: 0.22, MOMENTUM_RVOL: 0.14, LIQ_CLUSTERS: 0.10, CVD_ABSORPTION: 0.14, ORDER_FLOW_L2: 0.10, SENTIMENT_MACRO: 0.05 }`.
    - Accept `indicators15m?: TechnicalSummary | null` on `ConfluenceMarketData`; in `evaluateMomentumRvol`, prefer `indicators15m` when `Boolean(indicators15m && indicators15m.rsi14 !== null && indicators15m.macd !== null)`, else fall back to `1m` `indicators`.
    - Pass `indicators15m` and `sentimentEvaluation` into `AlphaRegistry` `FactorEvaluationContext` in `ConfluenceEngine.evaluate`.
    - In `effectiveLiqAtr14`, prioritize `atr14ForNoiseBand` (`15m` ATR) ahead of `indicators?.atr14`.
    - In `symbolQuantRegistry.ts`, replace `FundingArbitrageFactor` and `CrossExchangeSweepFactor` with `MomentumRvolFactor` (`0.14`) and `SentimentMacroFactor` (`0.05`).

#### 5. `apps/server/src/services/autoPilotManager.ts` (Modify)
*   **Type / Scope**: Autonomous execution, sizing & open-position management.
*   **Proposed Changes**:
    - In `computeSlTpLevels`: set `minSlPct = 0.010`, `minTp1Dist = Math.max(0.8 * effectiveAtr, anchorPrice * 0.010)`, `tp1` reward = `Math.max(1.0 * effectiveAtr, anchorPrice * 0.010)`, and `tp2` reward = `Math.max(2.5 * effectiveAtr, Math.abs(tp1 - anchorPrice) * 2, anchorPrice * 0.022)`.
    - In `executeAutoEntry`: cap `desiredNotional = Math.min(marginAllocNotional, (walletBalance * 0.01) / slDistPct)` and rebuild `sizingBreakdownJson` post-fill in both `chasingExecutionEngine` and `MARKET` (`else`) branches with anchored `slPct`, `tp1Pct`, `atr15m`, `horizonMode: 'DUAL_15M_1M'`, and `expectedFeeToTp1Pct`.
    - In `manageOpenPosition` & `getTrailingStopState`: decouple `takePartialProfit(0.5)` from `Auto-Breakeven` (`Math.max(1.8 * atr, trade.entry_price * 0.0085)` moves SL to `minNetProfitSl` only), set `minTrailActivationMfe` to `Math.max(2.5 * atr, trade.entry_price * 0.011)`, `postTp1Sl` and `STALE_RECOVERY_EXIT` `feeSafeBePrice` to `0.12%` (`1.0012` / `0.9988`), and `STALE_RECOVERY_EXIT` fallback `slDist` to `trade.entry_price * 0.010`.
    - Set `oppositePersistenceMs = 60_000`, minimum hold guard = `480_000ms`, `minOppositeConviction = 78`, and apply the `0.15%` deadband unless `macroFlipped || smcFlipped` (resetting `oppositeFirstSeenAtBySymbol` / `oppositeConsensusBySymbol` when skipped).

#### 6. `apps/server/src/services/decisionAuditService.ts` (Modify)
*   **Type / Scope**: Shadow evaluation & `DecisionLogRecord` logging.
*   **Proposed Changes**:
    - In `evaluateSnapshot(snapshot, atr, markPrice)`, clamp `shadow_sl` and `shadow_tp` distance to `Math.max(1.5 * atr, markPrice * 0.010)`.
    - Add `MOMENTUM_RVOL` and `SENTIMENT_MACRO` to `FACTOR_DISPLAY_NAMES`.

#### 7. `.agents/skills/trade-quant-audit/SKILL.md` (Modify)
*   **Type / Scope**: Workspace quant audit skill.
*   **Proposed Changes**:
    - Add a `v2.20 Dual-Horizon & Fee-Drag Audit` section covering: `fees_usd / |gross_pnl|` ratio (`> 0.35` alert), `15m ATR` & `SL >= 1.00%` verification, `OPPOSITE_CONFLUENCE_REVERSAL` hold-time floor (`>= 480s`), and `AlphaRegistry` `15m`/`1h` IC/IR health.

#### 8. `apps/web/src/components/TradeJournalPanel.tsx` & `apps/web/src/components/__tests__/TradeJournalPanel.test.tsx` (Modify)
*   **Type / Scope**: UI Journal milestone & unit test.
*   **Proposed Changes**:
    - Prepend `v2.20` to `STRATEGY_MILESTONES` (Azerbaijani `summary`, UTC+4 `timeLabel`, deploy `timestampMs`) and update the collapsed milestone count assertion in `TradeJournalPanel.test.tsx`.

#### 9. `apps/server/src/services/__tests__/autoPilotManager.test.ts` & `apps/server/src/quant/__tests__/confluenceEngine.test.ts` (Modify)
*   **Type / Scope**: Unit tests.
*   **Proposed Changes**:
    - Update existing `autoPilotManager.test.ts` assertions impacted by the new thresholds (`L343` `1.006` BE, `L350–406` `130s/35s` opposite exit, `L1103–1135` `99.5` SL floor; `L257` `tp2=103.75` remains passing) and add tests for `minSlPct = 0.010`, `TP1 >= 1.00%`, risk-based notional cap, `480s / 78 / 60s` opposite-exit guard, `15m` momentum preference, `MomentumRvolFactor`, `SentimentMacroFactor`, and `horizonMode: 'DUAL_15M_1M'` in `sizingBreakdownJson`.

### Verification Plan

*   **Compilation/Build**: `npm run build` (`@tradeos/shared`, `@tradeos/server`, `@tradeos/web`) must exit `0`.
*   **Unit & Integration Tests**: `npm run check` (`tsc --noEmit && vitest run`) must pass all 70+ test files with zero failures.
*   **Live Production Verification**: Deploy to Railway, confirm `[SUCCESS]` and `GET /api/health` (`HEALTHY`), and verify in the next live trade's `sizingBreakdownJson` / `DecisionLogRecord` that `SL >= 1.00%`, `TP1 >= 1.00%`, `horizonMode === 'DUAL_15M_1M'`, and the `v2.20` divider renders in Trade Journal.

--------------------------------------------------------------------------------

*Drafted with EGM*
