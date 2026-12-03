# TradeOS-v2 Agent Rules — Quant Memory & Evolution Protocol

## Mandatory Pre-Flight Read (Before ANY Trading, Quant, or Execution Change)
Before proposing, testing, or modifying any trading strategy, pillar, risk parameter, SL/TP rule, or execution logic in `TradeOS-v2`, you **MUST** read:
1. `.agents/quant-memory/IDEAL_STATE.md` (Current State vs Ideal State targets)
2. `.agents/quant-memory/LEARNINGS.md` (Proven anti-patterns — **never** re-enable disabled losers without new 30d Kronos proof)
3. `.agents/quant-memory/EXPERIMENTS.jsonl` (Full history of `v2.3`..current experiments, 6h incident replays, 30d Kronos results, and live outcomes)

## Mandatory 2-Step Gate & Ledger Update
1. **Test First:** Every strategy/parameter change must pass BOTH:
   - **Step 1 (Microscope):** Recent `6–10h` live Binance Futures `Incident Replay`
   - **Step 2 (Macroscope):** `30-Day` Full-Matrix Kronos (`SOLUSDT, BTCUSDT, ETHUSDT, XRPUSDT`, `Maker GTX 2bps` + stress check)
2. **Always Record:** After every Kronos experiment, stress test, live audit, or deployment (including `REJECTED` experiments), append a factual JSON line to `.agents/quant-memory/EXPERIMENTS.jsonl` and update `IDEAL_STATE.md` / `LEARNINGS.md` if the state or lessons changed.
3. **Journal Milestone:** On live strategy deploys, add the new `v2.X` entry to `STRATEGY_MILESTONES` in `apps/web/src/components/TradeJournalPanel.tsx`.
