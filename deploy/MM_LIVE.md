# SkySpeedBot (kodda `apps/mm`): küçük canlı test

**SkySpeedBot**, İlginç (BviQ) cüzdanının market-making motorunun adıdır (eski konuşma adı: Meridian). Kodda, Docker projesinde (`binflip-mm`), klasörlerde (`mm-data`) ve ayarlarda (`MM_*`) kısaltması `mm` olarak kalır.

Bu kurulum **Binflip'e dokunmaz**: ayrı klasör, ayrı Docker projesi (`binflip-mm`), ayrı cüzdan.
Postgres/Redis kullanmaz. Anahtarı girmek ve canlıya almak **senin** adımın.

## Ne yapar

- **Giriş:** BviQ (`BviQcBvn…v6eU`) yeni bir pozisyon açınca aynı havuzda kendi pozisyonunu açar. Sabit lot (`MM_LOT_SOL`), sadece SOL, aktif binin hemen altına.
- **Rebalance:** Kendi kurallarıyla, BviQ'yi beklemeden yapar: aktif bin 2 bin uzaklaşınca tek işlemde taşır, fee'yi toplar. Her işlem göndermeden önce simüle edilir; fiyat kaçtıysa işlem gönderilmez, ücret ödenmez.
- **Çıkış:** BviQ kapatınca kapatır (kapanışı kaçırırsa, liderin pozisyonunun zincirde artık olmamasından anlar). 55 dk hareketsizlik çıkışı varsayılan olarak kapalı (`MM_IDLE_EXIT_MIN`, lider bunu çoğu zaman yapmıyor). Kapanıştan çıkan token'ı Jupiter ile (yoksa havuzdan) satar.
- **Sınırlar:** en fazla `MM_MAX_POSITIONS` açık pozisyon. Cüzdanda her zaman `MM_RESERVE_SOL` kadar SOL bırakır.

## 1. Kodu ayrı klasöre al (binflip kullanıcısıyla)

```bash
ssh binflip@5.222.2.209
```

```bash
git clone --depth 1 -b research/ilginc git@github.com:Skyzeesol/binflip.git ~/binflip-mm && cd ~/binflip-mm
```

## 2. Ayarlar

Helius RPC adresini Binflip'ten kopyala (anahtar ekrana basılmaz):

```bash
grep '^SOLANA_RPC_URL=' ~/binflip/.env > .env.mm && chmod 600 .env.mm && wc -c .env.mm
```

```bash
mkdir -p keystore-mm secrets mm-data && chmod 700 keystore-mm secrets
```

Container `node` kullanıcısıyla (uid 1000) çalışır ve `keystore-mm` ile `mm-data` klasörlerine yazar. Sunucudaki kullanıcının uid'i farklıysa klasörleri ona ver:

```bash
[ "$(id -u)" = 1000 ] || sudo chown -R 1000:1000 keystore-mm mm-data
```

Bu klasörler yalnız bu projenindir. Ana `docker-compose.yml` içindeki gölge `mm` servisi artık `mm-data-shadow` kullanır. Aynı klasöre ikinci bir süreç yazmaya kalkarsa servis `another mm process ... refusing to start` diyerek başlamaz (`mm-data/mm.lock`).

## 3. İmajı derle (birkaç dakika sürer)

```bash
docker compose -f docker-compose.mm.yml build
```

## 4. Bot cüzdanını oluştur

Parolayı iki kez soracak (ekranda görünmez, en az 12 karakter). Sonunda **public adresi** yazar.

```bash
touch secrets/mm_passphrase && docker compose -f docker-compose.mm.yml run --rm -it wallet
```

Aynı parolayı servisin okuyacağı dosyaya yaz (ekranda görünmez):

```bash
read -rs -p "Parola: " P && printf %s "$P" > secrets/mm_passphrase && unset P && chmod 600 secrets/mm_passphrase && echo
```

Parolayı ve `keystore-mm/mm.json` dosyasını güvenli bir yerde **yedekle**. Kaybolursa cüzdandaki para kurtarılamaz.

