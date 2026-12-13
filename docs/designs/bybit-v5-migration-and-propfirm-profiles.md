# TradeOS-v2: Full Migration to Bybit V5 & Configurable Prop-Firm Profiles

*   **Author:** fxbluster
*   **Status:** Approved
*   **Date:** 2026-12-13

--------------------------------------------------------------------------------

## Overview

This design migrates TradeOS-v2's live market data ingestion, order execution, 1-second market recorder, Shadow Arena, and prop-firm risk tracking from Binance-only coupling to Bybit V5 USDT Perpetuals (`BYBIT_TESTNET` / `BYBIT_LIVE`), while preserving `LOCAL_PAPER` and `BINANCE_DEMO` support and introducing configurable Prop-Firm profiles (`HYROTRADER_2STEP`, `HYROTRADER_1STEP`, `CFT_2STEP`, and `UPCOMERS_50K`).

## The Problem

TradeOS-v2 is currently coupled to Binance Futures in both execution (`BinanceClient`, `BinanceDemoAdapter`) and market data (`BinanceStreamsManager`, direct `fapi.binance.com` REST calls, and `=== 'BINANCE_DEMO'` risk guards). However, API-friendly crypto prop firms (`HyroTrader`, `Crypto Fund Trader`) do not provide Binance Futures API access — they provide **Bybit API** accounts (and Bybit Testnet for zero-cost verification). Keeping Binance as the signal/recorder source while executing on Bybit would create price, order-book depth, funding-rate, and tick-size mismatches between Shadow Arena, `1s` Market Recorder, and live execution.

## Goals

