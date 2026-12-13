# Nizami Gəncəvi — Fəsillər & Açar Xülasələri (Layer 2: Orta Xülasə)

> Hər mövzu üzrə toplanmış qısa bilik və bağlı albomlar. Dərin detallar üçün albom faylına və `../EXPERIMENTS.jsonl`-ə enin.

## `[KEY: SL_TP]` — Stop-Loss / Take-Profit Həndəsəsi
* **Dərs:** `1.5x ATR SL / 0.8x ATR TP1` (`0.53:1` R:R) `68%+` WR tələb etdiyi üçün batdı (`v2.3`, `PF 0.273`).
* **Qəbul Olunan:** `2.0x ATR SL (min 0.8%) / 3.0x ATR TP1 (min 1.2%) / 4.5x ATR TP2 (min 2.4%)` (`1.5:1` R:R). → Albom: `v2.4`, `v2.5`.

## `[KEY: LIQ_CLUSTERS]` `[KEY: FUNDING]` `[KEY: CVD_15M]` `[KEY: VPIN]` — 4 Aktiv Sütun
* **`LIQ_CLUSTERS`:** Maqnit kimi `37.1%` idi; əks (`Sweep Rejection / Bounce`) çevrildikdə **`56.5%–63.6%`** oldu (`v2.4`).
* **`FUNDING_ARBITRAGE`:** `NEUTRAL_BAND` `0.004%`, aktiv hədd `±0.006%` (`NegFunding_Buy +0.301%` 4h avg ret).
* **`CVD_ABSORPTION`:** 60s `|Z|>=2` işləmirdi; 15m `±18%` udulma fallback-ı ilə **`52.6%–58.5%`** oldu (`v2.4`).
* **`NATIVE_SMC` & `VPIN`:** `VPIN < 0.85` yalnız `SMC`-ni filtrləyir; bütün əməliyyatı bloklayan `VPIN` vetosu çıxarılıb (`v2.5`).

## `[KEY: LEGACY_GATES]` `[KEY: PARITY_1_1]` — Çıxarılan Maneələr
* `MOMENTUM_RVOL` (`44.9–46.8%`), `MacroVeto` (`6,877` blok), `NoiseBand` (`1,781` blok) və `MGS` əritməsi birlikdə sistemi `PF 0.084`-ə salmışdı (`v2.4`). Hamısı çıxarıldı (`v2.5`).

## `[KEY: ANTI_SQUEEZE]` — `COUNTER_IMPULSE_GUARD (1.2%)`
* `00:14:48 ETHUSDT` `+3.08%` şamının ortasında `SELL` açıb `SL` vurdu (`v2.5`). `>= 1.2%` aktiv şama əks giriş bloklandı (`v2.6`, `6s PF 1.727`, `30g PF 1.453`).

## `[KEY: MAKER_GTX]` `[KEY: ADVERSE_SELECTION]` `[KEY: RISK_035]` — İcra & Risk
* **Komissiya Pariteti:** Canlı `Maker GTX` (`2 bps`, `0` sürüşmə) ilə `+$6,837` (`PF 1.453`). `15%` qazanc dolmasa belə `PF 1.276` (`+$4,170`).
* **Risk:** `0.35%` (`$175` virtual / `$17.50` real) və `8 saat` `TIME_DECAY_EXIT`.

## `[KEY: SHADOW_ARENA]` `[KEY: MULTI_SLOT]` `[KEY: PATH_DEPENDENCY]` `[KEY: RECORDER_10S]` — Kölgə Yarışı & 1:1 Paritet
* **Raund #1 (`shadow-arena-r1`, `2026-12-08`):** Canlı `v2.6` **`+$652.08`** (`PF 4.69`, `87.5%` WR, 8 trade) qazandığı 19.5 saatda `v26_control` / `v27_guard_09` / `v27_high_conv` **`+$17.37`** (`PF 1.05`, 6 trade), **`v27_3slot`** isə **`-$492.09`** (`PF 0.23`, `MDD $543.90`) etdi.
* **Dərs 1 (Multi-Slot):** Şərtsiz `3-slot` korrelyasiyalı zərəri artırır (`REJECTED`). Növbəti sınaq: yalnız 1-ci mövqe `BE`/`TP1` qorumasına keçəndə 2-ci slota icazə (`Protected 2-Slot`).
* **Dərs 2 (Yol Asılılığı & Paritet):** `1-slot` sistemdə `6 saat` ilişən 1 zərərli mövqe sonraki 3 qazanclı fürsəti bloklaya bilir; `10s MarketRecorder` + `ConfluenceEngine` `data.timestamp` düzəlişi (`ecd2030`) ilə tam paritet quruldu.
* **Raund #2 (`shadow-arena-r2`, `2026-12-09`):** `v27_be14_nobtc` (`-$368.50`, `PF 0.49`) erkən `BE 1.4x` səbəbindən ləğv edildi. Yerindəki **`v27_2slot_anti_imp`** `1,300` əks `SELL`-i bloklayıb **`+$299.03`** (`PF 3.14`, `75%` WR; `ETHUSDT BUY TP2 +$415.95`) etdi. Raund #3 `0` açıq canlı pozisiya + `gate_block_events` (`5d6e73f`) ilə başladıldı.
* **Raund #3 (`shadow-arena-r3`, `2026-12-13`, `90.4s`):** **`v27_2slot_prot`** **`+$1,119.77`** (`46` tr, `73.9%` WR, `PF 1.64`, `MDD -$383`) ilə 1-ci oldu (`v26_control` `+$370.63`, canlı `v2.6` `+$270.26 10x`) və canlı **`v2.7`**-yə yüksəldildi; `10` variantlı Raund #4 başladıldı.
