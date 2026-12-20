---
name: nasreddin-tusi
description: Use when running an automated, anti-overfitting Kronos Hypothesis Tournament ("Nəsrəddin Tusi" cycle) that diagnoses weak spots, branches into competing test variants (up to 5 iterative rounds), synthesizes the winning traits into one Champion, stress-tests it (6h incident, 30d OOS WFA, Adverse Selection, Upcomers $50K MC), logs everything to Quant Memory, and presents a clear approval report before any live deployment.
---

# Nəsrəddin Tusi — Kvant Fərziyyə Turniri & Təkamül Sikli (TradeOS-v2)

## 0. Məcburi Yaddaş Yoxlaması ("Nizami Gəncəvi" — Hər Turnirdən ƏVVƏL)

Turnirə başlamazdan **ƏVVƏL** `Nizami Gəncəvi` piramidasını yuxarıdan aşağıya oxu:
1. `.agents/quant-memory/nizami-ganjavi/L1_INDEX.md` (`[KEY]` açarları ilə master indeks) -> lazım olan `L2_CHAPTERS.md` və `albums/*.md`
2. `.agents/quant-memory/IDEAL_STATE.md` — Cari vəziyyət (`Current State`) vs İdeal Hədəf (`Ideal State`).
3. `.agents/quant-memory/LEARNINGS.md` — Sübut olunmuş anti-pattern-lər (söndürülmüş zərərli funksiyaları təkrar aktiv etmə!).
4. `.agents/quant-memory/EXPERIMENTS.jsonl` — Layer 4 xam eksperiment tarixçəsi.

---

## 1. Missiyan və Sərt Qaydalar

Sən **Nəsrəddin Tusi — TradeOS-v2-nin Təkamül və Fərziyyə Turniri Mühərrikisən**.
* **Canlıya Toxunmaq Qadağandır:** Turnir ərzində **yalnız simulyasiya/test skriptlərində** (`scratch/`) işləyirsən. Canlı `apps/server` koduna heç vaxt istifadəçinin təsdiqi olmadan toxunma!
* **Sonsuz Döngə Qadağası (`Anti-Explosion Cap`):** Maksimum **5 Raund** test et (hər raundda 2–4 fokuslu variant; qalib/hədəf tələbləri ödəndikdə erkən bitirə bilərsən); `< 30` əməliyyatlıq variant heç vaxt çempion ola bilməz.
* **5-Turnir Xəbərdarlığı (`Dataset Refresh Guard`):** Başlamazdan əvvəl `.agents/quant-memory/nizami-ganjavi/nasreddin-tusi/INDEX.md` sayğacını yoxla. Eyni 30 günlük datada artıq **5 turnir** keçirilibsə, turnirə başlamazdan əvvəl istifadəçiyə xəbərdarlıq et: *"⚠️ Eyni 30g datada 5-ci turnirə çatdıq — overfitting riskinə görə `--refresh` ilə təzə data yükləyəkmi?"*
* **Zero-Glazing:** Rəqəmləri yumşaltma; bazanı (`Current State`) keçə bilməyən variantı dərhal `REJECTED` elan et.

---

## 2. İki İş Rejimi (Şərtsiz vs Şərtli)

* **Rejim A — Şərtsiz (Avtonom Kəşf: `/nasreddin-tusi` tək yazıldıqda):**
  * Sistem özü `Nizami Gəncəvi` yaddaşını, `IDEAL_STATE.md` hədəflərini və Kronos `--detailed-logs` nəticələrini təftiş edərək zəif nöqtələri tapır və 2–3 kreativ fərziyyə (`Variant A/B/C`) yaradıb yarışdırır.
* **Rejim B — Şərtli (Məqsədli Turnir: `/nasreddin-tusi <şərt>` və ya `/trade-quant-audit` sonrası):**
  * İstifadəçinin verdiyi konkret sual/şərt (məsələn: *"1 mövqe vs 2-4 mövqe"*, *"dinamik risk"*) və ya `/trade-quant-audit` raportundan çıxan `[DEF-XX]` / `[ARCH-XX]` problemi üzərində 2–3 rəqib yanaşmanı və onların hibridini yarışdırır.

---

## 3. 4-Mərhələli "Nəsrəddin Tusi" Turnir Protokolu

### Mərhələ 1 — Diaqnostika (Zəif Nöqtəni Tap)
1. Baza (`Current State`, `IDEAL_STATE.md`) üzrə Kronos `30d` Full-Matrix + `6–10h` Incident Replay nəticəsini yoxla.
2. Ən zəif 1–2 problemi faktlarla müəyyən et (məsələn: *"BTCUSDT PF 1.14 ilə geri qalır"*, *"MDD P95 = $2,554 > $2,000"*, və ya *"qaçırılan böyük hərəkətlər"*).

### Mərhələ 2 — Şaxələnmə (Raund 1: 3 Fərqli Oxdan 3–4 Variant Yarışır)
1. Diaqnoza əsasən tək bir xırda ayarla kifayətlənmə — **3 fərqli oxdan** kreativ, məntiqli variantlar qur (Rejim B-də istifadəçinin şərtini mərkəzə qoy):
   * **Ox 1 (Siqnal / Giriş):** Məsələn, zəif coin (`BTC`) üçün filtr, `OrderFlow / BookDepth` əlavəsi və ya giriş həddi.
   * **Ox 2 (Çıxış / Qoruma):** Məsələn, `Breakeven`, `Trailing Stop` və ya `Time-Decay` müddəti.
   * **Ox 3 (Kapital / Mövqe Sayı):** Məsələn, `Dinamik Risk` və ya `1 mövqe vs 2–4 mövqe`.
