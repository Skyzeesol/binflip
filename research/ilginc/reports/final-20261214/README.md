# SkySpeedBot: 14 Aralık final raporu

Hazırlanma: 14 Ara 2026 ~21:30 UTC. SOL = 56,48 $ (Meteora SOL-USDC).

## 1. Pilot (canlı, 0,1 SOL lot, tek pozisyon hakkı)

Zincirden ölçüldü (`pilot_6dkp.csv`; araç: `research/ilginc/pilot_positions.py`).

| Dönem (açılışa göre) | Kapanan kopya | Net (SOL) | Yatırılana göre |
|---|---|---|---|
| BviQ (26 Kas – 8 Ara 21:50) | 62 | −0,161 | −%1,8 |
| 9BeSx (8 – 11 Ara) | 9 | −0,041 | −%3,4 |
| 6Dkp (11 Ara 16:55 – şimdi) | 10 | −0,011 | −%0,9 |
| Toplam (26 Kas'tan beri) | 81 | −0,213 | |

Aynı tablodan, sadece pozisyona bağlı işlemlerle. 10 Ara paketindeki −%2,6 (BviQ), satılmamış token hesaplarının kirasını da maliyete katıyordu.

- **Kapanan kopyalar:** 6Dkp döneminde işlem ücreti toplamı 0,0011 SOL. Hiçbir kopyada satılmamış token kalmadı (10 Ara düzeltmesi çalışıyor). Bin array kirası ödenmedi.
- **Açık kopya:** 1 tane, CARDS (`H4H4S3…`), 12 Ara 14:59'dan beri açık ve 85 kez taşındı. Değeri 0,091 SOL; cüzdanda bekleyen 2,5 CARDS ile birlikte yaklaşık −0,015 SOL. 6Dkp de aynı havuzda hâlâ duruyor.
- **6Dkp stratejiyi değiştirdi:** 14 Ara itibarıyla 21 açık pozisyonu var, çoğu ~7 SOL (DOGE, WBTC, HYPE, ZEC, PUMP…) ve uzun tutuluyor. Tek pozisyon hakkıyla bunların sadece birini kopyalıyoruz; CARDS 2 gündür hakkı dolduruyor.

## 2. Scout ileri testi (sanal pozisyonlar)

Dosyalar: `scout_full_SUMMARY.md` (2 Ara'dan beri) ve `scout_fee_SUMMARY.md` / `scout_fee_report.json` (10 Ara 21:00'dan beri, gerçek fee ölçümüyle).

**Seçim (2 Ara'dan beri, 2.085 lider açılışı):**
- v1, liderin açılışlarının %70'ini uygun buluyor (v0 %37) ama ilk üçe koyduğu oran %18.
- Çalışan sürümler liderin açılışlarının sadece %13–16'sında aynı havuzdaydı.

**Sonuç (10 Ara 21:00'dan beri, yatırılan SOL başına, ~30 dk tutma):**

| | Kapanan | Eski tahmin | Kitap + gerçek fee | İkiz (zincirdeki bin'ler) |
|---|---|---|---|---|
| v0 | 284 | −%18,2 | +%5,8 | **−%3,8** |
| v1 | 280 | −%19,8 | +%8,9 | **−%5,2** |
| v1x (2–3 lot) | 274 | −%21,0 | +%9,8 | **−%5,6** |

| İkiz net | Liderin havuzunda | Sadece Scout |
|---|---|---|
| v0 | −%4,3 | −%3,6 |
| v1 | −%6,9 | −%4,3 |
| v1x | −%5,9 | −%5,4 |

**Hangisine güvenmeli:**
- **"İkiz" sonucu.** Hem envanteri hem fee'yi aynı modelden, 5 sn'de bir zincirdeki gerçek bin'lerden ölçüyor. Fee'yi de İlginç'in motoru gibi taşımalarda pozisyona katıyor.
- **"Kitap + gerçek fee" geçerli değil.** İki ayrı modeli toplayarak kârlı görünüyor: kitabın 2 dakikalık envanter modeli ile ikizin fee'si.
- **Eski fee tahmini (TVL payı) geçersiz.** Gerçek fee'nin yaklaşık 1/47'sini buluyor.

**Notlar:**
- 7 ikizin değeri 0 okundu. 2'si okuma hatası gibi duruyor (`v1207-cC5kYK`, `w943-HNPsPe`). Bunları düzeltmek sonucu ~0,3 puan iyileştirir, işareti değiştirmez.
- Lot büyütme (v1x) sonucu iyileştirmiyor.
- Liderle aynı havuzda olmak ikiz sonucunu iyileştirmiyor.

## 3. Karar önerisi

1. **Scout canlıya alınmaz.** Tutarlı ölçümde üç sürüm de zararda. Sorun fee değil, envanter kaybı: sıcak, sert düşen havuzlar ve fee oranı düşünce çıkmak.
2. **Pilot lotu büyütülmez.**
   - Seçenek A: CARDS kopyası liderle kapanınca pilot durdurulur.
   - Seçenek B: Otomatik lider takibi ve 3 pozisyon hakkı ile 0,1 SOL'de bir hafta daha ölçülür. Amaç, 6Dkp'nin yeni stratejisinin (büyük token, uzun tutma) kopyada ne verdiğini görmek. Maliyeti küçük.
3. Scout gölge testi bedava olduğu için devam edebilir. Sıradaki iş: ikizin gerçek fee'sini pilotun gerçek pozisyonlarıyla karşılaştırmak, sonra İbrahim'in önerileriyle yeni bir sürüm denemek (mutlak 30 dk fee, 24 saatlik hafıza, giriş/çıkış kuralları).
