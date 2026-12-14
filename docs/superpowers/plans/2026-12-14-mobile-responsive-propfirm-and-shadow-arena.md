# Mobile Responsive UI (Fon Hesabı & Kölgə Yarışı) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make TradeOS-v2 cleanly usable on mobile viewports (`375px–430px`), prioritizing card-based mobile layouts for **Fon Hesabı ($5K)** (`PROPFIRM`) and **Kölgə Yarışı** (`SHADOW_ARENA`) while preserving desktop (`>= 1024px`) parity.

**Architecture:** Use Tailwind responsive breakpoints (`md:` = `768px`, `lg:` = `1024px`) inside existing components rather than a separate mobile route. Below `lg:`, the root layout stacks vertically and scrolls as one page with explicit mobile chart heights; below `md:`, wide 5–11 column financial tables switch to compact stacked mobile cards (`md:hidden`) with non-colliding `-mobile` `data-testid`s while desktop tables remain intact (`hidden md:block`).

**Tech Stack:** React 18, TypeScript, Tailwind CSS v3, Vitest, Testing Library, Vite.

**Spec:** [mobile-responsive-propfirm-and-shadow-arena.md](../../designs/mobile-responsive-propfirm-and-shadow-arena.md)

## Global Constraints

- Zero horizontal overflow on `375px+` viewports across `TopBar`, `WorkspaceNavBar`, `PROPFIRM`, and `SHADOW_ARENA`.
- Preserve exact desktop (`>= 1024px` / `lg:`) layout and behavior with zero regressions.
- Never duplicate existing desktop `data-testid`s (`pnl-summary-btn`, `trade-replay-btn`, `shadow-arena-marker-row`, `active-cycle-marker-row`) in `md:hidden` mobile cards; use `-mobile` suffixes.
- Do NOT use non-existent Tailwind utilities like `no-scrollbar`.
- Keep all mobile action buttons tappable (`py-1.5 md:py-0` or `py-1.5 md:py-0.5`).

## Review Focus

- `ChartCanvas` inside `TRADING` (`App.tsx:208`) and `SHADOW_ARENA` (`ShadowArenaPanel.tsx:473`) must have explicit mobile heights (`h-[280px] lg:h-auto`, `h-[260px] lg:h-auto`) so removing `h-screen`/`h-full` below `lg:` never collapses `lightweight-charts` to `0px`.
- `<main>` in `App.tsx:194` must retain `flex` (`flex flex-col lg:flex-row`), never replacing `flex` with `flex-col` alone.
- `TopBar.tsx:234` right-side controls (`Cooldown: Inactive`, broker `<select>`, status pills) must wrap (`flex-wrap gap-1.5`) and constrain `<select>` width (`max-w-[140px] sm:max-w-none`) so `375px` never overflows.
- `PropFirmChallengeHUD.tsx:290` inner left header (`profileLabel` + `propfirm-profile-select`) and `TradeJournalPanel.tsx:267` version `<select>` row must wrap and apply `min-w-0 max-w-full` directly on `<select>` elements.
- `AppWorkspace.test.tsx` must mock `getShadowLeaderboard`, `getShadowTrades`, `getAuditBlocks`, `getRegimeStatus`, and include at least 1 closed `TradeRecord` in `getJournal` so dual-DOM mobile card assertions execute.

---

### Task 1: Responsive Root Shell & Navigation (`App.tsx`, `TopBar.tsx`, `WorkspaceNavBar.tsx`)

**Files:**
- Modify: `apps/web/src/App.tsx:185-225,291-334`
- Modify: `apps/web/src/components/TopBar.tsx:136-140,188-236,310-346`
- Modify: `apps/web/src/components/WorkspaceNavBar.tsx:98-185`
- Test: `apps/web/src/components/__tests__/WorkspaceNavBar.test.tsx` and `apps/web/src/components/__tests__/AppWorkspace.test.tsx`

**Interfaces:**
- Produces: `data-testid="pnl-summary-btn-mobile"` in `TopBar.tsx`, responsive shell classes on `workspace-main-canvas` and `workspace-nav-bar`.

- [ ] **Step 1: Write failing test for mobile Equity/PnL button and responsive nav bar**

In `apps/web/src/components/__tests__/WorkspaceNavBar.test.tsx`, add a test verifying `<nav data-testid="workspace-nav-bar">` uses `overflow-x-auto` (not `overflow-hidden`) and right telemetry strip has `hidden md:flex`.

- [ ] **Step 2: Run test to verify it fails**

Run: `Push-Location apps/web; npx vitest run src/components/__tests__/WorkspaceNavBar.test.tsx; Pop-Location`
Expected: FAIL because `workspace-nav-bar` currently has `overflow-hidden`.

- [ ] **Step 3: Update `App.tsx`, `TopBar.tsx`, and `WorkspaceNavBar.tsx`**

