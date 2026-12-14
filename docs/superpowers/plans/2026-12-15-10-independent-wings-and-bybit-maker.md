# 10 Independent Strategy Wings & Bybit Maker (GTX) Execution Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the global Bybit `Maker (GTX)` low fill-rate (`14.3%`) and replace the 10 cloned/hierarchical shadow variants with 10 genuinely independent, equal-peer strategy wings with full 1:1 live promotion parity and per-wing audit telemetry.

**Architecture:** Extend `ShadowVariantConfig` with `allowedSymbols`, `minDirectionalVotes`, and `tp1CloseRatio`, enforce them identically in `ShadowArenaService` and `AutoPilotManager` (via `mapShadowConfigToAutoPilot`), replace `DEFAULT_SHADOW_VARIANTS` with 10 distinct wings (no "Control/Base/Live Mirror" slot), and tune `ChasingExecutionEngine` BBO-join + timeout parameters. Validate via Kronos 2-Step Gate before deploying.

**Tech Stack:** TypeScript, Node.js, SQLite WAL, Bybit V5 REST/WS, Vitest, Kronos Replay.

## Global Constraints

- **No "Base / Control / Live Mirror" Wing:** All 10 wings are equal, independent strategy peers.
- **No Proven Anti-Patterns:** Never re-enable inverse R:R (`1.5x/0.8x`), `MOMENTUM_RVOL`, `MacroVeto`, `NoiseBand`, or `40m` decay (`LEARNINGS.md`).
- **2-Step Gate Required:** Strategy/execution changes must pass `6h Incident Replay` + `30d Full-Matrix Kronos` and be logged to `.agents/quant-memory/EXPERIMENTS.jsonl` + Nizami Gəncəvi album before live deploy.

---

### Task 1: Improve Global Bybit Maker (`GTX`) Fill Rate (`chasingExecutionEngine.ts`)

**Files:**
- Modify: `apps/server/src/services/chasingExecutionEngine.ts:106-115,184-190`
- Test: `apps/server/src/services/__tests__/chasingExecutionEngine.test.ts`

- [ ] **Step 1: Add/update unit test for `spreadTicks >= 2` BBO join (`0` offset) and `25s` default timeout**
- [ ] **Step 2: Run test to verify it fails**
- [ ] **Step 3: Update `ChasingExecutionEngine` (`timeoutMs = 25_000`, `maxAmendments = 15`, `spreadTicks >= 2` -> `0` offset ticks)**
- [ ] **Step 4: Run `chasingExecutionEngine.test.ts` and confirm PASS**
- [ ] **Step 5: Commit Task 1**

---

### Task 2: Extend `ShadowVariantConfig` & 1:1 Live Parity (`types.ts`, `shadowArenaService.ts`, `regimeChampionService.ts`, `autoPilot.ts`)

**Files:**
- Modify: `packages/shared/src/types.ts:122-150`
- Modify: `apps/server/src/services/shadowArenaService.ts`
- Modify: `apps/server/src/services/regimeChampionService.ts`
- Modify: `apps/server/src/engine/autoPilot.ts` (if `allowedSymbols`, `minDirectionalVotes`, `tp1CloseRatio` need live enforcement)
- Test: `apps/server/src/services/__tests__/shadowArenaService.test.ts`, `apps/server/src/services/__tests__/regimeChampionService.test.ts`

- [ ] **Step 1: Write unit tests verifying `allowedSymbols`, `minDirectionalVotes`, and `tp1CloseRatio` in `ShadowArenaService` and `mapShadowConfigToAutoPilot`**
- [ ] **Step 2: Run tests to verify failure**
- [ ] **Step 3: Add `allowedSymbols`, `minDirectionalVotes`, `tp1CloseRatio` to `ShadowVariantConfig` and wire them in `ShadowArenaService`, `mapShadowConfigToAutoPilot`, and `AutoPilot`**
- [ ] **Step 4: Run tests and confirm PASS**
- [ ] **Step 5: Commit Task 2**

---

### Task 3: Deploy 10 Independent Strategy Wings & Kronos 2-Step Gate

**Files:**
- Modify: `apps/server/src/services/shadowArenaService.ts` (`DEFAULT_SHADOW_VARIANTS`)
- Update: `.agents/quant-memory/EXPERIMENTS.jsonl`, `.agents/quant-memory/nizami-ganjavi/`, `apps/web/src/components/TradeJournalPanel.tsx` (`STRATEGY_MILESTONES`)

- [ ] **Step 1: Replace `DEFAULT_SHADOW_VARIANTS` with the 10 independent wings (`v28_sweep_reclaim`, `v28_fast_be_xrp`, `v28_chop_scalp`, `v28_trend_rider`, `v28_sniper_78`, `v28_majors_only`, `v28_alts_strict`, `v28_micro_pure`, `v28_tight_defense`, `v28_multi_slot_3`)**
- [ ] **Step 2: Run Kronos 2-Step Gate (`6h Incident` + `30d Full-Matrix`) on the Maker & Wing configs and log to Nizami Gəncəvi**
- [ ] **Step 3: Run full server + web test suite (`npm test`) and build**
- [ ] **Step 4: Commit, push, deploy to Railway, and reset ONLY the shadow arena (keeping live PropFirm cycle intact if requested, or clean start per user)**
