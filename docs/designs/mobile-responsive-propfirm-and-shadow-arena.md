# TradeOS-v2 Mobile Responsive UI (Fon Hesabı & Kölgə Yarışı)

*   **Author:** fxbluster
*   **Status:** Proposed
*   **Date:** 2026-12-14

--------------------------------------------------------------------------------

## Overview

This design defines a clean mobile layout (`< 1024px`, tested down to `375px` width) for TradeOS-v2, prioritizing the two monitoring views the operator checks from a phone: **Fon Hesabı ($5K)** (`PROPFIRM`) and **Kölgə Yarışı** (`SHADOW_ARENA`). Desktop layout (`>= 1024px` / `lg:`) remains unchanged.

## The Problem

On mobile viewports (`375px–430px`), TradeOS-v2 is currently unusable:

1. **Horizontal Squeeze in Root Layout (`App.tsx`):** The root `<main>` uses `flex` (row) without a responsive breakpoint, while the right-hand `<aside>` (`AutoPilotControls` + `OrderTicket`) enforces `min-w-[340px]`. On a `375px` screen, the main canvas and right rail fight for horizontal width and clip inside `h-screen overflow-hidden`.
2. **Clipped / Overflowing Navigation & Controls (`App.tsx`, `TopBar.tsx`, `WorkspaceNavBar.tsx`):** `App.tsx` (`w-screen overflow-hidden`) and `WorkspaceNavBar.tsx` (`h-9 overflow-hidden`) clip tabs/badges on narrow screens, while `TopBar.tsx` hides Equity/PnL below `lg:` and has a non-wrapping right control group (`~530px`) that overflows `375px`.
3. **Cramped Multi-Column Tables (`PropFirmChallengeHUD.tsx`, `TradeJournalPanel.tsx`, `ShadowArenaPanel.tsx`):** 7–11 column tables (cycle history, verified trade journal, shadow variants leaderboard, block & agent logs) compress columns to unreadable widths or cause horizontal page overflow on phones.

## Goals

*   **Zero Horizontal Overflow on `375px+`:** Eliminate page-level horizontal clipping across `TopBar`, `WorkspaceNavBar`, `PROPFIRM`, and `SHADOW_ARENA`.
*   **Clean Mobile `Fon Hesabı ($5K)` View:** Present the active PropFirm challenge summary (dynamic per profile, e.g., HyroTrader 2-Step or Upcomers $50K), daily/max drawdown bars, active cycle status, and Verified Trade Journal (`Win Rate`, `PF`, `Max DD`, `Xalis PnL`, milestones, and closed trades) as readable mobile cards on `< 768px` (`md:hidden`) while keeping the full table on `md:block`.
*   **Clean Mobile `Kölgə Yarışı` View:** Present the `4-Yol` regime cards, `Çempion Dəyişmə Tarixçəsi`, `Variants Leaderboard`, and active/closed shadow trades + `LOGS` cleanly stacked for mobile without needing the desktop side-by-side split.
*   **Desktop Parity Preserved:** Zero visual or structural regressions on `>= 1024px` (`lg:`) viewports.

## Non-Goals

*   Building a native iOS/Android app or PWA offline mode.
*   Redesigning desktop (`>= 1024px`) layouts or adding new trading/quant backend endpoints.
*   Re-engineering `ChartCanvas` (TradingView Lightweight Charts) into a custom mobile-only charting library; on mobile, the chart uses an explicit fixed height (`h-[280px]`) so it never collapses.
*   Making `TopBar` / `WorkspaceNavBar` sticky on mobile or redesigning modals (`CooldownModal`, `ScannerModal`, `TimeMachineModal`, `PillarScorecardModal`, `PnLSummaryModal`, `TradeReplayModal`), which scroll naturally.

## Critical User Journeys (CUJs)

### CUJ 1: Checking Fon Hesabı ($5K) on a Phone (`375px–430px`)

*   **Given**: The user opens TradeOS-v2 on a mobile browser and taps `Fon Hesabı ($5K)` in `WorkspaceNavBar`.
*   **When**: The viewport is `< 768px`.
*   **Then**: The top bars fit without clipping; the HyroTrader 2-Step status card, profit target / drawdown progress bars, and `Dövrə #1` card stack vertically; the `Verified Trade Journal & Quant Analytics` KPI tiles wrap into a 2-column grid and each closed trade renders as a compact mobile card (Symbol, Side, Net PnL, Gross/Commission, Reason, Time, Chart link) with zero horizontal squeeze.