## 5. Cüzdana SOL gönder

Phantom'dan, 4. adımda yazan adrese **az** gönder. Örneğin 0,5 SOL: 3 pozisyon × 0,1 SOL + 0,15 yedek + ücretler.

## 6. Canlıya al

İlk pilot **tek pozisyonla** yapılır, hareketsizlik çıkışı kapalı kalır (`MM_IDLE_EXIT_MIN=0`, varsayılan):

```bash
printf 'DRY_RUN=0\nLIVE_CONFIRMED=1\nMM_LIVE=1\nMM_LOT_SOL=0.1\nMM_MAX_POSITIONS=1\nMM_IDLE_EXIT_MIN=0\n' >> .env.mm
```

```bash
docker compose -f docker-compose.mm.yml up -d mm
```

Başlangıç kaydında `LIVE: mm will send transactions` ve `"mode":"LIVE"` satırları, cüzdan adresi ve bakiye görünmeli. Ayarlardan biri geçersizse (ör. `MM_MAX_POSITIONS=oops`) servis hiçbir şey yapmadan çıkar ve hatalı ayarı yazar:

```bash
docker compose -f docker-compose.mm.yml logs --tail 30 mm
```

`healthy` görünmesi yetmez (ilk 60 sn tolerans var). Sağlık çıktısındaki `ready` kontrolü ve `live-status.json` içindeki `ready` / `notReadyWhy` alanları, servisin yeni açılışa hazır olup olmadığını ayrıca gösterir. Servis, lider akışından ilk başarılı yanıt gelene kadar zaten yeni pozisyon açmaz; bu satırı görmeden pilota başlamış sayma:

```bash
docker compose -f docker-compose.mm.yml logs mm | grep "first successful leader read"
```

## Pilotun kabul ölçütü

Tek pozisyonda, lideri takip ederken: **taşıma** (`rebalance` / `rebalance_confirmed`), **liderin kapanışının takibi** (`close`, gerekirse `leader_position_gone`) ve **token satışı** (`sell` → `sell_done`) zincir kayıtlarıyla uzlaşmalı: her kayıttaki imzalar Solscan'de, satılan miktar kapanışta çıkan token kadar.

## İzleme

```bash
tail -f mm-data/live.$(date -u +%F).jsonl
```

