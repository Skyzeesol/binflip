# Scout v0 / v1 ara raporu (2026-12-06T10:22Z, başlangıç 2026-12-02T09:09:00Z)

Kayıt aracı arşivinde işlem olmayan saat: 9/98: kayıt aracı kapalı 0, çalışıyor ama işlem görmedi 9. SOL = 59.151 $ (fee tahmini için).

## İlginç'in yeni açılışları

- Açılış: 304; aday tablosuyla eşleşen 214; 5 dk içinde tablo yok 0; havuz Scout'un listesinde yok 90
- Aynı koşullarda (sadece kurallar; açık havuz ve bekleme süresi yok, iki sürüm için aynı):
  - Uygun bulunan: v0 83/214 (%39), v1 173/214 (%81); v1'in geri kazandığı 90, kaybettiği 0
  - İlk üçte, görünen açılışlar içinde (sıralama): v0 42/214 (%20), v1 65/214 (%30)
  - İlk üçte, bütün açılışlar içinde (tarama kapsamı dahil): v0 42/304 (%14), v1 65/304 (%21)
  - İlk onda: v0 64/214 (%30), v1 88/214 (%41)
- Çalışan v0'ın kendi kaydına göre uygun (açık havuzları ve bekleme süreleriyle): 53/214 (%25)
- Çalışan sürümlerin gerçek kararları (liderin havuzunda o anda sanal pozisyon vardı ya da 10 dk içinde açtı): v0 39/304 (%13), v1 62/304 (%20)
- v1'in reddettiği İlginç açılışlarının nedenleri: {"tvl_low":29,"bin_step_300":11,"bin_step_30":3,"bin_step_5":6,"sol_not_y":3}

## Sanal pozisyonlar (pencerede açılıp kapananlar)

| | Karar | Açılan | Kapanan | Envanter sonucu (SOL) | Maliyet (SOL) | Tahmini fee (SOL) | Tahmini net (SOL) | Pozisyon başına net (lotun %'si) | Kârlı | Medyan tutma (dk) |
|---|---|---|---|---|---|---|---|---|---|---|
| v0 | 2917 | 307 | 304 | -3.30496 | 0.39849 | 0.1054 | -3.59804 | -11.84 | 0 | 28 |
| v1 | 2917 | 312 | 309 | -5.05272 | 0.43484 | 0.18885 | -5.29871 | -17.15 | 0 | 26 |

Fee tahmini kaba bir üst sınır değil, kaba bir ortalamadır: havuzun son 30 dk fee'si × bizim TVL payımız, sadece aktif bin aralığımızdayken. Tek bin'lik pozisyon aktif bin'deyken gerçekte TVL payından fazlasını alabilir; pilotun gerçek fee'leriyle kalibre edilmedi.
