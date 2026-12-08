# Albom: `shadow-arena-r1` (2026-12-08)
**Açarlar:** `[KEY: SHADOW_ARENA]` `[KEY: MULTI_SLOT]` `[KEY: PATH_DEPENDENCY]` `[KEY: PARITY_1_1]` `[KEY: RECORDER_10S]` | **Commit:** `ccb16b1`..`800a760` | **Hökm:** `ROUND_1_RESET`

## Nə Sınandı?
* **Pəncərə:** `2026-12-07 20:52:22` → `2026-12-08 16:25:25` Bakı (`~19.5 saat` canlı paralel Kölgə Yarışı, reset `ts = 1796732725715`).
* **İnfrastruktur & Paritet Düzəlişləri (`3d18dfa`, `4ddcbe6`, `ecd2030`, `800a760`):**
  * `marketRecorderService.ts`: 10 saniyəlik canlı `aggTrades + bookDepth + funding + klines` `.jsonl.gz` yazıcısı + `recorderLoader.ts` bərpa oxuyucusu.
  * `confluenceEngine.ts`: `const now = data.timestamp ?? Date.now();` (tarixi replay-də `CVD_ABSORPTION` vaxt bitməsi xətası düzəldi).
  * `klineReplayHarness.ts` & `autoPilotManager.ts`: `1h` / `15m` lookahead sızmaları bağlandı, `BE +0.35%`, `2.5s` peer best-score gözləməsi və `depth` fill pariteti əlavə edildi.
  * `TradeJournalPanel.tsx`: Bənövşəyi `DÖVRƏ #N` və sarı `KÖLGƏ YARIŞI` ayrıcı xətləri əlavə edildi.

## Final Nəticələr (Sıfırlamadan Əvvəl)
| Variant | Əməliyyat | Q / Z | Win Rate | PF | Max DD | Xalis PnL |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`v2.6 Live Production (LOCAL_PAPER)`** | **8** | **7 / 1** | **87.5%** | **4.69** | `-$176.84` | **`+$652.08`** |
| `v26_control` (`1-slot, 1.2%, >=70`) | 6 | 4 / 2 | 66.7% | 1.05 | `-$181.72` | `+$17.37` |
| `v27_guard_09` (`1-slot, 0.9%, >=70`) | 6 | 4 / 2 | 66.7% | 1.05 | `-$181.72` | `+$17.37` |
| `v27_high_conv` (`1-slot, 1.2%, >=75`) | 6 | 4 / 2 | 66.7% | 1.05 | `-$181.72` | `+$17.37` |
| `v27_3slot` (`3-slot 70/82/90`) — **REJECTED** | 11 | 5 / 6 | 45.5% | 0.23 | `-$543.90` | **`-$492.09`** |

## Əsas Tapıntılar
1. **Şərtsiz `v27_3slot` batdı:** 1-ci mövqe hələ zərərdə olanda 2-ci və 3-cü mövqelərin açılması korrelyasiyalı cüt zərərlərə gətirdi (`PF 0.23`, `-$492.09`, `MDD $543.90`). Şərtsiz multi-slot rədd edildi.
2. **`1-slot` Yol Asılılığı (Path-Dependency):** `v26_control` saat `20:54`-də `SOLUSDT BUY` açıb 6 saat slotu bağladı (`-$178.77`); bu müddətdə Canlı `v2.6` 3 qazanclı əməliyyat tutdu.
3. **Növbəti Raund İstiqaməti:** `Protected 2-Slot` (2-ci slota yalnız 1-ci mövqe `BE` / `TP1` ilə qorunanda icazə) və qısa `Time-Decay` (`3–4 saat`).
* **Xam Loq:** `../../EXPERIMENTS.jsonl` (`version: "SHADOW-ARENA-R1"`)