| Kayıt | Anlamı |
|---|---|
| `open` | Pozisyon açıldı |
| `rebalance` | Taşındı |
| `rebalance_failed` | Fiyat kaçtı. Normaldir, bir sonraki fiyat değişiminde tekrar dener. |
| `close` | Kapandı |
| `sell` | Token satıldı |
| `open_skipped` | Açılmadı (sebep yanında yazar; `stale_data` = lider akışı ya da fiyat verisi geride, yeni açılış durduruldu) |
| `rebalance_uncertain` / `rebalance_confirmed` | Taşıma gönderildi, sonucu zincirden okunuyor / onaylandı |
| `range_from_chain` | Kayıttaki aralık zincirdekiyle düzeltildi |
| `sell_waiting_balance` | Satılacak token var ama cüzdan şimdilik 0 gösteriyor; tekrar denenir |
| `sell_short` | Satış, kendisine düşen token'ın bir kısmını cüzdanda bulamadan bitti (`missing`). Eksik kısmı aynı token'ın daha önceki bir satışı satmıştır. Aynı token'da açık pozisyonların taşımalarda cüzdana bıraktığı token (`heldByOpen`) satışa katılmaz; o token o pozisyon kapanınca satılır. Cüzdan art arda 3 okumada da boş görünürse satış biter. |
| `sell_amount` | Kapanıştan sonra satılacak miktar: `fromClose` (kapanıştan çıkan) + `fromMoves` (taşımalarda claim edilip cüzdanda kalan fee token'ları) |
| `accounts_closed` | Kullanılmayan mint'lerin boş token hesapları kapatıldı, rent (`rentLamports`) cüzdana döndü. `MM_CLOSE_EMPTY_ACCOUNTS_MIN` (varsayılan 10 dk, 0 = kapalı) |
| `leader_position_gone` | Liderin pozisyonu zincirde yok: lider kapatmış sayıldı (kaçırılan kapanış güvencesi) |
| `position_result` | Kapanan kopyanın sonucu, kendi işlemlerinden (açılış, taşımalar, hatalı taşımalar, kapanış, satışlar) okunur: `netLamports` (cüzdanın SOL değişimi), `netExRentLamports` (bu işlemlerin açtığı token hesabının kirası hariç; hesap boşalınca `accounts_closed` ile geri döner), `feeLamports`, `holdSec`, `moves`, `unsold`. `complete: false` = pozisyonun bazı işlemlerini bilmiyoruz (elle kapatıldı ya da bu sürümden önce açıldı), sayılmaz |
| `rebalance_stuck` | Pozisyonun taşınması gerekiyor ama 10 dakikadır taşınamıyor (her denemede `rebalance_dropped` / `rebalance_failed`). Sağlık kontrolü 15 dakikada kırmızıya döner. `live-status.json`: `rebalancesStuck`, `oldestRebalanceStuckSec` |
| `stuck_close` | Güvenlik ağı: `MM_STUCK_CLOSE_MIN` dakikadır (varsayılan 20, 0 = kapalı) taşınamayan kopya kapatıldı ve token'ı satışa gitti. Sebep ne olursa olsun kopya saatlerce aralık dışında, yönetimsiz kalmaz. `reason` son taşıma engelini gösterir |
| `close_continues_in_background` | Lider kapattı; kapanış `MM_CLOSE_WAIT_MS` (15 sn) içinde bitmedi, arka planda sürüyor. Lider akışı bu arada diğer işlemleri okumaya devam eder |
| `loss_limit_hit` / `loss_budget_reset` | Zarar sınırı (aşağıda) aşıldı, `STOP` yazıldı / `STOP` silindi, bütçe sıfırlandı |

### Zarar sınırı (`MM_MAX_LOSS_SOL`, varsayılan kapalı)

Kapanan kopyaların `netExRentLamports` toplamı, son devamdan beri `-MM_MAX_LOSS_SOL`'ün altına düşerse servis `mm-data/STOP` dosyasını yazar: yeni pozisyon açılmaz, açık pozisyonlar liderle kapanmaya devam eder (LP Agent'ın fon korumasıyla aynı). `STOP` silinince sayaç sıfırdan başlar. Toplam `live-status.json`'da: `realizedLamports`, `realizedPositions`, `sinceResumeLamports`. Satılmamış token'ın değeri sayılmaz.

Kapanan kopyaların gün gün özeti (zincirden çekim gerekmeden, servisin kendi kayıtlarından):

```bash
docker compose -f docker-compose.mm.yml exec mm node apps/mm/dist/results.js 7
```

## Lider cüzdanı değiştirmek / birden çok cüzdan izlemek

İlginç'in operatörü aynı anda iki bot cüzdanı kullanıyor ve zaman zaman yenilerine geçiyor (7 Aralık: BviQ → 9BeSx, HGhR → AhWZf). Yeni cüzdanları bulmak için `research/ilginc/rotation_watch.mjs` kullanılır.

