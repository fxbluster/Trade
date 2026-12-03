# TradeOS-v2 Quant Evolution — Current State -> Ideal State

> Inspired by LifeOS (`IDEALSTATE` + `StateLog` + `TELOS`). Every Antigravity session MUST read this file, `LEARNINGS.md`, and `EXPERIMENTS.jsonl` BEFORE proposing or testing any strategy change.

## 1. Current State (`v2.6`, Commit `a96d119`, Deployed on Railway)
- **Live Engine (`1:1 Kronos Parity`):**
  - **4 Orthogonal Signals (`>= 2` votes required, `score >= 70`):**
    1. `FUNDING_ARBITRAGE` (`|fundingRate| >= 0.006%`, `NEUTRAL_BAND = 0.004%`, `HIGH = ±0.015%`)
    2. `LIQ_CLUSTERS` (Sweep Rejection / Support Bounce — `56.5%–63.6%` 1h hit rate)
    3. `NATIVE_SMC` (gated on `VPIN < 0.85`)
    4. `CVD_ABSORPTION` (`15m` rolling absorption fallback `|deltaRatio15m| >= 18%`)
  - **Disabled Noise / Blockers:** `MacroVeto` OFF, `NoiseBand` veto OFF, `MOMENTUM_RVOL` `0%`, `MGS` dilution OFF, whole-trade `VPIN` veto OFF.
  - **Entry Protection:** `COUNTER_IMPULSE_GUARD` (`1.2%` — blocks counter-trend `SELL` into `>= +1.2%` 15m candle or `BUY` into `<= -1.2%` 15m candle).
  - **Geometry & Risk:** `SL = max(2.0x ATR, 0.8%)`, `TP1 = max(3.0x ATR, 1.2%)`, `TP2 = max(4.5x ATR, 1.5x TP1, 2.4%)`, `TIME_DECAY_EXIT = 8h` (`32` bars), Risk = `0.35%` (`$17.50` real / `$175` Upcomers virtual).
- **Verified Benchmarks (`v2.6`):**
  - **6–10h Incident Replay (incl. `00:00` `+3.96%` squeeze):** `2` trades | `WR 50%` | **`PF = 1.727`** | **`+$127.25`**
  - **30-Day Full-Matrix (`4` coins, `Maker GTX 2bps`):** `207` trades | `WR 50.7%` | **`PF = 1.453`** | **`+$6,837.16`** | `pPass = 70.0%` | `pFailTrailing = 7.0%` | `MDD P95 = $2,554`

## 2. Ideal State (Next Targets)
1. **Upcomers `$50K` Safety:** Reduce `MDD P95` from `$2,554` to **`< $2,000`** and raise `pPass` from `70.0%` to **`>= 85%`**.
2. **Walk-Forward Robustness:** Out-of-Sample (`OOS`) `PF >= 1.30` and `decayRatio >= 0.65` across all 4 coins (`BTCUSDT` currently weakest at `PF 1.142`).
3. **Zero Circular Regression:** Every hypothesis is logged in `EXPERIMENTS.jsonl` (even rejected ones) and tested via the **2-Step Gate** (`Incident Replay 6-10h` + `30d Full-Matrix`) before touching live code.
