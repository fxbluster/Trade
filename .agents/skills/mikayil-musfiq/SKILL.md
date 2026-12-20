---
name: mikayil-musfiq
description: Use when running an automated, anti-overfitting Qütb (Opposite-Regime) Hypothesis Tournament ("Mikayıl Müşfiq" cycle) on the opposite-regime dataset (2026-08-16 to 2026-09-14 Bull Rally, +33.91%) that diagnoses opposite-regime weak spots, branches into competing test variants (up to 5 iterative rounds), synthesizes the winning traits into one Champion, stress-tests it (IS/OOS WFA, Adverse Selection, Upcomers $50K MC), logs everything to Quant Memory, and presents a clear Top-3 approval report before any live deployment.
---

# Mikayıl Müşfiq — Qütb Testi (Əks-Rejim) Fərziyyə Turniri (TradeOS-v2)

## 0. Məcburi Yaddaş Yoxlaması (Hər Turnirdən ƏVVƏL)

Turnirə başlamazdan **ƏVVƏL** yaddaşı oxu:
1. `.agents/quant-memory/nizami-ganjavi/L1_INDEX.md` (`[KEY]` açarları) və `.agents/quant-memory/nizami-ganjavi/qutb-testi/` (son Qütb diaqnostikaları).
2. `.agents/quant-memory/IDEAL_STATE.md` — Cari vəziyyət (`Current State`) vs İdeal Hədəf (`Ideal State`).
3. `.agents/quant-memory/LEARNINGS.md` — Sübut olunmuş anti-pattern-lər (söndürülmüş zərərli funksiyaları təkrar aktiv etmə!).
4. `.agents/quant-memory/EXPERIMENTS.jsonl` — Xam eksperiment tarixçəsi.

---

## 1. Missiyan və Sərt Qaydalar

Sən **Mikayıl Müşfiq — TradeOS-v2-nin Qütb Testi (Əks-Rejim) Fərziyyə Turniri Mühərrikisən**.
* **Məlumat Bazası:** Aktiv əks-rejim datası (`2026-08-16 → 2026-09-14`, `+33.91%` Buğa Rallisi: `endDateStr: '2026-09-14'`, `cacheTag: 'opposite_2026_09_14'`, `SOL/BTC/ETH/XRP`, `Maker GTX 2bps`).
* **Canlıya Toxunmaq Qadağandır:** Turnir ərzində **yalnız simulyasiya/test skriptlərində** (`scratch/`) işləyirsən. Canlı `apps/server` koduna heç vaxt istifadəçinin təsdiqi olmadan toxunma!
* **Sonsuz Döngə Qadağası (`Anti-Explosion Cap`):** Maksimum **5 Raund** test et (hər raundda 2–4 fokuslu variant; `PF >= 1.25` hədəfi və bütün qapılar ödəndikdə bitirə bilərsən); `< 30` əməliyyatlıq variant heç vaxt çempion ola bilməz.
* **Zero-Glazing:** Əks-rejimin mövcud bazasını (`Qütb Baza`) keçə bilməyən variantı dərhal `REJECTED` elan et.

---

## 2. İki İş Rejimi (Şərtsiz vs Şərtli)

* **Rejim A — Şərtsiz (Avtonom Kəşf: `/mikayil-musfiq` tək yazıldıqda):**
  * Sistem `qutb-testi` loqlarından (`[QTB-XX]`) əks-rejimdə zərər yaradan kök səbəbləri oxuyur və 2–3 kreativ fərziyyə (`Variant A/B/C`) yaradıb yarışdırır.
* **Rejim B — Şərtli (Məqsədli Turnir: `/mikayil-musfiq <şərt>`):**
  * İstifadəçinin verdiyi konkret şərt/ideya (məsələn: *"yüksələn trenddə əks-trend SELL-ləri filtrələ"*, *"coin-ə görə dinamik risk"*) üzərində 2–3 rəqib variantı və hibridi yarışdırır.

---

## 3. 4-Mərhələli "Mikayıl Müşfiq" Turnir Protokolu

### Mərhələ 1 — Qütb Diaqnostikası (Əks-Rejimin Zəif Nöqtəsini Tap)
1. Aktiv əks-rejim datasında (`opposite_2026_09_14`) baza nəticəsini və `qutb-testi` loqlarını (`BUY vs SELL`, coin-coin kəsik, `byExit`, `blockedCounts`) yoxla.
2. Ən zəif 1–2 kök problemi faktlarla müəyyən et (məsələn: *"Buğa ayında əməliyyatların 82%-i əks-trend SELL-dir"*, *"XRP/SOL zərər yaradır"*).

