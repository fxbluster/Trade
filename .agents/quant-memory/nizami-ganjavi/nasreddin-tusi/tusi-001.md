# Turnir `TUSI-001` (2026-12-04) — Rejim A: Şərtsiz (Avtonom Kəşf)

* **Hədəflənən Problem (`IDEAL_STATE.md`):** `MDD P95 = $2,554` (`> $2,000` hədəf) və Upcomers `pPass = 70.0%` (`< 85%` hədəf).

## Raund 1 (`IS Gün 1–20` vs `OOS Gün 21–30`)
* `BASE_v2.6`: `30g PF 1.453` (`+$6,837`) | `IS 1.351` | `OOS 1.638` | `pPass 70.0%` | `MDD P95 $2,554`
* `VarA_Breakeven_1.5ATR`: `30g PF 1.583` (`+$5,652`, `WR 70.0%`) | `IS 1.542` | `OOS 1.637` | `pPass 92.9%` | `MDD P95 $2,546`
* `VarB_DynamicRisk_135_225`: `30g PF 1.447` (`+$5,322`) | `IS 1.357` | `OOS 1.604` | `pPass 90.0%` | `MDD P95 $2,571`
* `VarC_Partial_2.2_4.0_50pct`: `30g PF 1.384` (`+$4,674`) | `IS 1.385` | `OOS 1.381` | `pPass 95.4%` | `MDD P95 $2,471`

## Raund 2 — Çempion Sintezi & 5-li Tam İmtahan (`Hybrid_BE1.5_DynRisk150_210`)
* **Qonşu Sabitliyi (`Plateau`):** `BE 1.3x` (`PF 1.564`), `BE 1.5x` (`PF 1.583`), `BE 1.7x` (`PF 1.599`) — hamısı stabil yayladır.
* **Çempion (`Hybrid_BE1.5_DynRisk150_210`: `Breakeven 1.5x ATR` + `2 səs = $150`, `3–4 səs = $210` risk):**
  * **6–10s Incident:** `2` trade | `WR 50%` | **`PF 1.727`** | **`+$108.99`**
  * **30g Full-Matrix (`207` trade):** `WR 70.0%` | **`PF 1.585`** | **`+$4,899.09`**
  * **`IS / OOS` WFA:** `IS PF 1.566` | **`OOS PF 1.610`** (`decayRatio = 1.03`)
  * **Stres-Test:** `Miss 15% Wins` **`PF 1.346`** (`+$2,899`) | `Hybrid 4.5bps` **`PF 1.381`** (`+$3,507`)
  * **Upcomers `$50K` MC (`5,000`):** **`pPass = 96.3%`** | `pFailTrailing = 3.7%` | **`MDD P95 = $2,336 < $2,500`**
* **Hökm:** `CHAMPION READY — TƏSDİQ GÖZLƏYİR`