### CUJ 2: Checking Kölgə Yarışı on a Phone (`375px–430px`)

*   **Given**: The user taps `Kölgə Yarışı` in `WorkspaceNavBar` on a mobile browser.
*   **When**: The viewport is `< 1024px`.
*   **Then**: The global right rail (`AutoPilot` / `OrderTicket`) remains hidden; the `4-Yol` regime cards, `Çempion Dəyişmə Tarixçəsi`, and `Variants Leaderboard` (as compact mobile cards on `< 768px`) stack cleanly with the sub-tabs (`Ticarət & Qrafik`, `Bağlanmış Əməliyyatlar`, `Fon Hesabı`, `Blok & Agent Loqları`) and vertical scrolling works smoothly.

## Technical Plan (Architecture)

The mobile UI relies on Tailwind responsive breakpoints (`md:` = `768px`, `lg:` = `1024px`) so desktop (`>= 1024px`) remains untouched while phones (`375px–430px`) get a vertical, single-column layout with card-based data views instead of wide tables.

```mermaid
flowchart TD
    Root["App.tsx Shell (min-h-screen lg:h-screen, lg:overflow-hidden)"]
    Root --> Top["TopBar (flex-wrap controls + w-full lg:hidden Equity/PnL row)"]
    Root --> Nav["WorkspaceNavBar (h-auto lg:h-9, hidden md:flex right pills, visible 4 tabs on mobile)"]
    Root --> Main["main (flex flex-col lg:flex-row)"]
    Main --> Section["section (activeWorkspaceView)"]
    Main --> Aside["aside Right Rail (hidden on SHADOW_ARENA; stacked below on < lg)"]
    Section --> PropFirm["PROPFIRM: PropFirmChallengeHUD + TradeJournalPanel"]
    Section --> Shadow["SHADOW_ARENA: ShadowArenaPanel"]
    PropFirm --> PropCards["< md: Mobile Cards (Cycle + Trades + Milestones) | >= md: Existing Tables"]
    Shadow --> ShadowCards["< md: Mobile Variant, Trade & Log Cards | >= md: 2-Column Split & Tables"]
```

### 1. Responsive Shell & Navigation (`App.tsx`, `TopBar.tsx`, `WorkspaceNavBar.tsx`)
*   **`App.tsx`:** Change the outer wrapper from `h-screen w-screen overflow-hidden` to `min-h-screen lg:h-screen w-full lg:overflow-hidden` and `<main>` from `flex min-h-0 overflow-hidden` to `flex flex-col lg:flex-row min-h-0 lg:overflow-hidden` (retaining `flex`). Scope `lg:h-full lg:overflow-hidden` on `<section>`, `lg:overflow-hidden` / `lg:overflow-y-auto` on workspace view wrappers (`TRADING`, `PROPFIRM`, `QUANT`, `SHADOW_ARENA`), and give `ChartCanvas` an explicit mobile height (`h-[280px] lg:h-auto lg:flex-[6] lg:min-h-[280px]`) so it cannot collapse when `h-full` resolves to `auto` on `< lg`. Scope `<aside>` right rail to `w-full lg:w-auto lg:flex-[3]` (`lg:flex-[4]` for `TELEMETRY`) with `lg:min-w-[340px] lg:max-w-[420px] lg:h-full lg:overflow-hidden`.
*   **`TopBar.tsx`:** Wrap `<header>` (`flex-wrap gap-y-1.5 px-2.5 py-1.5 lg:px-4 lg:py-2`) AND wrap the right-side controls container (`flex-wrap gap-1.5` instead of `space-x-2`), hide verbose `Cooldown:` prefix on `< sm` (`hidden sm:inline`), constrain the broker `<select>` (`max-w-[140px] sm:max-w-none`), and add a compact `w-full lg:hidden` Equity + Daily PnL strip at the bottom of `<header>` with `data-testid="pnl-summary-btn-mobile"`.
*   **`WorkspaceNavBar.tsx`:** Replace `h-9 overflow-hidden` with `h-auto lg:h-9 py-1.5 lg:py-1 overflow-x-auto` (no `no-scrollbar` class), keep `flex-shrink-0` on the left tabs group, and hide redundant right-hand telemetry pills on `< md` (`hidden md:flex`) so all 4 workspace tabs (`Ticarət`, `Fon Hesabı ($5K)`, `Kvant & Loqlar`, `Kölgə Yarışı`) fit cleanly on `375px` without pushing `Kölgə Yarışı` off-screen.