1. `apps/web/src/App.tsx`:
   - Line 186: `min-h-screen lg:h-screen w-full bg-[#020305] text-[#e6edf3] font-sans lg:overflow-hidden select-none flex flex-col`
   - Line 194: `<main className="flex-1 flex flex-col lg:flex-row min-h-0 lg:overflow-hidden p-2 gap-2">`
   - Line 198: `<section data-testid="workspace-main-canvas" className="flex-[7] flex flex-col min-w-0 lg:h-full gap-2 lg:overflow-hidden">`
   - Lines 203, 208, 218, 222: scope `TRADING` `overflow-hidden`, `flex-[6]`, `max-h-[55vh]`, `overflow-hidden` to `lg:`; give `ChartCanvas` wrapper `h-[280px] lg:h-auto lg:flex-[6] lg:min-h-[280px]`; add `overflow-x-auto` on `:222` and `whitespace-nowrap flex-shrink-0` on its 4 tab `<button>`s.
   - Lines 294, 306, 318: scope `lg:overflow-y-auto` (`PROPFIRM`, `QUANT`) and `lg:overflow-hidden` (`SHADOW_ARENA`).
   - Lines 328–332: `w-full lg:w-auto lg:flex-[3]` / `lg:flex-[4]` with `lg:min-w-[340px] lg:max-w-[420px]` (`lg:min-w-[380px] lg:max-w-[500px]`) and `lg:h-full lg:overflow-hidden`.
2. `apps/web/src/components/TopBar.tsx`:
   - Line 137: `flex flex-wrap items-center justify-between gap-y-1.5 px-2.5 py-1.5 lg:px-4 lg:py-2 ...`
   - Line 234: `flex flex-wrap items-center gap-1.5` (replacing `space-x-2`).
   - Hide `Cooldown:` prefix on `< sm` (`hidden sm:inline`), add `max-w-[140px] sm:max-w-none truncate` on broker `<select>`.
   - Add `w-full lg:hidden flex items-center justify-between gap-2 pt-1 border-t border-[#151d2c]` strip at bottom of `<header>` with Equity + clickable `data-testid="pnl-summary-btn-mobile"` opening `setIsPnlModalOpen(true)`.
3. `apps/web/src/components/WorkspaceNavBar.tsx`:
   - Line 102: `h-auto lg:h-9 min-h-[36px] flex-shrink-0 px-2.5 lg:px-3 py-1.5 lg:py-1 ... overflow-x-auto select-none`
   - Line 105: `flex items-center gap-1.5 flex-shrink-0`
   - Line 179: `hidden md:flex items-center gap-1.5 flex-shrink-0`

- [ ] **Step 4: Run `WorkspaceNavBar.test.tsx`**

Run: `Push-Location apps/web; npx vitest run src/components/__tests__/WorkspaceNavBar.test.tsx; Pop-Location`
Expected: PASS.

- [ ] **Step 5: Commit Task 1**

```powershell
git add apps/web/src/App.tsx apps/web/src/components/TopBar.tsx apps/web/src/components/WorkspaceNavBar.tsx apps/web/src/components/__tests__/WorkspaceNavBar.test.tsx
git commit -m "feat(ui): responsive shell, TopBar mobile summary, and scrollable WorkspaceNavBar"
```

---

### Task 2: Mobile `Fon Hesabı ($5K)` (`PropFirmChallengeHUD.tsx` & `TradeJournalPanel.tsx`)

**Files:**
- Modify: `apps/web/src/components/PropFirmChallengeHUD.tsx:268-388,407-605`
- Modify: `apps/web/src/components/TradeJournalPanel.tsx:267-299,410-635`
- Test: `apps/web/src/components/__tests__/AppWorkspace.test.tsx`

**Interfaces:**
- Produces: `data-testid="propfirm-history-mobile-cards"`, `data-testid="trade-journal-mobile-cards"`, `data-testid="trade-replay-btn-mobile"`.

- [ ] **Step 1: Write failing test in `AppWorkspace.test.tsx` for `PROPFIRM` mobile cards**

In `apps/web/src/components/__tests__/AppWorkspace.test.tsx`, mock at least 1 closed `TradeRecord` in `apiClient.getJournal` and assert `propfirm-history-mobile-cards` and `trade-journal-mobile-cards` (plus `trade-replay-btn-mobile`) render when switching to `PROPFIRM`.

- [ ] **Step 2: Run test to verify it fails**

Run: `Push-Location apps/web; npx vitest run src/components/__tests__/AppWorkspace.test.tsx; Pop-Location`
Expected: FAIL because `propfirm-history-mobile-cards` and `trade-journal-mobile-cards` do not exist yet.

- [ ] **Step 3: Implement mobile wrapping and `< md` cards in `PropFirmChallengeHUD.tsx` & `TradeJournalPanel.tsx`**

