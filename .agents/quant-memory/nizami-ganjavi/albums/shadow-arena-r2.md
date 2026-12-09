# Albom: `shadow-arena-r2` — Kölgə Yarışı Raund #2 (2026-12-08 → 2026-12-09)

* **Pəncərə:** `startedAt: 1796744817144` → `2026-12-09T14:47Z` (~24 saat)
* **Məqsəd:** `Protected 2-Slot`, `v271_audit_fix` (`0.25%` Stale + `4h` Decay), `v27_be14_nobtc` (`BTC>=80 + BE 1.4x`), və sonradan əlavə edilən `v27_2slot_anti_imp` (`Protected 2-Slot + Anti-Impulse SELL`) variantlarını canlı `v2.6` ilə müqayisə etmək.

## Nəticə Cədvəli ($50K Upcomers Virtual Ölçüsü)
| Variant | Trade | W / L | WR | PF | Max DD | Xalis PnL | Qeyd |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`v2.6 Live Production`** | `9` | `6 / 3` | `66.7%` | `1.01` | `$184.59` | **`+$5.10`** | Baza (`OPEN: 0` sıfırlama anında) |
| **`v27_2slot_anti_imp`** *(son 4s)* | `4` | `3 / 1` | `75.0%` | **`3.14`** | **`$139.66`** | **`+$299.03`** | `ETHUSDT BUY TP2 (+$415.95)`; `ANTI_IMPULSE_SELL_BLOCKED: 1300` |
| **`v271_audit_fix`** | `9` | `5 / 4` | `55.6%` | `0.83` | `$544.32` | `-$123.45` | `COOLDOWN_ACTIVE: 2069`, `WAIT_SLOT1_PROTECTED: 2051` |
| **`v26_control`** | `7` | `3 / 4` | `42.9%` | `0.79` | `$538.84` | `-$149.56` | Başlanğıcda `SOL` açıq olduğu üçün canlıdan fərqli relsə düşdü |
| **`v27_2slot_prot`** | `11` | `5 / 6` | `45.5%` | `0.59` | `$519.42` | `-$379.37` | Yüksələn bazarda `SELL SL`-lərə düşdü (`COOLDOWN: 2698`) |
| **`v27_be14_nobtc`** *(çıxarıldı)* | `10` | `6 / 4` | `60.0%` | `0.49` | `$527.65` | `-$368.50` | Erkən `BE 1.4x` qazancları kəsdi, tam `SL`-lər yığıldı |

## Çıxarılan Əsas Dərslər
1. **Erkən `BE 1.4x` Zərəri (`v27_be14_nobtc`):** `60%` WR ilə `PF 0.49` (`-$368.50`) verdiyi üçün ortada ləğv edildi.
2. **`Anti-Impulse SELL` Filtri (`v27_2slot_anti_imp`):** `MOMENTUM_RVOL BULLISH` olub `CVD_ABSORPTION BEARISH` olmadıqda `score >= 76` tələbi **1,300** əks `SELL`-i blokladı və `ETHUSDT BUY` (`+$415.95`) tutaraq `PF 3.14`, `+$299.03` verdi.
3. **Başlanğıc Sinxronizasiyası & Tam Telemetriya:** Raund #2 başlayanda canlıda `SOLUSDT` açıq olduğu üçün `v26_control` fərqli relsə düşmüşdü. Raund #3 canlıda `0` açıq pozisiya olanda və tam `gate_block_events` + `pillars_json` telemetriyası (`5d6e73f`) ilə başladıldı.