### 2. Mobile `Fon Hesabı ($5K)` (`PropFirmChallengeHUD.tsx` & `TradeJournalPanel.tsx`)
*   **`PropFirmChallengeHUD.tsx`:** Outer header (`:289`) and metric grid (`grid-cols-1 lg:grid-cols-12` at `:407`) already wrap/stack; add `flex-wrap gap-1.5` to `propfirm-topup-banner` (`:268`) and the inner left header group (`:290`), allow `profileLabel` and metric labels (`:436–521`) to wrap instead of `whitespace-nowrap`, scope `md:max-h-36 md:overflow-y-auto` on the desktop history table, and add a `md:hidden` mobile card list (`data-testid="propfirm-history-mobile-cards"`) alongside `hidden md:block` for the desktop `<table>` (preserving empty-state fallback).
*   **`TradeJournalPanel.tsx`:** Keep the 2-column KPI grid (`grid-cols-2 sm:grid-cols-4 lg:grid-cols-7`), add `flex-wrap gap-2` + `min-w-0 max-w-full` on the version `<select>` container (`:267–272`), scope `md:max-h-[340px]` so mobile scrolls as one feed, wrap the 11-column `<table>` in `hidden md:block`, and render `data-testid="trade-journal-mobile-cards"` (`md:hidden`) covering `KÖLGƏ YARIŞI` / `DÖVRƏ #N` markers, expandable `STRATEGY_MILESTONES` cards, `needsTopUp` `10x` Net PnL display, and closed trade cards with distinct `data-testid="trade-replay-btn-mobile"` (no duplicate testids).

### 3. Mobile `Kölgə Yarışı` (`ShadowArenaPanel.tsx`)
*   `ShadowArenaPanel.tsx` already uses `flex-col lg:flex-row`; scope height/overflow traps to `lg:` (`lg:h-full lg:min-h-0` on outer container, `lg:overflow-hidden` on left column, `lg:min-h-0 lg:overflow-y-auto` on right `<aside>`, `lg:min-h-0 lg:overflow-auto` on leaderboard wrapper), and give `ChartCanvas` wrapper an explicit mobile height (`h-[260px] lg:h-auto lg:flex-[6] lg:min-h-[260px]`).
*   Add `w-full sm:w-auto max-w-full min-w-0` on the variant `<select>`, `flex-wrap gap-1.5` on `POSITION` (`:503`) and `UPCOMERS` (`:670`) headers, and `py-1.5 md:py-0.5` on mobile action buttons for reliable touch targets (`PropFirmChallengeHUD` + `ShadowArenaPanel`). Ensure `isLeaderboardOpen` remains `true` by default so the leaderboard is immediately visible on mobile.
*   Wrap the 10-column Leaderboard `<table>` in `hidden md:block` and render `data-testid="shadow-leaderboard-mobile-cards"` (`md:hidden`) for `CANLI` + variants.
*   In `JOURNAL` and `LOGS` (`blockEvents`, `:723–758`) sub-tabs, wrap desktop tables in `hidden md:block` and render `md:hidden` mobile card feeds (`data-testid="shadow-journal-mobile-cards"`, `data-testid="shadow-logs-mobile-cards"`).

## Alternatives Considered

### Alternative A: Horizontal-Scroll-Only Tables (`overflow-x-auto`)

*   **Pros**: Minimal markup change; preserves one table template across all screen sizes.
*   **Cons**: 10–11 column financial tables (`Entry`, `Exit`, `Qty`, `Brüt`, `Komissiya`, `Xalis`, `Reason`, `Qrafik`) force constant horizontal swiping on a `375px` phone and prevent seeing `Symbol`, `Xalis PnL`, and `Reason` together at a glance.
*   **Reason for Rejection**: Rejected by author: fails the readability requirement on phones compared to stacked mobile cards.

### Alternative B: Separate `/m` Mobile Route or Dedicated Mobile App

