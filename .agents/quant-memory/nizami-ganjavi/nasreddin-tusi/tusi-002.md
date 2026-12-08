# Turnir `TUSI-002` — `v2.7.1` & Sızmasız (`1:1`) 30g Full-Matrix İmtahanı (2026-12-08)

* **Hədəf:** `v2.6` audit qüsurlarını (`v271_audit_fix` daxil) 4 raundda (16 variant) **sızmasız 1:1** (`ecd2030` sonrası) 30 günlük Full-Matrix datasında sınamaq.
* **Hökm:** **`NO_UPGRADE`** — Heç bir variant `PF >= 1.25` keçid qapısını keçmədi; əksinə, `v271_audit_fix` (`PF 0.587`) bazadan (`PF 0.757`) pis çıxdığı üçün **canlıya buraxılmaması** təsdiqləndi.

## Kök Diaqnostika (`Baza_v26` Sızmasız 30g)
* `ecd2030` (`1h`/`15m` lookahead və `Date.now()` sızmalarının bağlanması) sonrası `Baza_v26` **223 trade, 62.8% WR, PF 0.7572, -$4,328.73** verdi:
  * `STALE_RECOVERY_EXIT`: `119/119` qalib (`+$9,749.10`, ort. `+$81.93`), lakin `STOP_LOSS`: `87` trade (`-$17,050.52`, ort. `-$215`).
  * `BTCUSDT`: `39` trade (`19W/20L`), **`-$3,334.95`** (ümumi zərərin **77%-i**!).
  * `XRPUSDT`: `107` trade (`76W/31L`), **`+$835.67`**.

## Əsas Nəticələr (4 Raund, Top 3 + Baza + `v271_audit_fix`)
| Variant | Raund | Trade | WR | 30g PF | 30g Xalis PnL | OOS PF |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`Baza_v26`** | Baza | `223` | `62.8%` | `0.757` | `-$4,328.73` | `0.602` |
| **🥇 `R2_NoBtcWeak_BE14`** (`BTC>=80`, `BE 1.4x`, `DynRisk 150/210`) | R2 | `228` | `65.8%` | **`0.826`** | **`-$2,762.77`** | **`0.735`** |
| **🥈 `R1_BE15_DynRisk`** (`BE 1.5x`, `DynRisk 150/210`, `0.25%` Stale) | R1 | `216` | `61.1%` | `0.809` | `-$3,320.86` | `0.715` |
| **🥉 `R2_HighConv75_BE15`** (`Score>=75`, `BE 1.5x`, `DynRisk 150/210`) | R2 | `234` | `63.7%` | `0.803` | `-$3,422.56` | `0.713` |
| **`v271_audit_fix`** (`Prot2Slot + 0.25% Stale + 4h Decay`) — **REJECTED** | R1 | `216` | `50.5%` | `0.587` | `-$7,834.60` | `0.523` |
| **`R4_HighConv78_BE14`** (`Score>=78`, `BE 1.4x`) | R4 | `122` | `66.4%` | `0.714` | `-$2,654.67` | `0.641` |

## Çıxarılan Dərslər
1. `v271_audit_fix` içindəki `0.25%` Stale + `4h` Decay WR-i `62.8%`-dən `50.5%`-ə saldı (`-$7,834.60`). Yəni `0.12%` Stale Recovery-ni `0.25%`-ə qaldırmaq xilas olunan mövqeləri yenidən `SL`-ə qaytarır.
2. `BE 1.0x ATR` (`R3`) və `SL 1.5x` (`PF 0.412`) çox dar olduğu üçün səs-küyə vurulur; optimal zona `BE 1.4x–1.5x ATR` + `BTC >= 80` + `DynRisk 150/210`-dur.
3. Növbəti addım: bu 30 günlük dataset artıq köhnə tarixi pəncərədir; `10s MarketRecorder` canlı datası və ya `--refresh` ilə təzə 30g pəncərədə (`TUSI-003`) yoxlanmalıdır.