- **Tek cüzdan:** `.env.mm` içinde `MM_LEADER=<adres>`.
- **Birden çok cüzdan (en fazla 4):** `MM_LEADERS=<adres1>,<adres2>`; `MM_LEADER` satırı silinir (ikisi birlikte olursa servis başlamaz).
- Her cüzdanın kaldığı yer ayrı dosyada tutulur: ilki `mm-data/leader-feed.json`, diğerleri `mm-data/leader-feed.<adresin ilk 8 harfi>.json`. Dosya içinde hangi cüzdana ait olduğu yazar; başka bir cüzdanın dosyası kullanılmaz (`.bak` olarak saklanır, o cüzdan "şu andan itibaren" izlenir). Bu yüzden cüzdan değiştirirken dosyayı elle silmek gerekmez.
- Açık pozisyon limiti (`MM_MAX_POSITIONS`) ve SOL bütçesi tüm cüzdanlar için ortaktır.
- Birden çok cüzdan izlenirken aynı havuzda en fazla bir pozisyonumuz olur (`open_skipped:same_pool`). Operatörün iki cüzdanı çoğunlukla aynı havuza aynı saniyede giriyor (8 Aralık: 9BeSx'in 63 açılışının 28'inde AhWZf de 0–2 sn içinde aynı havuzu açtı; AhWZf'nin girdiği 20 havuzun hepsi 9BeSx'te de var). Yani ikinci cüzdanı izlemek yeni havuz getirmez; asıl değeri, cüzdanlardan biri durduğunda diğerinden devam edebilmek.
- Yeni açılışlar, izlenen **bütün** cüzdanlar okunabildiğinde açılır: biri okunamazsa onun kapanışları görülemeyeceği için yeni açılış durur (`stale_data`), açık pozisyonlar yönetilmeye devam eder.
- Değişiklikten sonra servis bot boştayken yeniden başlatılır (`up -d --force-recreate mm`); başlangıç satırında `leaders` listesi görünür.

### Otomatik lider takibi (`MM_LEADER_FUNDERS`)

Operatör 1–2 günde bir yeni bot cüzdanına geçiyor (A ailesi: BviQ → 9BeSx → 6Dkp, fon cüzdanı `GcEZ…`; B ailesi: HGhR → AhWZ → Fce8 → 3yUL → 5Gk3, fon cüzdanı `3vc8…`). Geçiş her seferinde aynı: eski cüzdan açmayı bırakır, fon cüzdanı **yeni** bir cüzdana SOL gönderir, yeni cüzdan 3–26 dk sonra açmaya başlar.

```bash
printf 'MM_LEADER_FUNDERS=GcEZcxtJFj2yBHmc912ThoeEXTy1fzeSizRz8NPQqUr4\n' >> .env.mm
```

