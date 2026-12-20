---
name: qutb-testi
description: Use when running the Qütb Testi (Adversarial Opposite-Regime Kronos-grade Full-Matrix Diagnostics, Pillar Scorecard, BUY/SELL & Telemetry Audit, WFA, Stress-Test, and Upcomers $50K Monte Carlo) on a TradeOS-v2 strategy or Nəsrəddin Tusi champion using the opposite-regime dataset (2026-08-16 to 2026-09-14 Bull Rally, +33.91%) to verify survival and diagnose root causes before live deployment.
---

# Qütb Testi — Əks-Rejim Kvant Laboratoriyası & Diaqnostika Sistemi (TradeOS-v2)

## 0. Məcburi Yaddaş Yoxlaması (Hər Sessiyada İLK ADDIM)

Testə başlamazdan **ƏVVƏL** mütləq bu yaddaş fayllarını oxu:
1. `.agents/quant-memory/nizami-ganjavi/L1_INDEX.md` — Əsas albomlar və `[KEY]` açarları.
2. `.agents/quant-memory/IDEAL_STATE.md` — Cari vəziyyət (`Current State`) vs İdeal Hədəf (`Ideal State`).
3. `.agents/quant-memory/LEARNINGS.md` — Sübut olunmuş anti-pattern-lər (söndürülmüş zərərli funksiyaları təkrar aktiv etmə!).
4. `.agents/quant-memory/EXPERIMENTS.jsonl` — Bütün əvvəlki eksperiment və Qütb Testi loqları.

* **Canlıya Toxunmaq Qadağandır:** Testləri yalnız `scratch/` altındakı simulyasiya skriptləri ilə apar. İstifadəçinin açıq təsdiqi olmadan `apps/server` canlı strategiya kodunu dəyişmə.
* **Zero-Glazing:** Namizəd əks-rejimdə zərər edirsə və ya bazadan (`Current State`) zəifdirsə, faktiki rəqəmlərlə `QÜTB KƏSİLDİ` yaz və kök səbəbini gizlətmə.

---

## 1. Aktiv Əks-Rejim Pəncərəsi və Məlumat Mənbəyi

* **Cari 30 Günlük Pəncərə:** `2026-11-04 → 2026-12-03` (Ortalama `-28.95%` Ayı Bazarı: `SOL -25.13%`, `BTC -30.62%`, `ETH -27.97%`, `XRP -32.07%`)
* **Aktiv Qütb (Əks-Rejim) Pəncərəsi:** `2026-08-16 → 2026-09-14` (Ortalama `+33.91%` Buğa Rallisi: `SOL +36.12%`, `BTC +23.95%`, `ETH +33.60%`, `XRP +41.97%`)
* **Keş & Mühərrik (`apps/server/src/quant/robustness/`):**
  * `binanceVisionLoader.ts` → `loadOrFetchFullMatrixDataset({ symbol, days: 30, endDateStr: '2026-09-14', cacheTag: 'opposite_2026_09_14', refresh: false })`
  * Keş faylları: `apps/server/src/quant/robustness/fixtures/cache/<sym>_30d_opposite_2026_09_14.json` (`2,880` ədəd 15m şam + `aggTrades` + `bookDepth` + `fundingRate`)
  * `klineReplayHarness.ts` → `runKlineReplay(...)` (`auditSummary`, `pillarScorecard`, `blockedCounts`, `blockedCounterfactual`, `trades[].telemetry`)
  * `upcomersMonteCarlo.ts` → `runUpcomersMonteCarlo(..., iterations: 5000, blockDays: 2, maxDays: 90)`

*(Qeyd: Gələcəkdə cari 30g bazar rejimi dəyişərsə, son 12 ayın ən əks 30g pəncərəsini tapıb `endDateStr` və `cacheTag`-i yenilə.)*

---

## 2. 5-Oxlu Kronos-Stil Əks-Rejim Diaqnostikası (Loq & Analiz Protokolu)

Qütb Testi sadəcə ümumi PnL çıxarmır — **Kronos kimi bütün daxili loqları oxuyub kök səbəbi tapır**:

1. **Baza vs Namizəd & Coin-lər üzrə Kəsik (`SOL, BTC, ETH, XRP`):**
   * Hər iki versiya üçün `Maker GTX 2bps` şərtində `Trades`, `Win Rate`, `PF`, `Xalis Qazanc ($)` və coin-coin nəticəni çıxar.
2. **İstiqamət & Çıxış Loq Analizi (`BUY vs SELL` & `Exit Reason`):**
   * Buğa rallisində zərər `BUY`-lardan gəlir, yoxsa trendin əksinə açılan `SELL`-lərdən?
   * Çıxışların neçəsi `STOP_LOSS`, neçəsi `TP1`, neçəsi `TIME_DECAY_EXIT` (`8h`) ilə bağlanıb? (`BE` işə düşübsə, neçə qalib əməliyyatı erkən `+0.05%`-də kəsib?)