1. `PropFirmChallengeHUD.tsx`:
   - Add `flex-wrap gap-1.5` on `propfirm-topup-banner` (`:268`) and inner left header (`:290`); remove `whitespace-nowrap` on `profileLabel` (`:292`) and metric rows (`:436, :445, :469, :483, :504, :521`); add `max-w-full min-w-0` on `propfirm-profile-select` (`:301`); use `py-1.5 md:py-0` on action buttons (`:356, :368, :378`).
   - Wrap desktop cycle table (`:548`) in `hidden md:block md:max-h-36 md:overflow-y-auto` and add `md:hidden` mobile cards (`data-testid="propfirm-history-mobile-cards"`) showing `Dövrə #`, `Qazanc/Ziyan`, `Max Drawdown`, `Tarix`, `Status` (plus empty-state fallback).
2. `TradeJournalPanel.tsx`:
   - Replace `space-x-2` with `flex-wrap gap-2` on `:267`, add `min-w-0 max-w-full` on `<select>` (`:272`), scope `md:max-h-[340px] md:overflow-y-auto` on `:410`.
   - Wrap 11-column `<table>` in `hidden md:block`.
   - Add `md:hidden` mobile card feed (`data-testid="trade-journal-mobile-cards"`) rendering `KÖLGƏ YARIŞI` / `DÖVRƏ #N` banners (without duplicating desktop marker testids), expandable `STRATEGY_MILESTONES` cards, `needsTopUp` `10x` Net PnL display, and closed trade cards with `data-testid="trade-replay-btn-mobile"`.

- [ ] **Step 4: Run `AppWorkspace.test.tsx`**

Run: `Push-Location apps/web; npx vitest run src/components/__tests__/AppWorkspace.test.tsx; Pop-Location`
Expected: PASS.

- [ ] **Step 5: Commit Task 2**

```powershell
git add apps/web/src/components/PropFirmChallengeHUD.tsx apps/web/src/components/TradeJournalPanel.tsx apps/web/src/components/__tests__/AppWorkspace.test.tsx
git commit -m "feat(ui): mobile card views for PropFirmChallengeHUD and TradeJournalPanel"
```

---

### Task 3: Mobile `Kölgə Yarışı` (`ShadowArenaPanel.tsx`)

**Files:**
- Modify: `apps/web/src/components/ShadowArenaPanel.tsx:118,338-365,473-522,670-766,824,871-965`
- Test: `apps/web/src/components/__tests__/AppWorkspace.test.tsx`

**Interfaces:**
- Produces: `data-testid="shadow-leaderboard-mobile-cards"`, `data-testid="shadow-journal-mobile-cards"`, `data-testid="shadow-logs-mobile-cards"`.

- [ ] **Step 1: Write failing test in `AppWorkspace.test.tsx` for `SHADOW_ARENA` mobile cards**

In `apps/web/src/components/__tests__/AppWorkspace.test.tsx`, add `beforeEach` mocks for `apiClient.getShadowLeaderboard`, `apiClient.getShadowTrades`, `apiClient.getAuditBlocks`, and `apiClient.getRegimeStatus`, then assert `SHADOW_ARENA` hides `Autonomous Auto-Pilot` and renders `shadow-4yol-strip` and `shadow-leaderboard-mobile-cards`.

- [ ] **Step 2: Run test to verify it fails**

Run: `Push-Location apps/web; npx vitest run src/components/__tests__/AppWorkspace.test.tsx; Pop-Location`
Expected: FAIL because `shadow-leaderboard-mobile-cards` does not exist yet.

- [ ] **Step 3: Implement mobile layout & `< md` cards in `ShadowArenaPanel.tsx`**

1. Default `isLeaderboardOpen` (`:118`) to `true`.
2. Scope height/overflow traps to `lg:` (`lg:h-full lg:min-h-0` on outer container, `lg:overflow-hidden` on left column, `lg:min-h-0 lg:overflow-y-auto` on `<aside>`, `lg:min-h-0 lg:overflow-auto` on leaderboard wrapper).
3. Give `ChartCanvas` wrapper (`:473`) `h-[260px] lg:h-auto lg:flex-[6] lg:min-h-[260px]`.
4. Add `w-full sm:w-auto max-w-full min-w-0` on variant `<select>`, `flex-wrap gap-1.5` on `POSITION` & `UPCOMERS` headers, and `py-1.5 md:py-0.5` on mobile action buttons.
5. Wrap Leaderboard `<table>`, `JOURNAL` `<table>`, and `LOGS` `<table>` in `hidden md:block`, and render `md:hidden` mobile cards (`shadow-leaderboard-mobile-cards`, `shadow-journal-mobile-cards`, `shadow-logs-mobile-cards`).

- [ ] **Step 4: Run `AppWorkspace.test.tsx` and `WorkspaceNavBar.test.tsx` + production build**

Run: `npm run build --workspace=@tradeos/web; if ($?) { Push-Location apps/web; npx vitest run src/components/__tests__/AppWorkspace.test.tsx src/components/__tests__/WorkspaceNavBar.test.tsx; Pop-Location }`
Expected: Build exit code `0`, all tests PASS.

- [ ] **Step 5: Commit Task 3**

```powershell
git add apps/web/src/components/ShadowArenaPanel.tsx apps/web/src/components/__tests__/AppWorkspace.test.tsx
git commit -m "feat(ui): mobile card views and responsive stacking for ShadowArenaPanel"
```