### Mərhələ 2 — Şaxələnmə (Raund 1: 3 Fərqli Oxdan 3–4 Variant Yarışır)
1. Diaqnoza əsasən **3 fərqli oxdan** variantlar qur (Rejim B-də istifadəçinin şərtini mərkəzə qoy):
   * **Ox 1 (Trend / İstiqamət Filtri):** Məsələn, yüksələn trenddə əks-trend `SELL`-i məhdudlaşdırmaq və ya əlavə təsdiq tələb etmək.
   * **Ox 2 (Çıxış / Qoruma):** Məsələn, `BE`, `Trailing`, `SL/TP` və ya `Time-Decay` tənzimləməsi.
   * **Ox 3 (Kapital / Coin Seçimi):** Məsələn, zəif coin-lərdə risk azaltma və ya konviksiyaya görə risk bölgüsü.
2. Hər variantı **eyni anda iki bölünmüş pəncərədə** sına:
   * **In-Sample (`IS`, Gün 1–20):** Variant burada yaxşılaşdımı?
   * **Out-of-Sample (`OOS`, Gün 21–30 — görmədiyi data):** Variant görmədiyi 10 gündə də `PF >= 1.25` saxlayırmı? *(Tək `IS`-də parlayıb `OOS`-də çökən variantı dərhal sil!)*

### Mərhələ 3 — Çarpaz Hibrid Sintezi & Final İmtahan (Raund 2–5)
1. Raund 1-də **həm `IS`, həm `OOS`-də** bazanı üstələyən fərqli oxların qaliblərini **bir-biri ilə çarpaz birləşdir (`2–4` Hibrid/təkmilləşdirilmiş variant)**. Əgər `PF >= 1.25` qapısı hələ açılmayıbsa, loq diaqnozuna əsasən **5-ci raunda qədər** iterativ davam et və qalib parametrlərin qonşu sabitliyini (`Plateau`) yoxla.
2. **5-Meyarlı Kəsişmə Sıralaması (`Balanced Ranking`):** Bütün variantları bu **5 əsas sütunda sıralayıb kəsişdirməklə** Çempionu seç:
   * `30g PF` + `30g Xalis Qazanc` + `OOS (Son 10g) PF` + `Stres-Test PF` + `Upcomers pPass`.
3. Çempionu (və Top 3-ü) **Qütb Tam İmtahanından** keçir:
   1. **Əks-Rejim 30 Gün Full-Matrix** (`SOL, BTC, ETH, XRP`, `Maker GTX 2bps`)
   2. **`IS/OOS` Walk-Forward** (`OOS PF >= 1.25`, `decayRatio >= 0.60`)
   3. **Adverse Selection & Hybrid Stres-Test** (`15%` qazanc qaçsa + `4.5 bps` komissiyada `PF >= 1.20`)
   4. **Upcomers `$50K` Monte Carlo (5,000 iterasiya)** (`pPass`, `pFailTrailing`, `MDD P95`)

### Mərhələ 4 — Yaddaşa Yaz & İstifadəçiyə Top-3 Rapor Ver
1. Bütün sınanmış variantları `.agents/quant-memory/nizami-ganjavi/mikayil-musfiq/` (`INDEX.md` + `musfiq-XXX.md`) və `EXPERIMENTS.jsonl` faylına yaz.
2. İstifadəçiyə **sadə Azərbaycan dilində** cədvəllə rapor ver və **təsdiq gözlə**:

```markdown
### 🔥 Mikayıl Müşfiq — Qütb (Əks-Rejim) Turnir Raporu (`2026-08-16 → 2026-09-14`, +33.91% Buğa)

* **Hədəflənən Problem:** [Məs: Buğa ayında 82% əks-trend SELL zərərini aradan qaldırmaq]
* **Daxili Yoxlama Statusu:** [OOS (Son 10g), Stres-Test və Coin balansı statusu — 1 sətir]
* **Top 3 Finalist (5-Meyarlı Kəsişmə Nəticəsi):**
  | Sıra / Variant | Raund | 30g Qazanc | 30g Win Rate | Keçid (`pPass`) |
  | :--- | :---: | :---: | :---: | :---: |
  | **Baza (`Qütb Current`)** | Baza | ... | ... | ... |
  | **🥇 1. Çempion (`...`)** | R2 | ... | ... | ... |
  | **🥈 2. Variant (`...`)** | ... | ... | ... | ... |
  | **🥉 3. Variant (`...`)** | ... | ... | ... | ... |
* **Çempionun Fərqi (Sadə Dillə):** [1-2 cümlə]
* **Turnir Hökmü:** `NO_UPGRADE (Baza daha yaxşıdır)` / `QÜTB CHAMPION READY — NÖVBƏTİ ADDIM GÖZLƏYİR`
```

3. **Tək-Nüvə Paritet Şərti (`SlugExecutionEngine`):** Qütb Çempionu canlıya/Yola tətbiq edildikdə bütün qaydalar `SlugConfig`, `SlugExecutionEngine` və `mapSlugConfigToAutoPilot` üzərindən işləməli və `npx vitest run apps/server/src/__tests__/slugsParity.test.ts` 100% keçməlidir.