3. **Sütunların Proqnoz Gücü (`auditSummary.pillarScorecard`):**
   * Əks-rejimdə hansı sütunlar (`FUNDING_ARBITRAGE`, `LIQ_CLUSTERS`, `NATIVE_SMC`, `CVD_ABSORPTION`) `hitRatePct > 52%` saxlayıb, hansılar `< 48%` olub tərsinə işləyib?
4. **Blokajlar & Zərərli Əməliyyatların Telemetriyası (`blockedCounts` & `trades[].telemetry`):**
   * `COUNTER_IMPULSE_GUARD` və digər blokajlar neçə əməliyyatı saxlayıb (`capitalSavedUsd` vs `missedProfitUsd`)?
   * Ən böyük zərərli `STOP_LOSS` əməliyyatlarının giriş zamanı `compositeScore`, `vpin`, `fundingRate` və aktiv sütunları nə olub?
5. **Əks-Rejim `IS/OOS` WFA, Sensitivity Sweep, Stres-Test & Upcomers `$50K` Monte Carlo:**
   * Əks-rejimin öz içində Gün 1–20 (`IS`) vs Gün 21–30 (`OOS`) sabitliyi (`OOS PF >= 1.25`, `decayRatio >= 0.60`).
   * Parameter Sensitivity Sweep (`cliffEdge` yoxlaması — parametr azca dəyişəndə `PF > 30%` çökməməlidir).
   * `Miss 15% Wins` və `Hybrid 4.5 bps` stres-testləri (`PF >= 1.20`).
   * `5,000` iterasiyalı Upcomers `$50K` Monte Carlo (`pPass`, `pFailDaily`, `pFailTrailing`, `MDD P95`).

---

## 3. Keçid Meyarları (`Qütb Gate`)

Namizədin **Qütb Testindən keçməsi** üçün:
1. **Qazanclılıq:** Əks-rejimdə `PF >= 1.25` və Xalis Qazanc `> $0` olmalıdır.
2. **Baza ilə Müqayisə:** Bazanı (`Current Live`) əks-rejimdə dağıtmamalıdır.
3. **Statistik Etibarlılıq:** `Trades >= 30` və `MDD P95 < $2,500`.

---

## 4. Detallı Loq Yazılışı & Yekun Rapor Formatı

Hər Qütb Testindən sonra:
1. Nəticəni `.agents/quant-memory/EXPERIMENTS.jsonl` faylına (`QUTB_TEST` etiketi ilə) əlavə et.
2. Tam detallı diaqnostika loqunu `.agents/quant-memory/nizami-ganjavi/qutb-testi/qutb-XXX.md` faylına yaz (coin-coin cədvəl, `BUY/SELL`, `pillarScorecard`, ən zərərli əməliyyatların telemetriyası, stres-test və `[QTB-XX]` tapıntıları).
3. İstifadəçiyə sadə Azərbaycan dilində aşağıdakı formatda rapor ver:

```markdown
### 🧭 Qütb Testi — Əks-Rejim Laboratoriya Raporu (`2026-08-16 → 2026-09-14`, +33.91% Buğa)

| Variant | Əməliyyat | 30g Qazanc | 30g Win Rate | PF | Keçid (`pPass`) | Hökm |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Baza (`Current`)** | ... | ... | ... | ... | ... | ... |
| **Namizəd (`...`)** | ... | ... | ... | ... | ... | ... |

* **Coin-lər (`SOL / BTC / ETH / XRP`):** [...]
* **İstiqamət & Çıxış Loqu (`BUY vs SELL` / `SL vs TP1 vs Decay`):** [...]
* **Sütunların Vəziyyəti (`Pillar Scorecard`):**
  * İşləyənlər (`>52%`): [...]
  * Çökənlər (`<48%`): [...]
* **Aşkar Edilən Kök Səbəblər (`[QTB-XX]`):**
  1. `[QTB-01]`: ...
* **Növbəti Təklif / Fərziyyə (`[HYP-XX]`):**
  1. `[HYP-01]`: ...
* **Qütb Hökmü:** `QÜTB KEÇDİ (DEPLOY-A HAZIR)` / `QÜTB KƏSİLDİ (ƏKS REJİMDƏ ZƏİFDİR)`
```

4. **Tək-Nüvə Paritet Qaydası (`SlugExecutionEngine`):** Qütb Testi nəticəsində təklif olunan bütün düzəlişlər yalnız `AutoPilotManager`-ə deyil, ortaq `SlugExecutionEngine` (`SlugConfig` + `mapSlugConfigToAutoPilot`) üzərindən tətbiq olunmalı və `npx vitest run apps/server/src/__tests__/slugsParity.test.ts` ilə təsdiqlənməlidir.
