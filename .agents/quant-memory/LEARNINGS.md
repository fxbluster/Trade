# TradeOS-v2 Quant Learnings & Anti-Patterns (Never Repeat)

> Append-only lessons learned from Kronos Full-Matrix replays and live audits. Do NOT re-introduce any proven anti-pattern below without new 30-day Kronos evidence.

## Proven Anti-Patterns (DO NOT RE-ENABLE)
1. **Inverse R:R (`1.5x ATR SL / 0.8x ATR TP1`):** Requires >68% WR just to break even after fees (`PF = 0.273` in `v2.3`). Always keep `TP1 >= 1.5x SL`.
2. **`LIQ_CLUSTERS` as Magnet (`v2.3`):** Treating nearby liquidation pools as magnets had `37.14%` 1h accuracy (`avgFwd = -0.1088%`). Inverting it to Sweep Rejection / Support Bounce raised accuracy to **`56.5%–63.6%`**.
3. **`MOMENTUM_RVOL` (`44.9%–46.8%`):** Consistently loses across all 4 coins on 30d data. Keep weight at `0%`.
4. **`MacroVeto` + `NoiseBand` Veto + `MGS` Dilution (`v2.4`):** Combined, they blocked `8,600+` bars in 30 days and left only 20 worst-case trades (`PF = 0.084`, `-$4,198`).
5. **Shorting/Buying Mid-Candle into `>= 1.2%` Vertical Squeezes (`v2.5` incident):** `00:14:48 ETHUSDT` shorted mid-candle during `+3.08%` squeeze and hit SL at `1619.27` before reverting. Always enforce `COUNTER_IMPULSE_GUARD (1.2%)`.
6. **40-Minute `TIME_DECAY_EXIT` with `3.0x ATR` TP1:** Too short for `3.0x ATR` targets to play out; `8h` (`32` bars) matches Kronos parity.
7. **Unconditional Multi-Slot (`v27_3slot` in Shadow Arena R1):** Opening slot 2/3 while slot 1 is still underwater caused correlated multi-symbol losses (`11` trades, `45.5%` WR, `PF 0.23`, `-$492.09`, `MDD $543.90` vs Live `v2.6` `+$652.08`). Only test `Protected 2-Slot` (slot 2 unlocked only after slot 1 reaches `BE`/`TP1`).

## Proven Edges & Measurement Gotchas
1. **4 Orthogonal Signals:** `FUNDING_ARBITRAGE` (`>= 0.006%`), `LIQ_CLUSTERS` (sweep bounce/rejection), `NATIVE_SMC` (`VPIN < 0.85`), and `15m CVD_ABSORPTION` (`±18%`).
2. **Fee Parity in Kronos:** Live uses **Maker Post-Only (`GTX`)** (`feeBps: 2, slippageBps: 0`, `0.04%` round-trip). Running Kronos with default `5+5 bps` (`0.20%` round-trip) artificially deducts `~$4,800` over 200+ trades.
3. **Risk Sizing (`0.35%`):** `$200` (`0.4%`) gave `MDD P95 = $2,610` (> `$2,500` Upcomers limit). `$175` (`0.35%`, `$17.50` real on `$5K`) keeps risk bounded.
4. **1-Slot Path-Dependency & Replay Timestamp Parity (`SHADOW-ARENA-R1`):** In `1-slot` mode, a single stuck trade (`v26_control` `SOLUSDT BUY`, 6h hold, `-$178.77`) can block 3 subsequent winners caught by Live `v2.6`. Also, `ConfluenceEngine` must use `data.timestamp ?? Date.now()` (`ecd2030`) so historical/recorded replays do not expire `CVD_ABSORPTION` windows.

## Recent Lessons (`2026-12-09` → `2026-12-13`)
5. **Protected 2-Slot Dominates 1-Slot (`SHADOW-ARENA-R3`, `90.4h`):** `v27_2slot_prot` (`46` trades, `73.9%` WR, `PF 1.64`, `+$1,119.77`, `MDD -$383`) beat both `v26_control` (`+$370.63`, `PF 1.21`, `MDD -$764.87`) and Live `v2.6` (`+$270.26 10x`, `PF 1.14`, `MDD -$683.97`) by `3x–4x` PnL and half the drawdown. Unlocking Slot 2 (`>=72`) ONLY after Slot 1 reaches `BE/TP1` avoids correlated underwater losses (`v27_3slot` fail in R1) while capturing secondary trends (e.g., `ETHUSDT BUY TP2 +$284.97`).
6. **Weak `SELL` Entries (`8/12` losses in `v27_2slot_prot`):** `SELL` signals where `MACRO_REGIME`, `NATIVE_SMC`, `CVD_ABSORPTION`, and `ORDER_FLOW_L2` were all `NEUTRAL` (relying only on `LIQ_CLUSTERS + SENTIMENT`) suffered `$0.00` MFE straight Stop-Losses (`v27_strict_sell` & `v27_anti_imp` test this in R4).
7. **`1s` Market Recorder & Sim2Real Parity (`115a038`):** Recording `c` (1s close price), `eb`, `sent/sb`, and `economicEvents` plus preventing duplicate `(t, s)` buckets (from exchange vs local clock skew) and modeling FIFO queue + latency + 8h funding + taker exits brought `recorder1sReplay.ts` to `16/18` (`89%`) parity on live/shadow trades.
8. **Non-Stationarity & Future Architecture:** No single static parameter set wins across both strong trends and sideways chop (`v2.6` Cycle #3 `+$3,015` vs 90h chop `+$270`). Next architecture milestone (after 3–4 days of R4 + clean `1s` data): **4-Regime Adaptive Champion + Statistical Shadow Auto-Promotion** (`Bull`, `Bear`, `Chop`, `High-Vol`).
