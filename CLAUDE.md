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

## 5.1 Sunucu komutları (kullanıcı kuralı)

Kullanıcıya verilen her sunucu komutu, kendi bilgisayarından doğrudan çalıştırılabilecek şekilde `ssh binflip@5.222.2.209 '…'` ile başlar (ör. `ssh binflip@5.222.2.209 'cd ~/binflip && git pull --ff-only && ./deploy/update.sh --live'`). Claude'un sunucuya ssh erişimi yok; komutu kullanıcı çalıştırır.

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

## 32. Dış teknik inceleme (27 Kasım 2026, `b47123d`) ve düzeltmeler

GitHub erişimi verilen bir geliştiricinin 9 maddelik raporu; hepsi kodda doğrulandı ve düzeltildi:
1. **DAMM V2 kısmi çekim oranı:** kalan likidite okunamazsa 0 sayılıp %100 çekim oluyordu. `DammTxBuilder.positionLiquidity` → ok / missing / error; `dammRemoveShare` sadece başarılı okumadan oran verir. Hata: olay işlenmeden atılır (hiçbir şey yazılmaz/imzalanmaz), kuyruk 5 kez dener, sonda bildirim. Hesap yoksa `leader_position_gone` (çıkış kapanış olayıyla). Olay anına ait likidite olayda yok (EvtLiquidityChange'de pozisyon likiditesi yok), işleme anında okunuyor.
2. **DLMM aralıklı çekim:** plan artık liderin çektiği aralıkları (`ranges`, her biri kendi bps'iyle, kopyanın bin'lerine kırpılmış) taşıyor; executor sadece o bin'lerden `removeRange` yapıyor (mainnet simülasyonu: 10 bin'lik dilim, 81k CU). Sınırsız aralık (remove_all, DAMM payı) tüm pozisyona. Okunamayan çekim `remove_unresolved` ile atlanıyor (eskiden %100). Çözücü DLMM `remove_liquidity`/`remove_liquidity2` bin bazlı çekimi de okuyor.
3. **Rebalance yedek yolu:** kapat-yeniden aç sadece SOL = Y havuzlarda; değilse eski pozisyon kapatılmadan durur (`rebalanceFallbackSupported`).
4. **Ekleme sınırı + elde tutulan token:** yeniden kullanılan token, sınırlanmış bütçenin token payını aşamaz; yeni SOL (`amountSol`) ve token değeri (`heldValue`) ayrı, toplamı sınırı aşmaz; fiyat yoksa yeniden kullanım yok.
5. **Flip kesintisi:** `apps/executor/src/flipSteps.ts` — çekim/ekleme adımları ilk işlemden önce kaydedilir, imzalar anında yazılır; yeniden başlarken imzalar zincirle uzlaştırılır (landed → tekrar yok, alınan token işlemden okunur; uncertain → bekle; partial → elle kontrol). Aynı pozisyonun bitmemiş flip'i varsa yeni iş onu tamamlar. Sahte zincir testleri: çekimden ve eklemeden sonra kesinti → toplam 1 çekim + 1 ekleme.
6–7. **Net varlık:** sadece canlı pozisyonlar (`accountTotals`; deneme değeri ayrı, Smart LP boyutlamasında da). Cüzdan okunamazsa `netWorth: null` + son tam değer ve saati; panel "Bakiye alınamadı" ya da "(HH:MM itibarıyla)".
8. **Bilinmeyen PnL:** `history` sadece bilinen değerleri toplar, `missing` sayar; hepsi eksikse `value: null` → grafikte kesikli kutu, takvimde "Veri eksik".
9. **Fee geçmişi** etiketi "FEES OF CLOSED POSITIONS" + açıklama (fee kapanış gününe yazılır). Günlük claim görünümü eklenmedi.

## 33. Geri flip (27 Kasım 2026)

Kullanıcı: "Fiyat %10 aşağı düştü flip yaptı, tekrar aynı yerine döndüğünde yeniden flip yapıp ilk haline dönmesi lazım."
- **Karar** (`decide`, Kademeli flip ve Dipte flip): `lastFlipActiveId` varken fiyat ondan aynı eşik kadar (aynı bin sayısı, `binsForDrop`) yükselirse ve son flip seviyesi ile aktif bin arasında tamamen SOL'e dönmüş bin'ler varsa → `{ do: "flip", kind: "back", side: "y" }`. Bu SOL bin'leri çekilir, aynı bin'lere fiyatın altına **Bid-Ask** (fiyattan uzakta daha çok) olarak geri konur; `lastFlipActiveId` = şimdiki seviye, sonraki %10 düşüş yine normal flip (ping-pong). Swap yok. Aşağı flip'lerde `side: "x"`.
- **Deneme:** `applyFlip` her iki yönü uygular (test: değer korunuyor, dokunulmamış SOL aynı, şekil Bid-Ask, sonrası tekrar flip yapabiliyor).
- **Canlı:** `flipSteps` artık taraf bilir; geri flip'te çekimden gelen SOL işlemden okunur (lamport farkı + ödenen fee + WSOL farkı), `builder.add` ile aynı bin'lere (şimdiki fiyatın altına kırpılarak) Bid-Ask eklenir. Kesinti/uzlaştırma kuralları aynı. Mainnet simülasyonu: SOL bin'lerinden çekim 74k CU, aynı bin'lere Bid-Ask ekleme 279k CU.
- Reason `back_flip`; Telegram: "geri flip yapıldı … SOL fiyatın altına ilk şekliyle (Bid-Ask) geri kondu".

## 34. TP claim edilmiş fee'leri görmüyordu (27 Kasım 2026)

Kullanıcı: Telegram'dan açılan pozisyon panelde %13,2 kârdayken (TP %10) kapanmadı. Sebep: `readLivePosition` kâra sadece claim edilmemiş fee'leri katıyordu; "Sürekli SOL'e sat" ile claim edilip satılan fee'ler (`claimed_fee_sol`) sayılmıyordu (manager ~%9,2 görüyordu). Panel ve §19 kuralı onları sayıyor. Düzeltme: `feesTakenOutLamports = claimed_fee_sol − compounded_fee_sol` (compound edilen fee zaten pozisyonun içinde, çift sayılmaz) DLMM canlı kararına, executor'ın yeniden doğrulamasına ve DAMM V2 TP/SL'ine eklendi. Test, kullanıcının değerleriyle (0,5 → 0,5459 + 0,02 claim) TP'nin tetiklendiğini doğruluyor.

## 35. Telegram pozisyon kumandası (29 Kasım 2026)

Kullanıcı: "telegrama açık pozisyon izleme ve işlem yapma kumandası yapalım". `apps/telegram/src/positions.ts` (`PositionsRemote`): `/pozlar` (`/poz`, `/positions`) canlı açık pozisyonları listeler (token adı Jupiter'den, değer, PnL %, aralık dışı uyarısı, toplam); butonla pozisyon ekranı (yatırılan, değer, PnL = değer + çekilen fee (claimed − compounded) − yatırılan, bekleyen fee, aralık, mod, TP/SL, son okuma, Solscan). İşlemler panel ile aynı yönetim kuyruğundan (`manual: true`; executor zincirden tekrar okur): Claim (SOL'e) ve Compound doğrudan; %25 / %50 azalt ve Kapat önce "Emin misin?". TP/SL: hazır seçenekler, "15/10" yaz ya da "kapalı" (pozisyona `exitRulesSaved` ile yazılır). Callback verisi `ps:` önekli, en fazla ~49 bayt (sınır 64); sihirbazın `p:` önekinden ayrı. Deneme pozisyonları listelenmez. Yerel uçtan uca test: liste, ekran, %50 azalt onay → kuyruk, TP 20/15, claim.

## 36. Portföy PnL düzeltmesi: kısmi çekimler (2 Aralık 2026)

Kullanıcı panel ile LP Agent'ı karşılaştırdı (panel: −0,93 SOL, 12 kapalı, %50; LP Agent: +0,06, 10 kapalı, %66,7). Zincir verisi (Meteora `/portfolio/total`): bot cüzdanı kapalılarda ≈ −0,017 SOL.
- **Sebep:** liderin kısmi çekimlerini aynaladığımızda (ve rebalance/taşımalarda) çekilen SOL/token hiçbir yere yazılmıyordu. PnL = son değer − yatırılanın tamamı oluyordu, yani çekilen kısım sahte zarar görünüyordu. Aynı hata TP/SL'i de etkiliyordu (kısmi çekimden sonra sahte SL riski).
- **Düzeltme:** `positions.withdrawn_sol` (migration 0016). Executor canlı remove/rebalance öncesi ve sonrası pozisyon değerini zincirden ölçer, farkı ekler (ölçülemezse NULL = bilinmiyor). PnL = değer + çekilen + (claim − compound) − yatırılan; TP/SL kararı (`feesTakenOutLamports`) da çekileni sayar. Eski etkilenen canlı pozisyonlar NULL işaretlendi → PnL "—" (tahmin edilmiyor).
- **Portföy özeti canlıda zincirden:** DLMM kapalıları Meteora'nın cüzdan verisinden (toplam PnL, kapalı sayısı, havuz bazında kazanma oranı / ort. yatırım / EV), DAMM V2 kapalıları bizim kayıtlarımızdan eklenir (`chainSummary`, `summarySource: "chain"`). Meteora erişilemezse kayıtlara düşülür. Satırlar moda göre filtrelenir (deneme ≠ canlı). Telegram `/pozlar` da çekileni gösterir.

## 37. Pozisyon defteri zincirden (2 Aralık 2026)

