# Scout v0 / v1 ara raporu (2026-12-14T21:22Z, başlangıç 2026-12-02T09:09:00Z)

Kayıt aracı arşivinde işlem olmayan saat: 9/301: kayıt aracı kapalı 0, çalışıyor ama okuma hatası var 2, çalışıyor ve hata yok (lider sessiz olabilir) 7. SOL = 56.482 $ (fee tahmini için).

## İlginç'in yeni açılışları

- Açılış: 2085; aday tablosuyla eşleşen 1756; 5 dk içinde tablo yok 0; havuz Scout'un listesinde yok 329
- Aynı koşullarda (sadece kurallar; açık havuz ve bekleme süresi yok, iki sürüm için aynı):
  - Uygun bulunan: v0 658/1756 (%37), v1 1221/1756 (%70); v1'in geri kazandığı 563, kaybettiği 0
  - İlk üçte, görünen açılışlar içinde (sıralama): v0 291/1756 (%17), v1 383/1756 (%22)
  - İlk üçte, bütün açılışlar içinde (tarama kapsamı dahil): v0 291/2085 (%14), v1 383/2085 (%18)
  - İlk onda: v0 501/1756 (%29), v1 589/1756 (%34)
- Çalışan v0'ın kendi kaydına göre uygun (açık havuzları ve bekleme süreleriyle): 406/1756 (%23)
- Çalışan sürümlerin gerçek kararları (liderin havuzunda o anda sanal pozisyon vardı ya da 10 dk içinde açtı): v0 281/2085 (%13), v1 338/2085 (%16)
- v1'in reddettiği İlginç açılışlarının nedenleri: {"tvl_low":145,"bin_step_300":14,"bin_step_30":11,"bin_step_5":63,"sol_not_y":206,"bin_step_8":15,"no_fee_rate":7,"bin_step_4":52,"bin_step_1":30,"bin_step_2":19,"bin_step_160":20}

## Sanal pozisyonlar (pencerede açılıp kapananlar)

| | Karar | Açılan | Kapanan | Yatırılan (SOL) | Envanter sonucu (SOL) | Maliyet (SOL) | Tahmini fee (SOL) | Tahmini net (SOL) | Pozisyon başına net (0,1 SOL lotun %'si) | Yatırılan SOL başına net (%) | Kârlı | Medyan tutma (dk) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| v0 | 9008 | 945 | 942 | 94.2 | -11.13385 | 1.22772 | 0.33169 | -12.02988 | -12.77 | -12.77 | 2 | 30 |
| v1 | 9008 | 969 | 966 | 96.6 | -16.12952 | 1.33258 | 0.95049 | -16.51161 | -17.09 | -17.09 | 5 | 30 |
| v1x | 2881 | 277 | 274 | 63 | -14.29442 | 0.40736 | 1.48102 | -13.22076 | -48.25 | -20.99 | 5 | 30.3 |

## Gerçek fee ile (bin bazlı fee ölçer, açılıştan itibaren ölçülen pozisyonlar)

Fee ölçer her sanal pozisyonun gerçek bin'lerdeki ikizini 5 sn'de bir okur. "Net (kitap + gerçek fee)" = kitabın envanter sonucu − maliyet + ölçülen fee. "İkiz net" = ikizin gerçek bin'lerdeki değeri − lot − maliyet (envanteri de zincirdeki bin'lerden ölçer). Yeniden başlatmadan sonra başlayan ölçümler (partial) dahil değil.

| | Ölçülen | Yatırılan (SOL) | Tahmini fee (aynı pozisyonlar) | Gerçek fee (SOL) | Net, kitap + gerçek fee (SOL) | SOL başına (%) | İkiz net (SOL) | SOL başına (%) | Kârlı |
|---|---|---|---|---|---|---|---|---|---|
| v0 | 272/942 | 27.2 | 0.13932 | 6.61178 | 1.57666 | 5.8 | -1.02339 | -3.76 | 93 |
| v1 | 263/966 | 26.3 | 0.5215 | 8.01792 | 2.32923 | 8.86 | -1.36457 | -5.19 | 104 |
| v1x | 263/274 | 60.5 | 1.47133 | 19.9693 | 5.91396 | 9.78 | -3.36749 | -5.57 | 116 |

## Liderle aynı havuz mu? (Scout'un sanal pozisyonları)

"Liderin havuzunda" = liderlerden biri aynı havuzda bizim sanal açılışımızdan en çok 60 dk önce ya da 10 dk sonra pozisyon açmış. Diğerleri Scout'un kendi seçimi.

| | Grup | Kapanan | Tahmini net (SOL) | SOL başına (%) | Ölçülen | Gerçek fee (SOL) | Net, kitap + gerçek fee (SOL) | SOL başına (%) | İkiz net SOL başına (%) |
|---|---|---|---|---|---|---|---|---|---|
| v0 | liderin havuzunda | 185 | -5.59825 | -30.26 | 80 | 3.86654 | 1.25177 | 15.65 | -4.25 |
| v0 | sadece Scout | 757 | -6.43163 | -8.5 | 192 | 2.74524 | 0.3249 | 1.69 | -3.56 |
| v1 | liderin havuzunda | 210 | -6.60882 | -31.47 | 92 | 4.48354 | 1.60187 | 17.41 | -6.86 |
| v1 | sadece Scout | 756 | -9.90279 | -13.1 | 171 | 3.53438 | 0.72737 | 4.25 | -4.29 |
| v1x | liderin havuzunda | 93 | -6.49377 | -27.87 | 91 | 11.73406 | 4.25321 | 18.65 | -5.88 |
| v1x | sadece Scout | 181 | -6.72699 | -16.94 | 172 | 8.23524 | 1.66075 | 4.41 | -5.38 |

v1x, v1 ile aynı havuzları aynı anda seçer; tek fark skoru 0,98 ve üstü olana 3 lot, 0,95 ve üstü olana 2 lot açmasıdır. İki satır arasındaki fark lot büyütmenin etkisidir.

Fee tahmini kaba bir üst sınır değil, kaba bir ortalamadır: havuzun son 30 dk fee'si × bizim TVL payımız, sadece aktif bin aralığımızdayken. Tek bin'lik pozisyon aktif bin'deyken gerçekte TVL payından fazlasını alabilir; pilotun gerçek fee'leriyle kalibre edilmedi.
