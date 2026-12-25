# Binflip — Copy LP + Bid-Ask Flip Botu (Solana / Meteora)

> Bu dosya Claude Code'a proje bağlamını aktarmak için hazırlandı. Repo kökünde `CLAUDE.md` olarak da kullanılabilir.
> Tarih: 22 Kasım 2026

---

## 1. Ne yapıyoruz?

Meteora DLMM (ve DAMM V2) üzerinde **başarılı LP cüzdanlarını kopyalayan** ve kopyalanan pozisyonları **kendi kurallarımızla yöneten** (bid-ask flip, auto-compound, TP/SL) profesyonel bir uygulama. 7/24 bir **VPS** üzerinde çalışacak. Amatör bir script değil, ürün kalitesinde olacak.

**Bugünkü elle yapılan akış (otomatikleşecek olan):**
1. Lider cüzdan (ör. "Disiplinli Karınca") pozisyon açar.
2. Biz aynı havuzda HawkFi üzerinden elle pozisyon açıyoruz.
3. HawkFi fee'leri compound ediyor.
4. Fiyat belirli bir % düşünce bid-ask likiditesini çekip ters tarafa (fiyatın üstüne) koyuyor. Fiyat dönünce oradan da kazanıyoruz.
5. Lider pozisyonu kapatınca biz de kapatıyoruz.

**Neden kendi botumuz:** Aylık hedef 50–100 SOL fee. HawkFi getirinin **%8'ini** alıyor (yatırma/çekme/otomasyon %0), yani ayda 4–8 SOL. Ayrıca lider cüzdanlar değişebilir ("Karınca yarın öbür gün gider, bizim app baki"), bu yüzden çok cüzdanlı bir **Copy LP sayfası** gerekiyor.

---

## 2. Kesin kararlar

