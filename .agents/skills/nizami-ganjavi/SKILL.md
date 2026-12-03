---
name: nizami-ganjavi
description: Use when browsing, querying, or updating the TradeOS-v2 hierarchical Quant Evolution Memory ("Nizami Gəncəvi" 4-layer pyramidal albums: L1_INDEX -> L2_CHAPTERS -> L3 Albums -> L4 EXPERIMENTS.jsonl) with [KEY] tags.
---

# Nizami Gəncəvi — Piramidal Kvant Yaddaş & Albom Sistemi

## 1. 4-Qatlı İyerarxiya (Yuxarıdan Aşağıya Axtarış / Aşağıdan Yuxarıya Yazılış)

Bütün biliklər `.agents/quant-memory/nizami-ganjavi/` qovluğunda saxlanılır:
1. **Layer 1 (`L1_INDEX.md`):** Ən üst xülasə cədvəli + `[KEY]` açarları. *Həmişə İLK buranı oxu!*
2. **Layer 2 (`L2_CHAPTERS.md`):** Mövzular (`[KEY: SL_TP]`, `[KEY: LIQ_CLUSTERS]`, `[KEY: ANTI_SQUEEZE]` və s.) üzrə orta xülasə.
3. **Layer 3 (`albums/<albom-id>.md`):** Hər versiya/turnir üçün ayrı detallı albom (hipotez, dəyişiklik, `6h`/`30d`/stres nəticə, dərs).
4. **Layer 4 (`../EXPERIMENTS.jsonl`):** Ən aşağı səviyyə — bütün testlərin tam xam JSONL qeydləri.

## 2. Qaydalar
* **Oxuma (`Top-Down`):** Bütün albomları birdən oxuma. `L1_INDEX.md`-dəki `[KEY]` açarlarına baxıb yalnız lazım olan fəslə (`L2`) və alboma (`L3`) en.
* **Yazma (`Bottom-Up`):** Hər `/nasreddin-tusi` turniri, `/kronos-quant-lab` testi və ya canlı deploy-dan sonra:
  1. Xam qeydi `../EXPERIMENTS.jsonl`-ə yaz (`L4`).
  2. Yeni albom faylı yarat `albums/<version>-<slug>.md` (`L3`).
  3. `L2_CHAPTERS.md` (`L2`) və `L1_INDEX.md` (`L1`) cədvəllərini yenilə.
