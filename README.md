# MUŞ ZAMAN MAKİNESİ

Muş ilinin yaklaşık 50 yıllık coğrafi değişimini uydu görüntüleri ve bilimsel verilerle araştıran uygulama.

- **Yıl aralığı seçimi:** Başlangıç–bitiş yılı (ör. 1985–2025). Aralıkta veri olan yıllar, statik referans yılları ve veri olmayan yıllar ayrı ayrı gösterilir (eksik yıllar uydurulmaz / enterpole edilmez).
- **Veri türleri:** Yüzey sıcaklığı, Bitki örtüsü (NDVI), Yerleşim alanları, Su kaynakları, Arazi kullanımı ve değişimi, Kar örtüsü, Diğer uydu verileri (doğal renk).
- **Harita:** NASA EOSDIS GIBS karoları, Muş il sınırı (geoBoundaries gbOpen TUR ADM1, TR-49), yakınlaştırma/uzaklaştırma, iki yılı yan yana (telefonda alt alta) karşılaştırma, noktaya tıklayıp piksel değeri okuma.
- **Yapay zekâ araştırma merkezi:** Seçilen tür + aralık için sunucu analiz motorları çalışır; sıcaklık farkları, NDVI değişimi, yerleşim büyümesi, su alanı, arazi dönüşümleri ve kar eğilimleri hesaplanır. Grafikler, tablolar, değişim haritası ve Türkçe bilimsel rapor üretilir. Raporun sayısal bölümü deterministik istatistik motorundan gelir; sunucuda dil modeli anahtarı varsa yalnızca "Değerlendirme" anlatısı LLM ile eklenir (raporda açıkça belirtilir).
- **Veri yönetimi:** `data/user/` klasöründeki kendi harita/veri dosyalarınız (50 dosyalık arşiv dahil) değiştirilmeden dizinlenir; ad ve yan dosyalardan tarih, uydu/sensör, bant ve veri türü eşleşmesi çıkarılır. WGS84 konumlu PNG/JPEG'ler haritada gösterilebilir; GeoTIFF'ler başlık bilgileriyle kataloglanır.
- **Çevrimdışı:** Karolar tarayıcı deposuna paket halinde indirilebilir; uygulama kabuğu ilk açılıştan sonra önbelleğe alınır. Service Worker yalnızca `localhost` / HTTPS güvenli bağlamında çalışır; telefonun LAN IP'si üzerinden açıldığında uygulama çevrimiçi çalışır ve sunucu disk önbelleğinden yararlanır.

## Çalıştırma

Gereksinim: Node.js 20+ (bağımlılıklar `node_modules` içinde hazır gelir).

```bash
cd mus-zaman-makinesi
npm start
# http://localhost:8090
```

Aynı Wi-Fi ağındaki telefondan açmak için sunucunun yazdırdığı ağ adresini kullanın (ör. `http://192.168.1.20:8090`). Portu değiştirmek için ortam değişkeni: `PORT=8080 npm start` (Windows PowerShell: `$env:PORT=8080; npm start`).

## Telefonda açma

**İnternetten (herhangi bir Wi-Fi'den):** <https://mecenes2012.github.io/mus-zaman-makinesi/> — hafif telefon sürümü; harita türü, uydu kaynağı ve zamanı sürükleme çalışır. Yapay zekâ analizi/rapor bu sürümde yoktur (sunucu ister).

**Aynı Wi-Fi'den (tam sürüm):** Bilgisayar ve telefon aynı ağda olmalı; `npm start` çıktısındaki adresi telefondan açın (ör. `http://192.168.1.108:8090`). Telefon bağlanamazsa Windows güvenlik duvarı 8090 portunu engelliyor olabilir: `telefon-izni.ps1` betiğini çalıştırın (yönetici onayı ister) veya `BASLAT.bat`/`npm start` ile başlatın.

## Kendi 50 harita dosyanızı ekleme

1. Dosyaları `data/user/` klasörüne kopyalayın **veya** uygulamada **Veri Yönetimi** sekmesinden yükleyin/sürükleyin (dosya başına en fazla 512 MB; var olan dosyanın üzerine asla yazılmaz).
2. **Yeniden tara** düğmesine basın ya da terminalde çalıştırın:

```bash
npm run scan
```

Dosya adında yıl/tarih ve mümkünse ürün adı (ör. `MOD13C2_ndvi_2020_07.tif`, `landsat8_lst_2015.tif`) bulundurmak eşleşmeyi güçlendirir. PNG/JPEG için world file (`.pgw/.jgw/.tfw`), `.aux.xml` veya sidecar JSON konum bilgisi varsa dosya haritada kaplama olarak gösterilebilir.

> Not: Uygulama kendi içinde gömülü örnek bilimsel veri taşımaz. Uydu verileri NASA GIBS ve NASA POWER servislerinden gerçek zamanlı çekilir; bir yıl için gerçek veri yoksa bu açıkça gösterilir.

## Çevrimdışı ön indirme (komut satırı)

Sunucu çalışırken karoları sunucu disk önbelleğine ısıtabilirsiniz (tarayıcı paketi için Çevrimdışı sekmesini kullanın):

```bash
npm run preload -- --type ndvi --start 1985 --end 2025
node scripts/preload-offline.js --type kar --start 2020 --end 2025 --dry-run
```

## İsteğe bağlı dil modeli (rapor anlatısı)

Raporların "Değerlendirme" bölümü için OpenAI uyumlu bir uç nokta tanımlanabilir. Anahtar yoksa rapor tamamen deterministik motorla üretilir ve bu durum raporda belirtilir; uygulama çalışıyormuş gibi gösterilmez.

```bash
# PowerShell
$env:OPENAI_API_KEY="sk-..."
$env:OPENAI_MODEL="gpt-4o-mini"          # isteğe bağlı
$env:OPENAI_BASE_URL="https://api.openai.com/v1"  # isteğe bağlı (OpenAI uyumlu uç nokta)
npm start
```

## Yapı

- `server.js` — HTTP sunucusu ve API; `src/` — katalog, analiz motorları, rapor, veri dizinleme
- `public/` — Türkçe arayüz (Leaflet + vanilla JS, harici CDN yok; düşük donanımlı telefonlarda hızlı)
- `data/mus.geojson` — Muş il sınırı; `data/colormaps/` — GIBS renk haritaları; `data/cache/` — karo/analiz önbelleği; `data/user/` — sizin dosyalarınız

## Bilimsel sınırlamalar

Değerler GIBS'in renklendirilmiş karolarından türetilir; mutlak değerlerden çok dönemsel farklar, yön ve mekânsal örüntüler güvenilirdir. Her ürünün zaman kapsamı farklıdır (ör. MODIS LST 2000+, IGBP 2001–2024, VIIRS Black Marble yalnızca 2012 ve 2016, OPERA yaz gözlemleri 2021–2022'de yok). Ayrıntılar her raporda "Sınırlamalar ve uyarılar" bölümünde yer alır.
