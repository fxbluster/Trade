# TradeOS-v2 Agent Rules — Quant Memory & Evolution Protocol

## Mandatory Pre-Flight Read (Before ANY Trading, Quant, or Execution Change)
Before proposing, testing, or modifying any trading strategy, pillar, risk parameter, SL/TP rule, or execution logic in `TradeOS-v2`, you **MUST** use the **Nizami Gəncəvi** Top-Down pyramid:
1. `.agents/quant-memory/nizami-ganjavi/L1_INDEX.md` (Master index + `[KEY]` tags)
2. `.agents/quant-memory/nizami-ganjavi/L2_CHAPTERS.md` -> `albums/*.md` (Drill down into matching `[KEY]` chapters/albums)
3. `.agents/quant-memory/IDEAL_STATE.md` & `.agents/quant-memory/LEARNINGS.md`
4. `.agents/quant-memory/EXPERIMENTS.jsonl` (Layer 4 raw ledger)

## Mandatory 2-Step Gate & Ledger Update
1. **Test First:** Every strategy/parameter change must pass BOTH:
   - **Step 1 (Microscope):** Recent `6–10h` live Binance Futures `Incident Replay`
   - **Step 2 (Macroscope):** `30-Day` Full-Matrix Kronos (`SOLUSDT, BTCUSDT, ETHUSDT, XRPUSDT`, `Maker GTX 2bps` + stress check)
2. **Always Record (Nizami Gəncəvi Bottom-Up):** After every Kronos experiment, `/nasreddin-tusi` tournament, live audit, or deployment (including `REJECTED` experiments), append a factual JSON line to `.agents/quant-memory/EXPERIMENTS.jsonl` (L4), create/update the album in `.agents/quant-memory/nizami-ganjavi/albums/` (L3), and update `L2_CHAPTERS.md` (L2), `L1_INDEX.md` (L1), and `IDEAL_STATE.md` / `LEARNINGS.md` if needed.
3. **Journal Milestone:** On live strategy deploys, add the new `v2.X` entry to `STRATEGY_MILESTONES` in `apps/web/src/components/TradeJournalPanel.tsx`.

## Post-Push / Railway Deploy Verification Rule
Whenever you run `git push` (after explicit user confirmation) to deploy changes to Railway:
1. Verify/trigger the Railway deployment (`redeploy(latestCommit: true)` if GitHub auto-deploy did not start immediately).
2. **Always set a timer (`schedule` tool, e.g., `DurationSeconds: 150`)** to wake up automatically, check `list-deployments` + `/api/health`, and report the live deploy status to the user without waiting for them to ask.

## Live & Shadow Champion Sync Rule
Whenever you modify a Shadow Arena variant (`DEFAULT_SHADOW_VARIANTS`), if that variant is currently the active **Live Champion** (`CANLI` in the active Yol), you **MUST** also ensure the live `AutoPilotManager` / `regime_champions` config receives the exact same change on boot/switch — never let Shadow Champion and Live `AutoPilot` run divergent configs.
