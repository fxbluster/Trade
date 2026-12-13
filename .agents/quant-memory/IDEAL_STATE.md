# TradeOS-v2 Quant Evolution — Current State -> Ideal State

> Inspired by LifeOS (`IDEALSTATE` + `StateLog` + `TELOS`). Every Antigravity session MUST read this file, `LEARNINGS.md`, and `EXPERIMENTS.jsonl` BEFORE proposing or testing any strategy change.

## 1. Current State (`v2.7`, Commit `37423f0`, Deployed on Railway `455509ec`)
- **Live Engine (`v2.7` — `Protected 2-Slot`, promoted from Shadow Arena R3 winner `v27_2slot_prot`):**
  - **4 Orthogonal Signals (`>= 2` votes required, `score >= 70`):**
    1. `FUNDING_ARBITRAGE` (`|fundingRate| >= 0.006%`, `NEUTRAL_BAND = 0.004%`, `HIGH = ±0.015%`)
    2. `LIQ_CLUSTERS` (Sweep Rejection / Support Bounce — `56.5%–63.6%` 1h hit rate)
    3. `NATIVE_SMC` (gated on `VPIN < 0.85`)
    4. `CVD_ABSORPTION` (`15m` rolling absorption fallback `|deltaRatio15m| >= 18%`)
  - **Disabled Noise / Blockers:** `MacroVeto` OFF, `NoiseBand` veto OFF, `MOMENTUM_RVOL` `0%`, `MGS` dilution OFF, whole-trade `VPIN` veto OFF.
  - **Entry Protection:** `COUNTER_IMPULSE_GUARD` (`1.2%`) + **Protected 2-Slot** (`maxConcurrentPositions = 2`; Slot 2 with `minScore >= 72` and `0.75x` margin unlocks ONLY after Slot 1 reaches `BE` or `TP1`).
  - **Geometry & Risk:** `SL = max(2.0x ATR, 0.8%)`, `TP1 = max(3.0x ATR, 1.2%)`, `TP2 = max(4.5x ATR, 1.5x TP1, 2.4%)`, `TIME_DECAY_EXIT = 8h`, Risk = `0.35%` (`$17.50` real / `$175` Upcomers virtual).
- **Verified Benchmarks:**
  - **`v2.6` Cumulative Live (`100` trades, `12-03` → `12-13`):** `71W/29L` (`71.0%` WR), `PF 1.69`, `+$329.87` real, `MaxDD -$85.59`.
  - **Shadow Arena Round #3 (`90.4h`, `46` trades):** `v27_2slot_prot` won **`+$1,119.77`** (`73.9%` WR, `PF 1.64`, `MDD -$383.00`) vs Live `v2.6` `+$270.26` (`10x`) & `v26_control` `+$370.63` (`PF 1.21`, `MDD -$764.87`).
  - **Shadow Arena Round #4 (Active):** `10` `v2.7`-derived variants running live (`v27_control`, `v27_anti_imp`, `v27_fast_be125`, `v27_be14_anti`, `v27_strict_sell`, `v27_4h_decay`, `v27_no_xrp_weak`, `v27_high_conv_74`, `v27_wide_tp2`, `v27_3slot_prot`).
  - **1s Market Recorder & Sim2Real Replay (`115a038`):** Live `1s` recorder captures `p, h, l, c, b, q, m, f, bb, ba, 5s L2 bids/asks, vpin, cvd, eb, sent/sb, economicEvents` (duplicate-bucket-free, R2 cloud sync); `recorder1sReplay.ts` models FIFO queue, latency, 8h funding, and taker exits (`16/18` trade parity on pre-`c` `12-12` archive).

## 2. Ideal State (Next Targets)
1. **Upcomers `$50K` Safety:** Reduce `MDD P95` from `$2,554` to **`< $2,000`** and raise `pPass` from `70.0%` to **`>= 85%`**.
2. **Walk-Forward Robustness:** Out-of-Sample (`OOS`) `PF >= 1.30` and `decayRatio >= 0.65` across all 4 coins.
3. **Zero Circular Regression:** Every hypothesis is logged in `EXPERIMENTS.jsonl` and tested via the **2-Step Gate** (`1s Market Replay` / `Incident Replay` + `30d Full-Matrix`) before touching live code.
4. **NEXT MAJOR ROADMAP GOAL — 4-Regime Adaptive Champion + Auto-Promotion (Planned after 3–4 days of Round #4 + clean `1s` data):**
   - Because crypto is **non-stationary** (no single static version wins in every regime: `v2.6` made `+$3,015` in trending Cycle #3 vs `+$270` in 90h sideways chop), build a **4-Regime Detector** (`Bull Trend`, `Bear Trend`, `Chop/Range`, `High-Vol/Panic` via `ADX/ATR/EMA200` with hysteresis to avoid whipsaws).
   - Maintain a **Regime Champion** per regime (auto-switching live config when confirmed regime shifts).
   - Add **Statistical Auto-Promotion** from the `10–15`-variant Shadow Arena (`>= 20–25` closed trades, higher `PF` by `+0.25`, lower `MaxDD`, plus `CUSUM` degradation fallback) so the system adapts continuously without manual guesswork.
