# Kronos Lab: 2026-12-03 Kəşf & Walk-Forward Hesabatı

**Commitlər:** `1268c04` (`Full-Matrix`), `42d9448` (`auditSummary`), `9417a72` (`bar-close` + `Funding`), `fe289c6` (`missedBigMoves` + `--detailed-logs`).

## 1. 14 Günlük Baza & `Threshold / SL` Sweep (`REJECTED`)
* `BASELINE_t70`: `27` trade | `WR 29.6%` | `PF 0.273` | `-$3,323.01` | `pPass = 0%`
* `THRESH_60`: `88` trade | `WR 43.2%` | `PF 0.591` | `-$4,919.84` | `pPass = 3.8%`
* `THRESH_65`: `51` trade | `WR 41.2%` | `PF 0.568` | `-$3,113.15` | `pPass = 1.3%`
* `THRESH_60_SL15`: `76` trade | `WR 46.1%` | `PF 0.528` | `-$4,695.00` | `pPass = 0.1%`
* **Dərs:** Təkcə `threshold`-u aşağı salmaq və ya `SL`-i uzatmaq `0.53:1` R:R-i xilas etmir.

## 2. Statistik Siqnal Skanı (`14d`, 4 Coin)
* `NegFunding_Buy_4h` (`<= -0.01%`): `n = 159`, `WR 53.5%`, **`+0.301%` avg 4h**
* `PosFunding_Sell_4h` (`>= +0.01%`): `n = 388`, `WR 57.5%`, **`+0.059%` avg 4h**
* `FadeLiq_2h` (`LIQ_CLUSTERS` əksi): `n = 516`, **`WR 62.8%`**, `+0.076%` avg 2h
* `Absorb_Bull_2h` / `Absorb_Bear_2h` (`15m` delta udulması): `n = 63 / 61`, `WR 54.0% / 57.4%`
* `SMC_LowVpin_2h` (`vpin < 0.70`) vs `SMC_HighVpin_2h` (`vpin > 0.95`): `52.3% (+0.010%)` vs `49.1% (-0.026%)`

## 3. 30 Günlük Walk-Forward (`All4Coins`, `$200` risk, `Maker GTX 2bps`)
* **Tam 30 gün:** `217` trade | `WR 55.3%` | **`PF 1.556`** | **`+$9,708`** | `pPass 84.6%` | `MDD P95 $2,610`
  * `SOL +$2,135` | `BTC +$2,367` | `ETH +$1,738` | `XRP +$3,467`
* **In-Sample (Gün 1–15):** `101` trade | `WR 64.4%` | `PF 2.128` | `+$7,217` | `pPass 99.3%`
* **Out-of-Sample (Gün 16–30):** `116` trade | `WR 47.4%` | **`PF 1.225`** | **`+$2,491`** | `pPass 58.8%` (`decayRatio = 0.58`)