Kullanıcı Historical Positions'ı LP Agent'la karşılaştırdı: BRK.Bx 9LLM3T bizde −0,5 (−%100), LP Agent'ta hiç yok; CLAUDIA bizde Invested 0,5 / fee <0,01, LP Agent'ta 1,0432 / 0,0286; DPR'ler farklı.
- **Sebep:** kapanışta geri gelen para hiç kaydedilmiyordu (PnL = son ölçülen değer − yatırılan); compound/flip/rebalance eklemeleri ve bunlarla claim edilen fee'ler kayıtta eksikti; 9LLM3T zincirde hiç fonlanmamıştı.
- **Defter (`core/meteora/ledger.ts`):** pozisyon hesabının kendi işlemlerindeki program olaylarından: `AddLiquidity` → in, `RemoveLiquidity` → out, `ClaimFee2` (yoksa `ClaimFee`; claim_fee2 ikisini de aynı tutarla yayar, bir kez sayılır) → fee, `Rebalancing` → eklenen/çekilen/fee. Her tutar o işlemin aktif bin fiyatıyla SOL'e çevrilir. Compound = claim + add, birbirini götürür.
- **Eşitleme (`apps/manager/src/ledgerSync.ts`, canlı):** açık DLMM pozisyonları 2 dk'da bir, kapananlar kapanıştan 1 dk sonra bir kez; hesap başına son imzadan itibaren artımlı (`positions.ledger` jsonb, migration 0017). Eski pozisyonlar ilk turlarda kendiliğinden dolar.
- **Panel:** defter varsa Invested = Σ in, Total fee = Σ claim (+ açıkken bekleyen), PnL = değer (kapalıysa 0) + Σ out + Σ claim − Σ in. Hiç likidite girmemiş kapalı pozisyonlar listelenmez. **DPR = PnL % / gün** (LP Agent tanımı; önceden fee %).
- Doğrulama (bot cüzdanı, mainnet): EQcb8N 1,8885 / fee 0,0882 / +0,1214 (LP Agent 1,8775 / 0,0881 / +0,1203), 7dAojv 0,5000 / 0,0113 / +0,0115 (LP Agent 0,5000 / 0,0112 / +0,0111), 9LLM3T in = 0. Küçük farklar token fiyatlamasından (biz işlem anındaki bin fiyatı).
- Sınır: kapat-yeniden aç ile adres değiştiren eski pozisyonlarda sadece yeni hesap görülür (yeni taşımalar `sigs`'te tutulur). DAMM V2 için defter yok (önceki yöntem).

## 38. Çıkış (TP/SL) güvenlik düzeltmeleri (14 Aralık 2026)

Kullanıcı: "TP 0 yaptığım için açılan pozlar anında kapanıyormuş; düzelttim ama bir poz direkt %100 zarar gösterdi ve kapattı."
- **TP 0 = kapanış %0'da:** `decide()` `pnl >= 0` ile her yeni pozisyonu başabaşta kapatıyordu. Artık TP/SL/trailing için 0, negatif ya da boş = **kapalı** (`exitBps`/`normalizeExits`, `decide` içinde de). Girişler (Copy LP diyaloğu, kendi pozisyonlarım, havuz paneli, pozisyon TP/SL, Auto TP/SL, CLI) 0'ı NULL yazar. Migration 0018: açık kopyalarda kayıtlı 0, liderin güncel (0'dan büyük) ayarını alır; kalan tüm 0'lar NULL.
- **−%100 ve kapanış:** zincir okuması boş gelince (açılıştan hemen sonra RPC gecikmesi, flip ortasında token cüzdandayken) değer 0 sayılıp SL tetikleniyordu ve panele 0 yazılıyordu. Artık:
  - `decide()`: bin'lerde likidite yoksa ya da yatırılan 0 ise hiçbir şey yapmaz (çıkış da flip de yok).
  - Manager: pozisyonun işlemi sürüyorsa (`positionActivity`: 30 dk içindeki planned/submitted txs) atlar; boş okumayı panele yazmaz; açılış/son işlemden sonra 90 sn (`MANAGER_SETTLE_MS`) çıkış/flip/compound yok; bir çıkış **iki ardışık okumada** görülmeden kuyruğa girmez.
  - Executor: kapanıştan önce son yeniden kontrol aynı kurallarla; bitmemiş flip varsa (30 dk içinde) kapatmaz; kapanışta son değeri yazar.
  - DAMM V2 için aynı korumalar (0 okuma, işlem sürüyor, bekleme, iki okuma; iş kimliği dakikalık, eskiden 24 saat tekrar denenemiyordu).
- **Bilinmeyen PnL tabanı:** çekimi ölçülmemiş eski pozisyonlarda (`withdrawn_sol` NULL) TP/SL çalışmaz; zincir defteri son işlemden sonra eşitlenmişse onunla ölçülür (`pnlBasis`). Eskiden NULL 0 sayılıyordu: liderin %50 çekimi −%50 görünüp SL tetikleyebilirdi.
- **"closed_externally":** cüzdan listesinde görünmeyen pozisyon artık sadece kendi hesabı zincirde gerçekten yoksa ve 5 dakikadan eskiyse kapalı sayılır.
- **Boş kopya kapatma:** fonlanmış (`deposited_sol > 0` / `funded_at`) pozisyon asla "boş" diye kapatılmaz.
- Testler: TP/SL 0 kapalı, boş okuma −%100 değil, PnL tabanı (ölçülmüş / bilinmiyor / defter tazeliği). Migration yerelde örnek satırlarla doğrulandı.

## 39. Met Flipper'den alınan çıkış ve maliyet korumaları (14 Aralık 2026)

Kullanıcı Met Flipper'i (metflipper.xyz) inceletti, önerilen 1. grubu istedi. Hepsi varsayılan **kapalı** (en küçük flip ve compound maliyet tabanı hariç).
- **Stop after bounce** (`sl_bounce_bps`): doluysa SL dipte hemen satmaz. PnL SL'ye inince kurulur, en dibi izler, dipten bu kadar puan toparlanınca kapatır (`stop_loss_bounce`). Boşsa SL eskisi gibi hemen kapatır. Kurulma ve her yeni dip **iki ardışık okumayla** (ikisinin yükseği sayılır): tek bozuk okuma ne kurar ne dibi aşağı çeker.
- **Hard stop** (`hard_stop_bps`): bu zararda beklemeden kapanış (`hard_stop`). SL'den derin (ya da eşit) olmalı (API reddeder).
- **Out of range above** (`oor_above_minutes`): fiyat aralığın üstünde (hepsi SOL) N dk kalırsa kapanış (`out_of_range_above`); fiyat dönünce sayaç sıfırlanır. Fiyatın altından açılıp düşüş bekleyen pozisyonlar başta zaten aralığın üstündedir. DAMM V2'de yok.
- Hafıza: `positions.exit_state` (core `ExitState`: `armedLowBps`, `lastPnlBps`, `oorAboveSince`), manager her güvenilir okumada `advanceExitState` ile ilerletir (bekleme süresinde ve PnL tabanı bilinmezken ilerlemez). Executor son kontrolde aynı hafızayı kullanır, yazmaz. Üç kolon copy_settings / manual_settings / positions'ta (migration 0019); kopyaya açılışta yazılır (LP Agent TP/SL gibi).
- **En küçük flip** (`FlipParams.minFlipLamports`, varsayılan 0,02 SOL, `management_params.minFlipLamports` ile değişir): taşınacak değer altındaysa flip beklenir; referans yerinde kalır, fiyat düştükçe flip büyür.
- **Compound maliyet tabanı:** fee'ler, taşıma maliyetinin 10 katından azsa compound yok. Maliyet = 70 bin'lik parça başına 3 işlem × (5000 + öncelik ücreti × 400k CU). 0,02 SOL tabanıyla şu an sadece çok geniş pozisyonlarda ve düşük `COMPOUND_MIN_LAMPORTS` ile fark eder.
- Arayüz: Copy diyaloğu (Exit Rules), pozisyon TP/SL penceresi (kurulu SL'nin dibi ve aralık üstü saati görünür), Ayarlar → kendi pozisyonlarım, havuz paneli. Telegram `/pozlar` kuralları ve kurulu SL'yi gösterir. CLI: `--bounce 3 --hard-stop 30 --oor-above 60`.
- Met Flipper'in "150 binden geniş pozisyonda compound yok" kuralı alınmadı: onların compound'u tek `rebalance_liquidity`, bizimki parçalı; maliyet tabanı aynı işi görüyor.

## 40. Satış stilleri (14 Aralık 2026, Met Flipper'den)

Aşağı flip'te (kademeli ve dipte) token'ın nereye konacağı: `management_params.sellStyle` (kopya ayarı, kendi pozisyonlarım, havuz paneli; Telegram varsayılanı kullanır). Core `askPlacement`:
- **Above price** (varsayılan, eski davranış): fiyatın hemen üstü, çekilen kadar geniş (en az 10 bin).
- **Ladder:** parti, alındığı bin'lerin bir flip eşiği (bin cinsinden) üstüne. Her satış ≈ eşik kadar kârla, ama daha büyük tepki ister.
- **Stack to entry:** fiyatın üstünden girişe (`entry_active_bin_id`) kadar.
- **Stretch past entry:** girişin ötesine, aralık genişliğinin %25'i (en fazla 70 bin).
- Her stil fiyatın kesin üstünde, en fazla 300 bin (`MAX_ASK_BINS`). Canlıda executor kararın aralığını kullanır; fiyat o arada aralığa girdiyse aralık yukarı kaydırılır (`askAbove`). Eski ilerleme kayıtları (ask yok) eski yolla eklenir.
- Mainnet simülasyonu (bot cüzdanının gerçek pozisyonu, imza kontrolü kapalı): above price 614k CU, aralığın 11 bin üstünden boşluklu ladder 429k CU, aralığın 70 bin ötesine stretch 746k CU (ekleme 2 işleme bölündü). SDK aradaki boşluğu pozisyonu genişleterek kapatıyor; genişleyen bin'lerin rent'i iade edilir.

## 41. Uyarlanabilir kontrol sıklığı ve AUTO reopen (15 Aralık 2026)

- **Kontrol sıklığı:** manager artık `setTimeout` zinciriyle çalışıyor. Yönetilen bir havuzun aktif bin'i son turdan beri değiştiyse sonraki tur `MANAGER_FAST_TICK_MS` (varsayılan 15 sn) sonra, değişmediyse `MANAGER_TICK_MS` (30 sn) sonra. Çıkışların iki okuma onayı da hareketli piyasada 15 sn'ye iner.
- **AUTO reopen** (core `strategy/reopen.ts`, `positions.auto_reopen`, migration 0020): sadece panelden açılan pozisyonlar (havuz panelinde "AUTO reopen ×N" + Fixed/Dynamic). Bot pozisyonu **TP, trailing ya da aralık üstü süresiyle** kapatınca aynı havuzda aynı ayarlarla 1 dk sonra yeniden açılır (`manual-open` kuyruğu; acil durdurma, zarar limiti, işlem başına sınır, bakiye kontrolleri aynen). SL / hard stop / elle kapama / lider çıkışından sonra açılmaz. Fixed = ilk tutar, Dynamic = kapanıştaki değer. İş kimliği `open_reopen_<pozisyon>`: bir kapanış iki kez açamaz. Kalan tekrar pozisyon TP/SL penceresinden değiştirilir (0 = kapat); tabloda "AUTO ×N" rozeti. Canlıda executor, denemede manager kuyruğa koyar. Telegram sihirbazı sormuyor.

## 42. Token uyarıları (Token-2022) (15 Aralık 2026)

`core/solana/mintRisk.ts`: mint hesabı doğrudan okunur (spl-token bağımlılığı yok; TLV çözücü, USDC ve PYUSD'nin gerçek hesaplarıyla test edildi). **Panel/Telegram açılışında** (`manualOpen`) şunlar açılışı durdurur: permanent delegate, aktif transfer hook, varsayılan donuk hesap, transfer edilemez, durdurulmuş (pausable), gizli mint/burn, tanınmayan uzantı, tanınmayan token programı, okunamayan mint. Transfer vergisi, Ayarlar → Security → "Allow tokens with a transfer tax" (`users.prefs.allowTransferTax`, varsayılan kapalı) açık değilse durdurur. Freeze authority sadece uyarı (bildirime eklenir). Havuz sayfası aynı kontrolü gösterir (10 dk önbellek). **Kopyalar bu kontrolden geçmez** (LP Agent'la ayrışmamak için, §22).

## 43. Takvim aylık özet, Discover filtreleri, grafikte işlem işaretleri (15 Aralık 2026, Met Flipper'den)

- **PnL takvimi:** ay başlığının altında aylık özet satırı (PnL, kazanma oranı, kapanış ve flip sayısı, fee, en iyi / en kötü gün). `portfolioMath.monthStats`; API `months` (kapanışlar + onaylanmış flip işlemleri).
- **Discover filtreleri:** Min Volume 5M, Min Fee/TVL 1H, Min base fee, "New pool · older token" (havuz < 24 saat, token > 3 gün: bilinen token'a yeni likidite; satırda rozet), "Verisi eksik olanları da göster" (kapalıyken filtrelenen değeri bilinmeyen token gizlenir). Hazır ayarlar: Starter + kullanıcının kaydettikleri (tarayıcıda, `binflip.discoverPresets`).
- **Havuz grafiğinde işlem işaretleri:** son 30 günün bu havuzdaki işlemleri mumların üstünde: E = açılış, F = flip, B = geri flip, + = compound, R = rebalance, TP / SL / C = kapanış (`chartMark`). Sadece onaylanmış (denemede planlanmış) işlemler; grafiğin zaman aralığı dışındakiler çizilmez.
- **Alınmayanlar:** Pool Intel (kendi indeksleyicimiz gerekir), flip sonrası compound'un aynı rebalance'a katılması (zincir işi), Discord bildirimleri.

## 44. İlk gece canlı verisinden düzeltmeler (15 Aralık 2026)

Gece "küçükadam" kopyası 15+ aç/kapa döngüsü yaptı (pozisyonları 23 sn – 25 dk tutuyor), net ≈ −0,03 SOL; iki açılış yarıda kaldı (`partial_needs_review`) ve cüzdanda ≈ $10 satılmamış token kaldı.
- **Zap artığı:** kopya ya da panel açılışı Jupiter ile token payını alıp sonra yatırma işleminde düşerse, alınan token cüzdanda kalıyordu (hiçbir çıkış onu ölçmüyor). Artık hata yolunda `bakiye − ilk zap öncesi bakiye` ölçülür ve swap-back kuyruğuna (`<anahtar>_zapleft`) verilir (`apps/executor/src/zap.ts`, testli).
- **Yarım panel açılışı:** pozisyon hesabı oluşup yatırma düşerse kayıt `OPENING` + yatırılan 0 olarak yazılır ve 1 dk sonra boşsa kapatılıp rent geri alınır (kopyalardaki boş açılış kontrolüyle aynı).
- **Günlük limit:** yarım kalan açılış/ekleme (`partial_needs_review`) harcamaya sayılır. Limit brüt sayar: aynı sermaye gün içinde tekrar açılırsa her açılış ayrı sayılır.
- **Copy LP tablosu ve Analysis:** cüzdan bazlı PnL deneme ve canlıyı karıştırıyordu ve kapalı pozisyonda son değer − yatırılan kullanıyordu. Artık sadece çalışılan mod, PnL Portfolio ile aynı (`rowMetrics`, zincir defteri), bilinmeyen PnL ayrı sayılır (`*`). Tabloya son 7 gün: kapanan kopya, ortalama tutma süresi, ödenen ağ ücreti ve ortalama 18 dk altındaysa **High-frequency** rozeti (`copyStats`).

## 45. Arayüz yenilemesi: Overview + kenar menü (15 Aralık 2026)

Kullanıcı: "binflip arayüz, lpagentten aldık ama hala çok amatör gözüküyor. Daha kullanışlı bişey istiyorum".
- **Ana sayfa artık Overview (`/`)**, Discover `/discover`'a taşındı (§24'teki "Discover (/)" geçersiz). Overview: durum şeridi (mod, bot cüzdanı bakiyesi, girişler açık/durdu, kopyalanan cüzdan sayısı, bugünkü harcama / günlük limit çubuğu), KPI'lar (Net Worth, 7G PnL + 7 günlük çubuk, açık pozisyonlar + aralıkta olanlar, 7G fee + bekleyen), **Needs attention** (yarıda kalan açılış/ekleme, son 24 saatin başarısız işlemleri, satılamayan token, günlük limit %90+, cüzdan okunamadı, düşük bakiye, cüzdanda satılmamış token, aralık dışı pozisyon, high-frequency lider), **Recent activity** (son 14 işlem, Solscan linki), açık pozisyonlar ve kopyalanan cüzdanlar özeti. 30 sn'de bir yenilenir.
- API: `GET /v1/overview` (`apps/api/src/overview.ts`): dikkat listesi, bugünkü harcama (executor'ın günlük limit sorgusuyla aynı), son işlemler; hepsi çalışılan moda göre. Bakiye/pozisyon/lider verisi kendi uçlarından gelir.
- **Kabuk:** masaüstünde gruplu kenar menü (Overview, Portfolio, Copy LP · Market: Discover, Pools, Smart LP · Settings), altta mod kartı + Emergency stop; üst barda arama, SOL/$, hesap menüsü. 900px altında kenar menü yerine alt sekme çubuğu (Home, Portfolio, Copy, Discover, More → Pools, Smart LP, Settings, Emergency stop). Acil durdurma bandında doğrudan Resume.
- Ortak: `components/ui.tsx` (`Skeleton`, `PageSkeleton`; "Yükleniyor…" yerine), `.table-cards` (telefonda tablo satırı kart olur, `td[data-label]`), Copy LP tablosu bununla; ajan adresi kısaltıldı.
- Yerel doğrulama: `next build` + `next start` ile masaüstü/mobil ekran görüntüleri (geçici demo verisiyle, sonra silindi). Not: sandbox'ta `next dev` tarayıcıda hidrasyon yapmıyor (HMR websocket), ekran görüntüsü için üretim derlemesi kullanılmalı.
- **Güncelleme (kullanıcı, 15 Aralık 2026):** "Arayüzden Discover, Pulse ve Smart LP sekmelerini kaldır." Discover ve Smart LP sayfaları kaldırıldı; `/discover` ve `/smart-lp` artık `/pools`'a yönlendirir. Menü: Overview, Portfolio, Copy LP, Pools, Settings; telefonda Home, Portfolio, Copy, Pools, More (Settings, Emergency stop). Kodda "Pulse" adında bir sekme yoktu. API uçları (`/v1/discover`, `/v1/smart-lp`) ve manager'ın 30 dk'lık Smart LP taraması duruyor (arayüzde gösterilmiyor). küçükadam kopyalanmaya devam ediyor (kullanıcı kararı).
- **Smart LP taraması kapatıldı (kullanıcı: "onu da kapatalım"):** `SMART_LP_INTERVAL_MS` varsayılanı artık 0. `.env`'de değer verilirse açılır.
- **Pools sekmesi de kaldırıldı (kullanıcı: menüde Market altında "Discover, Pulse, Smart LP" sırasıyla duran "Pulse"; sesli mesajda "Pools" böyle yazılmış).** Menü: Overview, Portfolio, Copy LP, Settings; telefonda Home, Portfolio, Copy, Settings, More (Emergency stop). `/discover` ve `/smart-lp` artık `/`'e yönlendirir. Havuz sayfaları (`/pools/<adres>`) ve `/pools` listesi silinmedi: arama ve pozisyon linkleri hâlâ oraya gidiyor, panelden açma (Create Position) oradan hâlâ yapılabilir ama menüde yok. Overview'daki "+ New position" butonu kaldırıldı.

## 46. Yarım kalan açılışların kök nedeni: yatırma kayma toleransı (15 Aralık 2026)

Kullanıcı Overview → Needs attention'daki 16 saat / 1 gün önceki hataları sordu. Bot cüzdanının zincirdeki başarısız işlemleri (son 3 gün, 17 adet) okundu: neredeyse hepsi `ExceededBinSlippageTolerance` (6004) — `add_liquidity_by_strategy` (açılış/ekleme yatırması) ve `rebalance_liquidity`. 15 Ara 01:30 UTC ve 14 Ara 22:34 UTC'deki yarım açılışlar bunlar.
- **Sebep:** executor ve panel açılışları yatırmayı `slippagePct: 1` ile kuruyordu. SDK bunu `ceil(1 / (binStep/100))` bin'e çeviriyor: 100 bin-step havuzda **1 bin**. Hızlı memecoin'lerde (ve zap'ta kendi Jupiter alımımız fiyatı yatırmadan hemen önce ittiğinde) aktif bin 1'den fazla kayıyor, yatırma zincirde düşüyor; pozisyon hesabı ya da alınan token yarım kalıyordu.
- **Düzeltme (`apps/executor/src/deposit.ts`):** `DEPOSIT_SLIPPAGE_PCT = 5` (100 bin-step'te 5 bin, 20'de 25 bin) tüm kopya/panel açılış ve eklemelerinde. `sendRebuilding`: yatırmanın **ilk** işlemi fiyat kayması (6004/6003) ile düşerse hiçbir şeyi zincire gitmemiştir; yeni fiyattan yeniden kurulup en fazla 3 kez gönderilir. Parçalı bir yatırmanın sonraki parçası düşerse tekrar denenmez (çift yatırma olur). `sendAll` hataları `StepError(step)` ile sarıyor (mesaj aynı).
- Flip/compound eklemeleri (management) ve reshape'in 5 bin toleransı değişmedi; onlar zaten sonraki turda yeniden deneniyor.
- Needs attention: yarım kalanlar 3 gün, başarısızlar 24 saat görünür kalır.

## 47. Token adları ve kendi açılan pozisyonların yönetime alınması (15 Aralık 2026)

Kullanıcı: "geçmiş pozisyonlarda bazı coin'lerin adı gözükmüyor, kontrat adresi gözüküyor" ve "bu cüzdanı import edip Meteora'dan kendim pozisyon açıyorum; o pozisyonu otomatik yönetsin (ör. Staged Flip)".
- **Token adları:** Portfolio her token için ayrı Jupiter isteği atıyordu (yüzlerce paralel istek). Hız sınırına takılanlar ve Jupiter'in artık listelemediği ölü memecoin'ler adres olarak görünüyordu. `TokenInfoClient.getMany`: Jupiter'e 50'lik toplu sorgu, bilinmeyenler için DexScreener (`tokens/v1/solana`, 30'luk), en son da bir kez görülmüş adın hafızası (TTL'den bağımsız). Portfolio ve Overview bunu kullanıyor.
- **Manage Manual Position:** tarama bot işlemi sürerken (son 15 dk'da planned/submitted) bütün cüzdan için erteleniyordu. küçükadam sürekli kopyalandığı için kullanıcının açtığı pozisyonlar hiç alınmıyordu. Artık karar pozisyon bazında (`apps/manager/src/adopt.ts`):
  - Kayıtta olmayan pozisyon iki taramada en az 2 dk arayla görülmeli (bizim açılışlarımızın satırı onaydan saniyeler sonra yazılır).
  - Pozisyonu oluşturan işlem (hesabın en eski imzası) bizim `txs` imzalarımızdan biri olmamalı (yarıda kalan bot açılışı, kullanıcının pozisyonu sayılmaz).
  - Tarama ~2 dakikada bir yapılıyor (eskiden 5).
  - "Dışarıdan kapatıldı" kontrolü sadece o pozisyonun kendi işlemi sürerken ertelenir.
  - SOL'ün X olduğu havuzda bulunan pozisyon için bir kez bildirim gider (henüz yönetilemiyor).
- Mod/TP/SL: Settings → General → Manage Manual Position (varsayılan Staged Flip; ayar satırı yoksa da açık).

## 48. Auto-rebalance (HawkFi swapless AR) ve tek tip ayar kartları (15 Aralık 2026)

Kullanıcı: ayarlar başka bir LP aracının "Configure" ekranı gibi tek tip olsun, kolayca açılıp kapanabilsin ve ayarlanabilsin, her birinin altında Türkçe açıklama olsun. Ayrıca: "fiyat range'in üzerine çıktığında HawkFi gibi range'i fiyatın ulaştığı yere taşısın."
- **Auto-rebalance** (core `arDecision`, `FlipParams.ar`; `management_params`: `arMode` off/up/down/both, `arBufferBins`, `arCooldownMinutes`, `arShape`). HawkFi'nin "Swapless Auto-rebalance" modu: Up only / Down only / Up or Down, cooldown, buffer ve taşıma sonrası şekil. Fixed Schedule ve Swapped AR alınmadı. Varsayılan **kapalı**, her yönetim moduyla birlikte çalışır.
  - Up: fiyat aralığın `buffer` bin üstündeyse (hepsi SOL), aynı genişlikte (en fazla 300 bin) fiyatın hemen altına SOL konur.
  - Down: fiyat aralığın altındaysa (hepsi token), token fiyatın hemen üstüne konur.
  - Çıkışlar (TP/SL…) ve flip'ler önce gelir. Cooldown pozisyonun son onaylı işleminden ölçülür.
- **Canlı icra** (`apps/executor/src/management.ts` `autoRebalance`) aşamalıdır ve her aşama `txs.plan`'a yazılır:
  1. %100 çek + kapat.
  2. Yeni aralıkta boş pozisyon aç. Adres göndermeden önce kaydedilir.
  3. Yatır: up = SOL (çekilenin %99,5'i), down = gelen token.
  - Yarıda kalan işi manager 2 dk sonra devam ettirir. Çekim ortasında kalanlar "elle kontrol" olarak işaretlenir.
  - Pozisyon satırının adresi, aralığı ve girişi güncellenir; flip referansı sıfırlanır. Zincir defteri eski hesabı da okumaya devam eder.
  - Up'ta kapanışla gelen token fee'leri satılır. Down'da fiyat yeni aralığı da geçtiyse token satılır.
  - Deneme modu aynı taşımayı sanal modelde yapar.
- **Kart arayüzü** (`apps/web/components/AutomationCards.tsx`): her kural bir kart. Kartta açık/kapalı işareti (yeşil ✓ / kırmızı ✕, tıklayınca açar/kapatır), kısa kod, ad, özet ve "+" (ayarları açar) var; altında Türkçe açıklama. Kodlar: MG Management mode, AR Auto-rebalance, AC Auto-compound, TP, SL (bounce + hard stop içinde), TS Trailing stop, OR Out of range above. Kullanıldığı yerler:
  - Settings → Manage Manual Position.
  - Portfolio'da pozisyonun TP/SL rozeti → **Configure** penceresi (Discard / Save and close).
  - Kopya pozisyonlarda sadece çıkış kartları görünür; yönetim lider ayarından gelir.
- **Pozisyon başına ayar:** `PUT /v1/portfolio/positions/:id/config` (kopya olmayan DLMM pozisyonları).
  - Yönetime alınan kendi pozisyonlar artık `origin = 'manual'` ve ayarları alınırken kopyalanır (compound dahil). Sonra her pozisyon ayrı değiştirilir.
  - Manager/executor "kendi ayarı" (`own`) = lideri olmayan panel/telegram/manual pozisyonları.
- Doğrulanmadı: canlı AR mainnet simülasyonu. Parçaları (çek + kapat, boş açılış, ekleme) daha önce ayrı ayrı simüle edildi; uçtan uca zincirde denenmedi.
- Copy LP diyaloğuna AR eklenmedi (kopyalarda yönetim lider ayarından).
- **Ek (kullanıcı: "HawkFi'deki özelliklerin hepsini tek yerde birleştir"):**
  - Kartlara **RL Reshape liquidity** eklendi. Precision Hybrid modunu açar; Allowed bin movement 1–51.
  - **AA Auto-accumulate Fees** eklendi: fee'ler claim edilip SOL'e satılır ve cüzdanda birikir. Bu, mevcut `fee_mode = 'sell'` davranışıdır. AC ile aynı anda açık olmaz; ikisi aynı aralığı kullanır.
  - Kendi pozisyon ayarlarında AA `management_params.feeAccumulate` olarak tutulur. Yönetime alınan pozisyona `fee_mode` olarak geçer.
  - Kart sırası: MG, RL, AR, AC, AA, TP, SL, TS, OR.
  - **Eksik:** HawkFi'nin "AA:AC Fee Split" (fee'nin bir kısmını compound, kalanını biriktirme) kartı yok, executor desteği gerekir. HawkFi'nin Swapped AR'ı ve Fixed Schedule AR'ı da yok.
- **Kopya ayarları penceresi (kullanıcı, 15 Aralık 2026: "ayarlar ekranındaki gibi düzenli olsun, hepsi Türkçe"):** `CopyDialog` artık aynı kart düzenini kullanıyor (`SettingCard`, `AutomationCards`). Adımlar: Boyut, Çıkış kuralları, Ne kopyalanacak, Koruma, Etiket, Yönetim; butonlar Geri / İleri / Kaydet. Çıkış adımı TP/SL/TS/OR kartlarını, Yönetim adımı MG/RL/AC/AA kartlarını kullanır (AR kopyalarda yok; AA = `convert_fees_to_sol`). Otomasyon kartları her yerde Türkçe (Kâr al, Zarar durdur, İz süren stop, Aralık üstünde kapat, Otomatik aralık taşıma…); kod etiketleri (TP, SL, AR…) kalır. Telefonda adım şeridi sadece adım adlarını gösterir.
- **Önerilen değerler (kullanıcı: "alanlar 0 görünüyor, hangi değer mantıklı anlaşılmıyor"):** her kart alanının altında `Rec` ile "Önerilen: X · neden" satırı var; boş alanlarda placeholder da öneriyi gösterir. Kayıtlı değerler değişmez. Öneriler: flip %10, satış stili Fiyatın hemen üstü, RL 12 bin, AR Sadece yukarı / tampon 2 bin / bekleme 10 dk / Bid-Ask, AC/AA 60 dk, TP %10, SL %10–15, dipten tepki 3 puan, kesin zarar durdur %30, iz süren %5, aralık üstü 60 dk; kopyada boyut = net varlık oranı, sabit 0,2–0,5 SOL, işlem başı bakiyenin ~%20'si, pozisyon başı bunun ~2 katı, token tutma 1 dk / %5.
- **AR tetiği:** varsayılan tampon 0 = aktif bin aralığın 1 bin dışına çıkınca (`activeId > upper + buffer`), manager'ın sonraki turunda (15–30 sn) ve son işlemden 90 sn sonra. HawkFi swapless AR da fiyat aralık dışına çıkınca tetikler; cooldown 0 dk–24 s (dokümandaki örnek 10 dk), "Rebalance Buffer" (None/Price/Time) dokümana göre Fixed Schedule için.
- **Öneriler HawkFi'den (kullanıcı: "önerilen değerlerin tamamını HawkFi'den alalım"):** HawkFi dokümanında karşılığı olan alanlarda "Önerilen (HawkFi)" yazar: RL 34 bin (Precision Hybrid), AR yön Sadece aşağı (Heart Attack Ping Pong = bid-ask flip; Precision Hybrid + Rebalance'ta Yukarı ya da aşağı), tampon 0 bin (Up/Down modlarında HawkFi'de tampon yok), bekleme 0 dk (tüm HawkFi modelleri; genel örnek 10 dk), şekil Bid-Ask, TP %7, SL %20. Karşılığı olmayanlarda eski öneri + "HawkFi'de karşılığı yok": flip eşiği, satış stili, AC/AA aralığı (HawkFi'de aralık ayarı yok), dipten tepki, kesin zarar durdur, iz süren stop, aralık üstünde kapat ve kopya ayarlarının hepsi. Kayıtlı değerler ve açılış varsayılanları değişmedi. Değerler HawkFi'nin resmi dokümanından (hawkfi.gitbook.io); uygulama arayüzüne buradan erişim yok.

## 49. Gece incelemesi: net varlık ve PnL tutarlılığı (15 Aralık 2026)

Kullanıcı: "LP Agent'ta cüzdan 1,30 SOL, bizim panelde 0,60."
- **Net varlık zincirden:** `/v1/account` açık canlı DLMM pozisyonlarını artık kayıtlardan değil Meteora'nın cüzdan portföyünden alır (`balancesSol + unclaimedFeesSol`) ve pozisyon hesaplarının rent'ini (`getMultipleAccounts`) ekler; LP Agent'ın net varlık tanımı. DAMM V2 ve deneme satırları kayıtlardan; Meteora erişilemezse kayıtlara düşülür (`positionsSource: "chain" | "records"`). Zincir kontrolü: cüzdan 0,945 SOL + DMR pozisyonu ~0,294 + fee ~0,020 + rent 0,021 + token ~$1 ≈ 1,29 SOL (LP Agent 1,30). 0,60'ın kesin sebebi sunucuya erişim olmadan doğrulanamadı (kayıtta olmayan / değeri yazılmamış pozisyon).
- **Kartlar HawkFi değerleriyle açılır (kullanıcı: "Evet"):** TP açılınca %7, SL %20, RL 34 bin. AR açılınca HawkFi Heart Attack Ping Pong değerleri: Sadece aşağı, tampon 0, bekleme 0 dk, Bid-Ask (kullanıcı, 16 Aralık: "onlar da öyle olsun"). HawkFi'de karşılığı olmayanlar (TS %5, OR 60 dk, AC/AA 60 dk) aynı. Kayıtlı değerler değişmez; sadece kart açılınca gelen ilk değer.
- **Auto-rebalance PnL'i:** taşımada geri konmayan kısım (SOL'ün %0,5 payı, kapanışla claim edilen fee'ler, satılan token) `withdrawn_sol`'e yazılır (plan `solOut`/`tokenOut`); eskiden sahte zarar görünüp TP/SL'i etkileyebiliyordu. "opened" kaydedilip satır güncellenmeden durulursa devam ederken satır yeni adrese taşınır.
- **Fon koruması:** kapanan kopyaların zararı "son değer − yatırılan" idi; liderin kısmi çekimleri ve claim edilen fee'ler zarar sayılıyordu (yanlış tetiklenip tüm kopyaları durdurabilirdi). Artık panelle aynı: zincir defteri (kapanıştan sonra eşitlenmişse) ya da değer + çekilen + (claim − compound) − yatırılan; bilinmeyen PnL sayılmaz (core `closedPnlLamports`, testli).
- **Telegram `/durum`:** deneme ve canlı pozisyonları karıştırıyordu ve PnL'de çekileni/fee'leri saymıyordu; artık çalışılan mod + `positionView` (panelle aynı). Eski `/v1/positions` PnL %'si de `rowMetrics`.
- **Compound yatırması:** %1 kayma toleransı (100 bin-step'te 1 bin) yüzünden claim'den sonra ekleme 6004 ile düşebiliyordu; fee'ler cüzdanda kalıp kayıttan kayboluyordu. Artık `DEPOSIT_SLIPPAGE_PCT` (5) + `sendRebuilding`; yine düşerse fee'ler claim edilmiş sayılır (PnL'de kâr), token fee'leri swap-back kuyruğuna gider, kayıt `failed / compound_add_failed`, bildirim gider. Flip eklemeleri %1'de kaldı (sonraki turda zaten yeniden deneniyor, `askAbove` aralığı kaydırıyor).
- **Yeni kopya dakikalarca boş görünüyordu (kullanıcı ekran görüntüsü, ODALL kopyası: PnL/Liquidity "—", bin verisi yok, başlıkta token yerine havuz adresi; LP Agent aynı pozisyonu gösteriyordu):** manager'ın yönetim turu, aynı turda çalışan zincir defteri eşitlemesini (her seferinde 15 pozisyonun tüm işlemleri, RPC yeniden denemeleriyle) ve manuel pozisyon taramasını bekliyordu. küçükadam'ın sık aç/kapa'sıyla kapalı pozisyon kuyruğu hiç bitmiyor, hata verenler her turda yeniden deneniyordu; yeni pozisyon dakikalarca okunmuyordu (TP/SL ve flip de gecikiyordu). Artık yönetim kendi döngüsünde; tarama (2 dk) ve defter eşitlemesi (30 sn) ayrı, birbirini beklemeyen arka plan döngüleri. Eşitlemede açık pozisyonlar önce, hata veren pozisyon 1→2→4…30 dk beklemeye alınır. Token-2022 (ODALL) okuması SDK ile doğrulandı, sorun değil.
- **Geçmişte token yerine havuz adresi:** token mint'leri satıra manager'ın ilk okumasında yazılıyordu; hiç okunmamış (hızlı kapanan / manager meşgulken) pozisyonlarda yoktu. API artık eksik mint'leri DLMM havuz hesabından okur (`token_x_mint` @88, `token_y_mint` @120; ODALL havuzunda doğrulandı) ve satırlara bir kez yazar (`fillMints`).

## 50. Kapanmayan boş pozisyonlar (16 Aralık 2026)

LP Agent bot cüzdanında içi boş 2 açık pozisyon gösteriyordu (BROK `2BRctT…`, Achi `FKvhFg…`), panelde yoktu. Zincirde gerçekten açıklar: likidite 0, rent 0,0212 + 0,0406 SOL, claim edilmemiş fee ~0,046 SOL (çoğu Achi'de).
- **Sebep:** lider önce %100 çekiyor (remove), kapanışı ayrı işlemde yapıyor. Biz çekimi aynalıyoruz, kapanışta `builder.remove(close)` likidite olmadığı için doğrudan `close_position_if_empty` gönderiyordu. Program, fee varken bu talimatı **hata vermeden ama kapatmadan** geçiriyor; kayıt CLOSED oluyor, hesap zincirde kalıyordu.
- **Düzeltme:** likidite yoksa ama fee/ödül varsa SDK'nın claim + close yolu (`removeLiquidity` `shouldClaimAndClose`) kullanılır. Manager 10 dk'da bir son 7 günde CLOSED yazılmış canlı DLMM pozisyonlarının hesabını kontrol eder; hâlâ varsa bir kez bildirim gider.
- Mevcut iki pozisyonu kapatmak (claim + close, ~0,108 SOL geri gelir) zincir işlemi: kullanıcının onayı gerekir.
- Net varlık: cüzdan 1,1109 + token ~0,019 + bu iki pozisyonun rent'i 0,0618 + fee 0,0464 ≈ 1,238 SOL (panel 1,24). LP Agent 1,30: farkın ~0,029'u token hesaplarının rent'i olabilir (bizim hesap saymıyor); kalan ~0,03 zincirden açıklanamadı.
- **Temizleme komutu:** `position:close-leftover --position <adres> [--yes]` (CLI). Sadece CLOSED kayıtlı canlı DLMM pozisyonu için istek yazar (`txs` reason `leftover_cleanup`); anahtar CLI'da değil. Manager dakikada bir isteği yönetim kuyruğuna koyar; executor zincirde hesabı kontrol eder, claim + close gönderir, hesabın kapandığını doğrular, token fee'lerini satar, defteri yeniden okutur ve Telegram'a sonucu yazar. Mainnet simülasyonu (imza kontrolü kapalı): BROK 1 işlem (claim + close) → hesap kapandı; Achi geniş pozisyon 2 işlem, birleşik simülasyonda 4 claim + close → hesap kapandı.
- **Kapanmamış pozisyonları görme (kullanıcı: "görsek ve terminalden manuel kapatsak"):** `position:leftovers [--all]` bot cüzdanının zincirdeki DLMM pozisyonlarını kayıtlarla karşılaştırır; "KAYITTA KAPALI, ZİNCİRDE AÇIK" ve "KAYITTA YOK" olanları likidite / bekleyen fee / rent ile listeler ve her biri için kapatma komutunu yazar. RPC gerektiği için manager container'ında çalışır: `docker compose exec manager node packages/db/dist/cli.js position:leftovers`. `position:close-leftover` kayıtta olmayan pozisyonu da kapatabilir, ama sadece zincirde **boşsa** (likiditesi olan, kullanıcının yeni açtığı pozisyon olabilir); o zaman CLOSED bir kayıt eklenir. Yerel deneme (gerçek zincir, okuma): iki pozisyon doğru değerlerle listelendi.
- **Panelde görünmesi ve Zap out (kullanıcı: "bizde de gözüksün, LP Agent'tan niye farklı yapıyoruz"):** Portfolio → Open Positions artık kayıtta CLOSED olup zincirde hâlâ açık olan canlı DLMM pozisyonlarını da listeler (kaynak: Meteora cüzdan portföyü, LP Agent'ın gösterdiği liste). Satırda "Zincirde açık kaldı" rozeti (istek kuyruktaysa "Kapatılıyor…"); değer/fee havuzda tek pozisyon varsa Meteora'dan; Invested/PnL boş (gerçekleşen PnL zaten Historical'da, Historical'dan da çıkarılır). Satır menüsünde Details, Solscan ve **Zap out**: `POST …/action {kind:"close"}` CLOSED bir leftover için `leftover_cleanup` isteği yazar (önceki istek failed/skipped ise yeniden planned yapar) ve yönetim kuyruğuna koyar; diğer işlemler 409. Bot'un kendi yarıda kalmış açılışından kalan, kaydı hiç olmayan pozisyonlar için manager artık bir CLOSED satır (`leftover_unrecorded`) yazar ve bildirim gönderir; böylece onlar da listede görünür. Bildirimler terminal komutu yerine panel yolunu yazar; CLI komutları duruyor. Yerel uçtan uca deneme (gerçek Meteora verisi, başka bir cüzdanın açık pozisyonuyla): liste, rozet, Historical'dan çıkarma, claim 409, Zap out isteği + kuyruk, tekrar istekte çift kayıt yok. Not (16 Ara): BROK ve Achi hesapları zincirde artık kapalı.

## 51. Auto-compound / fee biriktirme süresiz (16 Aralık 2026)

Kullanıcı (sesli): "Otokompaundda HawkFi süre vermiyormuş, biz de vermeyelim. Fee'leri SOL olarak biriktir'de de öyle bir şey yok." HawkFi dokümanı (AC ve AA sayfaları) sadece "compounding / accumulation condition is met" diyor; süre ayarı ve eşik değeri yok.
- AC ve AA kartlarında süre alanı kaldırıldı; kartlar sadece aç/kapat (özet "eşik aşılınca"). Havuz panelindeki "Interval" alanı da kaldırıldı, Telegram özeti güncellendi.
- `compound_minutes` / `compound_interval_minutes` artık sadece açık/kapalı bayrağı (NULL/≤0 = kapalı); kayıtlı değerlere dokunulmadı (60 kalanlar "açık" demek).
- `shouldCompound`: süre yok. Fee'ler `COMPOUND_MIN_LAMPORTS` (0,02 SOL) ve taşıma maliyetinin 10 katını aşınca yapılır. Sadece iki compound arası 5 dk koruma (`COMPOUND_MIN_GAP_MS`, tekrar döngüsüne karşı); manager iş kimliği de 5 dk'lık dilim (eskiden aralık kadar).
- HawkFi'nin kendi eşiği dokümanda yazmıyor; bizim eşik 0,02 SOL + maliyet tabanı.

## 52. DLMM Pro kopyası (beta) (16 Aralık 2026)

Kullanıcı (sesli): "Tamam. DLMM Pro'yu da çalıştıralım artık." Program `dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n`, resmi SDK `@meteora-ag/dlmm-pro-sdk@0.1.4` (sabit sürüm).
- **Model:** bin yok, tick aralıkları var (yoğunlaştırılmış likidite, sqrt fiyat Q64.64). Pozisyon bir NFT'dir; `PositionArray` hesabı (`derivePosition(nftMint)`, olaylardaki `position`) slotlar tutar, her slot kendi likiditesi olan bir `{tick_lower_id, tick_upper_id}`. Talimatlar slotları bitmap ile seçer; `remove_position` slot sırasını değiştirebilir (`layout_version`).
- **Çözücü:** `decode.ts` (`dlmm_pro` protokolü), `actions.ts` `ProDetail`: `EvtOpenPosition`/`EvtExpandPosition` aralıkları, `EvtAddLiquidity`/`EvtRemoveLiquidity` (miktarlar + bitmap + slot likiditeleri), `remove_liquidity_by_bps` (bps + bitmap), `EvtClaimFee`, `EvtRemovePosition`, `EvtClosePosition`. Limit emirleri yok sayılır. Gerçek işlemlerle test edildi (`test/fixtures/tx/dlmm-pro-*`: ekleme, çekme, claim, kapama; SOL'ün X olduğu havuz). Gerçek bir `open_position` örneği bulunamadı (incelenen liderler pozisyonu bir kez açıp saniyede bir ekle/çek yapan botlardı).
- **Kopya kuralı (eşleme tick aralığıyla, slot numarasıyla değil):**
  - Açılış/ekleme: liderin eklediği her aralığa `liderin likiditesi × oranımız`, elimizdeki miktara sığacak şekilde (%2 pay) küçültülerek. İki taraflıysa token payı önce Jupiter ile alınır (zap). Boş açılış zincire dokunmaz; ilk fonlamada pozisyon liderin o anki aralıklarıyla açılır (`open_position` + `add_liquidity`). Bizde olmayan aralık önce `expand_position` ile eklenir.
  - Çekme: her aralık için `çekilen / (kalan + çekilen)`, kalan liderin pozisyonu işlem anında okunarak (DAMM V2 gibi). Okunamazsa olay tekrar denenir, hiçbir şey çekilmez; hesap yoksa `leader_position_gone`. Oran okunamazsa `remove_unresolved` (asla %100 sayılmaz).
  - Claim → claim. Kapama → claim + hepsini çek + `close_position` tek işlemde (rent geri gelir), çıkan token SOL'e satılır.
- **Yönetim:** DAMM V2 gibi: değer (slotların miktarları + claim edilebilir fee) ile TP/SL/trailing/hard stop, panelden claim / azalt / kapat. Flip, compound, AR yok (bin stratejileri).
- **Ayar:** Copy LP → kopya ayarları → Ne kopyalanacak → **DLMM Pro (beta)**, varsayılan kapalı (`copy_settings.copy_dlmm_pro`). Kapatılınca da açık kopyalar liderin çıkışlarını izler. **Canlı işlem ayrıca sunucuda `DLMM_PRO_LIVE=1` ister** (varsayılan 0): kapalıyken canlıda olay `dlmm_pro_live_not_supported` ("Not opened") olarak kaydedilir; deneme modunda her zaman aynalanır.
- Migration 0021: `protocol` enum'una `dlmm_pro`. Dinleyici DLMM Pro programını da izler.
- **Mainnet simülasyonu (imza kontrolü kapalı, zincire bir şey gönderilmedi):** başka bir cüzdanın SOL havuzundaki gerçek pozisyonunda claim 35k CU, aralıktan %50 çekme 42k, %30 çekme (bps) 43k, claim + hepsini çek + kapat 102k; yeni pozisyon açma + iki aralığa ekleme 124k; mevcut pozisyona yeni aralık açıp ekleme 67k. Hepsi hatasız.
- **Doğrulanmadı:** gerçek parayla hiçbir işlem; zap ile iki taraflı ekleme uçtan uca; Token-2022 transfer vergili token'lar; liderin `remove_position` ile slot sildiği durum (aralıkla eşleme bunu karşılamalı ama örnek yok); Smart Token Retention DLMM Pro'da yok.
- **Güncelleme (25 Ara):** program 18 Aralık'ta 0.2.0'a yükseltildi, SDK 0.2.0'a geçildi (bkz. §61).
- **Meteora'nın kendi kaynakları (kullanıcı: "Meteora'nın kendi paylaşımlarına bak"):** `github.com/MeteoraAg/dlmm-pro-sdk` (README, `docs.md`, CHANGELOG) okundu; docs.meteora.ag bu ortamdan erişilemedi. Bulgular:
  - Pozisyon = Token-2022 NFT + en fazla 45 slot; `expand_position` / `remove_position` `layoutVersion`'ı artırır (bizim aralıkla eşlememiz bunu karşılar). Açma/ekleme/claim akışı dokümandaki örnekle aynı.
  - `close_position` bir slotta likidite, bekleyen fee **ya da bekleyen ödül** varken `PositionIsNotEmpty` ile reddedilir. Kapanışa likidite madenciliği olan havuzlarda her ödül slotu için `claim_reward` eklendi (ödül token'ı cüzdanda kalır, satılmaz; ödüllü havuzda simüle edilmedi).
  - Ana ağda **program 0.1.0** çalışıyor (CHANGELOG: "the release deployed on mainnet"); bizim SDK 0.1.4 onunla uyumlu (bugünkü simülasyonlar). **0.2.0** (npm'de sadece `0.2.0-rc.0`) on beş talimata `pool_authority` hesabı ekliyor; "bu sürümle kurulan işlemler 0.2.0 programını ister". Meteora programı yükseltince: SDK'yı 0.2.0'a çıkar ve IDL'i güncelle. O zamana kadar bizim işlemler simülasyonda düşer (zincire bir şey gitmez). Çözücü olaylardan okuduğu için etkilenmez; kopyada mint'ler artık talimat hesaplarından değil havuz hesabından alınıyor.

## 53. Açık pozisyonda boş değer/fee/aralık (16 Aralık 2026)

Kullanıcı: BROK/SOL "Auto" kopya (`3RqqtdkGzHGDqDBHGSdvpb8JwBFVZJWe6Shrh48H2EvV`, havuz 5ouVja, 0,3 SOL) açıkken panelde Value/fee/uPnL/DPR/Range "—", üst toplamlar 0; LP Agent'ta değerler vardı. Pozisyon bizim bot cüzdanımızda: 17:51:58'de açıldı, 19:09:29'da kapandı (UTC). Kapandıktan sonra Historical doğru (zincir defteri).
- **Sebep:** açık pozisyonun değeri, fee'si, aktif bin'i sadece manager'ın okumasından yazılıyor. Manager'ın her turunda fon koruması ve DAMM V2/DLMM Pro kontrolü DLMM okumasından **önce** ve hata korumasız çalışıyordu; biri hata verirse (RPC hatası, migration'dan önce `dlmm_pro` enum sorgusu) tur tamamen düşüyor, hiçbir DLMM pozisyonu okunmuyordu: tüm değerler "—", toplamlar 0, TP/SL/flip de durur. Sunucu logu olmadan hangi hatanın olduğu doğrulanamadı.
- **Düzeltmeler:**
  - Manager: fon koruması ve DAMM V2/DLMM Pro adımı ayrı ayrı korunuyor; hata versin, DLMM pozisyonları yine okunur.
  - API yedeği: açık canlı DLMM pozisyonu hiç okunmamışsa ya da son okuma 2 dk'dan eskiyse değer + fee Meteora'nın cüzdan portföyünden (LP Agent'ın kaynağı; havuzda tek pozisyonumuz varsa), aralık havuz hesabının aktif bin'inden (`active_id` @76, `bin_step` @80; 5ouVja'da 80 doğrulandı). Sadece gösterim, DB'ye yazılmaz, karar verilmez. Satırda "Meteora verisi" rozeti.
  - Adresi boş açık kayıtlar (zincirde pozisyonumuz yok) 10 dk sonra `not_opened_on_chain` ile kapanır (boş defter, PnL 0); panelde "Zincirde yok" ve "lider …" etiketi. DLMM Pro etiketi düzeltildi.
- **Yönetim:** manager turu düşünce TP/SL/flip de çalışmıyordu; artık turun düşmesine yol açan adımlar izole. Boş/başarısız okuma karar üretmez (§38).

## 54. Kendi açılan pozisyon panelde hemen görünür (17 Aralık 2026)

Kullanıcı (sesli): "Manuel pozisyon açtım ama Open Positions'ta görünmüyor." Zincir: bot cüzdanında 16:35:07'de açılan Blanda/SOL (`C5DPxK…`, 3,49 SOL, 4 işlem; Meteora arayüzü), kullanıcı 2 dk sonra baktı. Manager kendi açmadığı pozisyonu iki taramada ≥2 dk arayla görünce yönetime alıyor (§47): panele gelmesi 4–6 dk sürebiliyordu; "Manage Manual Position" kapalıysa hiç görünmüyordu.
- API: bot cüzdanının Meteora portföyünde olup hiçbir kaydımızda olmayan pozisyonlar Open Positions'a eklenir (sadece gösterim, DB'ye yazılmaz): değer/fee havuzda tek pozisyonsa Meteora'dan. Rozet "Yeni · yönetime alınıyor" ya da (ayar kapalıysa) "Yönetilmiyor". İşlem menüsü sadece Solscan; manager yönetime alınca normal satır olur.
- Bot kopyasının satırı onaydan saniyeler sonra yazıldığı için bir kopya çok kısa süre "Yeni" görünebilir.

## 55. Yönetime alınan pozisyonda bin/aralık/geçmiş boş (17 Aralık 2026)

Kullanıcı: Blanda/SOL (`C5DPxK…`, kendi açtığı, yönetime alındı) panelde "Bin verisi yok", bileşim/aralık yok, History "Kayıt yok"; Meteora'da 180 bin, %15 token / %85 SOL. Zincirden okuma (SDK) sorunsuz: 180 bin, ~3,55 SOL.
- **Sebep:** yönetime alma satırı bin'leri, aktif bin'i, mint'leri, değeri yazmıyordu; bunlar manager'ın ilk okumasını bekliyordu. Manager okuması da gelmiyordu: RPC bağlantısında zaman aşımı yoktu, takılan tek bir istek yönetim döngüsünü süresiz durdurabiliyordu (arka plan işleri, ör. tarama, çalışmaya devam ederken). History'de bizim açılış işlemimiz olmadığı için kayıt yoktu.
- **Düzeltmeler:** yönetime alırken bin'ler, aktif bin/bin step/mint'ler, değer ve bekleyen fee hemen yazılır. `createConnection` her RPC isteğine 30 sn zaman aşımı koyar. Manager turu 5 dk'yı (`MANAGER_TICK_WATCHDOG_MS`) aşarsa bırakılır, döngü devam eder. Detay penceresi, okunmamış açık canlı DLMM pozisyonunun bin'lerini zincirden okur (sadece gösterim). History'de kendi açılan pozisyonlar için "Adopted · Bot cüzdanında bulundu, yönetime alındı" satırı.
- **Bin grafiği tek ölçek (kullanıcı: "bizim görsel hatalı"):** token tarafı ham miktarla ve kendi ölçeğiyle çiziliyordu (en yüksek token çubuğu SOL'ünkiyle aynı boyda). Artık her token bin'i SOL değerine çevrilir (`ham × (1+binStep/1e4)^binId`) ve iki taraf aynı ölçekte; ipucu token'ın SOL karşılığını gösterir. API `chart.binStep` döndürür. Blanda ile kontrol: en yüksek token bin'i ≈0,018 SOL, SOL bin'i ≈0,085 (Meteora'daki ~1/5 oranı).

## 56. Kısmi satılan token cüzdanda kalıyordu (20 Aralık 2026)

Kullanıcı: `H3GCCB2X…pump` token'ı satılmamış, zarar etmiş gibi görünüyor. Zincir: pozisyon 18 Ara 20:07 UTC'de 1,582 SOL ile açıldı, 20:17'de kapandı (1,316 SOL + 389.133 token). Swap-back Jupiter'de düştü (sebep logsuz bilinmiyor), havuz yoluna geçti; DLMM havuzu sadece 169.029 token'ı aldı (0,0959 SOL), **220.105 token (~0,095 SOL) cüzdanda kaldı.**
- **Sebep:** `swapTokenToSol` kısmi dolumlu quote kullanıyor (havuzun okunan bin array'lerindeki likidite kadar), ama swap-back kaydı bütün miktar satılmış gibi `confirmed` yazılıyordu. Kalanı tekrar deneyen olmuyordu.
- **Düzeltme:** havuz satışı kısmi dolarsa satılan kaydedilir (`plan.soldSoFar`, `solDelta` birikir), kalan `plan.remaining` olur, kayıt `tokens_left_retrying` ve aynı backoff ile tekrar denenir (Jupiter önce). Bildirim: "bir kısmı satıldı, kalanı tekrar denenecek".
- **Kalan token otomatik satılır (kullanıcı: "panelde tuş istemiyorum, satana kadar denesin"):** manager 10 dk'da bir bot cüzdanındaki token'lara bakar (`strandedTokens.ts`, iki token programı). Bir token şu koşullarda swap-back kuyruğuna verilir: bizim canlı pozisyonlarımızdan birinin mint'i, o mint'le açık pozisyon yok, son kapanıştan 30+ dk geçmiş, o token için süren satış yok, değeri ≥ 0,001 SOL (havuzun aktif fiyatıyla). Kayıt `stranded_tokens` (iş kimliği mint + gün), satılana kadar aynı backoff ile tekrar denenir, bildirim gider. Botun LP yapmadığı token'lara dokunulmaz. Panelde buton yok.
- O an Jupiter bu token için rota veriyor (Pump.fun AMM, 220.105 → ~0,0948 SOL); deploy sonrası otomatik satılır. Pozisyonun zararı: gerçekleşen −0,170 SOL (işlem ücretleri dahil), kalan token bu fiyattan satılınca ≈ −0,075 SOL.
- **Doğrulama turu (kullanıcı: "emin ol mutlaka"; token'ı kullanıcı elle sattı):** taramada Token-2022 program adresi yanlıştı (tarama her seferinde hata verip hiç çalışmayacaktı); artık core `TOKEN_2022_PROGRAM`. 1000 deneme biterse kayıt `failed / tokens_left_gave_up` olur (eskiden `planned` kalıyordu, tarama onu "satış sürüyor" sayıp token'ı bir daha satmazdı). Mint'i yazılmamış canlı DLMM kayıtlarının mint'leri havuzdan doldurulur (yoksa token "bizim değil" sayılırdı). DLMM dışı (DAMM V2 / DLMM Pro) token'ların değeri Jupiter quote'uyla. Her token ayrı hata korumalı. Kurallar saf fonksiyonlarda ve testli: `strandedCheck` (manager) ve `saleOutcome` (executor; H3GCCB2X'in gerçek rakamlarıyla). Gerçek bot cüzdanı iki token programıyla okundu: kalanların hepsi toz (eşiğin altında). Kullanıcının kendi açıp kendi kapattığı pozisyonların token'ları da (bizim kaydımızda olduğu için) 30 dk sonra satılır.

## 57. Hiçbir canlı pozisyon yönetilmiyordu (20 Aralık 2026)

Kullanıcı: "hiç bir pozisyon fliplemiyor". Sunucu logu: manager her turda her pozisyon için `live position read failed` / `Failed query: select "id" from "txs" … "updated_at" > $5`. `positionActivity` (§38, 14 Ara) tarihi ham `sql` parametresi olarak veriyordu; postgres-js ham `Date`'i serileştiremiyor (`The "string" argument must be of type string … Received an instance of Date`). Sorgu her seferinde düştü: **14 Aralık'tan beri canlı DLMM pozisyonlarında flip, TP/SL, compound, AR hiç çalışmadı**, `last_managed_at` hiç yazılmadı (panelde "Meteora verisi"). Aynı fonksiyonu kullanan executor yeniden kontrolü de etkileniyordu. Düzeltme: `gt(txs.updatedAt, date)` (kolon üzerinden, tip dönüşümü drizzle'da); manager'daki benzer sorgu da (`createdAt > …`). Yerel Postgres'te eski sorgunun hatası ve yenisinin çalıştığı doğrulandı. Kural: `sql` şablonuna `Date` verilmez, drizzle operatörü kullanılır.

## 58. Kademeli flip eski ask'ları her seferinde aşağı taşıyordu (20 Aralık 2026)

Kullanıcı: ETHCH/SOL (pozisyon `3w7sRJ…L28rgV`, havuz `9rcSPE…`, 1,58 SOL, 22:09 UTC) "range daralttı". §57 deploy'undan sonra flip'ler ilk kez çalıştı. Zincir: 22:10–23:07 arasında ~15 aşağı flip, ~6 geri flip ve birkaç compound yapıldı. 22:44'ten sonraki her aşağı flip aynı ~745k token'ı (pozisyondaki token'ın hepsi) çekip yeniden fiyatın hemen üstüne koydu: bir önceki flip'in ask'ları da her düşüşte aşağı kaydırıldı. Token pahalıdan alınıp her seferinde daha ucuza satışa konuyordu, bütün likidite fiyatın dibine sıkıştı (panelde PnL −%4, "yatırılan 9,99" flip'lerin yeniden eklemeleri sayıldığı için şişkin görünüyor).
- **Sebep:** `decide` staged flip'te token bin'lerini "aktif bin'in üstündeki tüm token-only bin'ler" olarak alıyordu. §3.1'e göre sadece fiyatın referanstan (giriş / son flip) bu yana içinden geçtiği, SOL'den token'a dönüşmüş bin'ler taşınmalı.
- **Düzeltme:** `b.id > active && b.id <= ref`. Önceki flip'in ask'larına dokunulmaz. Geri flip zaten `lastFlip < id < active` ile sınırlıydı. Test: ikinci flip ilk flip'in ask'larını yerinde bırakır (eski kodda kırmızı).

## 59. Yarım kalan flip'in token'ı kapanışta satılmıyordu (23 Aralık 2026)

Kullanıcı: "elde coin mi kalmış". Bot cüzdanında 44.814 humanso (`7bRLMF…pump`, ≈0,156 SOL). Zincir: 17:36:56 UTC'de aşağı flip token bin'lerini çekti (44.814 token cüzdana), ekleme (`rebalance_liquidity`) iki kez düştü, 17:37:54'te lider kapattı. Kapanışın swap-back'i sadece kapanıştan çıkan 188.359 token'ı sattı (bakiye farkı); flip'in cüzdanda bekleyen token'ı kaldı.
- **Düzeltme (`apps/executor/src/openFlips.ts`):** pozisyon kapanırken (lider kapanışı ve TP/SL kapanışı) bitmemiş flip kayıtları `failed / flip_abandoned_position_closed` yapılır ve çektikleri token (`plan.stage = removed`, `received`, taraf x) kapanışın token'ına eklenip birlikte satılır. Satış yine bakiyeyle sınırlı (çift satış yok). Miktarı henüz uzlaştırılmamış flip'ler §56 taramasına kalır (kapanıştan 30 dk sonra).
- Bu sefer kalan token'ı §56 taraması kapanıştan 30 dk sonra (10 dk'lık turda) otomatik satar.

## 60. "Invested" = en yüksek net sermaye (24 Aralık 2026)

Kullanıcı: PLEDGY/SOL kopyası (lider %37, bizde "%7"). Zincir: havuzda net **+0,305 SOL**, sermaye 0,5 SOL (≈ %60). Yüzde, Σ eklenen (3,50 SOL) üzerinden hesaplandığı için düşük çıkıyordu: 13 saatte ~40 flip/geri flip, her yeniden ekleme "yatırım" sayılıyordu (ETHCH 9,99 da aynı). Ağ ücretleri 116 işlemde 0,0024 SOL. LP Agent da Σ deposit kullanıyor; flip'li pozisyonlarda orada düşük görünmeye devam eder.
- **Düzeltme:** zincir defteri işlem sırasıyla `net += in − out − fee` ve `peak = max(peak, net)` tutar (`core/meteora/ledger.ts` `stepCapital`, `ledgerInvested`). Flip, geri flip ve compound net'i değiştirmez; claim edilen fee net'i düşürür. Panel (`positionMetrics`), Telegram `/pozlar` ve eski satırların TP/SL tabanı (`pnlBasis`) Invested ve PnL %'yi `peak`'e göre hesaplar; PnL tutarı aynı.
- Eski defterler (`peak` yok) aynı hesaplarla baştan yeniden okunur (`needsRebuild`; kapalılar dahil, turda 15 pozisyon). O zamana kadar Σ in kullanılır.
- TP/SL zaten `deposited_sol` ile ölçülüyordu (flip eklemeleri onu artırmaz), etkilenmedi.

## 61. DLMM Pro program yükseltmesi: boş açılan Pro kopyaları (25 Aralık 2026)

Kullanıcı: "hala pro pozları açmıyo" + panelde 8+ DLMM Pro satırı "Okunuyor…", Invested 1,56, değer 0. Zincir: Meteora DLMM Pro programını **18 Aralık 03:02 UTC'de 0.2.0'a yükseltti** (SDK 0.2.0 aynı gün npm'de). 24–25 Aralık'ta 16 kopya açılışında `open_position` (hesapları değişmedi) geçti, `add_liquidity` (0.2.0'da `pool_authority` eklendi) eski SDK yüzünden düştü: 16 boş pozisyon, her birinde ~0,012 SOL rent; bir zap alımı (~0,31 SOL token) cüzdanda. Yarım açılış kaydı **planlanan tutarı yatırılmış** sayıyordu (ACTIVE, 1,56 SOL), boş kopya kapatma da devreye girmiyordu.
- SDK `@meteora-ag/dlmm-pro-sdk` 0.2.0. Çözücü eski işlemleri de okur: değişen talimatların 0.1.0 hesap listeleri `core/meteora/dlmmProV1Accounts.ts`; `accountNamesFor` 0.2.0 düzenindeki `pool_authority` yerinde sabit PDA (`FSUXyU…`) yoksa eski listeyi kullanır.
- Yarım kalan kopya açılışı artık **boş** kaydedilir (OPENING, yatırılan 0) ve 1 dk sonra boş kopya kontrolü kuyruğa girer: boşsa kapatılır (rent geri), içinde likidite varsa ölçülen değerle ACTIVE yapılır (`markFunded`, bildirim).
- Manager canlıda her turda OPENING + yatırılan 0 + zincir adresi olan, 3 dk'dan eski kayıtları kapatma kuyruğuna koyar (kaybolan işler için).
- Migration 0022: yarım açılışı olup hiç onaylanmış ekleme/flip/compound'u olmayan canlı kayıtlar boşa çekilir → manager kapatır.
- Mainnet simülasyonu (imza kontrolü kapalı, SDK 0.2.0): boş Pro pozisyonunu kapatma 83k CU, mevcut pozisyona 0,05 SOL ekleme 55k CU.
- Zap token'ı: pozisyonlar kapanınca §56 taraması (30 dk sonra) satar.
- Not: boş veritabanında migration'ları tek seferde çalıştırmak 0016'da (aynı transaction'da yeni enum değeri) düşüyor; sunucuyu etkilemez (sırayla uygulandı).

## 62. Token tutma bildirimi döngüsü (28 Aralık 2026)

Kullanıcı: "Kafayı yedi bot". küçükadam kapanışından sonra token satıldı (06:21:34 UTC, +0,8326 SOL), ardından Telegram'a 10 sn'de bir "tutulan token erken satılıyor (lider token'ı sattı)" geldi. Zincirde başka işlem yok, para kaybı yok.
- **Sebep:** Smart Token Retention izleyicisi (`swapback.ts`, 10 sn) kuyruktaki her bekleyen swap işini "tutuluyor" sayıyordu: zaten erken satışa alınmış ya da tekrar denemesini bekleyen işler de bekleyen (delayed) iş olarak görünüyor. Liderin satış işareti (`leader_sold:<lider>:<mint>`, 10 dk) durdukça aynı işler tekrar öne alınıp her seferinde bildirim gidiyordu.
- **Düzeltme:** izleyici sadece kaydı hâlâ `planned / holding` olan satışları öne alır (`stillHolding`, testli); öne alınan iş `holding_early_sell` olur ve bir daha bildirim üretmez.
- Acil durdurma (gerekirse): `redis-cli --scan --pattern "leader_sold:*" | xargs -r redis-cli del` (redis container'ında). Token tutmayı kapatmak ya da lideri duraklatmak eski kodda döngüyü başka nedenle sürdürüyordu.