*   **Pros**: Complete decoupling from desktop layout constraints.
*   **Cons**: Duplicates store wiring, polling/SSE hooks, modal triggers (`TradeReplayModal`), and test suites across two sets of components.
*   **Reason for Rejection**: Rejected by author: responsive Tailwind breakpoints (`md:` / `lg:`) inside the existing components deliver clean mobile cards with zero duplicate state logic.

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `apps/web/src/App.tsx` (Modify)
*   **Type / Scope**: Root Cockpit Layout Shell
*   **Proposed Changes**:
    *   Change root wrapper from `h-screen w-screen overflow-hidden` to `min-h-screen lg:h-screen w-full lg:overflow-hidden` so mobile viewports scroll vertically without clipping.
    *   Change `<main>` from `flex min-h-0 overflow-hidden` to `flex flex-col lg:flex-row min-h-0 lg:overflow-hidden` (retaining `flex`).
    *   Change `<section data-testid="workspace-main-canvas">` from `h-full overflow-hidden` to `lg:h-full lg:overflow-hidden`, scope `workspace-view-TRADING` / `workspace-view-SHADOW_ARENA` to `lg:overflow-hidden` and `workspace-view-PROPFIRM` / `workspace-view-QUANT` to `lg:overflow-y-auto` (note: `QUANT` inherits `<main>` stacking cleanly).
    *   Give `TRADING` `ChartCanvas` wrapper an explicit mobile height (`h-[280px] lg:h-auto lg:flex-[6] lg:min-h-[280px]`), scope `cockpit-bottom-panel` `max-h-[55vh] overflow-hidden` to `lg:max-h-[55vh] lg:overflow-hidden`, and add `overflow-x-auto` to its 4-tab header (`:222`).
    *   Change `<aside>` right rail to `w-full lg:w-auto lg:flex-[3] lg:min-w-[340px] lg:max-w-[420px]` (and `lg:flex-[4] lg:min-w-[380px] lg:max-w-[500px]` for `TELEMETRY`) with `lg:h-full lg:overflow-hidden`.

#### 2. `apps/web/src/components/TopBar.tsx` (Modify)
*   **Type / Scope**: Global Header Bar
*   **Proposed Changes**:
    *   Wrap `<header>` (`flex-wrap gap-y-1.5 px-2.5 py-1.5 lg:px-4 lg:py-2`) and wrap the right-side controls container (`:234`: `flex flex-wrap items-center gap-1.5` instead of `space-x-2`).
    *   Hide verbose `Cooldown:` label on `< sm` (`hidden sm:inline`), constrain broker `<select>` (`max-w-[140px] sm:max-w-none truncate`).
    *   Add a full-width `w-full lg:hidden` Equity + Qazanc/PnL bar inside `<header>` with `data-testid="pnl-summary-btn-mobile"` (opening `PnLSummaryModal`).

#### 3. `apps/web/src/components/WorkspaceNavBar.tsx` (Modify)
*   **Type / Scope**: Workspace Tab Switcher
*   **Proposed Changes**:
    *   Change `<nav>` from `h-9 min-h-[36px] overflow-hidden` to `h-auto lg:h-9 min-h-[36px] py-1.5 lg:py-1 overflow-x-auto` (without `no-scrollbar`).
    *   Add `flex-shrink-0` to the left tab group (`:105`) and `hidden md:flex` on the right telemetry strip (`:179`) so all 4 tabs (`Ticarət`, `Fon Hesabı ($5K)`, `Kvant & Loqlar`, `Kölgə Yarışı`) remain visible and tappable on `375px`.

#### 4. `apps/web/src/components/PropFirmChallengeHUD.tsx` (Modify)
*   **Type / Scope**: PropFirm Account & Cycle HUD (`Fon Hesabı ($5K)`)
*   **Proposed Changes**:
    *   Add `flex-wrap gap-1.5` to `propfirm-topup-banner` (`:268`) and the inner left header group (`:290`), allow `profileLabel` and metric label rows (`:436, :445, :469, :483, :504, :521`) to wrap (`flex-wrap` instead of `whitespace-nowrap`), and use `py-1.5 md:py-0` on action buttons.
    *   Scope `md:max-h-36 md:overflow-y-auto` on the desktop cycle table (`hidden md:block`) and add `md:hidden` mobile cards (`data-testid="propfirm-history-mobile-cards"`) displaying `Dövrə #`, `Qazanc/Ziyan`, `Max Drawdown`, `Tarix`, and `Status` badge (with empty-state fallback).

