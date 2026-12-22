# TradeOS-v2 Agent Rules — Quant Memory & Evolution Protocol

## Pre-Flight Read (Before ANY Trading, Quant, or Execution Change)
Before proposing, testing, or modifying any trading strategy, pillar, risk parameter, SL/TP rule, or execution logic in `TradeOS-v2`, read:
1. `.agents/quant-memory/IDEAL_STATE.md` & `.agents/quant-memory/LEARNINGS.md`
2. `.agents/quant-memory/EXPERIMENTS.jsonl` (raw ledger)

## Testing & Ledger Update
1. **Test First:** Every strategy/parameter change should be validated against recent live data / replay before live deployment.
2. **Record Changes:** Log experiments and live audit outcomes in `.agents/quant-memory/EXPERIMENTS.jsonl` and update `IDEAL_STATE.md` / `LEARNINGS.md` when needed.
3. **Journal Milestone:** On live strategy deploys, add the new `v2.X` entry to `STRATEGY_MILESTONES` in `apps/web/src/components/TradeJournalPanel.tsx`.
4. **Slugs Config-Change Divider Rule:** Whenever you modify any Slugs / Shadow Arena variant preset (`DEFAULT_SHADOW_VARIANTS`) in code, you **MUST** also add a corresponding `AYAR DƏYİŞİKLİYİ` divider marker (date/time + short commit/summary) for the affected variant IDs in `apps/web/src/components/ShadowArenaPanel.tsx` so the user can always clearly see which trades happened before vs. after the change.

## Post-Push / Railway Deploy Verification Rule
Whenever you run `git push` (after explicit user confirmation) to deploy changes to Railway:
1. Verify/trigger the Railway deployment (`redeploy(latestCommit: true)` if GitHub auto-deploy did not start immediately).
2. **Always set a timer (`schedule` tool, e.g., `DurationSeconds: 150`)** to wake up automatically, check `list-deployments` + `/api/health`, and report the live deploy status to the user without waiting for them to ask.

## Live & Shadow Champion Sync Rule
Whenever you modify a Shadow Arena variant (`DEFAULT_SHADOW_VARIANTS`), if that variant is currently the active **Live Champion** (`CANLI` in the active Yol), you **MUST** also ensure the live `AutoPilotManager` / `regime_champions` config receives the exact same change on boot/switch — never let Shadow Champion and Live `AutoPilot` run divergent configs.

## Single-Kernel Live & Slugs Parity Rule (`SlugExecutionEngine` = Sole Trading Brain)
1. **Never Add Standalone Trading Rules Inside `AutoPilotManager`:** Every change to entry gates, pillar weighting, `15m` counter-impulse guards, L2 staleness checks, SL/TP geometry, position sizing, maker chase / `LIMIT IOC` taker fallback, post-close cooldowns (`reentryCooldownMs`, `slLockoutMs`), or open-position exit rules **MUST** be implemented inside `apps/server/src/services/slugExecutionEngine.ts` (and `SlugConfig` + `mapSlugConfigToAutoPilot` in `regimeChampionService.ts` whenever per-variant).
2. **Preserve Per-Variant Independence:** Each of the 40 Slugs retains its own distinct `SlugConfig` parameters (including optional `pillarWeights` for 7-pillar presets); `SlugExecutionEngine` is the single shared calculator that executes each variant's rules identically in `Slugs` and on Live `AutoPilotManager`.
3. **Mandatory Parity Gate Before Commit/Deploy:** Every trading, sizing, chasing, or exit change **MUST** pass `npx vitest run apps/server/src/__tests__/slugsParity.test.ts` (100% green, including all dual-runner Live vs. `TWIN` scenarios) before committing or pushing.
