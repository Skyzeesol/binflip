# Scout v0 / v1 ara raporu (2026-12-14T21:23Z, başlangıç 2026-12-10T21:00:00Z)

Kayıt aracı arşivinde işlem olmayan saat: 0/97: kayıt aracı kapalı 0, çalışıyor ama okuma hatası var 0, çalışıyor ve hata yok (lider sessiz olabilir) 0. SOL = 56.482 $ (fee tahmini için).

## İlginç'in yeni açılışları

- Açılış: 1039; aday tablosuyla eşleşen 894; 5 dk içinde tablo yok 0; havuz Scout'un listesinde yok 145
- Aynı koşullarda (sadece kurallar; açık havuz ve bekleme süresi yok, iki sürüm için aynı):
  - Uygun bulunan: v0 334/894 (%37), v1 630/894 (%70); v1'in geri kazandığı 296, kaybettiği 0
  - İlk üçte, görünen açılışlar içinde (sıralama): v0 165/894 (%18), v1 191/894 (%21)
  - İlk üçte, bütün açılışlar içinde (tarama kapsamı dahil): v0 165/1039 (%16), v1 191/1039 (%18)
  - İlk onda: v0 272/894 (%30), v1 301/894 (%34)
- Çalışan v0'ın kendi kaydına göre uygun (açık havuzları ve bekleme süreleriyle): 185/894 (%21)
- Çalışan sürümlerin gerçek kararları (liderin havuzunda o anda sanal pozisyon vardı ya da 10 dk içinde açtı): v0 163/1039 (%16), v1 166/1039 (%16)
- v1'in reddettiği İlginç açılışlarının nedenleri: {"sol_not_y":102,"bin_step_4":17,"bin_step_5":23,"tvl_low":59,"bin_step_1":26,"no_fee_rate":5,"bin_step_8":4,"bin_step_2":12,"bin_step_30":8,"bin_step_160":20}

## Sanal pozisyonlar (pencerede açılıp kapananlar)

| | Karar | Açılan | Kapanan | Yatırılan (SOL) | Envanter sonucu (SOL) | Maliyet (SOL) | Tahmini fee (SOL) | Tahmini net (SOL) | Pozisyon başına net (0,1 SOL lotun %'si) | Yatırılan SOL başına net (%) | Kârlı | Medyan tutma (dk) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| v0 | 2893 | 287 | 284 | 28.4 | -4.9041 | 0.3998 | 0.14328 | -5.16062 | -18.17 | -18.17 | 0 | 34 |
| v1 | 2893 | 283 | 280 | 28 | -5.66167 | 0.40946 | 0.52904 | -5.54209 | -19.79 | -19.79 | 1 | 30 |
| v1x | 2881 | 277 | 274 | 63 | -14.29442 | 0.40736 | 1.48102 | -13.22076 | -48.25 | -20.99 | 5 | 30.3 |

## Gerçek fee ile (bin bazlı fee ölçer, açılıştan itibaren ölçülen pozisyonlar)

Fee ölçer her sanal pozisyonun gerçek bin'lerdeki ikizini 5 sn'de bir okur. "Net (kitap + gerçek fee)" = kitabın envanter sonucu − maliyet + ölçülen fee. "İkiz net" = ikizin gerçek bin'lerdeki değeri − lot − maliyet (envanteri de zincirdeki bin'lerden ölçer). Yeniden başlatmadan sonra başlayan ölçümler (partial) dahil değil.

| | Ölçülen | Yatırılan (SOL) | Tahmini fee (aynı pozisyonlar) | Gerçek fee (SOL) | Net, kitap + gerçek fee (SOL) | SOL başına (%) | İkiz net (SOL) | SOL başına (%) | Kârlı |
|---|---|---|---|---|---|---|---|---|---|
| v0 | 272/284 | 27.2 | 0.13932 | 6.61178 | 1.57666 | 5.8 | -1.02339 | -3.76 | 93 |
| v1 | 263/280 | 26.3 | 0.5215 | 8.01792 | 2.32923 | 8.86 | -1.36457 | -5.19 | 104 |
| v1x | 263/274 | 60.5 | 1.47133 | 19.9693 | 5.91396 | 9.78 | -3.36749 | -5.57 | 116 |

## Liderle aynı havuz mu? (Scout'un sanal pozisyonları)

"Liderin havuzunda" = liderlerden biri aynı havuzda bizim sanal açılışımızdan en çok 60 dk önce ya da 10 dk sonra pozisyon açmış. Diğerleri Scout'un kendi seçimi.

| | Grup | Kapanan | Tahmini net (SOL) | SOL başına (%) | Ölçülen | Gerçek fee (SOL) | Net, kitap + gerçek fee (SOL) | SOL başına (%) | İkiz net SOL başına (%) |
|---|---|---|---|---|---|---|---|---|---|
| v0 | liderin havuzunda | 84 | -2.6074 | -31.04 | 80 | 3.86654 | 1.25177 | 15.65 | -4.25 |
| v0 | sadece Scout | 200 | -2.55322 | -12.77 | 192 | 2.74524 | 0.3249 | 1.69 | -3.56 |
| v1 | liderin havuzunda | 97 | -2.59881 | -26.79 | 92 | 4.48354 | 1.60187 | 17.41 | -6.86 |
| v1 | sadece Scout | 183 | -2.94328 | -16.08 | 171 | 3.53438 | 0.72737 | 4.25 | -4.29 |
| v1x | liderin havuzunda | 93 | -6.49377 | -27.87 | 91 | 11.73406 | 4.25321 | 18.65 | -5.88 |
| v1x | sadece Scout | 181 | -6.72699 | -16.94 | 172 | 8.23524 | 1.66075 | 4.41 | -5.38 |

v1x, v1 ile aynı havuzları aynı anda seçer; tek fark skoru 0,98 ve üstü olana 3 lot, 0,95 ve üstü olana 2 lot açmasıdır. İki satır arasındaki fark lot büyütmenin etkisidir.

Fee tahmini kaba bir üst sınır değil, kaba bir ortalamadır: havuzun son 30 dk fee'si × bizim TVL payımız, sadece aktif bin aralığımızdayken. Tek bin'lik pozisyon aktif bin'deyken gerçekte TVL payından fazlasını alabilir; pilotun gerçek fee'leriyle kalibre edilmedi.