| Konu | Karar |
|---|---|
| Pozisyon büyüklüğü | **Biz seçeceğiz.** Cüzdan başına: liderin %'si ya da sabit SOL, üst sınırlı. |
| Lider cüzdanlar | Tek cüzdana bağlı değil. Cüzdan ekleme/çıkarma/duraklatma panelden yapılır. |
| Çalışma ortamı | VPS, 7/24. Docker, izleme ve loglarla. |
| Kalite | Profesyonel: kuyruk, tekrar deneme, idempotency, testler, gözlemlenebilirlik. |
| HawkFi | Kullanılmayacak. İşlevleri (flip, compound, reshape) bizim botta olacak. |
| warlock-v2 (github.com/sicknature-x/warlock-v2) | Doğrudan kullanılmayacak (denetlenmemiş, swap'larda %0,5 referans ücreti var). Sadece fikir kaynağı. |

---

## 3. Strateji spesifikasyonu

### 3.1 Kademeli Bid-Ask Flip (varsayılan mod)
Kaynak: yunus (@0xyunss), "Why Bid-Ask Flip on Meteora?" makalesi ve görselleri.
- **Başlangıç:** Fiyatın altına tek taraflı SOL ile **bid-ask** pozisyon. Likidite aralığın alt ucunda yoğun.
- **Tetik:** Fiyat giriş seviyesinden (ya da son flip'ten) **%14 düşünce** (ayarlanabilir, %10–17 arası). 100 binstep'te yaklaşık **15 bin** ediyor (1,01^15 ≈ %16).
- **İşlem:** Pozisyonun **sadece token'a dönüşmüş bin'leri** çekilir. Bu token'lar fiyatın hemen üstünden başlayan, yukarı doğru yoğunlaşan bir **bid-ask (ask tarafı)** dağılımıyla geri eklenir. **Aşağıdaki SOL bin'lere dokunulmaz.**
- **Swap yok:** Token zaten elimizde, fiyatın üstüne tek taraflı ekleniyor.
- **Mantık:** Dipte al (bid), yukarıda sat (ask). Kazanç = fee + pozitif IL/sermaye kazancı. Düşük hacimli token'larda da çalışıyor. Yazarın iddiası: kâr/fee oranı ~%92; normal bid-ask'te 1/3–1/2.
- Diğer yazıda eşik %10. **Eşik, cüzdan/pozisyon bazında ayarlanabilir olmalı.**

### 3.2 Dipte Flip (HawkFi "Heart Attack Ping Pong (Bid-Ask-Flip)" eşdeğeri)
- Şekil: Bid-Ask. Auto-rebalance: **Down Only**, cooldown 0 dk, swapless, "Ping Pong 69-0-69" = **AR aşağıda toplam 69 bin – 0 bin spread – AR yukarıda toplam 69 bin** (HawkFi Ping Pong sayfasında doğrulandı, bkz. §14.2).
- Aralığın tamamı token'a dönünce (out of range below) hepsi çekilir ve 0 spread ile fiyatın üstüne bid-ask olarak konur.
- HawkFi varsayılanları: TP (SOL) %7; SL (SOL) havuz fiyatı düşüşünde, eşik belirtilmemiş.

### 3.3 Precision Hybrid (HawkFi modeli, ikinci aşama)
- Şekil: aktif bin etrafında **%50 Spot + %50 Bid-Ask**.
- İdeal giriş: düzeltmede, geniş aralık, sadece SOL.
- **Reshape Liquidity (RL):** Aralık sabit kalır, sadece dağılım aktif bin etrafında yeniden kurulur. Tetik: aktif bin N bin kayınca (HawkFi aralığı 1–51 bin).
- "+ Rebalance" varyantı: RL 34 bin, AR yukarı ve aşağı, cooldown 0, Ping Pong 68-0-68, auto-compound açık.
- Precision Flip: Curve (RL 5 bin) ile Hybrid (RL 12 bin) arasında kenarda geçiş, flip buffer 2 bin.

### 3.4 Ortak kurallar
- **Auto-compound:** Fee'leri belirli aralıklarla claim edip pozisyona ekle (ya da SOL'e çevir, ayarlanabilir).
- **TP/SL:** SOL ya da USD bazında. yunus: TP en az %10, SL %10 ama önce tepki beklenir (**trailing stop**).
- **Çıkış:** Lider kapattı **VEYA** bizim TP/SL tetiklendi; hangisi önce gelirse.
- **Token filtresi (opsiyonel):** Yaş ≥ 2–3 gün, piyasa değeri ≥ 300k, meme guard.
- **Maliyet farkındalığı:** HawkFi bin başlatma ücretlerini karşılıyordu, artık **bin array rent'ini biz ödüyoruz.** Sık reshape/flip = işlem ücreti. Eşikleri çok küçük tutma, maliyeti logla.

---

## 4. Ürün spesifikasyonu — Copy LP sayfası

Model: LP Agent'ın Copy LP sayfası (app.lpagent.io/copying) + HawkFi'nin pozisyon yönetimi.

### Cüzdan başına ayarlar (6 adım)
1. **Boyut:** % of leader | sabit SOL | pozisyon başına üst sınır | tek işlemde en fazla ekleme (SOL). Önerilen % = bizim net varlık / liderin net varlığı (LP Agent örneği: 16.48 / 134.62 → %12). Lider aynı pozisyona sonradan ekleme yaparsa ilk oran korunur, üst sınır aşılmaz.
2. **Çıkış kuralları:** Liderle çık + TP % + SL % + trailing SL, para birimi SOL/USD.
3. **Ne kopyalanacak:** DLMM stratejileri (Spot / Curve / BidAsk / Custom) seçilebilir | DAMM V2 | DLMM Pro (beta).
4. **Koruma:** Meme Protection (güvenilir taraf (SOL/USDC/USDT) neredeyse boşsa atla) | Smart Token Retention (lider çıkınca token'ı bir süre tut, geri eklerse sat-al yapmadan yeniden kullan) | yaş ve piyasa değeri filtresi.
5. **Etiket + agent cüzdanı.**
6. **Pozisyon yönetimi (bizim farkımız):** Sadece aynala | Kademeli flip (eşik %) | Dipte flip | Precision Hybrid (RL bin) + compound aralığı + fee'leri SOL'e çevir.

### Genel
- **Fon koruması:** Kapanan pozisyonlardaki toplam zarar X SOL'e ya da net varlığın %Y'sine ulaşırsa bütün kopyalar durur (LP Agent örneği: 1.57 SOL = %6).
- **Kopya kayıtları** (her olay ve işlem), **Analiz** (cüzdan bazında PnL, fee, açılan pozisyon; 7G/1A/3A/Tümü).
- **Telegram bildirimleri** ve **/stop acil durdurma komutu.**
- Durum rozetleri: Aktif / Duraklatıldı.

### Referans: kullanıcının mevcut LP Agent ayarları
| Cüzdan | Adres | Boyut | Çıkış | Kapsam | Sonuç |
|---|---|---|---|---|---|
| kelebek (tek aktif) | 9c8JPG...1uTM (tam adres LP Agent'tan alınacak) | %28, üst sınır yok | Kapalı | DLMM (hepsi) + DAMM V2 | 629 pozisyon, +42.36 SOL |
| Disiplinli Karınca | `zbmg9d5xHtouvKtFGqASdKbHEQ4bQdJwqtQPkdvc3Ud` | %50 | TP5/SL5 | DLMM + DAMM V2, meme guard açık | Yeni |
| fenaolabilir | 4fj7Kv...y4r6 | %50 | Kapalı | Hepsi | +15.63 SOL |
| patates2 | 7z5pz9...8VB8 | %96 | Kapalı | Hepsi | +7.13 SOL |
| metatrader | 7MGuNv...XJ42 | %25 | Kapalı | Sadece DLMM | +0.86 SOL |

Not: Kâr eden cüzdanlarda otomatik çıkış kapalı (liderle çıkılıyor).

---

## 5. Mimari (öneri)

```
[Helius gRPC/WebSocket] → listener → events (Redis/BullMQ) → executor → Solana
                                             ↓
                                position-manager (flip / compound / TP-SL döngüleri)
                                             ↓
                            Postgres ←→ API ←→ Next.js panel (Copy LP sayfası)
                                             ↓
                                      Telegram bot
```

- **Dil:** TypeScript, Node 20+, monorepo (pnpm workspaces): `apps/listener`, `apps/executor`, `apps/manager`, `apps/api`, `apps/web`, `packages/core` (meteora, strategy, sizing), `packages/db`.
- **Zincir:** `@meteora-ag/dlmm` (resmi DLMM SDK), DAMM V2 için resmi Meteora SDK, `@solana/web3.js`, gerekirse Jupiter (sadece çıkışta token→SOL).
- **Algılama:** Lider cüzdanlarda Meteora program çağrıları.
  - DLMM program ID: `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo` (**SDK/IDL'den doğrula**)
  - DAMM V2 program ID: `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG` (**doğrula**)
  - İlgili instruction'lar (IDL'den doğrula): initializePosition, addLiquidityByStrategy(OneSide), addLiquidityByWeight, removeLiquidity(ByRange), claimFee, closePosition.
  - Liderin pozisyonundan şunlar çıkarılır: havuz, lowerBinId/genişlik, strateji tipi, miktarlar. Bunlar bizim boyuta ölçeklenir.
- **Yürütme:** Öncelik ücreti, simülasyon, slippage limiti, tekrar deneme, **idempotency** (aynı lider olayına tek işlem). Pozisyon başına durum makinesi: OPENING → ACTIVE → FLIPPING → CLOSING → CLOSED.
- **Veri:** Postgres (Prisma ya da Drizzle): leaders, copy_settings, positions, events, txs, pnl_snapshots.
- **Panel:** Next.js. Giriş, cüzdanla mesaj imzalayarak.
- **Telegram:** grammy. Bildirimler + /status /pause /stop.
- **Dağıtım:** Docker Compose (VPS), healthcheck, yapılandırılmış loglar, Sentry ya da benzeri.

---

## 6. Güvenlik kuralları (zorunlu)

- **Ayrı agent cüzdanı.** Ana cüzdanın anahtarı asla kullanılmaz.
- Anahtar repoya, `.env`'e ya da loglara **yazılmaz**. Sunucuda şifreli saklanır, panele hiç gelmez.
- **DRY_RUN=1 varsayılan.** Canlıya geçmek için açık `LIVE_CONFIRMED=1` + kullanıcının kendi eylemi gerekir.
- İşlem başına ve gün başına SOL limitleri, fon koruması, acil durdurma.
- Anahtarı girmek ve canlıya almak **kullanıcının adımıdır.**

---

## 7. Aşamalar ve kabul kriterleri

1. **İskelet:** Monorepo, DB şeması, config, Docker. → `docker compose up` çalışıyor.
2. **Dinleyici + deneme modu:** Kayıtlı cüzdanların DLMM olaylarını gerçek zamanlı yakalar, "şunu yapardım" kaydı ve Telegram mesajı üretir. → Karınca ve kelebek'in açma/kapamaları birkaç saniye içinde doğru boyutla loglanıyor.
3. **Canlı kopya (tek cüzdan, küçük boyut):** Açma/kapama aynalama. → Devnet ya da çok küçük mainnet testi.
4. **Pozisyon yöneticisi:** Kademeli flip + compound + TP/SL/trailing. → Fiyat simülasyonuyla birim testleri; dlmmsim.xyz ile mantık karşılaştırması.
5. **Panel:** Copy LP sayfası (6 adım), kayıtlar, analiz.
6. **Ek modlar:** Dipte flip, Precision Hybrid (RL), DAMM V2 kopya, Smart Token Retention.

---

## 8. Açık sorular (kullanıcıya sor)

1. **Uygulamayı kim kullanacak?** Sadece biz mi, yoksa başka kullanıcılar da mı? Çok kullanıcılıysa anahtar saklama, güvenlik ve hukuki sorumluluk bambaşka bir mimari gerektirir. **Bu, en kritik karar.**
2. Kademeli flip varsayılan eşiği %14 mü, %10 mu?
3. TP/SL varsayılanları (yunus: %10/%10 trailing; HawkFi: TP %7).
4. Helius plan ve RPC bütçesi; VPS sağlayıcısı ve bölgesi.
5. kelebek ve diğer cüzdanların tam adresleri (LP Agent'tan).

---

## 9. Kaynaklar

- HawkFi dokümanları: https://hawkfi.gitbook.io/whitepaper (index: /llms.txt)
  - Ücretler: /faqs · Precision Hybrid: /hawkfi-solana/hawkfi-models/precision-hybrid
  - Heart Attack Ping Pong: /hawkfi-solana/hawkfi-models/heart-attack/heart-attack-ping-pong-bid-ask-flip
  - Reshape Liquidity: /hawkfi-solana/hawkfi-models/build-your-own-models/reshape-liquidity-rl
  - Ping Pong AR: /hawkfi-solana/hawkfi-models/build-your-own-models/auto-rebalance-ar/ping-pong-auto-rebalance
- yunus makalesi: https://x.com/0xyunss/status/2123387410725953788
- Simülasyon: https://dlmmsim.xyz · PnL kontrolü: https://metlex.io
- LP Agent Copy LP: https://app.lpagent.io/copying · İyi uygulamalar: https://docs.lpagent.io/tutorials/copy-lp-best-practices
- Referans repo (sadece fikir): https://github.com/sicknature-x/warlock-v2

---

## 10. Yan not

Telegram "Solana Ray | Wallet Tracker" botunda Karınca cüzdanı "Disiplinli Karınca" adıyla eklendi. Sadece Add Liquidity / Remove Liquidity bildirimleri açık. Bot hazır olana kadar yedek sinyal kaynağı olarak kullanılabilir.

---

## 11. Doğrulama sonuçları (22 Kasım 2026, npm paketlerinden)

Kaynak: `@meteora-ag/dlmm@1.9.14` ve `@meteora-ag/cp-amm-sdk@1.5.1` içindeki IDL'ler.

**Program ID'leri: ikisi de DOĞRU.**
- DLMM: `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo`
- DAMM V2 (cp-amm): `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG`

**DLMM instruction'ları (IDL'de snake_case).** Dinleyici hem v1 hem "2" varyantlarını yakalamalı, çünkü yeni SDK'lar genelde `...2` olanları kullanıyor:
- Açma: `initialize_position`, `initialize_position2`, `initialize_position_pda`, `initialize_position_by_operator`
- Ekleme: `add_liquidity`, `add_liquidity2`, `add_liquidity_by_strategy`, `add_liquidity_by_strategy2`, `add_liquidity_by_strategy_one_side`, `add_liquidity_by_weight`, `add_liquidity_by_weight2`, `add_liquidity_one_side`, `add_liquidity_one_side_precise`, `add_liquidity_one_side_precise2`
- Çekme: `remove_liquidity`, `remove_liquidity2`, `remove_liquidity_by_range`, `remove_liquidity_by_range2`, `remove_all_liquidity`
- Yeniden dağıtma: `rebalance_liquidity` (tek işlemde çek + ekle; flip/reshape için de kullanılabilir, incelenmeli)
- Fee: `claim_fee`, `claim_fee2`, `claim_reward`, `claim_reward2`
- Kapama: `close_position`, `close_position2`, `close_position_if_empty`
- Boyut: `increase_position_length(2)`, `decrease_position_length`
- Not: `place_limit_order` / `cancel_limit_order` da var (DLMM Pro olabilir).

**DAMM V2 instruction'ları:**
`create_position`, `add_liquidity`, `remove_liquidity`, `remove_all_liquidity`, `claim_position_fee`, `claim_reward`, `close_position`, `split_position`, `split_position2`, `lock_position`, `permanent_lock_position`.

Orijinal metindeki `initializePosition / addLiquidityByStrategy(OneSide) / addLiquidityByWeight / removeLiquidity(ByRange) / claimFee / closePosition` isimleri v1 için doğru ama eksik.

---

## 12. Karar: kullanıcı modeli (8.1'in cevabı)

**Yol:** önce sadece biz → sonra birkaç güvenilir kişi → belki herkese açık.
**İlke:** Bugün tek kullanıcı için çalışır, ama ileride yeniden yazmayı gerektirecek üç yeri baştan doğru kur. Gerisini ihtiyaç çıkınca ekle.

**Baştan kurulacaklar (ucuz, sonradan değiştirmesi pahalı):**
1. **Çok kiracılı veri modeli:** Her tabloda `user_id` olsun (leaders, copy_settings, positions, events, txs, pnl_snapshots). Başta tek bir kullanıcı satırı olur. Limitler, fon koruması ve /stop kullanıcı bazında çalışsın.
2. **İmza soyutlaması:** Kod `Signer` arayüzü üzerinden imzalasın, anahtara doğrudan dokunmasın. Aşama 1–2: `DryRunSigner` (hiç imzalamaz). Aşama 3: sunucuda şifreli yerel keystore. Güvenilir kişiler gelince: kullanıcı başına ayrı agent cüzdanı. Herkese açık aşamada: KMS/MPC ya da non-custodial operatör modeli.
3. **Cüzdanla giriş (Sign-In With Solana):** Tek kullanıcıda da aynı akış. Panelde rol alanı (`owner` / `member`) olsun.

**Non-custodial seçeneği (araştırılacak):** DLMM IDL'de `update_position_operator` ve `initialize_position_by_operator` var. Kullanıcı pozisyonun sahibi kalıp botu operatör yapabilirse, herkese açık aşamada kullanıcının anahtarını tutmamız gerekmeyebilir. Operatörün neleri yapabildiği ve fonların kime gittiği program kaynağından doğrulanmalı. DAMM V2 için `update_delegate_permission` incelenecek.

**Şimdilik YAPILMAYACAKLAR:** açık kayıt, ödeme/abonelik, kullanıcı başına izole worker, KYC ve hukuki çerçeve. Bunlar herkese açık aşamanın işi.

---

## 13. Durum

**Proje adı:** Binflip (paket kapsamı `@binflip/*`).

**Aşama 1 (iskelet): TAMAM (22 Kasım 2026).** `docker compose up` ile 8 servis ayağa kalkıyor, hepsi healthy.
- `packages/core`: config (zod; DRY_RUN varsayılan, `DRY_RUN=0` + `LIVE_CONFIRMED=1` olmadan çalışmayı reddeder, çıkış kodu 78), pino logger (anahtar/token redaction), program ID'leri, `Signer` arayüzü + `DryRunSigner`, health sunucusu, graceful shutdown, `runService` bootstrap.
- `packages/db`: Drizzle şeması (9 tablo, hepsinde `user_id`), ilk migration `drizzle/0000_*.sql`, `migrate` betiği.
- `apps/{listener,executor,manager,telegram}`: Postgres + Redis'e bağlanan, `/health` sunan iskeletler. `apps/api`: Fastify, `/health` ve `/v1/status`.
- `apps/web` (Next.js) bilerek ertelendi, Aşama 5'te eklenecek.
- Testler: `pnpm test` (config güvenlik kapıları, DryRunSigner).

**Konvansiyonlar:** SOL = lamports (bigint), token = ham birim `numeric(40,0)`, yüzdeler = baz puan (1400 = %14). Drizzle'da bigint default'ları `sql\`...\`` ile yazılır (drizzle-kit BigInt serileştiremiyor).

**Sırada: Aşama 2** (dinleyici + deneme modu). Başlamadan önce gerekenler: lider cüzdanların tam adresleri (§8.5) ve Helius planı/API anahtarı (§8.4).

---

## 14. Referans ürün incelemesi (22 Kasım 2026, resmi dokümanlardan)

Kaynaklar: docs.lpagent.io (copy-lp, copy-settings, copy-management, settings, fee, best practices) ve hawkfi.gitbook.io (AR, swapless AR, Ping Pong, RL, AC, TP, SL, Heart Attack Ping Pong, Precision Hybrid). **Binflip = LP Agent'ın kopyalama motoru + HawkFi'nin otomasyon blokları + yunus'un kademeli flip'i.**

### 14.1 LP Agent Copy LP: aynen alınacaklar
**Diyalog 5 adım** (bizim 6. adımımız, yani pozisyon yönetimi, LP Agent'ta yok):
1. **Sizing:** Copy % (1–10000), "Suggested" = bizim net varlık / liderin net varlığı, **Max Increase Amount per Tx** (her açma ve her eklemede üst sınır, boş = sınırsız, 0 kaydedilemez). Sadece Max verilirse liderin miktarı Max'e kadar kopyalanır. **Max açılışı kısarsa** sonraki eklemeler o küçük oranla yapılır (30 gün boyunca, ardından tekrar Copy %). Çekme/kapama her zaman yüzdeyle yapılır, sınır uygulanmaz.
2. **Exit rules:** TP/SL para birimi SOL/USD (Max'in birimini de belirler), TP %, SL %. Yeni hesapta varsayılan 10/10. TP/SL açılışta pozisyona **kopyalanır**, sonradan ayar değişse de açık pozisyonu etkilemez. Trailing yok (bizde olacak).
3. **What to copy:** DLMM stratejileri (Spot/Curve/BidAsk/Custom) ve DAMM V2. Hepsi varsayılan açık.
4. **Protection:**
   - **Meme Protection** (varsayılan açık): yatırılan miktarın **%95'inden fazlası** güvenilmeyen token'daysa (SOL/USDC/USDT dışı) atla. İki taraf da güvenilirse ya da hiçbiri değilse kontrol yapılmaz. Bu bir "skip"tir, tekrar denenmez.
   - **Smart Token Retention** (sadece DLMM, varsayılan kapalı): Hold for 30s / **1dk** / 2dk / 5dk. Hemen satma koşulları: fiyat **%5**'ten fazla düşerse (0,5–50), lider token'ı satarsa ya da süre dolarsa. Kapatılınca, duraklatılınca ya da durdurulunca tutulan token satılır. Logda "Holding" + geri sayım + "Sell now" gösterilir.
5. **Label.**

**Hesap geneli ayarlar:** token filtreleri (Jupiter Organic Score ≥50, Market Cap ≥$500k, 24s hacim ≥$100k, holder ≥100, blacklist), slippage (tüm swap'lar için; %7 üstünde uyarı).

**Davranışlar:**
- Sadece kopyalama başladıktan **sonra** açılan pozisyonlar kopyalanır.
- Lider kısmi çekerse aynı oranda çekilir. Claim, compound ve rebalance da aynalanır. Aynalanamayan rebalance atlanır ve nedeni loglanır.
- Lider boş pozisyon açıp birkaç saniye sonra fonlarsa: biz de boş açarız. Fonlayamazsak ~1 dk sonra kapatıp rent'i geri alırız.
- Ortalama tutma süresi **18 dk**'nın altındaki lider için "High-frequency" uyarısı gösterilir.
- **Duraklatma = kapamalar da kopyalanmaz** (açık kopyalar kendi TP/SL'leriyle kalır). **Bizde farklı olacak:** `follow_exits_while_paused` varsayılan açık.
- Cüzdan sürekli fonsuz kalırsa kopyalar otomatik duraklatılır ve bildirim gider.

**Fund protection:** varsayılan **net varlığın %20'si**, "max loss from peak". Sadece kapanmış kopyalar sayılır. % değeri kayıt anında sabit SOL'e çevrilir ve sayaç sıfırlanır. Tetiklenince açma/ekleme/compound/rebalance durur, **çıkışlar liderle devam eder**. Resume ve Turn off seçenekleri var.

**Copy Logs:** 7 gün. Sonuç durumları: Open / Closed / Holding / Not opened / Skipped / Failed / Pending. Her nedenin yanında "tek tıkla düzelt" butonu var (Raise slippage, Top up, Edit copy size, Edit filters…). Analiz aralıkları: 7D / 1M / 3M / 1Y / YTD / ALL.

**Ücret (önemli):** LP Agent kopyalama kapanışlarında ve claim'lerde **LP fee'lerinin %8'ini** alıyor (TP/SL dahil). Elle işlem %0,1, açma ücretsiz. Yani şu anki akışta hem LP Agent'a hem HawkFi'ye %8 ödeniyor. Binflip ikisinin de yerine geçiyor.

**Güvenlik modeli (herkese açık aşama için referans):** anahtarlar Turnkey'de (donanım). Otomasyonun imzaladığı anahtar fonları sadece kullanıcının kendi hesaplarına gönderebiliyor (politika tabanlı imza). Bkz. §12.

### 14.2 HawkFi otomasyon blokları: bizim modlarımızın parametreleri
- **Auto-rebalance (AR):** aralığın tamamını taşır. Swapped ya da swapless. Modlar: Fixed Schedule / Up or Down / Up only / Down only. Cooldown 0 dk–24 s. Deposit slippage %3, swap slippage dinamik (en fazla %5). Rebalance Buffer: None / Price / Time.
- **Ping Pong AR (swapless):** "AR aşağıda toplam bin – spread – AR yukarıda toplam bin" (ör. 69-0-69, 68-0-68).
- **Reshape Liquidity (RL):** aralık sabit kalır, dağılım aktif bin etrafında yeniden kurulur. Allowed Bin Movement 1–51. **Advanced RL (Precision Flip):** Starting Shape + Allowed Bin Movement + Flip Buffer ↔ Alternate Shape + Alternate Allowed Bin Movement + Alternate Flip Buffer (ör. Curve 5 bin, buffer 5 ↔ Hybrid 12 bin, buffer 2). Her iki token'da da transfer vergisi varsa kullanılamaz.
- **Auto-compound (AC):** compound şekli Spot / Curve / Bid-Ask. **Auto-accumulate (AA)** alternatifi: fee'leri SOL/USDC olarak cüzdana çeker.
- **TP/SL tetikleri:** pool price, position balance, unclaimed fees, balance+fees, market cap, position age, PnL (USD), PnL (SOL). Çıkış: No swap / Swap to SOL / Swap to USDC. SL slippage %3 sabit. Kademeli TP (birden çok seviye) destekleniyor.
- **Heart Attack Ping Pong varsayılanları:** Bid-Ask, AR Down only, cooldown 0, Ping Pong 69-0-69, TP:SOL **%7**, SL:SOL **−%20** PnL.

### 14.3 Şemaya yansıyanlar (migration 0001)
`user_risk_settings`: fund protection (%20 varsayılan, peak'ten, tetiklenme zamanı), token filtreleri, slippage. `copy_settings`: `follow_exits_while_paused`, meme eşiği (9500 bps), STR parametreleri, DAMM V2 varsayılan açık. Pozisyon durumu `HOLDING` eklendi. `txs.reason` eklendi (skip/fail nedeni). AR/RL/AC/TP-SL tetik detayları mod bazında `management_params` (jsonb) içinde tutulacak; şekli 4. aşamada zod ile sabitlenecek.

---

## 15. Aşama 2: dinleyici + deneme modu (devam ediyor)

**Akış:** `listener` (WS `logsSubscribe` mentions=lider + `LISTENER_POLL_MS` (varsayılan 5 sn) aralıkla `getSignaturesForAddress` ile kaçanları yakalama) → `leader-events` kuyruğu → `getTransaction` → decode → `leader_events` (kullanıcı başına, `(user, signature, ix_index)` idempotent) → `execution` kuyruğu → `executor` planlar → `txs` (`planned` / `skipped` + `reason`) ve `positions` (dry-run aynası) → `notifications` → `telegram` (token yoksa sadece loglar).

**Decoder (`packages/core/src/meteora`):** Anchor `BorshCoder` + SDK IDL'leri. Instruction'lardan isim, hesap ve argümanlar alınır, **miktarlar programın emit ettiği event'lerden** okunur (`AddLiquidity`, `RemoveLiquidity`, `Rebalancing`, `ClaimFee2`, `PositionCreate`, `PositionClose`, DAMM V2'de `Evt*`). CPI (router/bot üzerinden) çağrılar da yakalanır. Testler Karınca'nın gerçek mainnet işlemleriyle yapılıyor (`packages/core/test/fixtures/tx`).

**Karınca'nın gerçek davranışı (fixture'lardan):**
- Açma iki ayrı işlemde: `initialize_position2 + increase_position_length2` (boş pozisyon), birkaç saniye sonra `rebalance_liquidity` ile fonlama. Yani `add_liquidity_by_strategy` değil **`rebalance_liquidity`** kullanıyor. Biz de boş açıp ilk fonlamayı "ilk boyutlandırma" sayıyoruz (LP Agent da böyle yapıyor).
- Şekil: `rebalance_liquidity.adds` içindeki delta'dan çıkarılıyor (SDK builder'larıyla doğrulandı): delta 0 = Spot, negatif (bit_flag 4/8) = Curve, pozitif = Bid-Ask. Karınca tek taraflı SOL ile **bid-ask** açıyor.
- Kapama: `remove_liquidity_by_range2 (bps 10000) + claim_fee2 + close_position_if_empty`. `PositionClose` event'i yoksa pozisyon kapanmamıştır, "remove" sayılır.
- Sık `claim_fee2` yapıyor. Swap'larını DLMM üzerinden routelanmış Jupiter ile yapıyor; bunlar pozisyon olmadığı için yok sayılıyor.

**Boyutlandırma (`sizing.ts`) ve planlama (`planner.ts`):** LP Agent kuralları birebir uygulanıyor, dokümandaki örnekler test olarak yazıldı. Oran ppm cinsinden tutuluyor. Duraklatma, kill switch ve fon koruması girişleri engeller ama çıkışları engellemez.

**Teknik notlar:**
- Helius API anahtarını **sadece URL parametresi** olarak kabul ediyor (`?api-key=`), header ile çalışmıyor. VPS'te `SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=...` olarak `.env`'e yazılacak (bu bir RPC anahtarı, cüzdan anahtarı değil). Geliştirmede public RPC kullanılıyor.
- Helius **Parsed Streams** (program + instruction filtreli, decode edilmiş WS akışı, ücretsiz planda da var) ikinci kaynak olarak eklenecek.
- `@meteora-ag/dlmm` ESM build'i Node'da kırık (dizin importu). SDK'lar `createRequire` ile CJS üzerinden yükleniyor.
- Sandbox'ta Node `fetch`'inin proxy'yi kullanması için `NODE_USE_ENV_PROXY=1` gerekiyor; WS için `HTTPS_PROXY` varsa `https-proxy-agent` kullanılıyor. VPS'te ikisi de gerekmez.
- Lider yönetimi panel gelene kadar CLI ile: `node packages/db/dist/cli.js leader:add --address … --label … --pct 50 --tp 5 --sl 5` (ayrıca `user:init`, `leader:list`, `leader:pause`, `leader:resume`, `leader:remove`).
- Geliştirme: `docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres redis` → servisler host'ta çalışır.

**Açık konu: gecikme.** İlk canlı testte (public RPC) WS bildirimleri Karınca için gelmedi, olaylar 13–18 sn'de poll'dan yakalandı. Public RPC'de mention aboneliği genel olarak çalışıyor (test edildi). Geçici çözüm olarak poll 5 sn'ye indirildi. VPS'te Helius ile ölçülecek; gerekirse Parsed Streams'e geçilecek.

**Henüz yok:** meme koruması için iki taraflı eklemelerde fiyat bazlı oran, token filtreleri (market cap/hacim/holder fiyat verisi ister), Telegram komutları, Parsed Streams kaynağı.

---

## 16. Aşama 3: canlı kopya (kod hazır, gerçek parayla test edilmedi)

**Parçalar:**
- `packages/core/src/keystore.ts`: agent cüzdanı **scrypt (N=2^17) + AES-256-GCM** ile şifreli. Public key AAD olarak doğrulanıyor. Parola dosyadan (Docker secret) okunuyor. `KeystoreSigner` anahtarı dışarı vermiyor (`toJSON`/`inspect` sadece public key döndürüyor).
- `packages/core/src/meteora/dlmmTx.ts`: resmi SDK ile open / add / remove / close / claim. **70 binden genişse** extended empty position + `addLiquidityByStrategyChunkable` kullanılıyor. Sadece tek taraflı SOL; aralık aktif binin SOL tarafına kırpılıyor.
- `packages/core/src/solana/sender.ts`: priority fee, simülasyon (sigVerify kapalı), imza, **imza yayından ÖNCE DB'ye yazılıyor**, onaylanana kadar 2 sn'de bir yeniden yayın, blockhash süresi dolunca hata.
- `apps/executor`: canlı modda keystore + kayıtlı agent wallet zorunlu. Açılışlardan (boş açılış dahil) ve eklemelerden önce bakiye kontrolü yapılıyor (tutar + `SOL_RESERVE_LAMPORTS`, varsayılan 0,1 SOL). Status akışı: planned → submitted → confirmed / failed. Yarıda kalan bir iş **asla yeniden gönderilmiyor**, `interrupted_needs_review` olarak işaretleniyor ve bildirim gidiyor.
- CLI: `wallet:create` (yeni cüzdan üretir, ana cüzdan import edilemez; üzerine yazmayı reddeder; dosya izni 0600), `risk:show`, `risk:set --max-per-tx --max-per-day`, `kill` / `unkill`.
- `docker-compose.live.yml`: canlı mod sadece bu override ile açılır.

**Doğrulama (gerçek para olmadan):**
- Mainnet simülasyonu (Karınca'nın `CcG3fy…` havuzu ve pozisyonu, sigVerify kapalı): dar bid-ask açılış (61 bin, ~243k CU), 348 binlik boş extended açılış (~48k CU), chunked ekleme, %50 çekme, %100 çekme + kapama ve claim. **Hepsi geçti.**
- Canlı mod kapıları: keystore yoksa başlamıyor, parola yanlışsa başlamıyor, bakiyesiz cüzdanla açılış/ekleme `low_balance` ile atlanıyor.

**Maliyet notu:** Karınca'nın 348 binlik pozisyonları SDK'da **5 işleme** bölünüyor (ekleme, çekme, claim), yani her hareket ~5 işlem ücreti ve ~5 × 300-700k CU demek. Bin array rent'i de ilk kez dokunulan bin'lerde bizden çıkar. Küçük boyutlarda bu maliyet fee gelirini geçebilir (LP Agent de en az 5 SOL net varlık öneriyor).

**Henüz yok / bilinen sınırlar:**
- Kapanışta kalan token → SOL swap'ı (Jupiter) yok. Token cüzdanda kalır (LP Agent'taki "Tokens left in wallet" durumu).
- Rebalance aynalama ve DAMM V2 canlı kopya yok (`damm_live_not_supported` ile atlanıyor).
- Gerçek mainnet testi kullanıcının adımı: `wallet:create` → küçük SOL gönder → `docker-compose.live.yml`. VPS'te `./keystore` klasörü container kullanıcısına (uid 1000) okunabilir olmalı.

---

## 17. Operatör modeli araştırması (22 Kasım 2026, mainnet simülasyonu)

**Yöntem:** Karınca'nın gerçek pozisyonu (`8SQhSEg6…`, havuz `CcG3fy…`) üzerinde, tek bir simüle işlem içinde (sigVerify kapalı, zincire hiçbir şey gönderilmedi) sahip `update_position_operator` ile rastgele bir test operatörü atadı, ardından operatör ve karşılaştırma için bir yabancı adres işlemleri denedi. Betik: geliştirme sırasında scratchpad'de `opertest.cjs`.

| Deneme | Sonuç |
|---|---|
| Operatör %50 çeker → **sahibin** token hesaplarına | ✅ |
| Operatör %50 çeker → **kendi** token hesaplarına | ❌ `WithdrawToWrongTokenAccount` (remove_liquidity2.rs:91) |
| Operatör fee claim → sahibin hesaplarına | ✅ |
| Operatör fee claim → kendi hesaplarına | ❌ `WithdrawToWrongTokenAccount` (claim_fee2.rs:71) |
| Operatör sahibin parasıyla ekler, SPL delegate **yok** | ❌ token programı `OwnerMismatch` (0x4) |
| Operatör sahibin parasıyla ekler, sahip operatöre SPL **delegate** vermiş (SOL + token hesabı) | ✅ |
| Yabancı adres (operatör değil): çekme / claim / ekleme | ❌ `ConstraintRaw` (pozisyon yetki kontrolü) |

**Sonuç:**
- **Kendi pozisyonlarını bota devretmek (0xyunss tarzı yönetim) non-custodial olarak MÜMKÜN.** Kullanıcı pozisyonu ana cüzdanıyla açar ve bir kez imzalar: (1) `update_position_operator(bot)`, (2) SOL ve token hesapları için bota SPL delegate izni. Bundan sonra bot çekme, claim ve ekleme yapabilir (yani flip ve compound). **Çekilen her şey programın kuralı gereği sahibin cüzdanına döner.** Ana cüzdanın anahtarı sunucuya hiç gelmez.
- **Risk sınırı:** SPL delegate, izin verilen miktar kadar token'ı herhangi bir yere transfer etme yetkisi de verir. Bot anahtarı ele geçirilirse risk delegate edilen miktarla sınırlıdır (native SOL, diğer token'lar ve NFT'ler güvende). Bu yüzden izin miktarı sınırlı tutulmalı ve panelde "izni geri al" (revoke) olmalı.
- **Kopya trading için operatör modeli yetmez:** Her yeni pozisyon için sahibin operatör ataması (imza) gerekir, bu da otomatik kopyayla uyuşmaz. `initialize_position_by_operator` ise launch pool'lar için ve token launch kanıtı istiyor (`MissingTokenAmountAsTokenLaunchProof`). **Kopyalar ayrı agent cüzdanında kalmalı.**

**Karar önerisi (hibrit):**
1. Kopyalar → ayrı agent cüzdanı (bot pozisyonların sahibi). Sadece bu cüzdandaki para risktedir.
2. Kullanıcının kendi açtığı pozisyonlar → ana cüzdanda kalır, operatör + sınırlı delegate ile bota devredilir. Panelde tek tıkla "bota devret" işlemi hazırlanır, kullanıcı Phantom'da imzalar.

**Henüz test edilmedi:** operatörün pozisyonu kapatması (rent nereye gider), operatörün `rebalance_liquidity` çağırması (flip'i tek işlemde ve token transferi olmadan yapabilir), Token-2022 transfer-fee'li token'lar.

**KARAR (kullanıcı, 22 Kasım 2026): Ayrı bot cüzdanı.** Ana cüzdan anahtarı sunucuya hiç gelmez. Kopyalar ve kullanıcının kendi pozisyonları aynı bot (agent) cüzdanında olur; kullanıcı kendi pozisyonlarını bu cüzdanı Phantom'a ekleyip açar, bot cüzdandaki her pozisyonu bulup yönetir (LP Agent "Manage Manual Position" eşdeğeri, 4. aşamada). Operatör modeli ileride isteğe bağlı seçenek. Risk azaltma: bot cüzdanında sadece çalışan sermaye tutulur, kâr eşiği aşınca **ana cüzdana otomatik süpürülür**, sunucu sağlamlaştırılır.

**Sıra (kullanıcı):** 1) kapanışta token → SOL, 2) 4. aşama (kademeli flip, compound, TP/SL, trailing), 3) rebalance aynalama. Panel planlandığı gibi 5. aşamada.

---

## 18. Çıkışta token → SOL ve kâr süpürme (madde 1, tamam)

**LP Agent davranışı (kullanıcı kararı: "lpagent nasıl yapıyorsa"):**
- Lider **çektiğinde ya da kapattığında**, o işlemden çıkan token SOL'e satılır. Miktar, işlemden önceki ve sonraki bakiye farkıyla ölçülür; cüzdandaki başka token'lara dokunulmaz.
- **Rota:** önce Jupiter (`lite-api.jup.ag/swap/v1`, platform ücreti istenmiyor), rota yoksa ya da Jupiter hata verirse aynı DLMM havuzu. Slippage `user_risk_settings.slippage_bps`'ten alınır.
- **Satılana kadar tekrar:** `swapback` kuyruğu, 30 sn → 1 → 2 → 4 → 8 dk → en fazla 15 dk aralıkla, toplam 1000 deneme (7 günden fazla). Fiyat etkisi yüzünden token bırakılmaz. İlk başarısızlıkta ve satışta bildirim gider.
- **Çift satış koruması:** her denemeden önce kayıttaki son imzanın durumu ve güncel bakiye kontrol edilir. Satılacak miktar, olaydan çıkan miktar ile bakiyenin küçüğüdür.
- Swap işlemi `swap_<event>` satırıdır. Durumlar: planned → submitted → confirmed; tekrar beklerken `tokens_left_retrying`.
- **Smart Token Retention** (lider geri eklerse tut) henüz yok; eklendiğinde satış onun ayarlarına göre bekletilecek.

**Kâr süpürme:** satış (ya da token'sız kapanış) sonrası bakiye `SWEEP_KEEP_LAMPORTS + SWEEP_MIN_LAMPORTS`'u aşarsa fazlası `SWEEP_TO_ADDRESS`'e (ana cüzdanın public adresi) gönderilir. Adres sadece sunucu ayarından okunur. Kayıt `sweep_<event>` satırıdır.

**Doğrulama:** Jupiter ile, cüzdanda gerçekten bulunan bir token'ın satışı mainnet'te simüle edildi (~120k CU, OK). Rotası olmayan bir token için Jupiter hata verdi; bu durumda havuz yoluna düşülüyor. Havuz yolu: aynı işlem içinde alım + geri satış simülasyonu OK.

---

## 19. Aşama 4: pozisyon yöneticisi (devam ediyor)

**Karar (kullanıcı):** kademeli flip varsayılan eşiği **%10**. Lider bazında değiştirilebilir: `copy_settings.management_params.flipThresholdBps`, CLI'da `leader:add … --mode staged_flip --flip-threshold 12`. Panelde de ayarlanabilir olacak.

**Motor (`packages/core/src/strategy`), saf fonksiyonlar, fiyat simülasyonu testleriyle:**
- `bins.ts`: bin bazında model. `price(bin) = (1+binStep/1e4)^binId`. Fiyat düşerken geçtiği bin'lerdeki SOL token'a, yükselirken geçtiği bin'lerdeki token SOL'e dönüşür. Şekiller: spot (eşit), bid-ask (fiyattan uzaklaştıkça artar), curve (azalır). `binsForDrop(1000, 100) = 11` (1,01^-11 ≈ −%10,4).
- `manage.ts` `decide()`: önce çıkışlar (TP, SL, trailing), sonra flip.
  - **Trailing** sadece pozisyon bir kez kâra geçtikten sonra devreye girer (yunus: "önce tepki beklenir"). Kârda değilken düşüşü normal SL yönetir.
  - **Kademeli flip:** girişten ya da son flip'ten itibaren fiyat ≥ eşik kadar düşünce, sadece fiyatın içinden geçtiği **token bin'leri** (aktif binin üstü) çekilir ve 0 spread ile fiyatın hemen üstünden başlayan bid-ask ask tarafına konur. Aşağıdaki SOL bin'lerine dokunulmaz. Sonraki eşik son flip'ten ölçülür.
  - **Dipte flip:** aralığın altına çıkınca (hepsi token) tamamı fiyatın üstüne konur.
  - Claim edilmiş fee'ler PnL'e dahil.
- `applyFlip()` testleri: SOL bin'leri korunuyor, token miktarı ve pozisyon değeri flip anında korunuyor, sonrasında toparlanma token'ı fiyatın üstünde satıyor.

**Manager servisi (`apps/manager`):** her `MANAGER_TICK_MS`'de (varsayılan 30 sn) ACTIVE pozisyonları gerçek havuz fiyatıyla değerlendirir.
- Deneme modunda her pozisyon `positions.sim_state` içinde sanal bir modeldir. Executor'ın aynaladığı eklemeler modele eklenir. Flip ve kapanış kararları `txs`'e `planned` olarak yazılır ve bildirim gider.
- **Canlı mod:** manager pozisyonu zincirden okur (`readLivePosition`; claim edilmemiş fee'ler değere dahil), karar verir ve `management` kuyruğuna koyar. Job id'si `mgmt_<pozisyon>_<tür>_<aktifBin>`, yani aynı bin'de tek aksiyon. Executor işi **uygulamadan önce zincirde tekrar okuyup kararı yeniden doğrular**; eski kararlar düşürülür. Lider olayları ve yönetim kararları executor'da **tek kilitle sırayla** çalışır.
  - **Kapanış (TP/SL/trailing):** %100 çek + kapat, çıkan token swap-back kuyruğuna gider, pozisyon CLOSED olur.
  - **Flip:** token bin'leri çekilir, çıkan token miktarı ölçülür ve **sadece o miktar** güncel fiyatın hemen üstüne (0 spread) ask tarafına eklenir. İlerleme `txs.plan.stage` alanında tutulur (planned → removed → added); ekleme başarısız olursa yeniden denemede sadece ekleme yapılır, token satılmaz.
  - Doğrulama: Karınca'nın gerçek pozisyonunda flip (token bin'i çek + fiyatın üstüne 20 bine bid-ask ekle) tek işlemde mainnet simülasyonunu geçti (~395k CU). SDK pozisyon aralığını yukarı doğru kendisi genişletiyor. Zincirden okuma + karar akışı da gerçek pozisyonla test edildi.
- Not: bin step 20 havuzlarda %10 düşüş = **53 bin** (`binsForDrop`).

**Auto-compound (HawkFi AC modeli):** lider bazında `compound_interval_minutes` (CLI `--compound 60`). Süre dolunca, claim edilmemiş fee'lerin değeri `COMPOUND_MIN_LAMPORTS`'u (varsayılan 0,02 SOL) aşıyorsa compound yapılır. Eşiğin altındaki fee'ler beklemeye devam eder; her compound birkaç işlem ücreti tuttuğu için küçük miktarlar taşınmaz. İcra: claim, ardından SOL fee'leri pozisyon aralığında fiyatın altına/aktif bine, token fee'leri fiyatın üstüne **spot** olarak eklenir. Fiyatın üstünde bin yoksa (tek taraflı bid pozisyonu) token fee'leri swap-back ile SOL'e satılır. Exit ya da flip kararı varsa compound yapılmaz. Compound edilen fee yatırılan sermayeye eklenmez, PnL'de kâr olarak görünür. Deneme modunda fee modeli olmadığı için compound simüle edilmiyor.

**Kalanlar:** Precision Hybrid / reshape, SOL'ün X olduğu havuzlar, kullanıcının kendi açtığı pozisyonları bulup yönetme ("Manage Manual Position").

**Manuel pozisyonlar ("Manage Manual Position"):** kullanıcı bot cüzdanını Phantom'a ekleyip kendi pozisyonunu açar. Manager canlı modda ~5 dakikada bir `getAllLbPairPositionsByUser` ile cüzdanı tarar ve bilmediği pozisyonları `leader_id = null` ile yönetime alır (bildirim gider). Ayarlar kullanıcı başına `manual_settings` tablosunda: mod, flip eşiği, TP/SL/trailing, compound. CLI: `manual:set --mode staged_flip --flip-threshold 10 --tp 10 --sl 10 --compound 60`, `manual:set --off`, `manual:show`. Yatırılan miktar bilinmediği için **PnL, yönetime alındığı andaki değerden** ölçülür. Zincirde artık olmayan pozisyonlar (Phantom'dan kapatılanlar) `closed_externally` olarak kapatılır. Doğrulama: geçici bir test kullanıcısıyla Karınca'nın public adresi taratıldı, 8 pozisyonun hepsi değerleriyle bulundu; test verisi sonra silindi.

**Madde 2 (4. aşama) durumu:** kademeli flip, dipte flip, TP/SL/trailing, auto-compound ve manuel pozisyon yönetimi tamam (deneme + canlı icra). Kalanlar: Precision Hybrid / reshape (6. aşama), SOL'ün X olduğu havuzlar, deneme modunda fee simülasyonu.

---

## 20. Rebalance aynalama (madde 3, tamam)

**Kural (LP Agent):** "Rebalance: kopyayı aynı şekilde taşır. Lider pozisyonun sadece bir kısmını taşırsa, ya da aynı hamlede kâr alır veya para eklerse aynalanmaz, atlanır." `core/meteora/rebalance.ts` `classifyRebalance`:
- **Tam taşıma:** eski aralığın tamamı %100 çekilmiş ve her tarafta eklenen ≈ çekilen (±%3; rebalance swapless olduğu için taraflar ayrı karşılaştırılır) → aynalanır.
- Kısmi çekme → `rebalance_partial`. Eklenen > çekilen → `rebalance_topup`. Eklenen < çekilen → `rebalance_take_profit`.
- Decoder artık `rebalance` ayrıntısını taşıyor: eski/yeni aralık (`Rebalancing` event'i) ve liderin ekleme segmentleri (gerçek fixture ile test edildi).

**Uygulama yöntemi: kapat ve yeniden aç.** SDK'nın `RebalancePosition` yolu (tek `rebalance_liquidity`) 348 binlik pozisyonda mainnet simülasyonunda `ComputationalBudgetExceeded` verdi ve SDK bunu parçalara bölmüyor. Bu yüzden zaten simüle edilmiş parçalar kullanılıyor:
1. Pozisyondaki SOL ve token miktarını oku, %100 çek ve kapat (parçalı).
2. Liderin yeni aralığında yeni pozisyon aç, SOL'ü liderin şekliyle (spot/curve/bid-ask) fiyatın altına koy (geniş aralıkta boş açılış + parçalı ekleme).
3. Token'ı yeni aralıkta fiyatın üstüne koy. Yeni aralıkta fiyatın üstünde bin yoksa token swap-back ile SOL'e satılır.

`positions` kaydında yeni aralık, yeni pozisyon adresi ve giriş bini güncellenir; flip referansı sıfırlanır. Deneme modunda sanal model bir sonraki manager turunda yeni aralıkta yeniden kurulur (yaklaşık).

**Maliyet:** pozisyon rent'i eski pozisyondan iade edilir, yenisi için ödenir; ayrıca yeni aralıktaki bin array rent'i ve birkaç işlem ücreti. Sık rebalance yapan liderlerde bu maliyet loglanır (`txs.fee_lamports`).

**Doğrulanmadı:** yeni açılan pozisyona eklemenin uçtan uca simülasyonu (pozisyon zincirde var olmadan simüle edilemiyor). Parçaların her biri ayrı ayrı mainnet simülasyonunu geçti.

---

## 21. Aşama 5: panel (tamam, ilk sürüm)

**API (`apps/api`, Fastify):**
- **Cüzdanla giriş (SIWS):** `POST /v1/auth/nonce` → cüzdan mesajı imzalar → `POST /v1/auth/verify`. Nonce tek kullanımlık ve 5 dakika geçerli, ed25519 imza doğrulanıyor, sadece `users.login_wallet` olarak kayıtlı cüzdan girebiliyor. Oturum HMAC imzalı, httpOnly + SameSite=strict çerez (7 gün). `SESSION_SECRET` zorunlu (32+ karakter; cüzdan anahtarı değil).
- Uç noktalar: `/v1/me`, `/v1/leaders` (GET/POST/PATCH/DELETE + `/:id/pause|resume`), `/v1/logs?tab=all|not_opened|failed|open|closed&leaderId=` (7 gün), `/v1/analysis?range=7D|1M|3M|ALL`, `/v1/positions?state=`, `/v1/risk` (GET/PATCH), `/v1/kill`, `/v1/unkill`, `/v1/manual` (GET/PUT).
- Ayarlar arayüz birimleriyle (%, SOL) gidip gelir; dönüşüm tek bir yerde (`apps/api/src/settings.ts`, testli). LP Agent'ın %1 alt sınırı ve "Max 0 kaydedilemez" kuralı doğrulamada uygulanıyor.
- PnL: manager her turda `positions.current_value_sol`'ü yazar (claim edilmemiş fee'ler dahil) ve 5 dakikada bir `pnl_snapshots` kaydeder. Analiz grafiği, her pozisyonun günlük **son** ölçümünü cüzdan bazında toplar. "Tahmini" diye işaretli.

**Arayüz (`apps/web`, Next.js 16.4.5 + React 19.3.1, ek UI kütüphanesi yok):**
- `/login`: Phantom/Solflare ile mesaj imzalayarak giriş. Panel hiçbir zaman özel anahtar istemez.
- `/` **Copy LP**: Kopyalanan Cüzdanlar (Aktif/Duraklatıldı grupları, kopya anahtarı, "Bırak"), Analiz (7G/1A/3A/Tümü, KPI'lar, SVG grafik, cüzdan tablosu), Kopya Kayıtları (LP Agent sekmeleri, aynı nedenle atlanan ardışık satırlar katlanır, satıra tıklayınca lider ve bizim işlem linkleri, hata).
- **6 adımlı kopya diyaloğu:** Boyut, Çıkış kuralları, Ne kopyalanacak, Koruma, Etiket, **Pozisyon yönetimi** (bizim adımımız: mod + flip eşiği + compound).
- `/positions`: açık/kapalı pozisyonlar, aralık, yatırılan/güncel/PnL, flip sayısı (30 sn'de bir yenilenir).
- `/settings`: bot cüzdanı (sadece public adres), limitler, fon koruması, slippage, token filtreleri, kara liste, kendi açılan pozisyonların yönetimi.
- Üst menüde DENEME/CANLI rozeti ve **Acil durdur** butonu (yeni girişleri durdurur, çıkışlar devam eder). Canlıya geçiş panelden yapılamaz, sadece sunucuda.
- Açık/koyu tema, mobil uyumlu. `/api/*` Next üzerinden api servisine proxy'lenir (aynı origin, çerez httpOnly kalır).

**Docker:** `web` servisi (Next standalone, `127.0.0.1:3000`), `api` (`127.0.0.1:3001`). Dışarıya port açılmaz: panele SSH tüneliyle (`ssh -L 3000:127.0.0.1:3000 vps`) ya da TLS'li reverse proxy ile erişilir. Doğrulama: imaj derlendi, `api` ve `web` container'ları healthy, oturum açılıp tüm sayfaların ekran görüntüleri alındı (koyu, açık, mobil).

**İlk giriş için:** sunucuda `node packages/db/dist/cli.js user:init --wallet <PHANTOM_GIRIS_ADRESINIZ>`. Bu, sadece mesaj imzalayan giriş cüzdanıdır; bot cüzdanı değildir ve ana cüzdanınız olabilir (anahtarı sunucuya gelmez).

**Eksikler / sonraki:** "tek tıkla düzelt" butonları (LP Agent'taki Raise slippage, Top up gibi), lider portföy/net varlıktan önerilen %, yüksek frekans uyarısı (ortalama tutma < 18 dk), fon korumasının icrası (şu an sadece ayar), token filtrelerinin icrası (fiyat verisi gerekiyor), Telegram komutları.

---

## 22. KARAR: LP Agent'la ayrışma yok (kullanıcı, 23 Kasım 2026)

> "lpagent ile görüş ayrılığına düştüğümüz bir konu olmasın, onları taklit edelim."

Kural: Kopyalama davranışında LP Agent dokümanı (bkz. §14) referanstır. Bizim **eklentilerimiz** (flip modları, trailing stop, acil durdurma, kâr süpürme, manuel pozisyon kuralları) kalır, çünkü LP Agent davranışını değiştirmezler ya da varsayılan olarak kapalıdırlar.

**Tespit edilen farklar ve yapılacaklar:**

| # | Konu | LP Agent | Bizde (önce) | Yapılacak |
|---|---|---|---|---|
| A | Duraklatma | Duraklatılan cüzdandan **kapanışlar dahil** hiçbir şey kopyalanmaz | `follow_exits_while_paused` varsayılan açık | Varsayılan kapalı, mevcut kayıtlar da kapalıya çekilir |
| B | TP/SL | Açılışta pozisyona **kopyalanır**, sonraki ayar değişikliği açık pozisyonu etkilemez | Canlı olarak güncel ayardan okunuyordu | Pozisyon açılışında TP/SL/trailing pozisyona yazılır |
| C | Analiz aralıkları | 7D, 1M (varsayılan), 3M, 1Y, YTD, ALL | 7G, 1A, 3A, Tümü | 1Y ve YTD eklenir |
| D | Kayıt sonuçları | "Not opened" (ör. düşük bakiye) ile "Skipped" (ayarlar reddetti) ayrı; nedenlerin yanında tek tıkla düzelt butonu | Hepsi "Atlandı", buton yok | Ayrım + düzelt butonları |
| E | Fon koruması | Varsayılan açık, %20, zirveden kayıp, sadece kapanan kopyalar; tetiklenince girişler/compound/rebalance durur, çıkışlar devam eder; Resume / Turn off | Sadece ayar, icra yok | İcra + Resume / Kapat |
| F | Fonsuz cüzdan | Kopyalar sürekli fon yüzünden başarısız olursa cüzdanlar otomatik duraklatılır | Yok | Ardışık `low_balance` → otomatik duraklat + bildirim |
| G | Boş açılış | Fonlama gelmezse ~1 dk sonra kapatılır, rent geri alınır | Boş pozisyon açık kalıyordu | 60 sn sonra kontrol, boşsa kapat |
| H | Token filtreleri | Organic score, market cap, 24s hacim, holder, kara liste: açılmadan önce kontrol | Sadece ayar | Jupiter token verisiyle icra |
| I | Meme koruması | Kopyanın yatıracağı değerin **%95'inden fazlası** güvenilmeyen token'daysa atla | Sadece token-only eklemeler | Fiyatla değer oranı |
| J | İki taraflı ekleme | Aynı havuz ve aralık, kopya boyutunda (zap: SOL'ün bir kısmı token'a çevrilir) | Sadece SOL tarafı, tek taraflı | Zap-in: liderin oranına göre swap + iki taraflı ekleme |
| K | Önerilen % ve uyarı | Net varlık oranı ile öneri; ortalama tutma < 18 dk ise "High-frequency" uyarısı | Yok | Diyalogda öneri + uyarı |
| L | Smart Token Retention | Var (DLMM) | "Yakında" | Uygulanır |
| M | DAMM V2 | Canlı kopyalanır | Canlıda atlanıyor | cp-amm SDK ile canlı kopya |

LP Agent'ın %8 fee'si ve swap yönlendiricisi (OKX) taklit edilmez: fee'den kurtulmak projenin amacı; swap için Jupiter kullanılıyor.

**Durum (23 Kasım 2026):**
- **A–L tamam** (testli, push edildi). Doğrulamalar: zap (DLMM swap + iki taraflı ekleme) mainnet simülasyonu OK (~450k CU); Jupiter token API'si (organic score, mcap, holder, hacim, yaş) erişilebilir; `/v1/insights` Karınca için: net varlık 150 SOL, önerilen %4,54, çıkışlarının **%40'ında** 1 dk içinde aynı havuza geri dönüyor (STR'nin anlamlı olduğu lider tipi).
- **M (DAMM V2 canlı) kodlandı:** `core/meteora/dammTx.ts` (cp-amm SDK: açma = pozisyon NFT + iki taraflı likidite, ekleme, % çekme, çek + kapat, claim, değer). Her yatırma zap (DAMM V2 iki token ister). Liderin kısmi çekmesi `liquidity_delta / (kalan + delta)` oranıyla aynalanıyor. Boş açılış zincire dokunmuyor, ilk fonlamada pozisyon oluşuyor. DAMM V2 kopyalarında TP/SL/trailing (değer = SDK withdraw quote + bekleyen fee). Flip yok (DLMM bin stratejisi). **Açılış mainnet simülasyonu OK (~110k CU)**; ekleme/çekme/claim/kapama simülasyonu açık bir pozisyon bulunca yapılacak.
- **Ek bulgu: mainnet'te v1 işlemler var.** `getTransaction` artık `maxSupportedTransactionVersion: 1` ile çağrılıyor; aksi halde v1 kullanan liderlerin hareketleri okunamıyordu. Decoder v1 işlemleri sorunsuz çözüyor (gerçek işlemlerle kontrol edildi).
- **Açık iş (VPS'te, Helius ile):** DAMM V2 ekleme / % çekme / claim / çek + kapat simülasyonları. Sandbox'taki public RPC'de açık bir DAMM V2 SOL pozisyonu ve sahibi bulunamadı (`getAllPositionsByPool` boş döndü, `getTokenLargestAccounts` 429). Betik mantığı: son swap'lardan SOL havuzlarını topla → `getAllPositionsByPool` → likiditesi olan pozisyonun NFT sahibini bul → o sahibi "owner" kabul edip `DammTxBuilder` işlemlerini sigVerify kapalı simüle et.

---

## 23. VPS (23 Kasım 2026)

- Sunucu: Hetzner CPX22, Helsinki, Ubuntu 24.04, `5.222.2.209`. `deploy/bootstrap.sh` uygulandı (kullanıcı `binflip`, SSH sadece anahtar, ufw, fail2ban, Docker). Root kabuğu gerekirse: `docker run --rm -it --privileged --pid=host ubuntu:24.04 nsenter -t 1 -m -u -n -i -p bash` (binflip sudo'suz).
- Stack dry-run'da çalışıyor, hepsi healthy. Helius RPC `.env`'de. Telegram bildirimleri + komutlar (`/durum`, `/stop`, `/devam`; sadece kayıtlı chat).
- Panel: Tailscale `tailscale serve` ile `https://binflip.tail871aee.ts.net` (sadece tailnet). Giriş mesajı artık standart SIWS (domain = sayfanın host'u, ASCII statement, URI/Version/Chain ID); Phantom mobil eski formatı reddediyordu. İzinli adresler `PANEL_ORIGINS` (virgüllü). Cüzdan keşfi Wallet Standard ile (Jupiter öncelikli, Phantom/Solflare/Backpack), eski enjekte sağlayıcılar yedek.
- Sırada: lider ekleme, gecikme ölçümü (`deploy/latency.sh`), DAMM V2 simülasyonları, bot cüzdanı + küçük canlı test (kullanıcının adımı).

---

## 24. LP Agent arayüzü (kullanıcı kararı, 23 Kasım 2026: "arayüz ve içerikleri lpagent'ten, ekstra sadece bizim strateji taktiklerimiz")

Menü LP Agent sırasıyla: **Discover (/)**, **Havuzlar (/pools)**, **Smart LP (/smart-lp)**, **Portfolio (/portfolio)**, **Copy LP (/copy)**, **Ayarlar (/settings)**. Koyu tema varsayılan. Üst barda arama (havuz / token / cüzdan adresi, kısayol `/`), SOL/$ geçişi, hesap menüsü. LP Agent'ın adı, logosu, görselleri kullanılmaz; düzen, alanlar ve davranışlar aynıdır.

- **Portfolio:** net varlık, kapanan, kazanma oranı, ort. yatırım, fee, toplam/aylık kâr, EV; PnL/Fee geçmişi (çubuk ya da takvim, G/H/A, 7D..ALL); açık pozisyonlar (toplamlar, havuza göre grupla, tip, kart/tablo, range çubuğu, TP/SL, Toplam satırı); geçmiş (filtre: tip, Manual/Auto, havuz, PnL; küçük PnL'i gizle); detay (bin grafiği, geçmiş + CSV, loglar); işlemler: SOL'e kapat, % azalt, claim (SOL'e), compound, TP/SL, PnL kartı. Hesap menüsü: bakiye, yatırma adresi, **ana cüzdana çek** (alıcı sadece `SWEEP_TO_ADDRESS`), Claim SOL. Pozisyon sesleri.
- **Copy LP:** LP Agent "Copied Wallets" tablosu (AKTİF/DURAKLATILDI grupları, agent, kopya boyutu, otomatik çıkış, pozisyon, son hareket, PnL, anahtar). `/wallet/<adres>`: herhangi bir cüzdanın portföyü (Meteora datapi: `/portfolio/open`, `/portfolio`, `/portfolio/total`; kapalılar havuz bazında) + Copy LP.
- **Havuzlar:** Meteora datapi (`dlmm.datapi.meteora.ag/pools`, `filter_by` sadece tvl / volume_w / fee_tvl_ratio_w / bin_step / token_x|y; diğer filtreler API'de sayfa üzerinde). `fee_tvl_ratio` zaten yüzde. Havuz sayfası: istatistikler, mum grafiği (GeckoTerminal; Meteora ohlcv sadece 10 çubuk veriyor), Create Position paneli (tutar, Spot/Curve/Bid-Ask, aralık ön ayarları ±5/±10/-50/-70, bin sayısı, zap payı, maliyet: pozisyon rent'i + zincirden okunan yeni bin array rent'i) + **Binflip ekleri** (yönetim modu, flip eşiği, fee'ler compound / sürekli SOL'e sat / bekle, TP/SL/trailing). Açma `manual-open` kuyruğu → executor (deneme: kaydedip simüle; canlı: ajan cüzdanından, fiyat üstü varsa Jupiter zap; DAMM V2 de).
- **Telegram modu 2:** havuz adresi / Meteora linki / `/ac <havuz>` → miktar → fiyatın % kaç altı → strateji → fee'ler → yönetim → özet → onay → aynı `manual-open` kuyruğu. `/iptal`. Pozisyon `origin='telegram'`, kendi kurallarıyla yönetilir.
- **Smart LP:** manager 30 dk'da bir (`SMART_LP_INTERVAL_MS`) en aktif ~40 DLMM SOL havuzunun pozisyon sahiplerini `getProgramAccounts` (PositionV2, owner offset 40) ile bulur, Meteora portföy verisiyle puanlar → `smart_wallets`. Fee kontrolü (fee ≥ kârın %10'u), cüzdana göre boyutlama (net varlık × 5, en az 20 SOL), LP Agent varsayılan filtreleri (7 gün, kazanma ≥ %80, pozisyon ≥ 50). Kazanma oranı havuz bazında. Ortalama tutma süresi bu veride yok.
- **Discover:** Jupiter token listeleri (toptrending/1h + hacim tabanı, recent, search) + Meteora havuzları; Trend / Yeni / En iyi Fee/TVL / Smart money / Havuzu yok; güvenlik puanı (bizim formül: mint/freeze yetkisi, ilk 10 holder, organic score, holder) + riskli gizle.
- **Ayarlar:** Genel (Auto TP/SL, kendi pozisyonlarım, limitler + fon koruması, sesler), Swap, Güvenlik (filtreler + kara liste), Bildirimler (tür bazında Telegram susturma; `users.prefs`), Hesap (bot cüzdanı, Claim SOL). Özel anahtar dışa aktarma YOK (güvenlik kuralı).
- Migration 0011–0014. Ortam izin listesine Meteora datapi, GeckoTerminal, DexScreener, datapi.jup.ag eklendi.

**Doğrulanmadı / sonraki:** canlı modda panelden açma, azaltma, claim, Claim SOL ve ana cüzdana çekme hiç gönderilmedi (sadece deneme modu + derleme). Smart LP "ortalama tutma süresi" ve pozisyon bazlı kazanma oranı için kendi indeksleyicimiz gerekir. Discover'daki "Smart LP +N son 1 saatte" değişimi yok.

---

## 25. Canlı öncesi inceleme + rebalance birebir (24 Kasım 2026)

**İnceleme düzeltmeleri:** canlı override'da manager/api/telegram da canlı (keystore sadece executor'da; config artık keystore istemiyor, executor `setupLive` istiyor); executor kopyaları moda göre eşliyor (deneme aynaları canlıda dokunulmaz); günlük limit sadece aynı moddaki harcamayı sayıyor; manuel pozisyon taraması sadece DLMM satırlarına bakıyor ve executor'da açık işlem varken (15 dk, pozisyon türleri) erteleniyor; yarıda kalan açılış kaydediliyor. bootstrap: SSH ayarı `00-binflip.conf` (50-cloud-init'in `PasswordAuthentication yes`'i bizimkini eziyordu).

**Rebalance (kullanıcı: "aynı yapalım"):** Karınca pozisyonlarını `rebalance_liquidity` ile ~70 binlik parçalar halinde, her parça ayrı işlemde fonluyor/taşıyor (fixture'lar: 315k / 676k CU, compute limit ile). Biz de artık liderin talimatını ölçekleyip **aynı tek talimatı** gönderiyoruz (`DlmmTxBuilder.rebalanceOne`, SDK `simulateRebalancePosition` + `rebalancePosition`):
- Ekleme segmentleri bit_flag işaretleriyle (`signedAdds`) ve taraf bazında `bizim çektiğimiz / liderin çektiği` oranıyla (%0,5 pay) ölçeklenir (`scaleAdds`); bin başına miktar = taban + adım × |delta| (simülasyonda program olayıyla doğrulandı).
- Taşımalar: tam, kısmi ve kâr almalı taşımalar aynalanır; sadece topup (dışarıdan ekleme) atlanır. Tam taşıma imzalanmadan başarısız olursa eski kapat-yeniden aç yoluna düşer.
- Fonlama: liderin rebalance ile yaptığı eklemeler (`removes` yok, sadece SOL) aynı talimatla bizim tutarımıza ölçeklenip gönderilir (SDK cüzdandan SOL'ü wrap'liyor); olmazsa SDK strateji eklemesine düşer.
- `TxSender.fitComputeLimit`: SDK'nın koyduğu limit kaldırılır, 1,4M ile simüle edilip kullanılan +%15 limit konur (öncelik ücreti istenen CU başına ödendiği için ucuzlar).
- Mainnet simülasyonu (Karınca'nın pozisyonu, imza kontrolü kapalı): 30 bin taşıma 288k CU, 70 bin 618k CU; 70 binlik fonlama parçası 0,3 SOL ile 388k CU. 348 binlik tek seferde taşıma 1,4M'yi aşıyor (Karınca da bunu yapmıyor).

## 26. Precision Hybrid (24 Kasım 2026)

- Mod artık açık: Copy LP diyaloğu, Create Position paneli, Telegram sihirbazı (`Precision Hybrid (12 bin)`) ve Ayarlar → kendi pozisyonlarım. Parametre `managementParams.reshapeBins` (1–51, varsayılan 12).
- Karar (`decide`): fiyat aralığın içindeyken son şekillendirmeden (`lastFlipBinId`, yoksa giriş bin'i) `reshapeBins` kadar kayınca `reshape`. Aralık 160 bin'den genişse yapılmaz (`MAX_RESHAPE_BINS`, tek tx'e sığmaz).
- Canlı: tek `rebalance_liquidity` — aralık sınırları açıkça verilerek hepsi çekilir (sınırsız verince program sadece aktif bin'i boşaltıyor), aynı aralığa SOL fiyatın altına, token üstüne `taban + adım·|d|` doğrusu ile geri eklenir (%50 spot + %50 bid-ask). Swap yok; artan token swapback kuyruğuna.
- Birim: Y tarafı ham SOL; **X tarafı Y cinsinden değer** — program her bin'in fiyatına bölüyor. Bu yüzden token toplamı aktif fiyatla değere çevrilir (`hybridAdds(..., binStep)`); üstteki bin'ler daha pahalı olduğu için gereken token elimizdekini aşmaz.
- Mainnet simülasyonu (38Xwb…, 70 bin): 527k CU, token %98,5 / SOL %99,5 geri yatırıldı, slippage %5, aktif bin kayması 5.
- İlk açılış seçilen stratejiyle yapılır; hibrit şekil ilk reshape'te gelir. Deneme modu aynı şekli sanal bin'lerle uygular.

## 27. Arayüz: LP Agent tasarımı + sabit terimler İngilizce (24 Kasım 2026)

**Karar (kullanıcı):** "bazı sabit terimleri türkçeye çevirme, tüm site için". Menü, sekme, tablo başlığı, KPI, buton ve standart DeFi terimleri İngilizce (LP Agent'taki gibi); açıklamalar, ipuçları, uyarılar ve bildirimler Türkçe.
- Sözlük: Discover, Pools, Smart LP, Portfolio, Copy LP, Settings · Trending, New, Graduated, Top Fee/TVL, Rising fees, Smart money in, No Pool · Token, Pool, Age, Price, MCAP, Holders, Volume, Liquidity, Fees, Fee/TVL, Safety (Safe/Caution/Risky), T LIQ, Dynamic fee · Filters, Columns, Hide risky, Open pool · Net Worth, Closed, Win Rate, Avg Invested, Fee Earned, Total Profit, Avg Monthly Profit, Expected Value · Open/Historical Positions, Invested, Value, Range, In/Out of range, Claim fees, Compound, Decrease, Zap out, Share PnL · Copied Wallets, Analysis, Copy Logs, Sizing, Exit Rules, What to Copy, Protection, Label, Management · Staged Flip, Bottom Flip, Precision Hybrid, Mirror only · DRY RUN / LIVE, Emergency stop.
- Büyük harfli başlıklar Türkçe yerelde "İ" üretmesin diye bu sayfaların `<main>`'i ve hesap menüsü `lang="en"`.
- **Discover:** sekmeler + Filters / Columns (sütun seçimi tarayıcıda saklanır) / Hide risky; "N tokens on Solana", "Updated …". Sütunlar: Age, Price 24H (sparkline: Jupiter 24s/6s/1s/5dk değişimlerinden; fiyat `$0.0₄6079` biçimi), MCAP, Holders, Vol 5M (+değişim), Liquidity, Fee/TVL (pencere başlıkta; altında bir önceki aynı pencereye göre değişim), 24H, Safety (organic yaprak + Safe/Caution/Risky puanı + Top10 · Dev), Smart LP, Open pool. Graduated = Jupiter listelerinde `graduatedAt` olanlar, en yeni önce. Rising fees = son 30 dk Fee/TVL'nin önceki 30 dk'ya göre artışı (`feeTvlChange`: 30m vs 1h−30m, 1h vs 2h−1h, 4h vs (12h−4h)/2).
- **Pools:** Pool (base fee rozeti, organic yaprak, DLMM/DAMM V2, adres + kopyala), Fee/TVL (pencere başlıkta), Liquidity, Volume, Fees, MCAP, Holders, Age, T LIQ (Jupiter: tokenin tüm DEX likiditesi), Dynamic fee (Meteora `dynamic_fee_pct`). LP Agent'taki T QUOTE LIQ ve Volatility eklenmedi (veri kaynağı yok / anlamsız).
- Ortak parçalar: `apps/web/components/market.tsx`.

## 28. Telegram: token CA ile açma (24 Kasım 2026)

Kullanıcı: "meteora pool yerine ca atam, havuzu sorsun, kaç sol, % kaç aşağı, strateji ve gereken başka bir şey". Akış: CA (ya da havuz adresi / herhangi bir link içindeki adres, `/ac <adres>`) → adres havuz değilse token sayılır, Meteora DLMM (SOL = Y) ve DAMM V2'deki SOL havuzları TVL'ye göre listelenir (< $500 olanlar başka havuz varsa gizlenir, ⭐ = TVL ≥ $1k olanlar içinde en yüksek Fee/TVL 24s) → havuz seçimi (buton ya da numara) → SOL → fiyatın % kaç altı → strateji → fee'ler → yönetim → **TP / SL** (Ayarlar'daki varsayılan / hazır / kapalı / "15/10" yaz) → özet → onay → `manual-open` kuyruğu. Havuz adresi gelirse havuz sorusu atlanır. Testler: `apps/telegram/src/wizard.test.ts`.

## 29. Canlıya geçiş (25 Kasım 2026)

- Bot cüzdanı: `F6NEBc2qQx8Qmohkvs3aE7NKLWPE6PwVTf7mNQKpBgTK` (1 SOL ile fonlandı). Keystore + parola kullanıcıda yedekli. Lider: Karınca duraklatıldı, test için kullanıcının kendi cüzdanı kopyalanıyor.
- **İlk canlı hata:** `Cannot read properties of undefined (reading 'detached')`. `KeystoreSigner.signMessage` `const { sign } = await import("tweetnacl")` kullanıyordu; tweetnacl CommonJS olduğu için Node ESM'de isimli dışa aktarımı yok (vitest interop'u bunu gizliyordu, mainnet simülasyonları da imzasızdı). Hiçbir işlem imzalanmadı/gönderilmedi. Düzeltme: `import nacl from "tweetnacl"`. Executor artık açılışta `signer.selfTest()` ile rastgele bir mesajı imzalayıp doğruluyor; başarısızsa başlamıyor.
- Aynı açılışın (havuz 5UTPF…, 70 bin Bid-Ask, 0,1 SOL) bot cüzdanı adına mainnet simülasyonu: OK, 287k CU.

## 30. Herkese açık panel: IP + HTTPS + kullanıcı adı/şifre (25 Kasım 2026)

Kullanıcı: "dashboard'u public erişime aç, sadece ben, mobil + web, kullanıcı adı skyzee, şifreyi terminale ben yazayım". Kararlar: IP için Let's Encrypt (alan adı yok), 2FA yok.
- **Caddy** (`docker-compose.public.yml`, `deploy/Caddyfile`, `caddy:2.10.2`): sadece `PUBLIC_HOST` IP'sinin 80/443'üne bağlı (Tailscale'in :443'ü çakışmasın), `issuer acme { profile shortlived }` ile IP sertifikası, `default_sni` (IP ile açılışta SNI gelmiyor), HSTS + güvenlik başlıkları, `web:3000`'e proxy. `update.sh` `.env`'de `PUBLIC_HOST` varsa dosyayı ekler ve `PANEL_ORIGINS`'te `https://<IP>` yoksa durur.
- **Şifre:** `core/password.ts` scrypt (N=2^17, r=8, p=1, 16 bayt salt, `scrypt$17$8$1$salt$hash`), en az 12 karakter, kullanıcı yoksa da sahte hash'le aynı iş (zamanlamadan kullanıcı adı sızmaz). `users.username` (küçük harf, unique), `users.password_hash`, `users.session_version` (migration 0015).
- **CLI:** `user:password --username skyzee` (TTY'den iki kez, görünmeden; tüm oturumları bitirir), `user:logout-all`.
- **API:** `POST /v1/auth/login` (Origin `PANEL_ORIGINS`'te olmalı). `LoginGuard`: IP başına 5 hata/15 dk → 15 dk kilit; genel 20 hata/saat → şifreyle giriş 1 saat kapalı (cüzdanla giriş açık). İstemci IP'si `X-Forwarded-For`'un ilki (Caddy istemcinin gönderdiğini yok sayıp kendisi yazar; API dışarıdan erişilemez). Başarılı giriş ve kilitler Telegram'a (`system`).
- **Oturum belirteci** artık `userId.version.exp.hmac`; her istekte `session_version` DB'den (15 sn önbellek) kontrol edilir; eski 3 parçalı belirteçler geçersiz (bir kez yeniden giriş).
- **Arayüz:** `/login` kullanıcı adı + şifre formu, "Cüzdanla giriş" katlanır seçenek olarak duruyor.
- Doğrulama (yerel): yanlış şifre 401, yabancı Origin 403, 6. denemede 429, doğru şifre → oturum, `user:logout-all` sonrası 15 sn içinde 401, CLI şifreyi ekrana basmıyor; Caddyfile `caddy validate` + adapt (IP için acme/shortlived, default_sni) ve container sağlık kontrolü OK. Let's Encrypt'ten gerçek IP sertifikası sadece sunucuda alınabilir.

## 31. Deneme geçmişini silme (25 Kasım 2026)

Kullanıcı: "dry run geçmişini silelim, artık live kalacak sadece". CLI `data:purge-dry-run [--yes]`: `positions.dry_run = true` (PnL snapshot'ları cascade ile) ve `txs.dry_run = true` satırlarını tek transaction'da siler; önce silinecek/kalacak sayıları gösterir, "DELETE" yazılmadan silmez. Canlı veriye dokunmaz. Sunucuda önce `deploy/backup.sh` ile yedek alınır.

## 32. SkySpeedBot adı (29 Kasım 2026)

Kullanıcı: İlginç (BviQ) market-making motorunun adı **SkySpeedBot** (eski konuşma adı "Meridian"; repoda hiç geçmiyordu). Raporlarda, belgelerde ve konuşmalarda bu ad kullanılır. Kodda (`apps/mm`, `@binflip/mm`), Docker projesinde (`binflip-mm`), sunucu klasörlerinde (`~/binflip-mm`, `mm-data`, tmux `mm`) ve ayarlarda (`MM_*`) kısaltma `mm` kalır; bunları değiştirmek pilotun durdurulup yeniden kurulmasını ve ileri testin kayıt yollarının değişmesini gerektirir, ayrı bir kararla yapılır.

## 33. İlginç cüzdan değiştirdi (8 Aralık 2026)

- 7 Aralık 21:42–21:43 UTC'de operatör iki bot cüzdanını da yeniledi (İbrahim tarafı da aynı saati bildirdi): **BviQ… → 9BeSxFxjzrp7aMqWNYDavpMicPqCBaJWatknUkhPQoP2**, **HGhR… → AhWZfMBsTagFgscRfv9fLZZEzEhbM7uo2jwJVq9eXhVQ**. Eski cüzdanlar açık pozisyonlarını kapatıp SOL'ü sabit ara adreslerden (BviQ için `GcEZcx…`, HGhR için `3vc8Ym…`) yenilerine aktardı. Ara adresler geçişler arasında değişmiyor; `research/ilginc/rotation_watch.mjs` bunları izleyip motor kurallarıyla işlem yapan yeni hedefi bulur. 3vc8Ym… ayrıca `Fce8z5x7xB8jyZt7oB5aUZDgLVLGPzTdhtLhte3G5wxf`'ye 29,7 SOL gönderdi (8 Ara 21:40, ilk açılışını yaptı); üçüncü bot olabilir, izleniyor.
- Yeni cüzdanlar aynı motor: genişlik `round(100/bin_step)`, taşıma çoğunlukla 2 bin dışarıda, yeni aralık aktif binin 1 bin yanında, lot 1/7 SOL. Açılış `initialize_position + add_liquidity_by_strategy2` ile (BviQ `initialize_position2 + rebalance_liquidity` kullanıyordu); pilotun okuyucusu ikisini de tanıyor.
- Pilot 8 Aralık 21:50'de kullanıcı tarafından `MM_LEADER=9BeSx…` ile yeniden başlatıldı (eski `leader-feed.json` kenara alındı); 21:53'te ilk kopyayı açtı. Kayıt aracı ve gölge servis sunucu oturumu tarafından yeni cüzdanlara geçiriliyor.
- `mm/multi-leader` dalı (canlıda değil): `MM_LEADERS=a,b` ile birden çok cüzdan; feed durum dosyası hangi cüzdana ait olduğunu tutar, başka cüzdanın dosyası kullanılmaz (lider değiştirirken elle silmek gerekmez).

## 33b. Cüzdan rotasyonu hızlandı (11 Aralık 2026)

- İbrahim bildirdi, `rotation_watch.mjs` ile doğrulandı: A ailesi (GcEZ) BviQ → 9BeSx → **6DkpcSfJiSGXY5p7FrWDaMhS2uoiVpDU6P9nS7X44ymV** (10 Ara 03:04'ten beri; 9BeSx 10 Ara 02:53'ten sonra yeni pozisyon açmadı, eldekileri taşıyıp kapatıyor). B ailesi (3vc8) HGhR → AhWZ → Fce8 → 3yUL → **5Gk33NtW9LmedSRQ5jz3wUCvv27GKD4JLjJVPYuBS6hJ** (10 Ara 18:56). A ~2 günde, B 15–28 saatte bir değişiyor. 7 Ara 16:00'dan beri saatte 35–70 açılış, pozisyon başına 5–9 taşıma, tutma 30–60 dk.
- Pilot 10 Ara 22:00'dan beri boştaydı (CARDS kapandı). 11 Ara ~16:55 UTC'de kullanıcı `MM_LEADER=6Dkp…` ile yeniden başlattı (eski feed `leader-feed.9BeSx.json`); hemen ilk kopyayı açtı (MET-SOL, bin step 5, 20 bin).
- **Pilotta bin array kirası hiç ödenmedi** (1.471 işlem, 73 açılış): lider havuza bizden önce girdiği için bin array'ler zaten var. Açılıştaki kira pozisyon kirası (kapanışta döner) + token hesapları (artık boş hesap kapatma ile döner). BviQ dönemi kopya başına −%2,6 = maliyet −%0,9 (işlem ücreti + dönmemiş token hesabı kirası) + LP/satış sonucu −%1,7; 62 kopyanın 22'sinde satılmamış token kaldı (değeri nete dahil değil; fee token düzeltmesiyle giderildi). Tablo: scratchpad `ans/pilot/pilot_open_rent.csv`.

## 34. Bin bazlı fee motoru + İbrahim paketi analizleri (10 Aralık 2026)

- **Fee motoru (`packages/core/src/mm/binFee.ts`, İbrahim'in FEE_ENGINE.md'si):** BinArray ve PositionV2 (70 bin üstü extended bin'ler dahil) çözülür; gerçek claim edilmemiş fee = pay × Δsayaç >> 128. Sanal pozisyon (`VirtualLp`): sanal pay u = (x·fiyat + y<<64)·supply / bin likiditesi, seyrelme supply/(supply+u); fee Q128 hassasiyette tutulur (5 sn'lik okumalarda yuvarlama kaybı olmasın). Taşımada fee compound edilip yeni aralığa konur.
- **Doğrulama (canlı, 9BeSx açık pozisyonları):** çözülen claim edilmemiş fee Meteora'nınkiyle ~%0,1 içinde aynı; sanal ikiz (70× ölçek) gerçek fee artışının toplamda %99,8'ini buluyor. Betik: `research/ilginc/fee_engine_check.mjs`.
- **Scout'a bağlandı (`apps/mm/src/feeMeter.ts`):** `MM_SCOUT_FEE=1` (varsayılan kapalı; sunucudaki gölge serviste 10 Ara 20:56 UTC'den beri açık, `465a784`, hata/429 yok) ile her Scout varyantı sanal pozisyonunun bin fee'sini `MM_SCOUT_FEE_MS` (5 sn) aralıkla ölçer; obs ve exit kayıtlarına `binValueLamports`, `binFeeLamports`, `binFeeReads`, `binFeePartial` yazılır.
- **Seçim modeli (`research/ilginc/pick_scout.py`, İbrahim'in pick_samples'ı):** yeni token'larda Scout skoru AUC 0,856 / top3 %47 (mutlak 30 dk fee 0,866 / %46), yani motorun "sıcak yeni token" seçimini zaten yakalıyor. Girişlerin %78'i tekrar token; orada "yakın zamanda girildi" AUC 0,92–0,94 ve Scout'ta tekrar hafızası yok.
- **Top-up'lar (`research/ilginc/topups.py`):** BviQ SOL tarafı taşımaların %95,7'si aynı miktar. Sermaye artışının (937,8 SOL) sadece 16 SOL'ü refill. Ölçeklenen epizotlarda kâr gerçek (~+98 SOL). Sabit lot kopyası lot başına +%0,1, liderin ölçeklemesini izlemek +%2,3 (3× sınır +%1,1, 5× +%1,7). HGhR'de fark yok (−%1,2 / −%0,3).
- **Yeniden giriş:** BviQ aynı token'a sık geri dönüyor (1.844 yeniden girişin %42'si kapanıştan sonraki 30 dk içinde, %88'i aynı havuza). Arşivde (549 pozisyon) hızlı yeniden girişler ilk girişlerden kötü değil (≤5 dk: ort. +%0,84; ilk giriş: −%1,15). Scout v0/v1'deki 30 dk yeniden giriş engelini kaldıran **v2** eklendi (`MM_SCOUT_V2=1`, varsayılan kapalı; ileri teste eklemek kullanıcı kararı).
- **Lot büyütme (`research/ilginc/scale_trigger.py`):** BviQ'nin 1.332 kapalı epizodunda sabit lot tahmini SOL başına +%0,10 (%95 GA −0,50…+0,69), liderin gerçeği +%1,84 (+0,54…+3,53). Büyütülen 150 epizot +98,2 SOL ama 57,7'si 5 epizottan; en büyükleri ilk dakikalarda 2–3 pozisyonla 5–9 lota çıkanlar. Sonradan büyütmeden önce pozisyon aynı yaştakilere göre fee/lot'ta %99, taşıma sayısında %97'lik dilimde, fiyat medyan +%5. Büyütülmeyenler içinde yüksek erken fee tek başına kâr getirmiyor (≈ −%1).
- **Scout v1x (`MM_SCOUT_V1X=1`, sanal):** v1'le aynı seçim, skor ≥ 0,98 → 3 lot, ≥ 0,95 → 2 lot, diğerleri 1 lot. Kayıtlar `scout-v1x.*`, kitap `scout-v1x-book.json`; açılış/karar/çıkışta `lotMult` / `lotLamports`. `scout_report.mjs` yatırılan SOL başına neti de yazar. Sanal model lota göre doğrusal olduğu için v1 kayıtlarına aynı çarpanlar uygulanarak geriye dönük tahmin de yapılabilir.
- **İbrahim'e cevap paketi** (`SkySpeed_answers_20261210.zip`, kullanıcıya gönderildi): pilot pozisyonları zincir üstü net ile (`research/ilginc/pilot_positions.py`; 26 Kas → 10 Ara: BviQ dönemi 61 kapalı kopya −0,197 SOL, 9BeSx dönemi 8 kapalı kopya −0,039 SOL, kopya gecikmesi medyan 3 sn), H5–H7 pozisyon tablosu, 227 açılış etiketi (`burst_labels.py`), top-up tabloları. 4. istek (Scout'un kaçırdığı açılışların aday tabloları) sunucu oturumundan istendi.
- **Pilot düzeltmeleri** (`mm/fee-tokens-ata`, `research/ilginc`'e birleştirildi; 10 Ara ~20:20 UTC pilota kuruldu, `9e86333`; 20:29'da 24 boş hesap kapandı, 0,0356 SOL rent döndü): kapanışta taşımaların bıraktığı fee token'ları da satılır; kullanılmayan mint'lerin boş token hesapları kapatılır (`MM_CLOSE_EMPTY_ACCOUNTS_MIN`, varsayılan 10). Pilot cüzdanında 24 boş hesap, 0,036 SOL rent; kapama mainnet simülasyonu OK.

## 35. Otomatik lider takibi (11 Aralık 2026; 14 Ara'dan beri pilotta)

- `MM_LEADER_FUNDERS=GcEZ…[,3vc8…]` (en fazla 4): pilot bu fonlayıcı cüzdanları `MM_LEADER_FUNDER_POLL_MS` (30 sn) aralıkla okur. Bir cüzdana tek işlemde ≥ `MM_LEADER_FUND_MIN_SOL` (0,5) SOL gönderilirse ve o cüzdanın fonlamadan **1 saat önce** zincir geçmişi yoksa, cüzdan yeni lider olarak takibe alınır (`leaders.*.jsonl`: `leader_found`, `leader_added`, `funding_rejected`, `leader_dropped`).
- Fonlayıcının ilk okuması "şimdi"den başlar, geçmiş yeniden işlenmez. Fonlama son 10 dk içindeyse yeni liderin feed'i fonlama işleminden, değilse "şimdi"den başlar. Okunamayan işlem ya da takip başlatma hatası imleci ilerletmez, işlem tekrar denenir.
- Otomatik bulunan cüzdanların açılışları sadece motor şekliyse kopyalanır (genişlik `round(100/bin_step)`, değilse `open_not_engine_shape`). Lider sayısı `MM_LEADERS_MAX`'ı (4) aşınca, elimizde kopyası olmayanlar arasından en uzun süredir açılış yapmayan bırakılır. Eski cüzdanın açık kopyaları liderin kapanışıyla ya da pozisyon hesabı zincirden kalkınca (`reconcileLeaderPositions`) kapanır.
- Birden çok lider olduğunda aynı havuzda tek kopya (`open_skipped:same_pool`). Durum dosyası: `leader-discovery.json`, yeni liderin feed'i `leader-feed.<ilk 8>.json`.
- Doğrulama: zincir üstü tekrar oynatmada (7 Ara 21:00 → 11 Ara) 6 rotasyonun hepsi fonlama işleminde bulundu (9BeSx, 6Dkp, AhWZ, Fce8, 3yUL, 5Gk3), 0 yanlış. Yerel gölge çalıştırmada 9BeSx takip edilirken 6Dkp bulundu, takibe alındı ve açılışı okundu. Testler 130/130.

## 36. 14 Aralık final raporu (`research/ilginc/reports/final-20261214/`)

- **Pilot (zincirden):** 82 kapanan kopya, net −0,206 SOL. BviQ dönemi 62 kopya −%1,8, 9BeSx 9 kopya −%3,4, 6Dkp 11 kopya −%0,3 (yatırılana göre). 6Dkp döneminde satılmamış token yok, işlem ücreti 0,0011 SOL. CARDS kopyası 12 Ara 14:59 → 14 Ara 19:53, 90 taşıma, +0,0068 SOL. 6Dkp artık ~7 SOL'lük 21 açık pozisyon tutuyor (DOGE, WBTC, HYPE…), uzun süreli: tek hakla 1/21'i kopyalanıyor.
- **Scout (10 Ara 21:00'dan beri, bin bazlı fee ölçer):** ikiz net (envanter + fee, zincirdeki bin'lerden) yatırılan SOL başına v0 −%3,8, v1 −%5,2, v1x −%5,6. Liderin havuzunda olmak ve lot büyütme iyileştirmiyor. "Kitap + gerçek fee" (+%6…+%10) iki modeli karıştırdığı için geçersiz; eski TVL payı fee tahmini gerçeğin ~1/47'si. Seçim: v1 liderin açılışlarının %70'ini uygun buluyor, ilk üçte %18.
- **Öneri:** Scout canlıya alınmaz; pilot lotu büyütülmez.
- **KARAR (kullanıcı, 14 Ara):** pilot bir hafta daha ölçülür: 0,1 SOL lot, `MM_MAX_POSITIONS=3`, otomatik lider takibi (`MM_LEADER_FUNDERS=GcEZ…`). `mm/auto-leader` `research/ilginc`'e birleştirildi (`8552c86`) ve 14 Ara 21:32 UTC'de kullanıcı tarafından pilota kuruldu (bakiye 0,727 SOL, açık pozisyon yok). Değerlendirme ~21 Aralık.
- **14 Ara 22:00 bulgusu:** GcEZ 14 Ara 16:20'den beri yeni bir cüzdanı fonluyor: `4XyzwQ5wT41M1bvQ6sHhAVhgFkXLt92FvRJoS5zRT8L2`. 15 transferle toplam 68,96 SOL; motor şeklinde açılışlar yapıyor, son açılışı 21:56'da. 6Dkp'nin son 400 işleminde açılış yok. Pilot 21:32'de başladığı için otomatik takip bu cüzdanı görmedi, çünkü fonlayıcıyı ilk okumada "şimdi"den okuyor. Ayrıca cüzdanın artık geçmişi olduğundan sonraki fonlamalar da kuralı geçmez. Pilot 20:27'den beri hiç işlem yapmadı. Kullanıcı lideri elle 4Xyz'e geçirdi; pilot 15 Ara'da yine işlem yapıyor. **Kalıcı düzeltme** `mm/discovery-lookback` (`8d27f1b`), `research/ilginc`'e birleştirildi (`ef1b2ae`), pilota henüz kurulmadı:
  - Servis her açılışta fonlayıcının son `MM_LEADER_FUNDER_LOOKBACK_H` (24) saatini de tarar.
  - Ek fonlamada reddedilen bir cüzdanın daha önceki fonlaması yeniden değerlendirilir.
  - 10 dk'dan eski ve 3 denemede okunamayan bir fon işlemi atlanır (`funder_tx_unreadable`).
  - Doğrulama: testler 135/135; gerçek zincirde 4Xyz bulundu, yanlış ekleme yok.
  - **Kullanıcı kararı (15 Ara):** pilot boşken kurulur, kullanıcıya ayrıca sorulmaz.
- **Zincir çekimleri** artık sunucu oturumunda Helius ile yapılıyor: `research/ilginc/chain/{botscan,deltas,leader_lag}.mjs` + `pilot_positions.py`, çalıştırıcı `~/ilginc/tmp/pilot_pull.sh`, çıktı `~/ilginc/answers/pilot-<tarih>/`. 1.721 işlem 67 saniyede çekildi, sonuç buluttakiyle aynı. Gölge servis 6 Aralık'tan beri public RPC kullanıyor.

## 37. SkySpeedBot incelemesi (15 Aralık 2026, `mm/review-fixes`, pilota kurulmadı)

Kullanıcı: "Meridian LP botunu ayrı olarak incele ve geliştir … geri alınamayan adımlardan önce bana sor." `apps/mm` baştan sona okundu. Kullanıcı onayıyla `research/ilginc`'e birleştirildi (`8d97171`); sonraki pilot kurulumu (pilot boşken, kullanıcı yapar) discovery-lookback ile birlikte bunu da alır.
- **Düzeltme (lider akışı):** liderin kapanışında akış, kopyanın kapanışını ve satışını bekliyordu (yavaş zincirde ~4 dk'ya kadar). Bu sırada izlenen bütün cüzdanların işlemleri okunmuyordu; açılışlar ise sadece 2 dk taze kaldıkça kopyalanıyor. Artık en fazla `MM_CLOSE_WAIT_MS` (15 sn) bekleniyor, kapanış arka planda sürüyor (`close_continues_in_background`). Kapanış niyeti eskisi gibi ilk await'ten önce diske yazılıyor.
- **Yeni: `position_result`.** Her kapanan kopyanın sonucu kendi işlemlerinden okunuyor: açılış, taşımalar, hatalı taşımalar, kapanış ve satışlar. Kaydedilenler: net, ücretler ve açılan token hesabının kirası (ayrı). Liste kalıcı, okuma tekrar deneniyor. Pilotun iki gerçek pozisyonunda zincir çekimiyle birebir aynı çıktı (−0,001416053 / −0,018498079 SOL). Token-2022 hesap kirası da doğru ayrıldı. Özet aracı: `node apps/mm/dist/results.js 7`.
- **Yeni: zarar sınırı `MM_MAX_LOSS_SOL`** (varsayılan kapalı). Son devamdan beri gerçekleşen net bu sınırın altına düşerse `STOP` yazılır: girişler durur, çıkışlar devam eder. `STOP` silinince sayaç sıfırlanır.
- **Küçük düzeltme:** feed dosyası kaybolan bulunmuş bir cüzdan, fonlaması taze değilse "şu andan" izleniyor.
- **Bulgular (pilot 26 Kas → 14 Ara, zincirden):**
  - İşlem ücretleri toplam 0,0115 SOL, yani net zararın (−0,206) ~%5'i.
  - Başarısız taşıma oranı %7,6 (114/1.495), maliyeti 0,0007 SOL.
  - Zarar piyasa tarafından geliyor (envanter/satış), koddan değil.
- Testler 146/146.

## 38. Donan pozisyon: SOL'de biriken ücret "mixed" sayılıyordu (16 Aralık 2026, `mm/fee-mixed-fix`)

- Kullanıcı: "pozlardan biri patlamış". ETCHY kopyası (havuz `DCQw8…`, bin step 100, pozisyon `FVevt…`) 11:27 UTC'den sonra hiç taşınmadı. Fiyat 25–27 bin aşağı indi (~%22), pozisyonun tamamı token'da kaldı. Lider (4Xyz, aynı pozisyon `8jnbj…`) taşımaya devam etti.
- **Sebep:** bu havuz ücretleri sadece SOL olarak topluyor (`collectFeeMode 1`). SDK simülasyonu (claimFee) bekleyen 0,0115 SOL ücreti çıkan miktara katıyor. Botun "pozisyon tek tarafta mı" kontrolü bunu SOL likiditesi saydı: oran token değerinin %18'i, sınır %5. Her denemede `mixed_at_sdk_bin` ile taşıma bırakıldı. Mainnet simülasyonunda taşıma işleminin kendisi başarılı.
- **Düzeltme:** kontrol, bekleyen ücretleri (`positionBins` feeX/feeY) düşerek bakıyor; okuma başarısız olursa eskisi gibi. Gerçek pozisyonda oran 0,179'dan 0'a indi.
- **Yeni alarm:** 10 dk taşınamayan pozisyon için `rebalance_stuck` kaydı yazılıyor ve durum alanlarında görünüyor (`rebalancesStuck`, `oldestRebalanceStuckSec`). 15 dakikada sağlık kontrolü kırmızıya dönüyor.
- Testler 149/149. `research/ilginc`'e birleştirildi (`3e2528e`). Kullanıcı 16 Ara 17:25:58 UTC'de kurdu. Bu, ETCHY kopyasının liderle birlikte kapanmasından (17:18:51, −0,014 SOL) sonraydı, yani düzeltme o pozisyonda devreye giremedi.
- **Kurulumdan sonra konteyner "unhealthy":** bekleyen bir satış (Hzwq…, pozisyon `RgfJ…`) 51 denemedir "owed 163733 but the wallet shows 0" diye bekliyordu.
  - **Sebep:** token tarafındaki her taşıma cüzdana token'ın ~%0,1'i kadar artık bırakıyor. Kapanış satışı bu artıkları da satıyor ("fromMoves"). Ama satış cüzdanda ne varsa ondan alıyordu, aynı token'da açık başka bir kopyanın artığından da.
  - **Zincirde görülen:** 11:13 ve 11:28'deki ETCHY satışları FVevt'in artığından toplam 2.184.180 ETCHY aldı. FVevt'in satışı da 17:49'da aynı miktarı yeni ETCHY kopyasının artığından aldı.
  - **Sonuç:** zincirin sonundaki satış 1000 deneme (~7 gün) boyunca beklerdi. Bekleyen satış 1 saati geçince (`oldestSaleSec > 3600`) sağlık kontrolü kırmızıya döner. Para etkisi çok küçük.
- **Düzeltme (`mm/sale-short`):**
  - Satış, aynı token'da açık pozisyonların taşımalarda cüzdana bıraktığı token'a (`heldByOpen`) dokunmuyor.
  - Cüzdan art arda 3 okumada da boş görünürse satış `sell_short` (`missing`) kaydıyla bitiyor.
  - Taşıma işlemlerinin token farkı imza başına önbelleğe alınıyor.
  - Testler 151/151.

## 39. Taşınamayan kopyalar: Token-2022 transfer ücreti + güvenlik ağı (20 Aralık 2026, `mm/transfer-fee`)

- Kullanıcı: "bot yeniden takılmış, kökten çöz".
  - ZCAT kopyası (`CALzu…`) 18 Ara 16:35'ten itibaren 17+ saat taşınmadı.
  - 20 Ara 15:00'te açılan kopya (`HhJ1…`, havuz `EWhJZaM3…`) hiç taşınmadı; fiyat 8 bin aşağıdaydı.
  - Lider (`7df5MHYT…`, GcEZ'nin 18 Ara'da fonladığı yeni cüzdan) aynı pozisyonları taşımaya devam etti.
- **Kök sebep:** iki token da Token-2022 ve transfer ücretli (ZCAT %3, diğeri %1).
  - SDK taşımayı net miktara göre ±%1 sınırla kuruyor (`min_withdraw` / `max_deposit`, `slippagePct: 1`).
  - Net transfer cüzdana ücret kadar eksik ulaşıyor. Ücret ≥ %1 olunca program her taşımayı `ExceededAmountSlippageTolerance` (6003, `rebalance_wrapper.rs:260`) ile reddediyor.
  - Pozisyon eski "mixed" hatasında olduğu gibi tek tarafta kaldı. Bot zinciri bozmadığı için hiçbir işlem gönderilmedi (simülasyonda düştü, `rebalance_failed`).
- **Düzeltme (`packages/core/src/meteora/dlmmTx.ts`):**
  - `transferFeeBps` mint'in TransferFeeConfig uzantısını okuyor (eski/yeni ücretin büyüğü).
  - `rebalanceOne` sınırı ücret + %0,5 kadar genişletiyor (`slippageWithTransferFee`). Sınır sadece net (geri konmayan) miktara uygulandığı için maliyeti o birkaç birimin ücreti kadar.
- **Mainnet simülasyonu** (imza kontrolü kapalı, gerçek pozisyon):
  - `HhJ1…` taşıması öncesi 6003; düzeltmeyle OK (61k CU).
  - Ücretsiz token'lı `7gZt…` taşıması da OK.
- **Güvenlik ağı (yeni):** `MM_STUCK_CLOSE_MIN` (varsayılan 20 dk, 0 = kapalı).
  - Bu süre boyunca taşınamayan kopya `stuck_close` kaydıyla kapatılıyor ve token'ı satılıyor.
  - Bilinmeyen başka bir sebep çıksa da kopya saatlerce aralık dışında, yönetimsiz kalmaz.
  - 10 dk'daki `rebalance_stuck` alarmı yerinde.
- Testler: mm 152/152, core 182/182 (gerçek iki mint'in uzantı verisiyle).

## 40. Haftalık pilot raporu, 14–21 Aralık (`research/ilginc/reports/week-20261221/`)

- Zincirden (Helius, sunucu oturumu): 231 açılış, hepsi bir liderle eşleşti, kopya gecikmesi medyan 2–3 sn. 228 kapanan kopyanın neti −0,1417 SOL. Bunun 0,1397'si kapanışta dönmeyen token hesabı kirası; boş hesap kapatma bu hafta +0,164 SOL geri getirdi. **Hafta ≈ başa baş (+0,005…+0,025 SOL).** İlk dönemde kopya başına ~−2,5 mSOL idi, bu hafta kira iadeleriyle ~+0,1 mSOL.
- Kira hariç kazanan kopya 67/228, medyan ≈ 0. Kötü günler düzeltilen hatalara denk geliyor: 16 Ara ETCHY/toz zinciri, 18–19 Ara ZCAT transfer ücreti. 20 Ara kurulumundan sonra açılan 38 kopya kira hariç +0,019 SOL. Başarısız işlem oranı %4,7 (önceki dönem %7,6).
- A ailesi rotasyonları (CG1H 16 Ara, 7df5 18 Ara, G2Bu 21 Ara) otomatik takip edildi. Kayıt aracı ve gölge servis hâlâ 6Dkp dönemi cüzdanlarında; geçiş kullanıcı onayı ister.

## 42. "Lider düz grafiklere mi giriyor?" (25 Aralık 2026)

- Kullanıcının gözlemi: liderin girdiği token'larda fiyat yatay (GPRO), normal yeni token'larda sert iniş çıkış. Sunum: https://claude.ai/artifact/NsRaGhnv1qJdKrUw4KktGU (GeckoTerminal 1 dk / 5 dk mumları, SOL cinsinden).
- O anki lider **DdCbcP8MaepQ1ZA1Hv4K6hD9iudtwRW52HJjxmUAhhWL** (G2Bu'dan sonra; İbrahim'e göre ilk fonlama 23 Ara 01:19). 25 Ara 00:45'te `DU8pZTBWosfBZsATANUXBbu3kZzjsr52BWP6ZSVMnvFj`'ye döndü. 32 açık havuz, 140 SOL: 22'si büyük coin, hisse ya da LST, 10'u meme.
- Anlık ölçüm (24 Ara 23:00): liderin 9 meme havuzunda 6 saatlik fiyat aralığı medyan %12, en hacimli 13 diğer meme havuzunda %87. Son 1 saatte %3'e karşı %12. %1'lik banttan çıkış saatte 9,8'e karşı 20,5. Büyük varlıklarda fark yok (~%3).
- Ayıklama: G2Bu 21 Ara'da girişlerinin yarısını önceki 1 saatte >%10 oynamış token'lara yaptı ve bunların 14/30'undan 10 dk içinde çıktı. Düz görünen portföyün bir kısmı bu ayıklamadan geliyor.
- Pilot (14–21 Ara, 228 kopya, kira hariç): girişten önceki düzlük sonucu değiştirmiyor. Gruplar: <%3: +0,9 mSOL; %3–10: +9,2; >%10: −8,2; veri yok: −3,8. >%10 girişleri atlamak haftaya ~+0,008 SOL eklerdi.
- En büyük kazanç 2s9y (+9,35 SOL) düz değildi: tutma süresince fiyat aralığı %79, artış +%51; lot 7'den 15,7 SOL'e büyütüldü.
- Öneri: düzlük filtresi kurulmaz, 28 Aralık değerlendirmesinde tekrar bakılır.

## 43. İbrahim'in 25 Aralık cevabı (`skyspeed_20261225.zip`)

- **Lot büyütmeyi izlemek:** 7–25 Ara, A + B, en az 1 lot eklenen 231 seri. Eklenen SOL'ün getirisi +%1,4 (%95 GA −0,1…+3,2), medyan 0. En iyi 5 seri +22,9, kalan 226 seri −5,0. 2s9y çıkarılınca +%0,2. Geç kalma sorunu yok: ilk lot eklemeden önce +17,5, sonra +15,5. "Büyütülen +15,1 / diğerleri −7,1" karşılaştırması büyütmeyi olduğundan iyi gösteriyor. Öneri: sanal + üst sınır. Bizim §41 tahminimizle uyumlu (`MM_SCALE_MAX_MULT` kurulmaz).
- **2s9y:** A'da 21 Ara'ya kadar net +8,4 (kayıplar dahil). Onsuz A: 14 Ara'dan beri −0,3, 7 Ara'dan beri +3,5. B aynı token'dan +22,8.
- **B ailesi (fonlayıcı `3vc8Ym…`) sabit lota daha uygun olabilir.** Kapanmış seriler, 7–25 Ara: A 2.206 seri +9,4 SOL, B 1.188 seri +34,5. B'de büyütülmeyen seriler de artıda: +16,3. İlk lot getirisi B +%0,57 (GA +0,22…+1,03), 2s9y'siz +%0,33; A ≈ 0. İbrahim'in `data/scaleup_marginal.csv` dosyasından biz de aynı sonucu aldık. B aynı motor: açılışların 2.023/2.054'ü `round(100/bin_step)` genişlikte (bs 8'de 13 bin = JS `Math.round`). Lotlar 1 ve 10 SOL. Rotasyon: HGhR → AhWZ → Fce8 → 3yUL → 5Gk3 → DERz → 9pK9 → EeEJ → 2L2z → 664E → HbB3 → kjZz → AT98 (22 Ara 23:45) → **9NoHwmKJ7B4FcABXmopPAnb9tGdZbPj3WxoaTeu7mqdw** (24 Ara 19:21).
- **İbrahim'in soruları (öncelik 1, 2, 4):**
  1. Pilotu ya da sanal bir kopyayı B'ye (3vc8) bağlamak, A ile aynı lot ve slotla yan yana.
  2. Lider −%0,80, biz +%0,06: masraflar aynı mı, ağırlık farkı mı; seri başına eşit ağırlıkla sonuç.
  3. Gecikmenin bedeli: açılışta aktif bin farkı, kapanış satış fiyatı farkı.
  4. Büyütme kopyalama planı: başka havuzda aynı token ayrı slot mu, üst sınır, azaltma aynalanacak mı.
  5. H5'in Aralık verisinde güven aralığıyla sonucu.
  6. Açıklanamayan 0,013 SOL (bağlanamayan 182 satır).
  7. Gölge motorun tutmayan %18–24'ünün sebebi.
- 25 Ara 15:45: pilot DU8p'yi otomatik takip ediyor (son işlemleri DU8p'nin havuzlarında). Sunucudaki araştırma oturumunun girişi 25 Ara 15:46'da süresi doldu; kullanıcı 16:36'da yeniledi (geçerlilik 23 Oca 2027). Oturum `claude` kullanıcısıyla, `rc` tmux oturumunda `/home/claude/.local/bin/claude remote-control` olarak çalışıyor; giriş için `binflip`'ten root kabuğu yöntemiyle `su - claude`, sonra `/home/claude/.local/bin/claude auth login`. Bağlamı ~%94 dolu: her mesaj ~0,9M token'ı yeniden önbelleğe alıyor (liste fiyatıyla ~11 $; abonelikte kullanım hakkından düşer). **Yerine yeni sunucu oturumu açıldı (25 Ara 17:08): `session_01TR3KWgrittwewoqeH2Q6Vp` (skyspeed-sunucu-2)**, aynı bridge ortamı, salt okuma kurallarıyla. Zincir çekimleri artık ondan istenir; 28 Ara değerlendirme görevi de ona yönlendirildi.
- **KARAR (kullanıcı, 25 Ara): B ailesi pilota eklendi.** 25 Ara 15:56 UTC'de kullanıcı `.env.mm`'e `MM_LEADER_FUNDERS=GcEZ…,3vc8YmazVANcvVixBwKEA3iaAqNfxEMncDpuHeQu6vgB` ve `MM_LEADER_FUNDER_LOOKBACK_H=48` yazıp servisi yeniden kurdu (açık kopyalar vardı, `live-state.json`'dan devam). Geriye dönük taramada AT98 (fonlama 23 Ara 19:41) ve 9NoH (24 Ara 19:21) bulundu, ikisi de "şu andan" izleniyor; kopyası olmayan 6Dkp ve 7df5 bırakıldı. İzlenen: G2Bu, DdCb, DU8p, AT98, 9NoH (5 > `MM_LEADERS_MAX` 4; kopyası olan cüzdan bırakılmadığı için, kopyaları kapanınca düşer). Lot 0,1 SOL, 3 slot A ve B için ortak. Kopyalar sadece `leaderPosition` tutuyor; A/B ayrımı zincir raporunda lider cüzdanına göre yapılır.

## 44. Aile başına hak (25 Aralık 2026, `mm/family-slots`, pilota kurulmadı)

- B eklendikten sonra bugün 173 açılış `max_positions` ile atlandı; 3 hakkın 3'ü de A'daydı (lider pozisyonlarının sahibi DU8p, zincirden doğrulandı), B'den hiç kopya açılmadı. Haklar ortak olunca sık açan aile hepsini tutuyor.
- **KARAR (kullanıcı): hakları aileye göre ayır.** `MM_MAX_PER_FAMILY` (varsayılan 0 = kapalı). Aile = cüzdanın bulunduğu fon cüzdanı (`leaderDiscovery.funderOf`), elle yazılan cüzdanın ailesi kendisi. Payı dolan ailenin açılışı `open_skipped:family_max`. Kopyalar ailesini kaydeder (`live-state.json`, `open`, `position_result`'ta `family`), böylece 28 Ara raporunda A/B ayrımı kayıttan da yapılabilir. Eski kopyaların ailesi açılışta zincirden (lider pozisyonunun sahibi) okunur, dakikada bir yeniden denenir. `/health`'te `families`.
- Önerilen ayar: `MM_MAX_POSITIONS=4`, `MM_MAX_PER_FAMILY=2` (en fazla 0,4 SOL lot). Testler 154/154. `research/ilginc`'e birleştirildi (`239f08f`); kurulum kullanıcının adımı, açık kopyalar varken de yapılabilir.
