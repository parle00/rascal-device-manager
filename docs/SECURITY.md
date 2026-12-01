# Güvenlik

Bu belge Rascal Device Manager'ın güvenlik modelini ve HTTP / HTTPS üzerinden erişim arasındaki farkları açıklar.

## 1. Kimlik doğrulama ve oturum

| Konu | Uygulama |
|---|---|
| Parola saklama | `scrypt` (N=2¹⁴, r=8, p=1, 16 bayt rastgele salt, 64 bayt anahtar). Pi Zero 2 W'da < 300 ms. Format: `scrypt$N$r$p$salt$hash` |
| Zamanlama saldırısı | Bilinmeyen kullanıcı için de sahte hash doğrulanır; hata mesajı her durumda aynıdır |
| Oturum | 32 baytlık rastgele token yalnızca cookie'de; veritabanında **SHA-256 özeti** tutulur (DB sızsa bile oturum çalınamaz) |
| Cookie | `HttpOnly`, `SameSite=Strict`, `Path=/`; HTTPS'te ek olarak `Secure` ve `__Host-` öneki |
| Süre sınırları | Mutlak süre `SESSION_TTL_HOURS` (12 sa), boşta kalma `SESSION_IDLE_MINUTES` (30 dk) — **monotonic saatle** ölçülür, NTP sıçramalarından etkilenmez. Oturumlar boot'a bağlıdır; reboot sonrası tekrar giriş gerekir. Cookie'de `Expires` yoktur (cihazın RTC'siz saati tarayıcıya göre geçmişte kalabilir) |
| Oturum sayısı | Kullanıcı başına en fazla 10 oturum; parola değişikliğinde diğer tüm oturumlar kapatılır |
| Brute-force | IP **ve** kullanıcı adı başına ayrı sayaç: 15 dk'da 5 hata → 15 dk kilit (IP için 10). `429` + `Retry-After`. Monotonic: saat geri alınsa da kilit haftalarca uzamaz |
| Genel istek limiti | IP başına dakikada 600 API isteği (cihazı aşırı yükten korur) |
| İlk yönetici | Production'da sabit şifre **yoktur**: rastgele 16 karakterli şifre üretilir, `DATA_DIR/initial-admin-password.txt` (0600) dosyasına yazılır ve ilk girişte değiştirilmesi zorunludur (`PASSWORD_CHANGE_REQUIRED`) |
| Parola politikası | En az 10 karakter, harf + rakam/sembol, kullanıcı adını içeremez, eskisiyle aynı olamaz |

## 2. CSRF ve tarayıcı korumaları

Üç katmanlı koruma:

1. **Synchronizer token:** Her oturuma özel CSRF token'ı `/api/auth/login` ve `/api/auth/me` yanıtlarıyla gelir; tüm durum değiştiren isteklerde `X-CSRF-Token` başlığı zorunludur (sabit zamanlı karşılaştırma).
2. **`SameSite=Strict` cookie:** Başka sitelerden gelen isteklerde cookie gönderilmez.
3. **Origin kontrolü + JSON zorunluluğu:** `Origin` başlığı varsa `Host` ile eşleşmelidir; gövdeli istekler yalnızca `application/json` olabilir (form tabanlı CSRF'yi engeller).

Ek başlıklar (helmet): katı CSP (`default-src 'self'`, harici kaynak yok, `frame-ancestors 'none'`), `X-Content-Type-Options`, `Referrer-Policy: same-origin`, COOP/CORP. API yanıtları `Cache-Control: no-store`.

## 3. Gizli bilgilerin korunması

* Wi-Fi şifreleri **hiçbir API yanıtında dönmez.** Response DTO'ları açıkça eşlenir; repository varsayılan sorgularında `secret` kolonu seçilmez. Bu kural otomatik testlerle doğrulanır (`tests/server/wifi.test.ts`).
* WPA/WPA2 ağları için düz şifre yerine PBKDF2-SHA1 (4096 tur) ile türetilmiş 64 hex PSK saklanır ve wpa_supplicant'a bu verilir.
* AP şifresi asla geri okunmaz; arayüzde "boş bırakırsanız mevcut şifre korunur" yaklaşımı kullanılır.
* Logger `password`, `psk`, `secret`, `token`, `cookie`, `hash` anahtarlarını otomatik maskeler.
* SQLite dosyası ve veri dizini `0600` / `0700` izinleriyle oluşturulur.

## 4. Sistem komutları ve ayrıcalık ayrımı

* Node.js uygulaması root olarak çalışmaz (root ile başlatılırsa uyarı verir).
* Tüm süreç başlatma `CommandRunner` üzerinden yapılır: `spawn` + `shell: false`, mutlak yollu binary allowlist'i, her argüman için katı karakter seti (`[A-Za-z0-9_.:@/=+,-]`). Kullanıcı verisi hiçbir zaman komut satırına birleştirilmez.
* SSID'ler hex olarak, şifreler stdin ile iletilir (`ps` çıktısında görünmez).
* Ayrıcalıklı işlemler yalnızca `rascal-helper` üzerinden; helper argümanları **bağımsız olarak** yeniden doğrular, arayüz/servis adlarını ve dosya yollarını çağırandan almaz, yedekleri root'a ait ayrı bir dizinde tutar (symlink saldırısına karşı). Hiçbir helper komutu bir Wi-Fi şifresini geri okuyamaz.
* sudoers kuralı tek satırdır (`rascal ALL=(root) NOPASSWD: …/rascal-helper`); sudo-rs'in desteklemediği `!requiretty` gibi ayarlar kullanılmaz.
* Kanal override'ı, transaction ve varsayılan kanal dosyaları root'a aittir ve okunmadan önce sahiplik/izin kontrolünden geçer (`rascal_trusted_file`); panel kullanıcısı bunları sahteleyemez.
* `PrivateTmp=false` zorunludur (`wpa_cli`/`hostapd_cli` yanıt soketleri). `/tmp` paylaşımlı olduğu için diğer sandbox kısıtları (`ProtectSystem=strict`, `ProtectHome`, kernel korumaları, adres ailesi kısıtı) korunmuştur.
* (1.1.2) Salt-okuma durum sorguları (`wpa_cli`/`hostapd_cli status`, `timedatectl show`, `chronyc tracking/sources`) servis kullanıcısıyla çalıştırılabilir; bunlar allowlist'tedir ve yalnızca okuma alt komutlarıyla çağrılır. Değişiklik yapan her işlem helper'dan geçer ve audit'e yazılır.
* (1.1.2) Helper'ın `time-sync` komutu yalnızca `chronyc online/refresh/burst` ve hız sınırlı `systemctl restart chrony` çalıştırır; chrony yapılandırmasına ve NTS kaynaklarına dokunmaz, argüman almaz.
* (1.1.3) Hiçbir bileşen regülasyon alanını değiştirmez (`iw reg set` yok); country IE ile gelen kısıtlar yalnızca raporlanır. DFS, AP için deneysel ve varsayılan kapalıdır.
* (1.1.3) Helper süre sınırları: komutlar ayrı süreç grubunda çalışır; süre dolunca grup durdurulur, ağ kilidi ancak ondan sonra serbest kalır (kilit zorla kaldırılmaz). Teşhis paketleri root'a ait dizinde (0600) tutulur, parolalar çıkarılır, yalnızca helper üzerinden ve isim doğrulamasıyla okunur; okuma ve karantina kaldırma audit'e yazılır.
* (1.1.2) DFS/regülasyon: kanal izni donanımın bildirdiği bayraklara göre helper tarafında **bağımsız** olarak yeniden doğrulanır; radar algılama, CAC veya ülke kodu hiçbir koşulda devre dışı bırakılmaz ya da değiştirilmez.
* Mock Mode'da `CommandRunner` hiç yüklenmez; Linux Mode'da mutasyonlar iki ayrı anahtarla kapalıdır (`LINUX_ALLOW_SYSTEM_CHANGES`, `ALLOW_CHANGES`).

## 5. Ağ seviyesi

* Production'da `HOST=ap` (AP adresi, `ap-network.conf`'tan; varsayılan 192.168.50.1): panel yalnızca yerel AP arayüzünde dinler. `wlan0` ile bağlanılan ev/ofis ağından erişilemez.
* `ALLOWED_CLIENT_CIDRS=ap` (AP subnet'i, 192.168.50.0/24): uygulama seviyesinde ikinci kontrol.
* (1.1.4) Uplink ağı AP subnet'iyle çakışırsa bağlantı `subnet_conflict` ile reddedilir ve geri alınır; aynı subnet'e iki rota hem yerel erişimi hem uplink'i bozar.
* Panel hiçbir harici kaynağa bağımlı değildir (CDN, font, ikon servisi yok). Tek dış bağlantılar, Linux Mode'da İnternet erişimini test eden ve yalnızca wlan0 üzerinden gönderilen probe'lardır (`INTERNET_PROBES`: TCP, DNS, isteğe bağlı HTTPS — sertifika doğrulaması asla kapatılmaz; saat kaynaklı sertifika hataları ayrı raporlanır).

## 6. HTTP ile yerel erişim vs. HTTPS ile güvenli erişim

Varsayılan kurulum `http://192.168.50.1` kullanır. Bu bilinçli bir tercihtir; farkları aşağıdadır.

### HTTP (varsayılan)

| | |
|---|---|
| Şifreleme | Uygulama katmanında yok. Trafik yalnızca Wi-Fi katmanında (WPA2/WPA3) şifrelenir |
| Kimler okuyabilir? | **Açık AP:** menzildeki herkes. **WPA2-PSK:** AP şifresini bilen ve el sıkışmayı yakalayan diğer istemciler başkalarının trafiğini çözebilir. **WPA3-SAE:** istemci başına anahtar, diğer istemciler çözemez |
| Risk | Giriş şifresi ve oturum cookie'si aynı AP'deki kötü niyetli bir istemci tarafından görülebilir |
| Avantaj | Sertifika yönetimi yok, tarayıcı uyarısı yok, her cihazda anında çalışır, İnternet gerektirmez |
| Tarayıcı | Bazı API'ler "secure context" ister (ör. Clipboard, Service Worker); panel bunlara bağımlı değildir |

**HTTP ile kullanırken öneriler:** AP'yi WPA2/WPA3 veya WPA3 ile koruyun ve güçlü bir AP şifresi kullanın; AP'ye yalnızca güvenilen cihazları bağlayın; panel parolasını AP şifresinden farklı tutun.

### HTTPS

| | |
|---|---|
| Şifreleme | Uçtan uca TLS; aynı AP'deki diğer istemciler trafiği okuyamaz |
| Sertifika sorunu | `192.168.50.1` gibi özel IP'ler veya `.local` adlar için genel bir CA sertifika vermez. Seçenekler: (a) cihazda üretilen kendinden imzalı sertifika — ilk erişimde tarayıcı uyarısı; (b) kendi yerel CA'nız — kök sertifikanın her istemciye yüklenmesi gerekir; (c) bir alan adınız varsa DNS-01 ile alınmış sertifika + yerel DNS kaydı (cihazın İnternet'siz çalışması nedeniyle yenileme zorlaşır) |
| Yapılandırma | `COOKIE_SECURE=true` → `Secure` + `__Host-` cookie, HSTS ve `upgrade-insecure-requests` etkinleşir |

**Önerilen HTTPS kurulumu (reverse proxy):** Node uygulaması `127.0.0.1:3000`'de, Caddy 443'te TLS sonlandırır.

```ini
# rascal.env
HOST=127.0.0.1
PORT=3000
TRUST_PROXY=true
COOKIE_SECURE=true
ALLOWED_CLIENT_CIDRS=192.168.50.0/24
```

```caddyfile
# /etc/caddy/Caddyfile
https://192.168.50.1 {
    tls internal          # Caddy'nin yerel CA'sı; kök sertifikayı istemcilere dağıtın
    reverse_proxy 127.0.0.1:3000
}
http://192.168.50.1 {
    redir https://192.168.50.1{uri}
}
```

> `COOKIE_SECURE=true` yalnızca gerçekten HTTPS kullanıldığında açılmalıdır. HTTP üzerinde açılırsa tarayıcı cookie'yi göndermez ve giriş yapılamaz; HSTS ise tarayıcının cihaza HTTP ile bağlanmasını kalıcı olarak engelleyebilir.

## 7. Bilinen sınırlamalar

* Tek kullanıcılı (yönetici) model; rol/yetki ayrımı yoktur (`users` tablosu çoklu kullanıcıya genişletilebilir).
* Giriş denemesi sayaçları bellektedir; servis yeniden başlatılınca sıfırlanır.
* SQLite veritabanı şifrelenmez; dosya izinleriyle korunur. Cihaza fiziksel erişimi olan biri SD kartı okuyabilir.
