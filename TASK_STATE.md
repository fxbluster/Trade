# 📌 Cari İcraat Vəziyyəti (TASK_STATE.md)
- **Son Yenilənmə:** 2026-12-07 14:28 (Baku UTC+4)
- **Aktiv Rejim:** Single-Agent
- **Aktiv Məqsəd:** TradeOS-v2 Canlı Stabilizasiya + `1:1` Kronos Portfel Pariteti + Kvant Turnirləri (`Nəsrəddin Tusi`, `Qütb Testi`, `Mikayıl Müşfiq`)

## 1. Tamamlananlar (Faktiki Sübutlu)
- [x] **Canlı Server `SQLITE_FULL` Bərpası (commit `3b7fea9`, `6896277`, deploy `55f26abc`):** `500 MB` `/data` diski təmizləndi, `MarkPrice` & `flush` xətaları qorundu, Dövrə #3 `+$3,015.40` (`PASSED`, `1/5` sertifikat) bərpa edildi və Dövrə #4 (`ACTIVE`) başladıldı.
- [x] **Trade Journal Versiya Filtri & Tarix Sütunu (commit `3b7fea9`, `3893d02`, deploy `66aae8dd`):** `TradeJournalPanel.tsx`-də açılan versiya siyahısı (`v2.6`, `v2.5`, `Hamısı`) + versiya-xüsusi 7 statistika kartı + `TIME` sütununda `gün.ay, saat` formatı.
- [x] **Kvant Turnir Skill-ləri:** `qutb-testi` (`PF >= 1.25`), `nasreddin-tusi` (5 raund), `mikayil-musfiq` (5 raund) hazırdır (`MIKAYIL-001` R5-A/R5-B tapıldı).
- [x] **`1:1` Canlı-Paritet Kronos (`klineReplayHarness.ts` → `runMultiSymbolPortfolioReplay`):** `1m High/Low`, `depth1m`, `50% TP1` + `+0.12%` runner kilidi, `TRAILING_GIVEBACK_HALF`, `DYNAMIC_TRAILING_STOP`, `STALE_RECOVERY_EXIT` (`ev.price`), `thesisLost TIME_DECAY_EXIT`, qlobal `1` mövqe + `2`-zərərli `60 dəq` circuit breaker. `npx tsc --noEmit` və `robustnessGate.test.ts` (`7/7`) Exit code `0`.

## 2. Cari Addım (Bərpa Nöqtəsi)
- [/] **`75.4` saatlıq (`2026-12-04 00:34 → 2026-12-07 03:59` Bakı) Canlı vs Kronos Pariteti:**
  - Canlı `v2.6`: `31` əm. | `77.4% WR` | `PF 3.71` | `+$2,918.20` (`$50K` miqyas).
  - Kronos `v2.6` (`STALE_RECOVERY_EXIT = ev.price` düzəlişi ilə): `18` əm. | `61.1% WR` | `PF 1.37` | `+$334.28`.
  - Qalan fərq: saniyəlik (`100ms`) vs `1m` şam sürəti + `8h` arxiv `fundingRate` gecikməsi (8h `TWAP` `fundingRate` sınaqdan keçirilib, hələ `binanceVisionLoader.ts`-ə daimi yazılmayıb).

## 3. Növbəti Addımlar
- [ ] İstifadəçi istəyərsə: `10s` sub-minute kəsiklər + `8h TWAP` `fundingRate` ilə Kronos `75.4h` paritetini daha da sıxlaşdırmaq, sonra `R5-B` (`EMA48 0.5% + BE 2.0x + 4h`) namizədini yeni `1:1` mühərrikdə `30g Ayı` + `30g Buğa` üzərində yoxlamaq.
