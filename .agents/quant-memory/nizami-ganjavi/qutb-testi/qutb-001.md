# Qütb Testi #001 — `v2.6` (Baza) vs `v2.7` (`BE 1.5x + DynRisk`)

* **Tarix:** 2026-12-05
* **Əks-Rejim Pəncərəsi:** `2026-08-16 → 2026-09-14` (`+33.91%` Buğa Rallisi: `SOL +36.12%`, `BTC +23.95%`, `ETH +33.60%`, `XRP +41.97%`)
* **Keş Tag:** `opposite_2026_09_14` (`2,880` ədəd 15m şam × 4 coin, `Maker GTX 2bps`)

---

## 1. Ümumi Nəticə & Upcomers `$50K` Monte Carlo (5,000)

| Variant | Əməliyyat | 30g Qazanc | 30g Win Rate | PF | `pPass` | `pFailTrail` | `MDD P95` | Stres (`Miss15%` / `4.5bps`) | Hökm |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`v2.6` (Baza)** | 219 | `-$2,414.18` | 42.0% | 0.874 | 21.1% | 20.4% | $2,637 | `PF 0.725` / `PF 0.799` | ❌ `QÜTB KƏSİLDİ` |
| **`v2.7` (`BE 1.5x + DynRisk`)** | 219 | `-$2,584.34` | 63.5% | 0.773 | 8.0% | 48.8% | $2,631 | `PF 0.627` / `PF 0.677` | ❌ `QÜTB KƏSİLDİ` |

## 2. Coin-Coin Kəsik (`SOL / BTC / ETH / XRP`)

* **`v2.6`:** `BTCUSDT` (`44`, `WR 47.7%`, `PF 1.252`, **`+$715.06`**) | `ETHUSDT` (`33`, `WR 42.4%`, `PF 0.881`, `-$357.13`) | `SOLUSDT` (`61`, `WR 39.3%`, `PF 0.821`, `-$1,031.22`) | `XRPUSDT` (`81`, `WR 40.7%`, `PF 0.768`, `-$1,740.89`)
* **`v2.7`:** `BTCUSDT` (`44`, `WR 84.1%`, `PF 2.185`, **`+$1,135.73`**) | `SOLUSDT` (`61`, `WR 57.4%`, `PF 0.766`, `-$860.09`) | `ETHUSDT` (`33`, `WR 54.5%`, `PF 0.561`, `-$911.00`) | `XRPUSDT` (`81`, `WR 60.5%`, `PF 0.585`, `-$1,948.98`)

## 3. İstiqamət (`BUY vs SELL`), Çıxış Səbəbləri & `IS/OOS`

* **`BUY vs SELL` Balanssızlığı:**
  * `v2.6`: `BUY` (`39`, `WR 48.7%`, `PF 0.851`, `-$466.50`) vs **`SELL` (`180`, `82.2%`!, `WR 40.6%`, `PF 0.878`, `-$1,947.68`)**
  * `v2.7`: `BUY` (`39`, `WR 59.0%`, `PF 0.662`, `-$797.98`) vs **`SELL` (`180`, `WR 64.4%`, `PF 0.802`, `-$1,786.36`)**
* **Çıxış Səbəbləri (`byExit`):**
  * `v2.6`: `TP1` (`35`, `+$10,237.86`), `TP2` (`4`, `+$1,647.22`), `TIME_DECAY_EXIT` (`80`, `+$2,892.23`, `PF 2.627`), `STOP_LOSS` (`99`, `-$17,326.97`), `END_OF_DATA` (`1`, `+$135.48`).
  * `v2.7`: `BE_STOP` (`82`, `+$107.84`), `TP1` (`26`, `+$6,319.00`), `TIME_DECAY_EXIT` (`40`, `+$1,638.78`, `PF 3.167`), `STOP_LOSS` (`71`, `-$10,649.96`).
* **`IS (1–20g)` vs `OOS (21–30g)`:**
  * `v2.6`: `IS PF 0.780 (-$3,043.61)` → `OOS PF 1.120 (+$629.43)`
  * `v2.7`: `IS PF 0.749 (-$1,982.86)` → `OOS PF 0.829 (-$601.48)`
* **Blokajlar:** `SUB_THRESHOLD: 6,436`, `COUNTER_IMPULSE_GUARD: 22`

## 4. Kök Səbəblər (`[QTB-XX]`) & Növbəti Fərziyyələr (`[HYP-XX]`)

1. **`[QTB-01]` Buğa Rallisində `82.2%` `SELL` Biası (`180 SELL` vs `39 BUY`):** Sistemdəki `FUNDING_ARBITRAGE` + `LIQ_CLUSTERS` + `CVD_ABSORPTION` siqnalları yüksələn bazarda ardıcıl `SHORT` açır; `COUNTER_IMPULSE_GUARD (1.2%)` yalnız `22` ani şamı bloklayıb, yavaş-yavaş qalxan buğa trendinə qarşı `SHORT`-ları saxlamayıb.
2. **`[QTB-02]` `v2.7` (`BE 1.5x ATR`) Altcoin-lərdə Erkən Kəsmə:** `BE_STOP` (`82` əməliyyat) `TP1`-i `35`-dən `26`-ya salıb (`-$3,919` azalma), `71` tam `SL` isə yerində qalıb.
3. **`[HYP-01]`:** `/nasreddin-tusi` turnirində maksimallaşdırılmış **Həm Ayı, Həm Buğa** variantı axtarmaq (məs. yüksələn `4h/1d` trenddə əks-trend `SELL` üçün daha sərt hədd və ya coin-ə görə seçici `BE`).
