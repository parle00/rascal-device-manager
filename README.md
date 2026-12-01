# Rascal Device Manager

Raspberry Pi tabanlı Rascal IoT cihazları için yerel, çevrimdışı çalışan cihaz yönetim paneli.

Cihaz kendi Wi-Fi ağını (`Rascal-Device`) yayınlar. Kullanıcı bu ağa bağlanıp `http://192.168.50.1` adresinden giriş yapar; çevredeki Wi-Fi ağlarını tarayıp cihazı İnternet'e bağlar, yerel erişim noktasını, bağlı cihazları ve sistemi yönetir. Panel hiçbir şekilde İnternet bağlantısına ihtiyaç duymaz.

| Katman | Teknoloji |
|---|---|
| Frontend | React 19, Vite, TypeScript, Tailwind CSS, Lucide, React Router, TanStack Query |
| Backend | Node.js, Express 5, TypeScript, SQLite (better-sqlite3), Zod |
| Çalışma | Tek Node.js servisi (API + statik build), Docker gerekmez, Pi 4 ve Pi Zero 2 W |

## Özellikler

- **Wi-Fi yönetimi:** tarama, arama, sinyale/isme göre sıralama, SSID/BSSID/sinyal/kanal/bant/güvenlik bilgisi, şifreli ve gizli ağlara bağlanma, bağlantıyı kesme, bağlantı detayları, adım adım bağlantı ilerlemesi (Connecting → Authenticating → Obtaining IP Address → Internet Available / Connected Without Internet / Incorrect Password / Network Unavailable / Connection Failed).
- **Tek radyo farkındalığı:** AP + STA aynı kanalı paylaştığı için her ağda "kanal değişimi / bant değişimi / desteklenmiyor" uyarısı. Desteklenmeyen ağlarda teknik neden ve aynı modemin desteklenen alternatif bandı (ör. 2.4 GHz SSID'si) gösterilir. Kanal değişiminde sıra: yedekle → wlan0'ı kontrollü kes → AP'yi taşı → AP/IP/DHCP doğrula → bağlan → SSID/BSSID/yeni DHCP adresi/gerçek kanal doğrula → İnternet → kalıcı kaydet.
- **AP başlangıç aşamaları (1.1.3):**
  - hostapd'nin `COUNTRY_UPDATE → DFS (CAC) → ENABLED` aşamaları ayrı bütçelerle izlenir. Yalnızca `AP-ENABLED` başarıdır.
  - Başarısız başlangıçta teşhis paketi alınır (hostapd aşamaları, regülasyon, kernel/`iw event` kayıtları; parolasız).
- **Sağlam helper zaman aşımları (1.1.3):**
  - Helper kendi süre sınırını uygular ve süreç grubunu durdurmadan ağ kilidini bırakmaz.
  - Panel önce SIGTERM gönderir; kilit meşgulse kilidi tutan raporlanır.
- **Doğrulanmış rollback:** başarısız bağlantıda önceki ağ yapılandırması (öncelikler, etkin/pasif durumları dahil) ve AP kanalı geri yüklenir; AP IP, DHCP ve önceki bağlantı doğrulanır. Doğrulanamayan rollback asla başarılı raporlanmaz.
- **Bağımsız ağ koruyucusu:** root systemd timer'ı (`rascal-network-guard`) panel çökse bile yarım kalan ağ işlemini geri alır ve yerel AP'yi ayakta tutar. Sağlık durumları: healthy / degraded / recovering / unhealthy. hostapd'nin eski kanal göstermesi AP'yi yeniden başlatmaz; fiziksel kanal (`iw`) esas alınır.
- **Dinamik kanal kontrolü (1.1.2/1.1.3):**
  - `iw phy <phy> channels`, `iw phy info` ve `iw reg get` (global + phy) ile kanal bayrakları, DFS durumu, CAC süresi ve `DFS_OFFLOAD` okunur; AP ve STA ayrı değerlendirilir.
  - **DFS, AP için deneysel ve varsayılan kapalıdır.** Gerçek Pi 4'te hostapd `COUNTRY_UPDATE`'te kaldı; `DFS_OFFLOAD` ilanı garanti sayılmaz.
  - Regülasyon değişiklikleri izlenir: country IE (ör. modemin bildirdiği CN) ve 98/99 kodları. Ülke kodu asla zorlanmaz.
  - Kanal izni bağlantının kritik aşamalarında yeniden doğrulanır.
  - Başarısız DFS kanalları karantinaya alınır ve AP son doğrulanmış güvenli kanala döner; aynı kanalda restart döngüsü olmaz.
  - Regülasyon ve radar korumaları asla devre dışı bırakılmaz. İkinci radyo için `WIFI_RADIO_MODE=dual` altyapısı korunur.
- **Güvenilir İnternet durumu (1.1.2):** IP + default route hazır olmadan "Checking…"; 2/5/10 sn ve sonra 30 sn'de bir tekrar; ağ değişince bayat sonuçlar atılır; yalnızca wlan0 üzerinden TCP/DNS/HTTPS probe'ları; saat kaynaklı TLS hataları ayrıca sınıflanır (doğrulama açık); captive portal ancak art arda probe'larla. İnternet yokluğu asla rollback'e neden olmaz.
- **Otomatik saat senkronizasyonu (1.1.2):** İnternet gelince chrony `online/refresh/burst` (hız sınırlı; restart yalnızca gerekirse). NTS kaynaklarına dokunulmaz. Dashboard'da System Time, Time Zone, NTP Status, Clock Synchronized, Last Successful Sync.
- **Aşama bazlı süre bütçeleri:** AP kanal değişimi, association, kimlik doğrulama, DHCP, İnternet kontrolü ve rollback için ayrı, ayarlanabilir süreler + tüm işlem için üst sınır. Aşama süreleri şifresiz loglanır.
- **RTC'siz saat güvenliği:** tüm süre ve deadline hesapları monotonic saat (+ boot ID) ile yapılır; NTP sıçramaları zaman aşımlarını, guard'ı, oturumları ve giriş kilidini bozmaz.
- **Kopmaya dayanıklı arayüz:** AP kanal değiştirip telefon ağdan düşse, sayfa yenilense veya 409 alınsa bile devam eden işlem takip edilir; sonsuz spinner yoktur.
- **Kayıtlı ağlar:** öncelik sıralama, otomatik bağlanma, son bağlantı tarihi, bağlan, unut. Şifreler API'den asla dönmez.
- **Access Point:** SSID, şifre, güvenlik, kanal/bant, IP, alt ağ maskesi, DHCP aralığı. Bağlantıyı kesebilecek değişiklikler için **onay penceresi + otomatik geri alma**.
- **Bağlı cihazlar:** IP, MAC, hostname, bağlantı süresi, son görülme, sinyal (bilinmeyen değerler uydurulmaz, "—" gösterilir).
- **Sistem:** cihaz bilgileri, kaynaklar, servis durumları, canlı loglar (kaynak/seviye filtresi), yeniden başlatma/kapatma (onaylı).
- **Dashboard:** cihaz, CPU/sıcaklık (mini grafik), RAM, disk, IP'ler, İnternet ve Wi-Fi durumu (ayrı ayrı), AP durumu, istemci sayısı, servisler — otomatik yenilenir.
- **Güvenlik:** scrypt parola hash, HTTP-only + SameSite=Strict oturum cookie'si, CSRF token, oturum süre sınırları, giriş rate limit, ilk girişte zorunlu parola değişimi, katı CSP, root olmayan servis + sınırlı yetkili helper. Ayrıntılar: [docs/SECURITY.md](docs/SECURITY.md).
- **Arayüz:** koyu (varsayılan) / açık tema, masaüstünde sidebar, mobilde açılır menü, skeleton/empty/error durumları, toast bildirimleri, onay diyalogları, cihaz erişilemez olduğunda otomatik toparlanma.

## Hızlı başlangıç (geliştirme, Mock Mode)

Gereksinim: Node.js **20.19+** (22 LTS önerilir).

```bash
npm install
npm run dev
```

- Arayüz: <http://localhost:5173> (Vite, `/api` isteklerini 3000'e yönlendirir)
- API: <http://127.0.0.1:3000/api>
- Geliştirme hesabı: **`admin` / `rascal-admin`** (yalnızca `NODE_ENV=development` ve `ADMIN_INITIAL_PASSWORD` boşken; production'da asla kullanılmaz)

Varsayılan mod `DEVICE_MODE=mock`'tur: hiçbir sistem komutu çalıştırılmaz, bilgisayarınızın ağına veya servislerine dokunulmaz. İsteğe bağlı ayarlar için `.env.example` dosyasını `.env` olarak kopyalayın. Demo'ları hızlandırmak için `MOCK_SPEED=5`.

Veritabanı `./data/rascal.db` dosyasındadır; sıfırlamak için sunucuyu durdurup `data/` içeriğini silin.

### Mock Mode test senaryoları

Wi-Fi ekranının altındaki "Mock Mode test scenarios" panelinde de listelenir.

| Ağ | Şifre | Sonuç |
|---|---|---|
| Rascal-Home | `rascal1234` | Bağlanır, İnternet var (kayıtlı olarak gelir, açılışta otomatik bağlanır) |
| Rascal-Office-5G | `office2024!` | 5 GHz → AP bant değiştirir, İnternet var |
| Lab-IoT | `iot-lab-2024` | WPA3-SAE, kanal değişimi |
| CoffeeCorner_Guest / Workshop-Printer | (açık) | Connected Without Internet |
| TP-Link_8A3F | `tplink8a3f` | Kimlik doğrular ama IP alamaz → Connection Failed |
| FarAway-AP | `faraway123` | Network Unavailable (taramalarda kaybolup görünebilir) |
| Neighbor-Network | bilinmiyor | Incorrect Password |
| Rascal-Hidden (gizli) | `hidden-pass` | "Hidden network" ile bağlanılır |
| TURKSAT-KABLONET-5G-hRQy | `kablonet-5g` | Kanal 100 (DFS): varsayılan olarak "Not supported here" (DFS deneysel, kapalı) + 2.4G alternatifi. `WIFI_DFS_EXPERIMENTAL=true` ile gerçek cihaz davranışı: hostapd `COUNTRY_UPDATE`'te kalır → karantina, kanal 6'ya dönüş, doğrulanmış rollback. `MOCK_DFS_START=ok` ile CAC tamamlanır, ama modem country IE'de CN bildirdiği için bağlantı sonrası kanal 100 kapanır → rollback. `MOCK_COUNTRY_IE=none` ile başarılı |
| TURKSAT-KABLONET-2.4G-hRQy | `kablonet-24` | Aynı modemin 2.4 GHz bandı (country IE: CN, 2.4 GHz'yi etkilemez); İnternet 7 sn gecikmeli → önce "Checking…", sonra "Internet available" |
| Radar-Zone-5G | — | Kanal 124: hava radarı CAC'ı (600 sn) sınırı aşar → AP için desteklenmiyor, gerekçe gösterilir |
| Corporate-WLAN | — | Desteklenmiyor (Enterprise) |
| Slow-Auth-AP | `slow-auth-1` | El sıkışma 43 sn, DHCP 20 sn → bağımsız bütçelerle başarılı (gerçek cihaz senaryosu) |
| Rollback-Fail-Test | herhangi | Incorrect Password + rollback doğrulanamaz (ROLLBACK_FAILED); bağımsız guard sonra tamamlar |
| Herhangi bir ağ | `wrongpassword` | Her zaman Incorrect Password |

`MOCK_RADIO_PROFILE=no-dfs` ile DFS offload'u olmayan bir radyo simüle edilir. `MOCK_DFS_START` (`stuck`/`ok`) ve `MOCK_COUNTRY_IE` (`CN`/`none`) gerçek cihaz bulgularını canlandırır.

Diğer simülasyonlar: AP değişikliği onaylanmazsa geri alınır; yeniden başlatma/kapatma yalnızca loglanır (bilgisayarınız etkilenmez); sistem metrikleri ve servisler gerçekçi şekilde değişir.

## Komutlar

| Komut | Açıklama |
|---|---|
| `npm run dev` | Sunucu (tsx watch) + Vite dev server |
| `npm run dev:server` / `npm run dev:client` | Ayrı ayrı |
| `npm run typecheck` | Sunucu ve istemci için TypeScript kontrolü |
| `npm test` | Tüm otomatik testler (Vitest + Supertest) |
| `npm run test:watch` | Testleri izleme modunda çalıştırır |
| `npm run build` | Typecheck + istemci build (`dist/client`) + sunucu bundle (`dist/server/index.js`) |
| `npm start` | Production modunda tek servis (`NODE_ENV=production`) |
| `npm run package` | Cihaza kopyalanacak `release/rascal-device-manager-<sürüm>.tar.gz` paketini oluşturur |

## Testler

```bash
npm test
```

17 test dosyası, 220 test. Hiçbiri cihaza erişmez; shell kütüphanesi testleri yerel bash ile, cihaz komutları sahte fonksiyonlarla çalışır:

- `auth.test.ts` — giriş/çıkış, cookie bayrakları, CSRF, cross-origin reddi, rate limit, parola değiştirme ve oturum iptali, boşta kalma süresi, production'da zorunlu parola değişimi ve rastgele ilk şifre
- `wifi.test.ts` — tarama, başarılı bağlantı ve AP kanal takibi, yanlış şifre + rollback, İnternet'siz bağlantı, ağ bulunamadı, DHCP hatası, gizli ağ, desteklenmeyen ağlar, işlem kilidi, şifrelerin yanıtlarda bulunmaması, kayıtlı ağ öncelik/otomatik bağlanma/unutma, açılışta otomatik bağlanma
- `accessPoint.test.ts` — doğrulama, onay akışı, geri alma, zaman aşımıyla otomatik geri alma, yeniden başlatma sonrası kurtarma, STA bağlıyken kanal kilidi
- `system.test.ts` — bilgi/kaynak/servis/log, güç işlemleri (simüle), standart hata zarfı, güvenlik başlıkları, istemci allowlist'i
- `connectFlow.test.ts` — kanal değiştirme sırası, normal açılış vs. açık kanal isteği, yanlış şifrede eski kayıtlı ağın korunması, öncelik/etkin durumlarının korunması, DHCP hatası, AP sağlıksızken iptal, rollback başarısızlığı + bağımsız guard, çökme sonrası kurtarma, eş zamanlılık, loglarda şifre olmaması, eski (stale) IP reddi
- `linuxProviders.test.ts` — `LinuxWifiProvider`/`LinuxAccessPointProvider` simüle edilmiş wpa_supplicant/hostapd ile: kimlik doğrulamadan önce kayıt silinmemesi, commit sırası, backup'tan geri yükleme, flush başarısızken eski IP'nin reddedilmesi, `iw` gerçek kanalı, IP/DHCP eksikken "degraded"
- `v111.test.ts` — 43 sn el sıkışma sonrası başarılı DHCP, DHCP/kimlik doğrulama bütçeleri, toplam üst sınır, aynı kanalda AP restart yapılmaması, NTP ileri/geri saat sıçramaları (guard, oturum, giriş kilidi, AP onay sayacı), reboot sonrası eski transaction ve oturumlar, hostapd/fiziksel kanal uyumsuzluğu + debounce'lu senkronizasyon, otomatik STA yeniden bağlanması, restart döngüsü engeli, guard–panel kilidi, doğrulanamayan rollback + manuel kurtarma, 409'da operation ID
- `radioPolicy.test.ts` — `iw phy`/`iw reg` ayrıştırma (BCM43455 örneği), AP/STA kanal kararı (disabled, No-IR, radar, DFS offload, `unavailable`, CAC sınırı), tek/çift radyo, aynı modem alternatifleri, saat kaynaklı TLS hatalarının sınıflanması
- `v112.test.ts` — DFS kanalında CAC'lı bağlantı ve bütçeler, CAC sırasında radar + rollback, desteklenmeyen kanalda 422 + alternatifler, gecikmeli İnternet ve kesinti tespiti, tekrar takvimi, bayat probe'ların atılması, `checkedAt`, captive portal eşiği, İnternet yokken rollback olmaması, chrony senkronizasyonu (hız sınırı, restart koşulu), kilit/işlem tutarlılığı, istek birleştirme
- `v114.test.ts` — 16 denemeli önceki açılış kaydının ağa dokunmadan kapatılması, en çok 3 deneme ve terminal durum, yeniden denemelerin aralıklı olması ve sağlıklı AP'yi kesmemesi, kurulu olmayan Wi-Fi servisinin yeniden başlatılmaması, NetworkManager tespiti (bash ile gerçek `rascal-common.sh`)
- `apNetwork.test.ts` — merkezi AP ağı (`ap-network.conf`, `HOST=ap`), eski kurulumda sessiz adres değişmemesi, eski yedeklerin eski subnet'i geri getirememesi, geçişte çift adres, uplink/AP subnet çakışması
- `v113.test.ts` — gerçek `iw phy channels`/`info` formatları, `iw reg get` 98/99, country IE ile kanal 100'ün kalkması ve doğrulanmış rollback, `COUNTRY_UPDATE` takılması → karantina + güvenli kanal + tek deneme, restart döngüsü engeli, adım sonuçlu bağımsız rollback ve "sonradan kurtarıldı", helper `--timeout` / SIGTERM / meşgul kilit (75), durum dosyaları, bash ile `rascal-common.sh` (kanal ayrıştırıcı, regülasyon, aşama takibi; yalnızca `state=ENABLED`)
- `client/operationTracking.test.ts` — API bağlantısının geçici kesilmesi, sayfa yenilendiğinde işlem kurtarma, 409 sonrası mevcut işlemin takibi, takılma (stall) eşiği, saat farkına dayanıklı geri sayım, taze kilit durumuna göre Connect, 409 sonrası kilit sorgusu, eski localStorage kayıtlarının temizlenmesi, istek zaman aşımı (mobil veri)
- `parsers.test.ts` — Linux araç çıktısı ayrıştırıcıları (wpa_cli, iw link/info, dnsmasq, hostapd, /proc, systemctl, journalctl, guard transaction)
- `security.test.ts` — CommandRunner argüman güvenliği (süreç başlatmadan), scrypt, WPA PSK test vektörü, rate limiter, kanal etkisi kuralları
- `client/*.test.ts` — paylaşılan ağ yardımcıları, bağlantı adımı hesaplama, form doğrulama, formatlama

## Proje yapısı

```
├── src/
│   ├── shared/     İstemci + sunucu ortak tipleri ve doğrulama yardımcıları
│   ├── server/     Express API (controllers, routes, services, providers, repositories, middleware, …)
│   └── client/     React uygulaması (features, components, hooks, modules)
├── tests/          Vitest testleri
├── scripts/        install.sh, update.sh, uninstall.sh, build/paketleme script'leri
├── deploy/         systemd unit, ayrıcalıklı helper, sudoers kuralı, ağ entegrasyon rehberi
└── docs/           ARCHITECTURE.md, SECURITY.md
```

Ayrıntılı mimari ve yeni modül ekleme rehberi: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## API

Tüm yanıtlar `{ success, data }` veya `{ success: false, error: { code, message, details?, requestId } }` biçimindedir. Durum değiştiren isteklerde `X-CSRF-Token` başlığı zorunludur. Uzun süren işlemler `202 { operationId }` döner ve `GET /api/operations/:id` ile izlenir.

| Metot | Yol | Açıklama |
|---|---|---|
| GET | `/api/health` | Sağlık kontrolü (public) |
| GET | `/api/meta` | Uygulama sürümü, çalışma modu, modüller (public) |
| POST | `/api/auth/login` | Giriş → oturum cookie'si + CSRF token |
| POST | `/api/auth/logout` | Çıkış |
| GET | `/api/auth/me` | Mevcut oturum |
| POST | `/api/auth/change-password` | Parola değiştir (diğer oturumları kapatır) |
| GET | `/api/dashboard/summary` | Dashboard verisi tek istekte |
| GET | `/api/wifi/status` | wlan0 bağlantı + İnternet durumu |
| GET | `/api/wifi/networks` | Son tarama sonuçları |
| POST | `/api/wifi/scan` | Tarama başlat → operation |
| POST | `/api/wifi/connect` | Bağlan → operation |
| POST | `/api/wifi/disconnect` | Bağlantıyı kes → operation |
| POST | `/api/wifi/recover/acknowledge` | `{ id }` deneme sınırında FAILED kapatılan rollback uyarısını gizle (kayıt korunur) |
| POST | `/api/wifi/recover` | Doğrulanamamış rollback sonrası bağımsız guard geri almasını şimdi çalıştır |
| GET | `/api/wifi/saved` | Kayıtlı ağlar |
| PATCH | `/api/wifi/saved/:id` | `{ autoConnect?, priority? }` |
| DELETE | `/api/wifi/saved/:id` | Ağı unut |
| GET | `/api/access-point/status` | AP durumu, yetenekler, bekleyen değişiklik |
| GET | `/api/access-point/config` | AP yapılandırması (şifresiz) |
| PATCH | `/api/access-point/config` | Yapılandırmayı değiştir → operation |
| POST | `/api/access-point/config/confirm` | Bekleyen değişikliği onayla |
| POST | `/api/access-point/config/revert` | Bekleyen değişikliği geri al |
| GET | `/api/access-point/clients` | Bağlı cihazlar |
| GET | `/api/access-point/radio[?fresh=true]` | Radyo yetenekleri: kanal bayrakları, DFS durumu/CAC, DFS offload (ilan/doğrulandı), regülasyon (global/phy, country IE), karantina, son AP başlangıcı |
| POST | `/api/access-point/radio/quarantine/clear` | `{ "channel": 100 \| "all" }` DFS karantinasını kaldır (audit) |
| GET/POST | `/api/access-point/diagnostics` | Teşhis paketlerini listele / yeni paket topla |
| GET | `/api/access-point/diagnostics/:name` | Teşhis paketini oku (parolasız, audit) |
| GET | `/api/system/info` | Cihaz bilgileri |
| GET | `/api/system/resources` | CPU, sıcaklık, RAM, disk |
| GET | `/api/system/services` | Servis durumları |
| GET | `/api/system/logs?source=&level=&limit=` | Loglar |
| GET | `/api/system/time` | Saat, saat dilimi, NTP/chrony durumu, son başarılı senkronizasyon |
| POST | `/api/system/time/sync` | Güvenli chrony senkronizasyonu iste (hız sınırlı) |
| POST | `/api/system/reboot` | `{ "confirm": true }` gerekli |
| POST | `/api/system/shutdown` | `{ "confirm": true }` gerekli |
| GET | `/api/operations[?active=true]` | Son / aktif işlemler |
| GET | `/api/operations/:id` | İşlem durumu ve geçmişi |

## Production ve deployment

> Kurulum script'leri hazırdır ancak bu projede **hiçbiri çalıştırılmamıştır**. Cihaz üzerindeki kurulum manuel yapılacaktır.

### 1. Derleme ve paketleme (geliştirme bilgisayarında)

```bash
npm ci
npm test
npm run build
npm run package        # → release/rascal-device-manager-1.1.4.tar.gz
```

Cihazda derleme yapmak isterseniz `install.sh --build` kullanılabilir (Pi Zero 2 W'da önerilmez).

### 2. Kurulum (Raspberry Pi üzerinde)

```bash
tar xzf rascal-device-manager-1.1.4.tar.gz
cd rascal-device-manager-1.1.4
sudo ./scripts/install.sh               # Linux Mode, sistem değişiklikleri KAPALI
# sudo ./scripts/install.sh --mock      # cihazda yalnızca arayüzü denemek için
# sudo ./scripts/install.sh --no-start  # servisi başlatmadan
```

Script şunları yapar: `rascal` sistem kullanıcısı, `/opt/rascal-device-manager`, `/etc/rascal-device-manager/rascal.env` (yoksa), ayrıcalıklı helper + ortak kütüphane + `helper.conf` (`ALLOW_CHANGES=false`), bağımsız `rascal-network-guard` timer'ı, doğrulanmış sudoers kuralı, systemd unit. hostapd, dnsmasq, Netplan, wpa_supplicant dosyalarına ve AP başlangıç script'lerine **dokunmaz** (güncellenmiş referans script'ler `deploy/system/` altındadır).

İlk yönetici şifresi:

```bash
sudo cat /var/lib/rascal-device-manager/initial-admin-password.txt
# veya: journalctl -u rascal-device-manager | grep -A3 "Initial administrator"
```

İlk girişte şifre değiştirilmesi zorunludur; ardından dosyayı silin.

### 3. Port 80 ve 192.168.50.1

systemd unit `AmbientCapabilities=CAP_NET_BIND_SERVICE` ile root olmadan port 80'e bağlanır. Varsayılan `rascal.env`:

```ini
HOST=ap                 # AP adresi (/etc/rascal-device-manager/ap-network.conf, varsayılan 192.168.50.1)
PORT=80
ALLOWED_CLIENT_CIDRS=ap # AP subnet'i (192.168.50.0/24)
```

Alternatifler (sysctl, iptables yönlendirme, reverse proxy) ve ayrıntılar: [deploy/network-integration.md](deploy/network-integration.md#4-port-80-ve-192168501-üzerinden-erişim).

### 4. Gerçek ağ entegrasyonunu etkinleştirme

Linux Mode kurulumdan sonra **salt-okunur** çalışır. Değişiklikleri açmadan önce [deploy/network-integration.md](deploy/network-integration.md) içindeki adımları (yönetilen hostapd kopyası, wpa_supplicant gereksinimleri, AP+STA kanal kısıtı, doğrulama listesi) uygulayın, ardından:

```bash
sudo sed -i 's/^ALLOW_CHANGES=.*/ALLOW_CHANGES=true/' /etc/rascal-device-manager/helper.conf
sudo sed -i 's/^LINUX_ALLOW_SYSTEM_CHANGES=.*/LINUX_ALLOW_SYSTEM_CHANGES=true/' /etc/rascal-device-manager/rascal.env
sudo systemctl restart rascal-device-manager
```

### 5. Güncelleme ve kaldırma

> **1.1.3 kurulu cihazlar:** [deploy/MIGRATION-1.1.4.md](deploy/MIGRATION-1.1.4.md): sonsuz rollback düzeltmesi ve AP ağının 192.168.50.1/24'e korumalı geçişi (`scripts/migrate-ap-network.sh`). **1.1.2 kurulu cihazlar:** [deploy/MIGRATION-1.1.3.md](deploy/MIGRATION-1.1.3.md) (sıfırdan kurulum gerekmez; AP script'lerinin değiştirilmesi gerekli; deneysel DFS testi dahil). **1.1.1:** [deploy/MIGRATION-1.1.2.md](deploy/MIGRATION-1.1.2.md). **1.1.0:** [deploy/MIGRATION-1.1.1.md](deploy/MIGRATION-1.1.1.md). **1.0.0:** önce [deploy/MIGRATION-1.1.md](deploy/MIGRATION-1.1.md).

```bash
sudo ./scripts/update.sh       # yeni paket dizininden; herhangi bir adım veya sağlık kontrolü başarısızsa uygulama + helper + kütüphane + guard + unit'ler + sudoers birlikte geri yüklenir
sudo ./scripts/uninstall.sh    # uygulamayı kaldırır, yapılandırma ve veriyi korur
sudo ./scripts/uninstall.sh --purge   # panel yapılandırması, veri ve kullanıcıyı da siler (ağ dosyaları korunur)
```

### Servis yönetimi

```bash
systemctl status rascal-device-manager
journalctl -u rascal-device-manager -f
sudo systemctl restart rascal-device-manager
```

## HTTP ve HTTPS

Varsayılan erişim `http://192.168.50.1`'dir: sertifika gerektirmez ve her cihazda uyarısız çalışır, ancak trafik yalnızca Wi-Fi katmanında (WPA2/WPA3) şifrelenir. HTTPS için reverse proxy (ör. Caddy `tls internal`) + `COOKIE_SECURE=true` + `TRUST_PROXY=true` kullanılabilir. Karşılaştırma ve örnek yapılandırma: [docs/SECURITY.md](docs/SECURITY.md#6-http-ile-yerel-erişim-vs-https-ile-güvenli-erişim).

## Çevrimdışı çalışma

Tüm kaynaklar build çıktısında bulunur: CDN, Google Fonts, harici script, ikon servisi veya harici görsel yoktur. Yazı tipi olarak sistem fontları kullanılır, ikonlar (Lucide) bundle'a dahildir. CSP `default-src 'self'` ile harici yüklemeleri tarayıcı seviyesinde de engeller.

## Gelecek modüller

Mimari; kamera yönetimi ve canlı görüntü, servo/GPIO, sensörler, Bluetooth, WebSocket/SignalR, cihaz güncelleme ve IoT yapılandırma modüllerinin çekirdeğe dokunmadan eklenebileceği şekilde tasarlandı (sunucu ve istemci modül kayıtları, provider arayüzleri, `EventBus`). Bkz. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#genişletilebilirlik).