#### 5. `apps/web/src/components/TradeJournalPanel.tsx` (Modify)
*   **Type / Scope**: Verified Trade Journal & Quant Analytics
*   **Proposed Changes**:
    *   Add `flex-wrap gap-2` + `min-w-0 max-w-full` on the version `<select>` container (`:267–272`), and scope `md:max-h-[340px] md:overflow-y-auto` on the trades container.
    *   Wrap the 11-column trades `<table>` in `hidden md:block`.
    *   Add a `md:hidden` mobile card feed (`data-testid="trade-journal-mobile-cards"`) rendering `KÖLGƏ YARIŞI` / `DÖVRƏ #N` markers (without duplicating desktop marker testids), expandable `STRATEGY_MILESTONES` cards, `needsTopUp` `10x` Net PnL display, and closed trade cards: Row 1 (`Symbol`, `Side` badge, `Xalis (Net) PnL`), Row 2 (`Entry → Exit`, `Qty`, `Brüt` / `Komissiya`), Row 3 (`Time`, `Reason` pill, `Bax` button with `data-testid="trade-replay-btn-mobile"`).

#### 6. `apps/web/src/components/ShadowArenaPanel.tsx` (Modify)
*   **Type / Scope**: Shadow Arena (`Kölgə Yarışı`)
*   **Proposed Changes**:
    *   Scope height/overflow traps to `lg:` (`lg:h-full lg:min-h-0` at `:338`, `lg:overflow-hidden` at `:498`, `lg:min-h-0 lg:overflow-y-auto` at `:766`, `lg:min-h-0 lg:overflow-auto` at `:871`), and set `h-[260px] lg:h-auto lg:flex-[6] lg:min-h-[260px]` on the `ChartCanvas` wrapper (`:473`).
    *   Add `w-full sm:w-auto max-w-full min-w-0` on variant `<select>` (`:348–361`), `flex-wrap gap-1.5` on `POSITION` (`:503`) and `UPCOMERS` (`:670`) headers, and `py-1.5 md:py-0.5` on mobile action buttons (`:824, :958`). Ensure `isLeaderboardOpen` defaults to `true`.
    *   Wrap the 10-column Leaderboard `<table>` in `hidden md:block` and add `md:hidden` mobile cards (`data-testid="shadow-leaderboard-mobile-cards"`) for `CANLI` + variants.
    *   In `JOURNAL` and `LOGS` (`blockEvents`, `:723–758`) sub-tabs, wrap desktop tables in `hidden md:block` and add `md:hidden` mobile cards (`data-testid="shadow-journal-mobile-cards"`, `data-testid="shadow-logs-mobile-cards"`).

#### 7. `apps/web/src/components/__tests__/AppWorkspace.test.tsx` (Modify)
*   **Type / Scope**: Unit / Component Tests
*   **Proposed Changes**:
    *   Add `apiClient.getShadowLeaderboard`, `apiClient.getShadowTrades`, `apiClient.getAuditBlocks`, and `apiClient.getRegimeStatus` mocks to `beforeEach`, plus at least 1 closed `TradeRecord` in `apiClient.getJournal` mock data.
    *   Verify `PROPFIRM` view renders `propfirm-history-mobile-cards` and `trade-journal-mobile-cards` (using scoped `within(...)` or distinct mobile testids to avoid dual-DOM collisions).
    *   Verify `SHADOW_ARENA` view renders without `Autonomous Auto-Pilot`, and renders `shadow-4yol-strip` and `shadow-leaderboard-mobile-cards`.

### Verification Plan

*   **Compilation/Build**: `npm run build --workspace=@tradeos/web` must exit with code `0` and zero TypeScript/Vite errors.
*   **Unit Tests**: `npx vitest run src/components/__tests__/AppWorkspace.test.tsx src/components/__tests__/WorkspaceNavBar.test.tsx` inside `apps/web` must pass all test cases.
*   **Mobile Viewport Check**: Inspect live or preview layout at `375x812` (iPhone SE/13 mini) and `1440x900` (Desktop) after deployment to confirm zero horizontal overflow and clean readability.

--------------------------------------------------------------------------------

*Drafted with EGM*