- Servis fon cüzdanının giden SOL'ünü 30 sn'de bir okur (`MM_LEADER_FUNDER_POLL_MS`). En az 0,5 SOL (`MM_LEADER_FUND_MIN_SOL`) alan ve **fonlamadan önce geçmişi olmayan** (1 saatten eski işlemi yok) bir cüzdan, fonlama işleminden itibaren lider olarak izlenmeye başlar. Eski cüzdan izlenmeye devam eder (açık kopyalarının kapanışları için).
- Fon cüzdanı adına sadece operatör imza atabildiği için başkası bu yolla lider ekleyemez. Geçmişi olan adresler (borsa, operatörün başka cüzdanları) eklenmez (`funding_rejected`).
- Bu yolla bulunan cüzdanın açılışı sadece motorun şekline uyuyorsa kopyalanır: genişlik = round(100 / bin step) (`open_not_engine_shape`).
- En fazla `MM_LEADERS_MAX` (varsayılan 4) cüzdan izlenir. Fazlası olunca, elimizde kopyası olmayan ve en uzun süredir açılış yapmayan cüzdan bırakılır (`leader_dropped`). Kopyası olan cüzdan bırakılmaz.
- Servis her açılışta fon cüzdanının son **24 saatini** de tarar (`MM_LEADER_FUNDER_LOOKBACK_H`, 0–168; 0 = eski davranış, "şu andan" başla). Servis kapalıyken ya da ilk kurulumdan önce olan bir cüzdan değişimi böylece kaçmaz (`funder_lookback`, bulunanlarda `via: "lookback"`). Geç bulunan cüzdan, fonlaması son 10 dk içinde değilse "şu andan" izlenir; eski açılışları kopyalanmaz.
- Bir cüzdan, ilk fonlamasından sonraki bir ek fonlamada reddedilmişse (o anda geçmişi vardır), geriye dönük taramada **ilk** fonlaması yine değerlendirilir.
- En az 10 dk eski bir fon işlemi 3 denemede okunamazsa (bazı RPC'ler kesinleşmiş işlem için kalıcı olarak boş dönüyor) kaydedilip atlanır (`funder_tx_unreadable`); tek bir işlem takibi durdurmaz.
- Bulunan cüzdanlar `mm-data/leader-discovery.json` dosyasında tutulur; yeniden başlatmada `.env.mm`'i değiştirmeye gerek kalmaz.
- Kayıtlar `mm-data/leaders.<gün>.jsonl`: `leader_found`, `leader_added`, `leader_dropped`, `funding_rejected`, `over_limit`, `open_not_engine_shape`, `funder_lookback`, `funder_tx_unreadable`.
- Birden çok cüzdan izlenirken aynı havuzda en fazla bir pozisyonumuz olur (yukarıda).
- Doğrulama (11 Aralık, gerçek zincir, imleçler 7 Aralık 21:00'e alınarak): 9BeSx, 6Dkp, AhWZ, Fce8, 3yUL ve 5Gk3'ün hepsi fonlandıkları işlemde bulundu; yanlış ekleme yok.

```bash
grep -h . mm-data/leaders.*.jsonl | tail -5
```

### Aile başına hak (`MM_MAX_PER_FAMILY`)

Bir **aile**, cüzdanın bulunduğu fon cüzdanıdır (`MM_LEADER_FUNDERS`; elle yazılan cüzdanın ailesi kendisidir). Haklar ortak olunca sık açılış yapan aile hepsini tutuyor (25 Aralık: 3 hakkın 3'ü A ailesinde, günde 173 açılış `max_positions` ile atlandı, B'den hiç kopya açılmadı).

```bash
printf 'MM_MAX_POSITIONS=4\nMM_MAX_PER_FAMILY=2\n' >> .env.mm
```

- Bir aile kendi payını doldurunca açılışı `open_skipped:family_max` ile atlanır; diğer ailenin hakkına girmez. Toplam yine `MM_MAX_POSITIONS`.
- Varsayılan 0 (kapalı). `MM_MAX_POSITIONS`'tan büyük olamaz; tek aile varken servis başlamaz.
- Kopyalar ailesini kaydeder (`live-state.json`, `open`, `position_result` kayıtlarında `family`). Bu ayardan önce açılmış kopyaların ailesi açılışta zincirden okunur (lider pozisyonunun sahibi → fon cüzdanı); okunamazsa dakikada bir yeniden denenir, o arada sadece toplam sınıra sayılırlar.
- `/health` durumunda `families` (aile → kopya sayısı) görünür.
- Açık kopyalar varken kurulabilir: servis `live-state.json`'dan devam eder.

## Durdurma

| Ne istiyorsun | Komut |
|---|---|
| Yeni pozisyon açmasın (açıklar yönetilmeye devam eder) | `touch mm-data/STOP` |
| **Tüm pozisyonları kapatsın ve token'ları satsın** | `touch mm-data/CLOSE_ALL` |
| Tekrar açmaya başlasın | `rm -f mm-data/STOP mm-data/CLOSE_ALL` |
| Servisi tamamen durdur (önce `CLOSE_ALL` ile kapatmayı bekle!) | aşağıya bak |

**Tamamen durdurmak:** önce `CLOSE_ALL`, sonra servisin **bu isteği gördükten sonra** yazdığı güncel kayıtta `closeAll: true` ve `idle: true` olana kadar bekle (eski bir `live-status.json`, önceki bir istek ya da istekten önce yazılmış kayıt sayılmaz). Bekleme aracı servisin içinde çalışır; 0 ile çıkarsa durdurmak güvenli, 1 ile çıkarsa durdurma:

```bash
touch mm-data/CLOSE_ALL && docker compose -f docker-compose.mm.yml exec mm node apps/mm/dist/stopwait.js 30 && docker compose -f docker-compose.mm.yml down
```

Servis yeniden başlarsa açık pozisyonları `mm-data/live-state.json` dosyasından hatırlar ve yönetmeye devam eder.
