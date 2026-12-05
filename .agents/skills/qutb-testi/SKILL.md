---
name: qutb-testi
description: Use when running the Qütb Testi (Adversarial Opposite-Regime 30-Day Stress Test) on a TradeOS-v2 strategy or Nəsrəddin Tusi champion using the opposite-regime Full-Matrix dataset (currently 2026-08-16 to 2026-09-14 Bull Rally, +33.91% vs current -28.95% Bear window) to verify survival before live deployment.
---

# Qütb Testi — Əks-Rejim 30 Günlük Stress-Testi (TradeOS-v2)

## 0. Məqsəd və Fəlsəfə

`/nasreddin-tusi` turnirindən çıxan qalib (və ya mövcud canlı baza `v2.6` / namizəd `v2.7`) cari 30 günlük bazar rejimində əla işləyə bilər, lakin bazar rejimi tam tərsinə çevriləndə (məsələn, `-28.95%` düşüş bazarından `+33.91%` buğa rallisinə keçəndə) dağılıb-dağılmadığını yoxlamaq üçün **Qütb Testi** aparılır.

* **Canlıya Toxunmaq Qadağandır:** Testləri yalnız `scratch/` altındakı simulyasiya skriptləri ilə apar. İstifadəçinin açıq təsdiqi olmadan `apps/server` canlı strategiya kodunu dəyişmə.
* **Zero-Glazing:** Namizəd əks-rejimdə zərər edirsə və ya bazadan (`Current State`) zəifdirsə, bunu gizlətmə — faktiki rəqəmlərlə `FAIL / REJECTED` bildir.

---

## 1. Aktiv Əks-Rejim Pəncərəsi və Keş Datası

* **Cari 30 Günlük Pəncərə:** `2026-11-04 → 2026-12-03` (Ortalama `-28.95%` Ayı Bazarı: `SOL -25.13%`, `BTC -30.62%`, `ETH -27.97%`, `XRP -32.07%`)
* **Aktiv Qütb (Əks-Rejim) Pəncərəsi:** `2026-08-16 → 2026-09-14` (Ortalama `+33.91%` Buğa Rallisi: `SOL +36.12%`, `BTC +23.95%`, `ETH +33.60%`, `XRP +41.97%`)
* **Keş Parametrləri (`binanceVisionLoader.ts`):**
  * `endDateStr: '2026-09-14'`
  * `cacheTag: 'opposite_2026_09_14'`
  * `days: 30` (`2,880` ədəd 15m şam + `aggTrades` + `bookDepth` + `fundingRate`)
  * Fayl yolu: `apps/server/src/quant/robustness/fixtures/cache/<sym>_30d_opposite_2026_09_14.json`
* **Simulyasiya Şərtləri:** 4 coin (`SOLUSDT`, `BTCUSDT`, `ETHUSDT`, `XRPUSDT`), `Maker GTX 2bps`, cari canlı risk parametrləri (məs. `$175` baza riski və ya namizədin öz dinamik risk qaydası).

*(Qeyd: Gələcəkdə cari 30 günlük bazar rejimi dəyişərsə, son 12 ayın ən əks 30 günlük pəncərəsini tapıb `loadOrFetchFullMatrixDataset` funksiyasına yeni `endDateStr` və `cacheTag` ötürərək yenilə.)*

---

## 2. Qütb Testi Protokolu (3 Addım)

### Addım 1 — Baza vs Namizəd Müqayisəsi (Əks-Rejim 30g Full-Matrix)
Eyni əks-rejim datası (`2026-08-16 → 2026-09-14`) üzərində:
1. **Baza (`Current Live`):** Mövcud canlı strategiyanı (`v2.6` və s.) çalışdır.
2. **Namizəd(lər):** `/nasreddin-tusi` turnirindən çıxan Çempionu (və ya istifadəçinin seçdiyi Top variantları) çalışdır.
3. Hər ikisi üçün `SOL`, `BTC`, `ETH`, `XRP` üzrə ayrı-ayrılıqda və cəmi nəticələri çıxar:
   * Əməliyyat sayı (`Trades >= 30`)
   * `Win Rate (%)`
   * `Profit Factor (PF)`
   * `Xalis Qazanc ($)`
   * `Max Drawdown ($)` və `Upcomers $50K Monte Carlo (pPass %)`
   * `Adverse Selection / Stres-Test PF` (`4.5 bps` komissiya + `15%` qaçırılan qazanc)

### Addım 2 — Keçid Meyarları (`Qütb Gate`)
Namizədin **Qütb Testindən keçməsi** üçün:
1. **Qazanclılıq:** Əks-rejimdə `PF >= 1.15` və Xalis Qazanc `> $0` olmalıdır.
2. **Baza ilə Müqayisə:** Bazanı (`Current Live`) əks-rejimdə dağıtmamalıdır (bazadan kəskin pis olmamalı, ideal halda bazanı üstələməli və ya ən azı sağlam müdafiə göstərməlidir).
3. **Statistik Etibarlılıq:** Ən azı `30+` əməliyyat və `MDD P95 < $2,500`.

### Addım 3 — Yaddaşa Yaz & Sadə Rapor Ver
1. Nəticəni `.agents/quant-memory/EXPERIMENTS.jsonl` faylına (`QUTB_TEST` etiketi ilə) yaz.
2. İstifadəçiyə sadə Azərbaycan dilində cədvəllə göstər:

```markdown
### 🧭 Qütb Testi — Əks-Rejim Yoxlaması (`2026-08-16 → 2026-09-14`, +33.91% Buğa)

| Variant | Əməliyyat | 30g Qazanc | 30g Win Rate | PF | Keçid (`pPass`) | Hökm |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Baza (`Current`)** | ... | ... | ... | ... | ... | ... |
| **Namizəd (`...`)** | ... | ... | ... | ... | ... | ... |

* **Coin-lər üzrə Fərq (`SOL / BTC / ETH / XRP`):** [Qısa 1-2 sətir]
* **Qütb Hökmü:** `QÜTB KEÇDİ (DEPLOY-A HAZIR)` / `QÜTB KƏSİLDİ (ƏKS REJİMDƏ ZƏİFDİR)`
```
