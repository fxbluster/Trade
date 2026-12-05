# Mikayıl Müşfiq #001 — `v2.7` (`TUSI-001 Champion`) Əks-Rejim Turniri

* **Tarix:** 2026-12-05
* **Əks-Rejim Datası:** `2026-08-16 → 2026-09-14` (`+33.91%` Buğa Rallisi, `opposite_2026_09_14`, `Maker GTX 2bps`)
* **Baza (`Qütb Current`):** `v2.7` (`BE 1.5x ATR + DynRisk 150/210`) → `219` əməliyyat | `-$2,584.34` | `WR 63.5%` | `PF 0.773` | `pPass 8.0%` | `OOS PF 0.829`

---

## Raund 1 (3 Fərqli Ox)

| Variant | Əməliyyat | `30g` Qazanc | `WR` | `PF` | `IS (20g) PF` | `OOS (10g) PF` | `Stres 4.5bps` | `pPass` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Baza (`v2.7`)** | 219 | `-$2,584.34` | 63.5% | 0.773 | 0.749 | 0.829 | 0.677 | 8.0% |
| **Var A (`Ox1: EMA96 Gate >=82`)** | 106 | `-$493.10` | 65.1% | 0.901 | 0.755 | **1.263** (`+$374`) | 0.772 | 14.0% |
| **Var B (`Ox2: BE 2.2x ATR`)** | 219 | `-$2,686.80` | 50.2% | 0.813 | 0.745 | 1.014 (`+$49`) | 0.731 | 11.8% |
| **Var C (`Ox3: TrendRisk $210/$85`)** | 219 | `-$1,853.43` | 63.5% | 0.825 | 0.753 | 0.991 (`-$30`) | 0.716 | 11.8% |

## Raund 2 (Hibridlər & 5-Meyarlı Kəsişmə)

| Variant | Əməliyyat | `30g` Qazanc | `WR` | `PF` | `IS (20g) PF` | `OOS (10g) PF` | `Stres Miss15% / 4.5bps` | `pPass` | `MDD P95` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **H1 (`EMA96 Gate + BE2.0 + Dyn150/210`)** | 106 | **`-$224.03`** | 58.5% | **0.960** | **0.853** | **1.270** (`+$389`) | `0.847` / `0.840` | 26.7% | $2,634 |
| **H2 (`EMA96 Gate + TrendRisk 210/85 + BE1.5`)** | 106 | `-$668.44` | **65.1%** | 0.903 | 0.758 | 1.263 (`+$523`) | `0.888` / `0.775` | 21.8% | $2,683 |
| **H3 (`Strict EMA96 + BE2.2 + TrendRisk 210/85`)** | 106 | `-$507.67` | 53.8% | 0.937 | 0.828 | 1.258 (`+$526`) | `0.867` / `0.822` | **28.6%** | $2,683 |

## Turnir Nəticəsi (Zero-Glazing)

* `EMA96` trend filtri + `BE 2.0x ATR` (`H1`) əks-rejimdə zərəri **`-$2,584`-dən `-$224`-ə (`91%` azalma)** endirdi və son 10 günlük `OOS`-də **`PF 1.270 (+$389)`** verdi.
* **Lakin** tam 30 günlük əks-rejimdə `PF 0.960 < 1.25` və `pPass 26.7%` qaldığı üçün **heç bir variant `PF >= 1.25` Qütb qapısından keçə bilmədi** (`NO_CHAMPION_PASSED_GATE`).
* **Səbəb:** `v2.7` strategiyasındakı 4 siqnal (`FUNDING`, `LIQ_CLUSTERS`, `CVD_ABSORPTION`) özü əsasən əks-trend (`mean-reversion`) təbiətlidir; güclü `+33.91%` buğa rallisində `BUY` trend-izləmə siqnalı olmadan təkcə `SELL`-ləri kəsmək zərəri sıfıra yaxınlaşdırsa da (`-$224`), `PF >= 1.25` qazanc yaratmaq üçün kifayət etmir.
