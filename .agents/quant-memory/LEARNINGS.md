# TradeOS-v2 Quant Learnings & Anti-Patterns (Never Repeat)

> Append-only lessons learned from Kronos Full-Matrix replays and live audits. Do NOT re-introduce any proven anti-pattern below without new 30-day Kronos evidence.

## Proven Anti-Patterns (DO NOT RE-ENABLE)
1. **Inverse R:R (`1.5x ATR SL / 0.8x ATR TP1`):** Requires >68% WR just to break even after fees (`PF = 0.273` in `v2.3`). Always keep `TP1 >= 1.5x SL`.
2. **`LIQ_CLUSTERS` as Magnet (`v2.3`):** Treating nearby liquidation pools as magnets had `37.14%` 1h accuracy (`avgFwd = -0.1088%`). Inverting it to Sweep Rejection / Support Bounce raised accuracy to **`56.5%–63.6%`**.
3. **`MOMENTUM_RVOL` (`44.9%–46.8%`):** Consistently loses across all 4 coins on 30d data. Keep weight at `0%`.
4. **`MacroVeto` + `NoiseBand` Veto + `MGS` Dilution (`v2.4`):** Combined, they blocked `8,600+` bars in 30 days and left only 20 worst-case trades (`PF = 0.084`, `-$4,198`).
5. **Shorting/Buying Mid-Candle into `>= 1.2%` Vertical Squeezes (`v2.5` incident):** `00:14:48 ETHUSDT` shorted mid-candle during `+3.08%` squeeze and hit SL at `1619.27` before reverting. Always enforce `COUNTER_IMPULSE_GUARD (1.2%)`.
6. **40-Minute `TIME_DECAY_EXIT` with `3.0x ATR` TP1:** Too short for `3.0x ATR` targets to play out; `8h` (`32` bars) matches Kronos parity.

## Proven Edges & Measurement Gotchas
1. **4 Orthogonal Signals:** `FUNDING_ARBITRAGE` (`>= 0.006%`), `LIQ_CLUSTERS` (sweep bounce/rejection), `NATIVE_SMC` (`VPIN < 0.85`), and `15m CVD_ABSORPTION` (`±18%`).
2. **Fee Parity in Kronos:** Live uses **Maker Post-Only (`GTX`)** (`feeBps: 2, slippageBps: 0`, `0.04%` round-trip). Running Kronos with default `5+5 bps` (`0.20%` round-trip) artificially deducts `~$4,800` over 200+ trades.
3. **Risk Sizing (`0.35%`):** `$200` (`0.4%`) gave `MDD P95 = $2,610` (> `$2,500` Upcomers limit). `$175` (`0.35%`, `$17.50` real on `$5K`) keeps risk bounded.
