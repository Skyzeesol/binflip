# Çıkış çalışması (H5–H7), liderin kapanmış pozisyonları

549 pozisyon (eğitim 274 / test 275, ayrım 2026-11-22T09:23:55.000Z); çıkış maliyeti: token payının %1'i; açılıştan ilk 10 dk tetik yok.

Fayda = tetikte çıkmanın sonucu − liderin kapanışına kadar tutmanın sonucu (sermayenin yüzde puanı; > 0 ise çıkış daha iyi).

| Kural | Eğitimde seçilen | Test: tetiklenen | Test: çıkış daha iyi | Test: ort. fayda (tetiklenen) | Test: medyan | Test: pozisyon başına toplam fayda |
|---|---|---|---|---|---|---|
| H5 | {"r":0.5,"W":30} | 43/275 (%15.6) | %62.8 | 4 | 1.62 | 0.625 |
| H6 | {"s":80,"D":30} | 20/275 (%7.3) | %75 | 4.04 | 3.33 | 0.294 |
| H7 | {"d":5} | 70/275 (%25.5) | %64.3 | 1.5 | 2.19 | 0.382 |

## Bütün ayarlar (eğitim → test, pozisyon başına toplam fayda)

- H5 {"r":0.1,"W":30}: eğitim 0.194 (tetik %12.4, daha iyi %47.1) → test 0.303 (tetik %10.2, daha iyi %64.3)
- H5 {"r":0.1,"W":60}: eğitim 0.178 (tetik %7.3, daha iyi %55) → test 0.121 (tetik %4.4, daha iyi %58.3)
- H5 {"r":0.25,"W":30}: eğitim 0.31 (tetik %15.7, daha iyi %51.2) → test 0.341 (tetik %13.8, daha iyi %60.5)
- H5 {"r":0.25,"W":60}: eğitim 0.184 (tetik %9.5, daha iyi %57.7) → test 0.254 (tetik %7.3, daha iyi %60)
- H5 {"r":0.5,"W":30}: eğitim 0.359 (tetik %20.8, daha iyi %54.4) → test 0.625 (tetik %15.6, daha iyi %62.8)
- H5 {"r":0.5,"W":60}: eğitim 0.161 (tetik %12.8, daha iyi %51.4) → test 0.447 (tetik %11.3, daha iyi %61.3)
- H6 {"s":80,"D":15}: eğitim 0.187 (tetik %14.6, daha iyi %47.5) → test 0.366 (tetik %12.7, daha iyi %71.4)
- H6 {"s":80,"D":30}: eğitim 0.193 (tetik %10.9, daha iyi %46.7) → test 0.294 (tetik %7.3, daha iyi %75)
- H6 {"s":80,"D":60}: eğitim 0.089 (tetik %8, daha iyi %40.9) → test 0.262 (tetik %5.5, daha iyi %80)
- H6 {"s":95,"D":15}: eğitim 0.187 (tetik %14.6, daha iyi %47.5) → test 0.366 (tetik %12.7, daha iyi %71.4)
- H6 {"s":95,"D":30}: eğitim 0.193 (tetik %10.9, daha iyi %46.7) → test 0.294 (tetik %7.3, daha iyi %75)
- H6 {"s":95,"D":60}: eğitim 0.089 (tetik %8, daha iyi %40.9) → test 0.262 (tetik %5.5, daha iyi %80)
- H7 {"d":3}: eğitim 0.333 (tetik %33.9, daha iyi %51.6) → test 0.559 (tetik %28, daha iyi %63.6)
- H7 {"d":5}: eğitim 0.37 (tetik %28.8, daha iyi %46.8) → test 0.382 (tetik %25.5, daha iyi %64.3)
- H7 {"d":10}: eğitim 0.085 (tetik %19, daha iyi %50) → test -0.025 (tetik %20, daha iyi %50.9)