1. **Unified Bybit V5 Market Data & Execution:** Abstract Binance-specific REST/WebSocket coupling behind `MarketStreams` and `BrokerAdapter` so live signals (`ConfluenceEngine`), `AutoPilotManager` (`v2.7` Protected 2-Slot + `ChasingExecutionEngine`), `TradeManager`, `ShadowArenaService`, and `MarketRecorderService` all run on Bybit V5 USDT Perpetual feeds (`public/linear` + `private` WS) and execute on Bybit V5 (`/v5/order/*`, `/v5/position/*`).
2. **Zero-Cost Testnet First:** Support `BYBIT_TESTNET` (`api-testnet.bybit.com`) and `BYBIT_LIVE` (`api.bybit.com`) cleanly via `BrokerAdapter` and `BrokerMode`, allowing 24–48h of free live API verification before connecting any paid prop-firm account.
3. **Configurable Prop-Firm Profiles:** Decouple `PropFirmRiskGuard` limits (profit target %, phase 2 target %, daily loss %, max drawdown %, `STATIC` vs `TRAILING` vs `TRAILING_LOCKED`, `topUpThresholdUsd`, and `maxDailyProfitSharePct` consistency tracking) from hardcoded Upcomers `$50K` constants.
4. **Full Subsystem Parity:** Ensure `MarketRecorderService` (`1s` + R2 archive), `ShadowArenaService` (10-variant Round #4), `TradeJournalPanel`, and `recorder1sReplay.ts` work with Bybit symbol rules (`tickSize`, `stepSize` mapped from Bybit `qtyStep`, `minOrderQty`) without breaking existing `LOCAL_PAPER` or `BINANCE_DEMO` tests.

## Non-Goals

*   Modifying the `v2.7` (`Protected 2-Slot`) trading strategy logic, confluence pillar weights, or SL/TP geometry.
*   Building cTrader, TradeLocker, or MT5 adapters in this migration.
*   Supporting non-USDT pairs (Spot, USDC Perps, or Inverse Coin-M contracts are out of scope per HyroTrader rules).

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

```text
+-------------------------------------------------------------------+
|                        TradeOS-v2 Core                            |
|  ConfluenceEngine | AutoPilot (v2.7) | TradeManager | 1s Recorder |
+------------------+----------------------------------+-------------+
                   | (MarketStreams)                  | (BrokerAdapter)
                   v                                  v
+----------------------------------+  +-----------------------------+
|     MarketStreams Interface      |  |       BrokerFactory         |
|  EXCHANGE_FEED = bybit | binance |  |  BYBIT_TESTNET | BYBIT_LIVE |
|  (public + private user-data WS) |  |  BINANCE_DEMO  | LOCAL_PAPER|
+--------+-----------------+-------+  +------+--------------+-------+
         |                 |                 |              |
         v                 v                 v              v
+----------------+ +---------------+  +------------+ +-------------+
| BybitStreams   | | BinanceStreams|  |BybitAdapter| |BinanceDemo/ |
| (v5 pub + priv)| | (implements   |  |(BybitClient| |LocalPaper   |
| (L2 delta book)| |  MarketStreams|  | v5 REST)   | |             |
+----------------+ +---------------+  +------------+ +-------------+
+-------------------------------------------------------------------+
|               Configurable PropFirmRiskGuard                      |
|  Profiles: HYROTRADER_2STEP | HYROTRADER_1STEP | CFT | UPCOMERS   |
+-------------------------------------------------------------------+
```

### 1. Environment Variables & Dual-Feed Consistency (`config.ts`, `index.ts`)
- Add to `apps/server/src/config.ts`:
  - `EXCHANGE_FEED`: `'binance' | 'bybit'` (defaults to `'binance'` when unset for backward compatibility; boot-time only, persisted/overridable via env).
  - `BYBIT_TESTNET_API_KEY`, `BYBIT_TESTNET_API_SECRET` (used when `BROKER_MODE=BYBIT_TESTNET`).
  - `BYBIT_LIVE_API_KEY`, `BYBIT_LIVE_API_SECRET` (used when `BROKER_MODE=BYBIT_LIVE`).
  - `BYBIT_RECV_WINDOW` (default `'5000'`).
- **Feed-Broker Consistency Guard:** On boot and on `POST /api/broker/mode`, reject `BYBIT_TESTNET` / `BYBIT_LIVE` with `409 Conflict` if `EXCHANGE_FEED !== 'bybit'` (and reject `BINANCE_DEMO` if `EXCHANGE_FEED !== 'binance'`). `LOCAL_PAPER` works with either feed.

### 2. Complete `MarketStreams` Interface & `BybitStreamsManager`
- Define `MarketStreams` in `apps/server/src/exchange/marketStreams.ts` matching all `index.ts` consumers:
  - Lifecycle & Subscriptions: `start(): Promise<void>`, `stop(): void`, `isConnected(): boolean`, `subscribeSymbol(symbol: string): void`, `unsubscribeSymbol(symbol: string): void`, `setActiveTradesCount(count: number): void`.
  - Event Listeners: `onMarkPrice(cb)`, `onKline(cb)`, `onAggTrade(cb)`, `onDepth(cb)`, `onUserData(cb)`, `onReconcile(cb)`.
  - REST Market Data Helpers: `getHistoricalKlines(symbol, interval, limit, endTimeMs?)`, `getInitialDepth(symbol, limit?)`, `getMarkPrice(symbol)`, `getRecentAggTrades(symbol, limit)`, `isRateLimited()`.
- **`BinanceStreamsManager`:** Add `implements MarketStreams`, expose `isConnected()` (`this.publicWs?.readyState === 1`), and delegate `getHistoricalKlines`, `getInitialDepth`, `getMarkPrice`, `getRecentAggTrades`, and `isRateLimited` to `this.client`.
- **`BybitStreamsManager`:**
  - **Public Linear WS:** Connect to `wss://stream.bybit.com/v5/public/linear` (or `wss://stream-testnet.bybit.com/v5/public/linear` when `BYBIT_TESTNET`), send `20s` heartbeat `{"op":"ping"}`, subscribe to `tickers.<SYM>`, `kline.<INT>.<SYM>`, `publicTrade.<SYM>`, and `orderbook.50.<SYM>`.
  - **Sorted L2 Orderbook Delta Reconstruction:** Maintain an in-memory sorted bid/ask `Map<number, number>` per symbol. On `type: "snapshot"` (or `u === 1`), replace the book; on `type: "delta"`, delete levels where `size === "0"` and upsert non-zero levels, emitting normalized `DepthEvent` (`[price, qty][]`, top 20 sorted).
  - **Reverse-Chronological Kline Normalization:** Bybit `/v5/market/kline` returns newest-first; `BybitClient.getKlines` MUST `.reverse()` rows so candles are oldest-first before feeding `HierarchicalMtfManager`, `NativeSmcEngine`, and `NoiseBandEngine`.
  - **Private User-Data WS & Safety Poll:** Connect to `wss://stream.bybit.com/v5/private` (or `stream-testnet.bybit.com/v5/private`) when Bybit API keys exist, authenticate via HMAC-SHA256 `auth` (`GET/realtime${expires}`), subscribe to `order`, `execution`, and `position` topics, normalize updates into `onUserData` events for `TradeManager.handleOrderTradeUpdate`, and run a `45s` `onReconcile` safety poll (matching `BinanceStreamsManager`).

### 3. `BybitClient`, `BybitAdapter`, Split Conditional `algoId`s & `ChasingExecutionEngine`
- **`BrokerMode` (`packages/shared/src/contracts.ts`):** Extend to `'LOCAL_PAPER' | 'BINANCE_DEMO' | 'BYBIT_TESTNET' | 'BYBIT_LIVE'`. Add `isLiveBrokerMode(mode)` helper (`mode !== 'LOCAL_PAPER'`) to replace all hardcoded `=== 'BINANCE_DEMO'` checks in `index.ts`, `routes.ts`, and `propFirmRiskGuard.ts`.
- **`BybitClient` (`apps/server/src/exchange/bybitClient.ts`):**
  - V5 HMAC-SHA256 signing (`X-BAPI-API-KEY`, `X-BAPI-TIMESTAMP`, `X-BAPI-SIGN`, `X-BAPI-RECV-WINDOW`), `/v5/market/time` clock offset sync, `/v5/market/instruments-info` rule caching (`tickSize`, `stepSize` mapped from `lotSizeFilter.qtyStep`, `minQty` from `minOrderQty`, `minNotional` from `minNotionalValue`).
  - Handle Bybit `retCode: 10006` / HTTP `403` and `X-Bapi-Limit-Status` headers with rate-limit backoff and `ExchangeDegradedError`.
- **`BybitAdapter` (`apps/server/src/exchange/bybitAdapter.ts`):**
  - Enforce One-Way mode (`positionIdx: 0`) on startup via `/v5/position/switch-mode` (ignoring `retCode: 110025` already One-Way) and treat `retCode: 110043` ("leverage not modified") in `setLeverage` as no-op success.
  - **`openOrder`:** Map `OpenOrderRequest.timeInForce: 'GTX'` -> Bybit `timeInForce: 'PostOnly'`; `'GTC'` -> `'GTC'`; `'IOC'` -> `'IOC'`.
  - **`modifyOrder`:** Omit `side` (not accepted by `/v5/order/amend`), pass `category: 'linear'`, `symbol`, `orderId`, and snapped `price` / `qty` strings.
  - **Split TP1 + TP2 + SL (`createAlgoOrder`, `cancelOrder`, `moveToBreakeven`):** Implement `createAlgoOrder` via `/v5/order/create` **conditional market orders** (`orderType: 'Market'`, `triggerPrice`, `triggerDirection: 1` for rise / `2` for fall, `triggerBy: 'MarkPrice'`, `reduceOnly: true`, `positionIdx: 0`, `orderLinkId: clientAlgoId`). This returns a real independent `orderId` (`algoId`) for each of `SL` (100%), `TP1` (50%), and `TP2` (50%), working 1:1 with `TradeManager`'s `cancelOrder(symbol, id, true)` and private WS updates.
  - **`getAccount`:** Read `/v5/account/wallet-balance?accountType=UNIFIED`, mapping `totalAvailableBalance` and `totalEquity`.
- **`ChasingExecutionEngine` & `PostOnlyRejectedError`:**
  - Define a broker-agnostic `PostOnlyRejectedError` (in `broker.ts`). Both `BinanceDemoAdapter` (`-5022`) and `BybitAdapter` (sync/async `EC_PostOnlyWillTakeLiquidity` / `PostOnly` cancel in `openOrder` / `modifyOrder` / `getOrder`) throw `PostOnlyRejectedError` so `ChasingExecutionEngine` runs its 2-tick backoff retry cleanly without importing `BinanceApiError`.
  - Add `getSymbolRules?(symbol: string): SymbolPrecisionRule | undefined` to `BrokerAdapter` and implement it on `BybitAdapter` and `BinanceDemoAdapter`.

### 4. Configurable Prop-Firm Profiles & Consistency Guard (`contracts.ts`, `propFirmRiskGuard.ts`)
- Define `PropFirmProfileId = 'UPCOMERS_50K' | 'HYROTRADER_2STEP' | 'HYROTRADER_1STEP' | 'CFT_2STEP'` and `PropFirmProfileConfig` in `packages/shared/src/contracts.ts`:
  - Fields: `profileId`, `label`, `accountSizeUsd`, `profitTargetPct`, `phase2TargetPct?`, `dailyLossPct`, `maxDrawdownPct`, `drawdownMode: 'STATIC' | 'TRAILING' | 'TRAILING_LOCKED'`, `topUpThresholdUsd`, `requiredPassedCycles`, `maxDailyProfitSharePct?` (consistency warning threshold).
  - Presets (`PROPFIRM_PRESETS`):
    - `HYROTRADER_2STEP`: `$10,000` default (scalable), `10%` Phase 1 (`5%` Phase 2), `5%` daily, `10%` `STATIC`, `40%` consistency warning.
    - `HYROTRADER_1STEP`: `$10,000` default, `10%` target, `4%` daily, `6%` `STATIC`, `40%` consistency warning.
    - `CFT_2STEP`: `$10,000` default, `8%` Phase 1 (`5%` Phase 2), `5%` daily, `10%` `STATIC`.
    - `UPCOMERS_50K`: `$50,000`, `5%` target, `2.5%` daily, `5%` `TRAILING_LOCKED`, `topUpThresholdUsd: 49_000`, `requiredPassedCycles: 5`.
- Persist active `profileId` in SQLite `settings` table under key `'propfirm_profile'`.
- **Profile Switching API (`GET /api/propfirm/profile`, `POST /api/propfirm/profile`):** Reject with `409 Conflict` if any live position is open; on success, close/archive the current active cycle cleanly and start a fresh cycle with the new profile limits. Include `profileId` and `consistencyWarning` (triggered when `totalCycleProfit > 0` and `todayRealizedPnl / targetUsd > maxDailyProfitSharePct / 100`) in `GET /api/propfirm/status`.

### 5. Recorder & Replay Compatibility
- `MarketRecorderService` (`t, s, p, h, l, c, b, q, m, sp, f, bb, ba, bids, asks, vpin, cvd, eb, sent, sb`) requires no schema changes.
- Add optional `symbolRules?: Record<string, SymbolPrecisionRule>` to `Recorder1sReplayOptions` (`apps/server/src/quant/robustness/recorder1sReplay.ts`) so Bybit-recorded archives use exact Bybit `tickSize`/`stepSize`.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A: Using `ccxt` Instead of a Native `BybitClient`
*   **Pros:** Faster initial boilerplate across multiple exchanges.
*   **Cons:** Extra abstraction overhead, coarser error mapping for Bybit V5 `PostOnly` rejections and conditional trigger orders, and inconsistent behavior with `BinanceClient`'s rate-limit and latency telemetry.
*   **Reason for Rejection:** Rejected by author: native Bybit V5 REST + WS keeps tight control over `ChasingExecutionEngine` amendment latency, `PostOnly` error codes, and exact tick/step snapping.

### Alternative B: Binance Market Data + Bybit Execution Only
*   **Pros:** Zero changes needed to `BinanceStreamsManager` or `MarketRecorderService`.
*   **Cons:** Cross-exchange spread, L2 order-book depth, and funding-rate differences between Binance and Bybit cause Shadow Arena, `1s` Recorder, and live Bybit fills to diverge.
*   **Reason for Rejection:** Rejected by author: live signals, Shadow Arena, `1s` Recorder, and execution must observe the same Bybit order book and funding feed.

### Alternative C: Replacing Binance Streams Completely (Bybit-Only)
*   **Pros:** Slightly less code by deleting `BinanceStreamsManager`.
*   **Cons:** No instant configuration rollback to Binance if needed during transition or comparison.
*   **Reason for Rejection:** Rejected by author: `Dual-Exchange Pluggable Stream (EXCHANGE_FEED=bybit|binance)` preserves clean fallback while running 100% on Bybit when selected.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

1.  **`packages/shared/src/contracts.ts`** (Modify)
    *   **Rationale:** Authoritative shared DTOs for broker modes, exchange feeds, and prop-firm profiles.
    *   **Proposed Changes:** Extend `BrokerMode` to `'LOCAL_PAPER' | 'BINANCE_DEMO' | 'BYBIT_TESTNET' | 'BYBIT_LIVE'`; add `ExchangeFeed`, `PropFirmProfileId`, `PropFirmProfileConfig`, `PROPFIRM_PRESETS`, and `isLiveBrokerMode(mode)`.

2.  **`apps/server/src/config.ts`** (Modify)
    *   **Rationale:** Centralize Bybit API credentials and `EXCHANGE_FEED` configuration.
    *   **Proposed Changes:** Export `EXCHANGE_FEED` (default `'binance'`), `BYBIT_TESTNET_API_KEY`, `BYBIT_TESTNET_API_SECRET`, `BYBIT_LIVE_API_KEY`, `BYBIT_LIVE_API_SECRET`, and `BYBIT_RECV_WINDOW`.

3.  **`apps/server/src/exchange/marketStreams.ts`** (Create)
    *   **Rationale:** Exchange-agnostic stream & REST market data interface consumed by `index.ts` and `routes.ts`.
    *   **Proposed Changes:** Define `MarketStreams` with `start`, `stop`, `isConnected`, `subscribeSymbol`, `unsubscribeSymbol`, `setActiveTradesCount`, `onMarkPrice`, `onKline`, `onAggTrade`, `onDepth`, `onUserData`, `onReconcile`, `getHistoricalKlines`, `getInitialDepth`, `getMarkPrice`, `getRecentAggTrades`, and `isRateLimited`.

4.  **`apps/server/src/exchange/bybitClient.ts`** (Create)
    *   **Rationale:** Native Bybit V5 REST client for linear USDT perpetuals (`api.bybit.com` and `api-testnet.bybit.com`).
    *   **Proposed Changes:** Implement HMAC-SHA256 signing, `/v5/market/time` sync, `/v5/market/instruments-info` rule caching (`tickSize`, `stepSize`, `minQty`, `minNotional`), `/v5/market/kline` (with `.reverse()` chronological normalization), `/v5/market/orderbook`, `/v5/market/recent-trade`, `/v5/account/wallet-balance`, `/v5/position/list`, `/v5/position/switch-mode`, `/v5/position/set-leverage`, `/v5/order/create|amend|cancel|cancel-all|realtime`, and `10006` rate-limit backoff.

5.  **`apps/server/src/exchange/bybitAdapter.ts`** (Create)
    *   **Rationale:** Implement `BrokerAdapter` for `BYBIT_TESTNET` and `BYBIT_LIVE`.
    *   **Proposed Changes:** Map `'GTX'` -> `'PostOnly'`, throw `PostOnlyRejectedError` on sync/async `PostOnly` rejection, implement `createAlgoOrder` / `cancelOrder` / `moveToBreakeven` using Bybit conditional orders (`triggerPrice`, `triggerDirection`, `triggerBy: 'MarkPrice'`, `reduceOnly: true`, `positionIdx: 0`), implement `modifyOrder` (without `side`), `closePosition`, `getAccount` (`UNIFIED` `totalAvailableBalance`), `getAllPositions`, `getOrder`, and `getSymbolRules`.

6.  **`apps/server/src/exchange/bybitStreams.ts`** (Create)
    *   **Rationale:** Live Bybit V5 public linear WS + private user-data WS (`order`/`execution`/`position`) + 45s safety reconciliation poll.
    *   **Proposed Changes:** Maintain sorted L2 `orderbook.50` `snapshot`+`delta` book per symbol, normalize `tickers`/`kline`/`publicTrade` into `MarkPriceEvent`/`KlineEvent`/`AggTradeEvent`, authenticate private WS (`auth` + 20s ping), and emit `onUserData` / `onReconcile`.

7.  **`apps/server/src/exchange/binanceStreams.ts`** (Modify)
    *   **Rationale:** Conform `BinanceStreamsManager` to `MarketStreams`.
    *   **Proposed Changes:** Add `implements MarketStreams`, `isConnected()`, and delegate `getHistoricalKlines`, `getInitialDepth`, `getMarkPrice`, `getRecentAggTrades`, and `isRateLimited` to `this.client`.

8.  **`apps/server/src/exchange/broker.ts`** (Modify)
    *   **Rationale:** Support `BYBIT_TESTNET` / `BYBIT_LIVE` in `BrokerFactory` and broker-agnostic `PostOnlyRejectedError`.
    *   **Proposed Changes:** Export `PostOnlyRejectedError`; add `getSymbolRules?` to `BrokerAdapter`; add `bybitClient?: BybitClient` to `BrokerFactoryOptions` and handle `'BYBIT_TESTNET'` / `'BYBIT_LIVE'`.

9.  **`apps/server/src/services/chasingExecutionEngine.ts`, `apps/server/src/services/tradeManager.ts`, & `apps/server/src/services/binanceDemoAdapter` (`binanceDemoAdapter.ts`)** (Modify)
    *   **Rationale:** Remove `-5022` `BinanceApiError` coupling and support `BYBIT_TESTNET` / `BYBIT_LIVE` order/reconciliation events.
    *   **Proposed Changes:** Throw `PostOnlyRejectedError` in `BinanceDemoAdapter` on `-5022`; catch `err instanceof PostOnlyRejectedError` in `ChasingExecutionEngine`; read rules via `broker.getSymbolRules?.(sym)` with `DEFAULT_SYMBOL_RULES` fallback; ensure `TradeManager` treats `isLiveBrokerMode(broker.mode)` uniformly.

10. **`apps/server/src/quant/propFirmRiskGuard.ts`** (Modify)
    *   **Rationale:** Parameterize PropFirm rules across `HYROTRADER_2STEP`, `HYROTRADER_1STEP`, `CFT_2STEP`, and `UPCOMERS_50K`.
    *   **Proposed Changes:** Accept `PropFirmProfileConfig` (`STATIC` vs `TRAILING` vs `TRAILING_LOCKED` drawdown, scaled `topUpThresholdUsd`, `40%` daily consistency warning), store active profile in `settings` (`'propfirm_profile'`), and replace hardcoded `'BINANCE_DEMO'` in `listClosedTradeIdsSince` with active live broker modes.

11. **`apps/server/src/index.ts` & `apps/server/src/api/routes.ts`** (Modify)
    *   **Rationale:** Wire `EXCHANGE_FEED` (`bybit` | `binance`), Bybit REST/WS initialization, `isLiveBrokerMode()` gates, and PropFirm profile API.
    *   **Proposed Changes:** Instantiate `BybitClient` + `BybitStreamsManager` when `EXCHANGE_FEED=bybit`; replace all `=== 'BINANCE_DEMO'` gates (`index.ts:182, 207, 266, 543, 876, 893, 1200`; `routes.ts:489, 1063`) with `isLiveBrokerMode`; route `recoverDowntimeGaps`, `PnlService`, `buildCockpitState`, `prewarmSymbolKlines`, `fetchBootKlines`, and `routes.ts` (`398, 415`) through `MarketStreams`; add `GET/POST /api/propfirm/profile` (`409` if positions open) and expose `exchangeFeed` + `propFirmProfile` in `/api/audit/config`.

12. **`apps/server/src/quant/robustness/recorder1sReplay.ts`** (Modify)
    *   **Rationale:** Allow Bybit `tickSize` / `stepSize` precision during 1s replay.
    *   **Proposed Changes:** Add optional `symbolRules?: Record<string, SymbolPrecisionRule>` to `Recorder1sReplayOptions`.

13. **`apps/web/src/components/TopBar.tsx`, `PropFirmChallengeHUD.tsx`, `OrderTicket.tsx`, `apps/web/src/lib/apiClient.ts`, & `apps/web/src/store/useMarketStore.ts`** (Modify)
    *   **Rationale:** Expose `BYBIT_TESTNET` / `BYBIT_LIVE` broker switching and Prop-Firm profile selection in the UI.
    *   **Proposed Changes:** Update broker mode selector, add PropFirm profile dropdown + consistency warning badge in `PropFirmChallengeHUD.tsx`, and wire `getPropFirmProfile` / `setPropFirmProfile` in `apiClient.ts` & `useMarketStore.ts`.

14. **Tests (`apps/server/src/exchange/__tests__/bybitAdapter.test.ts`, `apps/server/src/exchange/__tests__/bybitStreams.test.ts`, `apps/server/src/quant/__tests__/propFirmRiskGuard.test.ts`)** (Create / Modify)
    *   **Rationale:** Verify Bybit V5 signing, `GTX`->`PostOnly`, `PostOnlyRejectedError` backoff, split conditional `algoId` creation/cancellation, `orderbook.50` delta book reconstruction, `.reverse()` kline ordering, and HyroTrader `40%` consistency + `STATIC` `5%/10%` drawdown.

### Verification Plan
*   **Compilation/Build:** `npm run build --workspace=@tradeos/shared`, `npm run build --workspace=@tradeos/server`, `npm run build --workspace=@tradeos/web` (0 TypeScript/Vite errors).
*   **Unit Tests:** `npx vitest run` on all Bybit adapter/stream, PropFirm profile, Shadow Arena, and 1s Recorder tests.
*   **Live Testnet Verification:** Run `EXCHANGE_FEED=bybit` + `BROKER_MODE=BYBIT_TESTNET` on Railway or local staging with free Bybit Testnet API keys for 24–48h to verify `PostOnly` chasing, conditional SL/TP1/TP2 `algoId` lifecycle, private WS fill updates, `1s` Recorder R2 output, and `ShadowArenaService` Round #4 parity before connecting HyroTrader.

--------------------------------------------------------------------------------

*Drafted with EGM*