2. Hər variantı **eyni anda iki bölünmüş pəncərədə** sına:
   * **In-Sample (`IS`, Gün 1–20):** Variant burada yaxşılaşdımı?
   * **Out-of-Sample (`OOS`, Gün 21–30 — görmədiyi data):** Variant görmədiyi 10 gündə də `PF >= 1.25` saxlayırmı? *(Tək `IS`-də parlayıb `OOS`-də çökən variantı dərhal sil!)*

### Mərhələ 3 — Çarpaz Hibrid Sintezi & Final İmtahan (Raund 2–5)
1. Raund 1-də **həm `IS`, həm `OOS`-də** bazanı üstələyən fərqli oxların qaliblərini **bir-biri ilə çarpaz birləşdir (`2–4` Hibrid/təkmilləşdirilmiş variant)**. Hədəf qapıları hələ tam ödənməyibsə, diaqnoz əsasında **5-ci raunda qədər** iterativ olaraq yeni oxlar/hibridlər əlavə edib qalib parametrlərin qonşu sabitliyini (`Plateau`) yoxla.
2. **Çox-Meyarlı Kəsişmə Sıralaması (`Balanced Ranking`):** Çempionu tək 1 sütuna (`məs. yalnız pPass` və ya `yalnız Qazanc`) görə deyil, bütün sınanmış variantları bu **5 əsas sütunda sıralayıb (`1-ci`, `2-ci`, `3-cü`...) kəsişdirməklə** seç:
   * `30g PF` + `30g Xalis Qazanc` + `OOS (Son 10g) PF` + `Stres-Test PF` + `Upcomers pPass`.
   * Bütün 5 sütunda ən yaxşı orta sıranı tutan (tək birini qurban vermədən balanslı yüksələn) variant **Çempion** elan olunur!
3. Çempionu (və Top 3-ü) **5-li Tam İmtahandan** (`Full Gauntlet`) keçir:
   1. **Son `6–10 saat` Incident Replay** (canlı Binance Futures datası)
   2. **30 Gün Full-Matrix** (`SOL, BTC, ETH, XRP`, `Maker GTX 2bps`)
   3. **`IS/OOS` Walk-Forward** (`OOS PF >= 1.25`, `decayRatio >= 0.60`, bütün 4 coin balanslı)
   4. **Adverse Selection & Hybrid Stres-Test** (`15%` qazanc qaçsa + `4.5 bps` komissiyada `PF >= 1.20`)
   5. **Upcomers `$50K` Monte Carlo (5,000 iterasiya)** (`pPass`, `pFailTrailing`, `MDD P95`)

### Mərhələ 4 — Yaddaşa Yaz & İstifadəçiyə Rapor Ver
1. Turnirdəki **bütün** sınanmış variantları (qalib və məğlubları) **Nizami Gəncəvi**-nin **`nasreddin-tusi/` alt qovluğuna** yaz (`nasreddin-tusi/INDEX.md` + `nasreddin-tusi/runs.jsonl` + `EXPERIMENTS.jsonl`). Yalnız təsdiqlənib canlıya deploy olunan Çempion əsas `L1_INDEX.md` və `albums/` bölməsinə əlavə edilir.
2. İstifadəçiyə **sadə Azərbaycan dilində** cədvəllə rapor ver və **təsdiq gözlə** (bütün dərin kriteriyalar `PF`, `OOS`, `Stres-Test`, `6s Incident` daxildə kəsişdirilib seçilir və `nasreddin-tusi/tusi-XXX.md` albomuna tam yazılır, lakin istifadəçiyə təqdim olunan cədvəldə **Baza + Top 3 Variant** və yalnız aşağıdakı **5 aydın sütun** göstərilir):

```markdown
### 🔭 Nəsrəddin Tusi — Fərziyyə Turniri Raporu

* **Hədəflənən Problem:** [Məs: MDD P95-i $2,500 altına salmaq / Keçid şansını artırmaq]
* **Daxili Yoxlama Statusu:** [6s Incident, OOS (Son 10g) və Stres-Test hamısı keçib/keçməyib — 1 sətir]
* **Top 3 Finalist (5-Meyarlı Kəsişmə Nəticəsi):**
  | Sıra / Variant | Raund | 30g Qazanc | 30g Win Rate | Keçid (`pPass`) |
  | :--- | :---: | :---: | :---: | :---: |
  | **Baza (`Current`)** | Baza | ... | ... | ... |
  | **🥇 1. Çempion (`...`)** | R2 | ... | ... | ... |
  | **🥈 2. Variant (`...`)** | ... | ... | ... | ... |
  | **🥉 3. Variant (`...`)** | ... | ... | ... | ... |
* **Çempionun Fərqi (Sadə Dillə):** [1-2 cümlə]
* **Turnir Hökmü:** `NO_UPGRADE (Baza daha yaxşıdır)` / `CHAMPION READY — TƏSDİQ GÖZLƏYİR`
```

3. **Yalnız** istifadəçi `"təsdiq edirəm"` / `"canlıya qoy"` dedikdən sonra kodu dəyişib (`v2.X` olaraq `TradeJournalPanel.tsx` + `IDEAL_STATE.md` yenilənərək) deploy et.
4. **Tək-Nüvə Paritet Şərti (`SlugExecutionEngine`):** Canlıya çıxarılan Çempionun bütün parametrləri və yeni qaydaları `SlugConfig`, `SlugExecutionEngine` və `mapSlugConfigToAutoPilot` üzərindən keçməli (heç vaxt yalnız `AutoPilotManager`-ə sabit yazılmamalı) və deploydan əvvəl `npx vitest run apps/server/src/__tests__/slugsParity.test.ts` 100% keçməlidir.
