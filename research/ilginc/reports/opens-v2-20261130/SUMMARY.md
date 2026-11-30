# İlginç açılışları — karar anı verisi (2026-11-30T17:21Z)

- Toplam açılış: **227**
- Açılış öncesi görüntüyle eşleşen: **165** (zamanı kesin 100, belirsiz 65; belirsiz = görüntü açılıştan 60 sn'den kısa önce başlamış ve bitiş zamanı kayıtlı değil)
- Görüntüsü eksik: **62** (önceki 5 dakikada görüntü yok: 10; görüntü var, havuz içinde yok: 52)
- DexScreener verisi: 126 açılış; açılış öncesi aktif bin (slot ile): 91 açılış
- Ayrım 2026-11-28T16:08:54.000Z. Evrenler: A_all 165 açılış (eğitim 82 / test 83, medyan diğer havuz 328); A_certain 100 açılış (eğitim 55 / test 45, medyan diğer havuz 321); B_scoutUniverse 157 açılış (eğitim 75 / test 82, medyan diğer havuz 297)

## Scout v0 — A_all

| Eşik | Eğitim: kaçırılan | Test: kaçırılan | Test: veri eksik | Test: elenen diğer |
|---|---|---|---|---|
| tvl>=3000 | 1/82 (%1.2) | 4/83 (%4.8) | 0 | %42.1 |
| vol_30m>=3000 | 36/82 (%43.9) | 39/83 (%47.0) | 0 | %89 |
| ageH>=1 | 15/82 (%18.3) | 15/83 (%18.1) | 0 | %0.5 |
| üç eşik birlikte | 51/82 (%62.2) | 51/83 (%61.4) | 0 | %89.2 |
| tam Scout v0 kuralları | 53/82 (%64.6) | 51/83 (%61.4) | 0 | %91 |

## Scout v0 — A_certain

| Eşik | Eğitim: kaçırılan | Test: kaçırılan | Test: veri eksik | Test: elenen diğer |
|---|---|---|---|---|
| tvl>=3000 | 1/55 (%1.8) | 0/45 (%0.0) | 0 | %41.7 |
| vol_30m>=3000 | 25/55 (%45.5) | 21/45 (%46.7) | 0 | %88.6 |
| ageH>=1 | 5/55 (%9.1) | 7/45 (%15.6) | 0 | %0.5 |
| üç eşik birlikte | 30/55 (%54.5) | 27/45 (%60.0) | 0 | %88.9 |
| tam Scout v0 kuralları | 31/55 (%56.4) | 27/45 (%60.0) | 0 | %90.7 |

## Scout v0 — B_scoutUniverse

| Eşik | Eğitim: kaçırılan | Test: kaçırılan | Test: veri eksik | Test: elenen diğer |
|---|---|---|---|---|
| tvl>=3000 | 0/75 (%0.0) | 3/82 (%3.7) | 0 | %42.8 |
| vol_30m>=3000 | 32/75 (%42.7) | 38/82 (%46.3) | 0 | %89.6 |
| ageH>=1 | 14/75 (%18.7) | 15/82 (%18.3) | 0 | %0.5 |
| üç eşik birlikte | 46/75 (%61.3) | 50/82 (%61.0) | 0 | %89.8 |
| tam Scout v0 kuralları | 46/75 (%61.3) | 50/82 (%61.0) | 0 | %91 |

## Eğitimin alt %5'i testte (A_all)

- Tutarlı (testte kaçırılan ≤ %5): baseFeePct, dexBuys_h1, dexBuys_h6, dexBuys_m5, dexFdv, dexLiqUsd, dexMcap, dexPriceChg_m5, dexSells_h1, dexSells_m5, dexVol_h1, dynFeePct, feeTvl_1h, feeTvl_2h, feeTvl_30m, feeTvl_4h, fees_1h, fees_30m, mcap, vol_1h
- Sınırda (%5–10): ageH, dexVol_m5, feeTvl_12h, fees_12h, fees_24h, fees_2h, fees_4h, holders, tvl, vol_2h, vol_30m
- Fazla eliyor (> %10): dexBuys_h24, dexPriceChg_h1, dexPriceChg_h24, dexPriceChg_h6, dexSells_h24, dexSells_h6, dexVol_h24, dexVol_h6, feeTvl_24h, vol_12h, vol_24h, vol_4h
- Veri yetersiz (testte < 20 gözlem ya da > %30 eksik): volatilityAccumulator

## Eğitimin alt %5'i testte (A_certain)

- Tutarlı (testte kaçırılan ≤ %5): baseFeePct, dynFeePct, feeTvl_1h, feeTvl_2h, feeTvl_30m, feeTvl_4h, fees_1h, fees_2h, fees_30m, holders, mcap, vol_1h, vol_30m
- Sınırda (%5–10): fees_12h, fees_24h, fees_4h, vol_2h, vol_4h
- Fazla eliyor (> %10): ageH, feeTvl_12h, feeTvl_24h, tvl, vol_12h, vol_24h
- Veri yetersiz (testte < 20 gözlem ya da > %30 eksik): dexBuys_h1, dexBuys_h24, dexBuys_h6, dexBuys_m5, dexFdv, dexLiqUsd, dexMcap, dexPriceChg_h1, dexPriceChg_h24, dexPriceChg_h6, dexPriceChg_m5, dexSells_h1, dexSells_h24, dexSells_h6, dexSells_m5, dexVol_h1, dexVol_h24, dexVol_h6, dexVol_m5, volatilityAccumulator

## Eğitimin alt %5'i testte (B_scoutUniverse)

- Tutarlı (testte kaçırılan ≤ %5): baseFeePct, dexBuys_h6, dexBuys_m5, dexFdv, dexLiqUsd, dexMcap, dexPriceChg_m5, dexSells_h1, dexSells_m5, dexVol_h1, dexVol_m5, dynFeePct, feeTvl_1h, feeTvl_2h, feeTvl_30m, feeTvl_4h, fees_1h, fees_30m, mcap, vol_1h, vol_30m
- Sınırda (%5–10): ageH, dexBuys_h24, dexPriceChg_h6, dexSells_h24, fees_12h, fees_2h, fees_4h, holders, vol_2h
- Fazla eliyor (> %10): dexBuys_h1, dexPriceChg_h1, dexPriceChg_h24, dexSells_h6, dexVol_h24, dexVol_h6, feeTvl_12h, feeTvl_24h, fees_24h, tvl, vol_12h, vol_24h, vol_4h
- Veri yetersiz (testte < 20 gözlem ya da > %30 eksik): volatilityAccumulator

