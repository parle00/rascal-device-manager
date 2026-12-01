# Ağ Entegrasyonu Rehberi (Linux Mode)

Bu belge, Rascal Device Manager'ın gerçek Raspberry Pi üzerinde **Linux Mode** ile çalıştırılması için gereken manuel adımları anlatır. Kurulu cihazları yükseltmek için: 1.0.0 → [MIGRATION-1.1.md](MIGRATION-1.1.md), 1.1.0 → [MIGRATION-1.1.1.md](MIGRATION-1.1.1.md). Kurulum script'i (`scripts/install.sh`) bu adımların **hiçbirini** otomatik yapmaz: hostapd, dnsmasq, Netplan, wpa_supplicant ve mevcut `rascal-ap` / `rascal-dhcp` servisleri olduğu gibi bırakılır.

> **Altın kural:** Her adımı cihaza fiziksel erişiminiz varken (klavye + monitör veya seri konsol) uygulayın. Wi-Fi yapılandırması hatalı olursa SSH ve panel erişimi aynı anda kaybolabilir.

---

## 1. Referans mimari

| Bileşen | Değer |
|---|---|
| İşletim sistemi | Ubuntu Server (ARM64) |
| Cihaz | Raspberry Pi 4 (Pi Zero 2 W da desteklenir) |
| Yerel AP arayüzü | `ap0` — hostapd (`rascal-ap.service`) |
| Harici Wi-Fi arayüzü | `wlan0` — wpa_supplicant (`netplan-wpa-wlan0.service`, kalıcı yapılandırma `/etc/rascal-device-manager/wpa-wlan0.conf`) |
| hostapd / dnsmasq yapılandırması | `/etc/rascal-device-manager/hostapd-ap0.conf`, `/etc/rascal-device-manager/dnsmasq-ap0.conf` |
| AP başlangıç script'leri | `/usr/local/bin/rascal-ap-setup.sh` (arayüz + kanal), `/usr/local/bin/rascal-ap-ready.sh` (hostapd sonrası `192.168.50.1/24`) → ardından DHCP |
| DHCP | dnsmasq (`rascal-dhcp.service`), aralık 192.168.50.10 – 192.168.50.200 |
| Yerel IP / gateway | 192.168.50.1 |
| Ağ yapılandırması | Netplan + systemd-networkd (NetworkManager bu arayüzleri yönetmiyor) |
| Radyo | Tek fiziksel Wi-Fi çipi, AP + STA aynı anda → **iki arayüz aynı kanalı paylaşmak zorunda** |

```
                ┌───────────── Raspberry Pi ─────────────┐
 Telefon/PC ))) │ ap0 (hostapd) 192.168.50.1              │
  192.168.50.x   │   └─ dnsmasq DHCP                      │
                │                                        │
                │ Node.js (rascal kullanıcısı, port 80)  │
                │   └─ sudo -n rascal-helper ──► root    │
                │                                        │
                │ wlan0 (wpa_supplicant) ))) Ev/Ofis AP ─┼──► İnternet
                │                                        │
                │ rascal-network-guard.timer (root, 30s) │  ← panelden bağımsız rollback / AP watchdog
                └────────────────────────────────────────┘
```

## 2. Güvenlik modeli (özet)

* Node.js uygulaması **root değildir**; `rascal` sistem kullanıcısıyla çalışır.
* Ayrıcalık gerektiren her işlem tek bir programdan geçer: `/usr/local/lib/rascal-device-manager/rascal-helper` (root:root 0755). `sudoers` kuralı yalnızca bu programa izin verir. Kural tek satırdır; sudo-rs `!requiretty` gibi bazı `Defaults` ayarlarını desteklemediği için bunlar kullanılmaz.
* Helper, bağımsız guard ve AP başlangıç script'leri ortak `rascal-common.sh` kütüphanesini kullanır (root:root 0644). Hepsi yapılandırmayı `helper.conf`'tan okur (doğrulanır, source edilmez).
* Helper sabit bir komut listesi kabul eder, her argümanı yeniden doğrular; SSID'ler hex olarak gelir, şifreler/PSK'ler **stdin** üzerinden okunur (process listesinde görünmez).
* Mutasyonlar iki ayrı anahtarla korunur:
  1. `/etc/rascal-device-manager/rascal.env` → `LINUX_ALLOW_SYSTEM_CHANGES=true`
  2. `/etc/rascal-device-manager/helper.conf` → `ALLOW_CHANGES=true`

  İkisi de varsayılan olarak `false`'tur. Yalnızca biri açıksa hiçbir değişiklik yapılamaz.
* İstisna: `ap-recover`, `service-restart` ve `txn-rollback` her zaman izinlidir; bu, "yerel erişimi geri yükleme" mekanizmasının değişiklikler kapalıyken bile çalışabilmesi içindir.
* Panelin systemd servisinde `PrivateTmp=false` ve `ReadWritePaths=… /tmp` zorunludur: `wpa_cli`/`hostapd_cli` yanıt soketlerini `/tmp`'de açar; özel `/tmp` ile tüm çağrılar zaman aşımına uğrar (cihazda doğrulandı).

## 3. Ön koşullar

```bash
# Node.js 22 LTS (ARM64)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v          # >= 20.19 olmalı

# Gerekli araçlar (çoğu zaten yüklüdür)
sudo apt-get install -y iw wpasupplicant hostapd dnsmasq sudo curl
```

`better-sqlite3` için linux-arm64 hazır binary'si indirilir. İndirilemezse derleme araçları gerekir: `sudo apt-get install -y build-essential python3`.

**Önerilen:** Uygulamayı geliştirme bilgisayarında derleyip paketleyin; Pi Zero 2 W (512 MB RAM) üzerinde Vite build almak yavaştır.

```bash
# Geliştirme bilgisayarında
npm ci && npm run build && npm run package
scp release/rascal-device-manager-1.0.0.tar.gz <kullanıcı>@<pi-ip>:~
# Pi üzerinde
tar xzf rascal-device-manager-1.0.0.tar.gz && cd rascal-device-manager-1.0.0
sudo ./scripts/install.sh            # salt-okunur linux modu
# veya: sudo ./scripts/install.sh --mock   (cihazda yalnızca arayüzü denemek için)
```

## 4. Port 80 ve 192.168.50.1 üzerinden erişim

Panel `http://192.168.50.1` adresinden açılmalıdır. 1024 altındaki portlar normalde root gerektirir. Kullanılan yöntem ve alternatifler:

| Yöntem | Açıklama | Durum |
|---|---|---|
| **`AmbientCapabilities=CAP_NET_BIND_SERVICE`** | systemd, root olmayan sürece yalnızca düşük port bağlama yetkisi verir | **Varsayılan** (`deploy/rascal-device-manager.service`) |
| `sysctl net.ipv4.ip_unprivileged_port_start=80` | Tüm kullanıcılar için port 80+ serbest | Alternatif, sistem geneli etkiler |
| iptables/nftables `REDIRECT 80 → 3000` | Uygulama 3000'de, kernel yönlendirir | Alternatif, `PORT=3000` ile |
| Reverse proxy (Caddy/nginx) | HTTPS için de gerekir, bkz. `docs/SECURITY.md` | Opsiyonel |

**Bağlanma adresi:**

```ini
# /etc/rascal-device-manager/rascal.env
HOST=ap                          # = AP_ADDRESS in /etc/rascal-device-manager/ap-network.conf
PORT=80
ALLOWED_CLIENT_CIDRS=ap          # = AP subnet
```

* `HOST=ap` (192.168.50.1) → panel yalnızca AP arayüzünde dinler; `wlan0`'ın katıldığı harici ağdan (ev/ofis ağı) **erişilemez**.
* `ALLOWED_CLIENT_CIDRS` → uygulama seviyesinde ikinci savunma hattı.
* Servis açılışta `ap0` henüz IP almadıysa `EADDRNOTAVAIL` ile kapanır ve `Restart=always` sayesinde 3 sn sonra tekrar dener. Bunu istemiyorsanız `HOST=0.0.0.0` kullanın (bu durumda `ALLOWED_CLIENT_CIDRS` **mutlaka** ayarlanmalı) veya `sysctl net.ipv4.ip_nonlocal_bind=1`.

### 4.1 AP ağı: tek merkezi dosya (1.1.4)

`/etc/rascal-device-manager/ap-network.conf` (root:root 0644) yerel AP ağının **tek kaynağıdır**:

```ini
AP_ADDRESS=192.168.50.1/24
AP_DHCP_START=192.168.50.10
AP_DHCP_END=192.168.50.200
```

| Okuyan | Kullanım |
|---|---|
| Panel | `HOST=ap`, `ALLOWED_CLIENT_CIDRS=ap`, AP sağlık kontrolü, AP yapılandırma ekranı, uplink çakışma kontrolü |
| `rascal-ap-ready.sh` / guard | `ap0` adresi (`rascal_ap_assign_address`: eski adresleri kaldırır), sağlık kontrolü |
| Rollback / `ap-restore` | Başka subnet'e ait DHCP yedekleri **geri yüklenmez** |
| `migrate-ap-network.sh` | `dnsmasq-ap0.conf` ve `rascal.env` bu dosyayla birlikte güncellenir |

Dosya yoksa (henüz `update.sh` çalıştırılmamış eski kurulum) eski değerler korunur: `helper.conf` `AP_ADDRESS`, yoksa `dnsmasq-ap0.conf` aralığı. Yeni varsayılana sessiz geçiş olmaz. Adresi değiştirmenin tek güvenli yolu `scripts/migrate-ap-network.sh`'tir (plan → apply → confirm). Bu betik geçiş sırasında eski adresi korur ve onaylanmazsa otomatik geri döner.

Uplink (wlan0) AP subnet'ine düşerse bağlantı `subnet_conflict` ile reddedilir. Kendiliğinden düşerse panelde uyarı görünür ve guard `status` çıktısında `uplink_conflict=` satırı yer alır.

## 5. Yönetilen yapılandırma dosyaları

Mevcut cihazda hostapd, dnsmasq ve wpa_supplicant zaten `/etc/rascal-device-manager/` altındaki dosyaları kullanıyor:

| Dosya | Kullanan | Helper ne yapar |
|---|---|---|
| `hostapd-ap0.conf` | `rascal-ap.service` | Kanal/SSID/güvenlik değişikliği (`ap-set-channel`, `ap-update`), yedek/geri yükleme (`ap-backup`, `ap-restore`) |
| `dnsmasq-ap0.conf` | `rascal-dhcp.service` | Yalnızca okunur ve AP yedeğine dahil edilir |
| `wpa-wlan0.conf` | `netplan-wpa-wlan0.service` | wpa_supplicant `save_config` ile yazar; helper bağlantı öncesi yedekler (`wifi-backup-config`) ve rollback'te geri yükler (`wifi-restore-config` + `reconfigure`) |

Yedekler root'a ait `/var/lib/rascal-helper/backups/` dizininde tutulur (her türden son 10 yedek).

İzinler: panel (`rascal` kullanıcısı) `hostapd-ap0.conf` ve `dnsmasq-ap0.conf` dosyalarını okuyabilmelidir (`root:rascal 0640`). `wpa-wlan0.conf` okunmaz.

### dnsmasq

* Bağlı istemci listesi `LINUX_DHCP_LEASES_FILE` (varsayılan `/var/lib/misc/dnsmasq.leases`) dosyasından okunur. `rascal` kullanıcısının okuyabildiğini doğrulayın: `sudo -u rascal cat /var/lib/misc/dnsmasq.leases`.
* Linux Mode'da IP/subnet/DHCP değişikliği **desteklenmez** (`canChangeNetwork=false`), çünkü Netplan değişikliği gerektirir ve uzaktan yapılması erişimi kalıcı olarak kesebilir.

## 6. wpa_supplicant gereksinimleri

`wlan0` yönetimi `wpa_cli -p $WPA_CTRL -i wlan0` üzerinden yapılır. `wpa-wlan0.conf` içinde şunlar olmalı:

```ini
ctrl_interface=DIR=/run/wpa_supplicant GROUP=netdev   # helper.conf → WPA_CTRL ile aynı dizin
update_config=1                                       # save_config ile kalıcı kayıt için
country=TR
```

* Servis adı yapılandırılabilir: `rascal.env` → `WIFI_SERVICE`, `helper.conf` → `WIFI_SERVICE` (varsayılan `netplan-wpa-wlan0.service`).
* `netplan apply`/`netplan generate` servisi yeniden oluşturabilir; `wpa-wlan0.conf`'u kullandıran drop-in'inizin korunduğunu kontrol edin.
* DHCP, `wlan0` için systemd-networkd tarafından yapılır. Helper bağlantı sonrası `networkctl renew wlan0` çağırır.
* WPA/WPA2 için düz şifre yerine **PBKDF2 ile türetilmiş 64 hex PSK** kullanılır; düz şifre helper'a ulaşmaz. WPA3-SAE şifresi stdin ile iletilir. Hiçbir helper komutu şifreyi geri okuyamaz (`wifi-get-network` alan allowlist'i `psk` içermez).

## 7. AP + STA tek kanal kısıtı

Tek radyolu çipte (`brcmfmac`) `ap0` ve `wlan0` aynı anda farklı kanallarda çalışamaz. Uygulamanın bu kısıtı ele alışı:

1. **Tarama sonuçlarında etki gösterimi** (`apChannelImpact`):
   * `none` — aynı kanal, kesinti yok
   * `channel-change` — AP aynı bantta başka kanala taşınacak (istemciler birkaç saniye kopar)
   * `band-change` — AP 2.4 ⇄ 5 GHz değiştirecek; yalnızca 2.4 GHz destekleyen cihazlar paneli kaybedebilir
   * `unsupported` — donanım/regülasyon AP'nin bu kanalda yayın yapmasına izin vermiyor (disabled, No-IR, DFS offload yok, kanal radar nedeniyle `unavailable`, CAC sınırı aşılıyor, 6 GHz). Arayüz teknik nedeni ve **aynı modemin** desteklenen alternatif bantlarını gösterir (ör. `TURKSAT-KABLONET-2.4G-hRQy`). 1.1.2'den itibaren DFS kanalları **statik olarak engellenmez**, bkz. §7.1
2. **Bağlantı akışı (1.1.0):**
   1. *backing_up* — wlan0 snapshot'ı (tüm ağların önceliği ve etkin/pasif durumu, `wpa-wlan0.conf` yedeği), AP kanalı; helper ile root'a ait **guard transaction** açılır
   2. *disconnecting* — `wpa_cli disconnect` (wpa_supplicant `select_network`/`reconnect` gelene kadar kendiliğinden bağlanmaz), `ip -4 addr flush dev wlan0` (eski adres yeni lease sanılamaz)
   3. *aligning_channel* — helper süreli bir **kanal override**'ı yazar, `hostapd-ap0.conf` kanalını değiştirir, `rascal-ap` yeniden başlar; `rascal-ap-setup.sh` override'ı kullanır
   4. *verifying_ap* — servis + hostapd yayını + `ap0` üzerinde `192.168.50.1/24` + DHCP + `iw` ile gerçek kanal
   5. *connecting / authenticating / obtaining_ip* — hedef ağ **yeni geçici kayıt** olarak eklenir; aynı SSID'li eski kayıt silinmez, hiçbir şey kalıcı kaydedilmez
   6. *verifying_connection* — `wpa_state=COMPLETED`, SSID eşleşmesi, BSSID'nin taramadaki ESS'e ait olması, adresin **bu denemede** alınmış olması, AP ve STA'nın gerçek kanallarının aynı olması (değilse yeniden hizalama)
   7. *verifying_internet* — wlan0 adresine bağlı TCP denemesi (Wi-Fi bağlantısından ayrı raporlanır)
   8. *committing* — eski kayıt şimdi silinir, diğer ağların etkin/pasif durumu geri yazılır, `save_config`, override temizlenir, guard transaction kapatılır
3. **Başarısızlıkta:** hedef bağlantı kesilir → AP önceki kanala döner → `wpa-wlan0.conf` yedeği geri yüklenip `reconfigure` → önceki ağ seçilir → AP IP, DHCP, yayın ve önceki Wi-Fi bağlantısı **doğrulanır**. Doğrulanamazsa bağımsız guard aynı geri almayı kendi koduyla dener; o da doğrulanamazsa işlem `ROLLBACK_FAILED` olarak raporlanır ve transaction açık kalır (guard timer tekrar dener).
4. Bağlantı sırasında AP yeniden başlarken tarayıcı geçici olarak kopar. Arayüz bunu "Device not reachable" bandıyla gösterir ve işlem durumunu sorgulamaya devam eder; işlem sunucuda yürümeye devam eder ve sonucu SQLite'ta saklanır.

**Cihaz üzerinde doğrulanması gerekenler:**

* `iw list` çıktısında `valid interface combinations` bölümünde `#{ managed } <= 1, #{ AP } <= 1, ... #channels <= 1` olmalı.
* Bazı sürücülerde STA'nın farklı kanala bağlanması AP'yi otomatik düşürür; bu durumda helper'daki `ap-set-channel` sırası (önce AP, sonra STA) korunmalıdır.
* 5 GHz AP için hostapd yapılandırmasında `country_code`, `ieee80211d=1`, `hw_mode=a` ve uygun `ht_capab/vht` ayarları gerekebilir. Güvenilirlik için STA ağlarının 2.4 GHz'de tutulması önerilir.

### 7.0 1.1.3 özeti: DFS deneysel, regülasyon izlenir, aşamalar ayrı

- **DFS AP için varsayılan olarak kapalıdır.** Açmak için iki anahtar birlikte gerekir: `rascal.env` → `WIFI_DFS_EXPERIMENTAL=true` ve `helper.conf` → `ALLOW_DFS=experimental`. 1.1.2'deki `auto` değeri artık `false` sayılır. Gerçek Pi 4'te `DFS_OFFLOAD` ilan edildiği halde hostapd `COUNTRY_UPDATE`'te kaldı.
- **Regülasyon:** `iw reg get` global ve phy alanlarıyla okunur. 00 = world, 98 = kesişim (kullanıcı ayarı × country IE), 99 = sürücü alanı. DFS için global alan `country_code` ile aynı ülke olmalı, bir DFS bölgesi taşımalı ve phy alanı 98 olmamalı. Upstream modemin country IE'si (ör. Kablonet → CN) kanalları kapatabilir; panel bunu gösterir, **ülke kodunu asla zorlamaz**.
- **Kanal izni şu anlarda yeniden doğrulanır:** plan, AP geçişinden hemen önce, STA bağlandıktan sonra, helper'da (her `ap-set-channel`) ve `rascal-ap-setup.sh`'de.
- **hostapd aşamaları** `rascal_ap_wait_enabled` ile izlenir: `COUNTRY_UPDATE` ≤ `COUNTRY_UPDATE_TIMEOUT`, `DFS` ≤ CAC + `CAC_MARGIN_SECONDS`, ardından `ENABLED`. Yalnızca `state=ENABLED` başarıdır; `iw type AP` yedeği yoktur.
- **Başarısız başlangıçta:**
  - `rascal-ap-ready.sh` adres atamadan `exit 1` döner.
  - Hata sayılır (`/run/rascal-helper/ap-start-failures`); DFS kanalı karantinaya alınır (`/var/lib/rascal-helper/dfs-quarantine`, 1 sa ×4, en çok 24 sa).
  - Teşhis paketi `/var/lib/rascal-helper/diag/` altına yazılır.
  - systemd yeniden başlatınca `rascal-ap-setup.sh` başarısız kanalı reddeder (DFS: 1, diğer: 2 hata) ve son doğrulanmış güvenli kanala döner (`/var/lib/rascal-helper/ap-last-good.nondfs`, yoksa `DEFAULT_CHANNEL`). O kanaldaki STA bağlantısı kesilir.
- **Panelin okuduğu durum dosyaları** (herkese okunur, sır içermez):
  - `/run/rascal-helper/ap-start.status`: son başlangıç, aşamalar, hata, teşhis paketi
  - `/run/rascal-helper/dfs.status`: politika, karantina, doğrulanmış DFS kanalı
  - `/run/rascal-helper/rollback.status`: guard rollback adımları
- **Helper süre sınırı:**
  - `rascal-helper --timeout <sn> <komut>` komutu ayrı bir süreç grubunda (`setsid`) çalıştırır.
  - Süre dolunca veya SIGTERM gelince önce grubu durdurur; kilit ondan sonra serbest kalır.
  - Kilit en fazla süre sınırının üçte biri kadar beklenir. Meşgulse `exit 75` ve `holder=…` döner (`/run/rascal-helper/network.lock.owner`).
  - AP restart'ları `systemctl restart --no-block` ve aşama takibiyle yapılır.
- **Bağımsız rollback:** helper `txn-rollback-request` → `systemd-run` → `rascal-network-guard rollback <neden>`. Rollback panelden bağımsız, `ROLLBACK_MAX_SECONDS` ile sınırlıdır ve adım sonuçlarını raporlar.

### 7.1 DFS / 5 GHz yetenek kontrolü (1.1.2)

Karar sabit listeye değil, cihazın kendi bildirdiğine dayanır:

| Kaynak | Okunan |
|---|---|
| `iw dev` → `wiphy N` | AP ve STA'nın aynı radyoyu paylaşıp paylaşmadığı |
| `iw phy phyN info` | Her kanal için `disabled`, `no IR`, `radar detection`, `DFS state: usable/available/unavailable`, `DFS CAC time`; `DFS_OFFLOAD` genişletilmiş özelliği; `valid interface combinations` içindeki `#channels <= N` |
| `iw reg get` | Ülke kodu ve DFS bölgesi (ör. `country TR: DFS-ETSI`) |

STA ve AP ayrı değerlendirilir:

* **STA** (wlan0 istemci): `disabled` olmayan her kanala bağlanabilir. Radar kanallarında CAC gerekmez (radar algılama erişim noktasının işidir).
* **AP** (ap0): `disabled` → hayır. `no IR` (radar dışı) → hayır. Radar kanalı → yalnızca `ALLOW_DFS=auto`, sürücüde `DFS_OFFLOAD`, ülke kodu ayarlı, DFS durumu `unavailable` değil ve CAC ≤ `WIFI_DFS_MAX_CAC_SECONDS` (varsayılan 120 sn; hava radarı kanalları 120–128'in 600 sn'lik CAC'ı bu yüzden reddedilir) ise evet.
* **Tek radyo** (`#channels <= 1`, `WIFI_RADIO_MODE=shared`): AP STA'nın kanalına geçmek zorundadır; AP o kanalda yayın yapamıyorsa bağlantı **başlamadan** `422 NOT_SUPPORTED` ile reddedilir (gerekçe + alternatifler). Yerel erişim her zaman STA'dan önceliklidir.
* **İkinci radyo için altyapı**: `WIFI_RADIO_MODE=dual` veya `#channels > 1` olduğunda AP etkisi `none` olur; AP kanalı STA'dan bağımsızdır. (İkinci modül henüz test edilmedi.)

Radar kanalına geçişte:

1. `rascal_apply_channel` `hostapd-ap0.conf`'a `ieee80211d=1` ve `ieee80211h=1` yazar (radar dışı kanalda `ieee80211h` silinir). `country_code` değiştirilmez.
2. hostapd CAC boyunca `state=DFS` bildirir; panel, helper, `rascal-ap-ready.sh` ve guard bu süreyi **başarı saymaz**, yalnızca `state=ENABLED` (AP-ENABLED) yayında sayılır.
3. Bütçeler CAC'ı içerir: AP geçiş bütçesi = `WIFI_AP_SWITCH_TIMEOUT_SECONDS` + CAC; helper `ap-set-channel` bekleme = 20 sn + CAC; guard transaction süresi = toplam + rollback + 2×CAC + margin; `rascal-network-guard.service` `TimeoutStartSec=600`.
4. `rascal-ap.service` için CAC'dan uzun bir başlangıç süresi gerekir: `deploy/system/rascal-ap.service.d-dfs-timeout.conf.example` → `/etc/systemd/system/rascal-ap.service.d/20-dfs-timeout.conf` (`TimeoutStartSec=240`).
5. CAC sırasında veya sonrasında radar algılanırsa (`DFS-RADAR-DETECTED`, kanal `unavailable` olur): bağlantı işlemi başarısız sayılır, normal rollback çalışır (önceki kanal / önceki ağ), mesajda radar nedeni yazılır. Kurtarma/guard `rascal_dfs_fallback` ile izin verilen bir kanala (sonuçta `DEFAULT_CHANNEL`) döner. `rascal-ap-setup.sh` izin verilmeyen bir kanalla asla başlamaz.
6. `AP_CHANNEL_SWITCH=csa` DFS hedeflerinde kullanılmaz (CSA radar kanalına CAC'sız geçemez); her zaman restart + CAC.

Yetenek raporu: `GET /api/access-point/radio` (`?fresh=true`), panelde **Access Point → Radio capabilities**. Donanım testi: `deploy/MIGRATION-1.1.2.md` §7.

## 8. Zaman aşımı, yedekleme ve otomatik rollback

| Mekanizma | Nerede | Davranış |
|---|---|---|
| Bağlantı zaman aşımı | `WIFI_CONNECT_TIMEOUT_SECONDS` (45 sn) | Süre dolarsa `timeout` → rollback |
| Önceki yapılandırmayı yedekleme | `snapshot()`, `wifi-backup-config`, `ap-backup` | Ağ listesi + öncelikler + etkin/pasif durumları; `wpa-wlan0.conf`, `hostapd-ap0.conf`, `dnsmasq-ap0.conf` kopyaları `/var/lib/rascal-helper/backups` |
| Otomatik rollback (Wi-Fi) | `WifiService.failAndRollback` | Adım adım geri alma + doğrulama; doğrulanamazsa guard |
| Commit/confirm (AP) | `AP_CONFIRM_TIMEOUT_SECONDS` (120 sn) | Onaylanmayan SSID/şifre/kanal değişikliği geri alınır; guard transaction ile çökmeye karşı da korunur |
| Bağlantı doğrulama | `verifying_ap`, `verifying_connection`, `verifying_internet` | AP sağlığı, kimlik, taze DHCP adresi, gerçek kanal uyumu, İnternet |
| Yerel erişimi geri yükleme | `ap-recover` | AP yeniden başlatılır, gerekirse `rascal-ap-ready.sh` / `ip addr replace`, DHCP yeniden başlatılır, sağlık doğrulanır |
| İşlem durumunu saklama | SQLite `operations` + `/var/lib/rascal-helper/transaction` | Uygulama çökerse açılışta yarım işlem `interrupted` olur ve guard ile geri alınır |
| **Bağımsız guard** | `rascal-network-guard.timer` (30 sn, root) | Süresi geçen transaction'ı geri alır (panel hiç açılmasa bile); açık transaction yoksa AP sağlığını korur. Transaction süresi: bağlantıda ≈ 2×zaman aşımı + 120 sn + `GUARD_MARGIN_SECONDS` (varsayılan ≈5 dk) |

```bash
sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status
journalctl -t rascal-network-guard -n 50
```

### Süre bütçeleri (1.1.1)

| Aşama | Ayar | Varsayılan |
|---|---|---|
| AP kanal değişimi + hazır olma | `WIFI_AP_SWITCH_TIMEOUT_SECONDS` | 45 sn |
| Association (tarama dahil) | `WIFI_ASSOCIATION_TIMEOUT_SECONDS` | 60 sn |
| WPA/SAE kimlik doğrulama | `WIFI_AUTH_TIMEOUT_SECONDS` | 60 sn |
| DHCP | `WIFI_DHCP_TIMEOUT_SECONDS` | 30 sn |
| İnternet kontrolü (başarısızlık değildir) | `WIFI_INTERNET_TIMEOUT_SECONDS` | 20 sn |
| Rollback (önceki ağa yeniden bağlanma dahil) | `WIFI_ROLLBACK_TIMEOUT_SECONDS` | 150 sn |
| Tüm bağlantı için üst sınır | `WIFI_TOTAL_TIMEOUT_SECONDS` | 300 sn |
| Guard transaction süresi | TOTAL + ROLLBACK + `GUARD_MARGIN_SECONDS` | 540 sn |

Guard süresi her zaman panelin kendi bütçelerinden uzundur; panel çalıştığı sürece guard onunla yarışmaz. Aşama logları: `journalctl -u rascal-device-manager | grep 'connect:'`.

WPA2/WPA3 seçimi: WPA2 ve WPA2/WPA3 geçiş ağlarına `WPA-PSK` (türetilmiş PSK) ile bağlanılır (brcmfmac'ta en uyumlu yol). Yalnızca WPA3 ağlarda `SAE` + `ieee80211w=2` kullanılır. El sıkışma tekrarları `connect: authentication repeated` olarak loglanır; WPA2'deki kısa 802.11 `AUTHENTICATING` adımı tekrar sayılmaz.

### Zaman ve RTC

Cihazda RTC yoktur: internetsiz açılışta saat eski bir tarihle başlar, NTP onu haftalarca ileri atabilir. Bu yüzden:

- Node.js tüm süreleri **monotonic** saatle ölçer (boot'tan beri geçen ms); kalıcı kayıtlarda boot ID saklanır.
- Shell tarafı (`helper`, guard, setup) `/proc/uptime` + `/proc/sys/kernel/random/boot_id` kullanır. Transaction ve override dosyaları `BOOT_ID` + `DEADLINE_MONO`/`EXPIRES_MONO` içerir; önceki boot'a ait transaction açılışta geri alınır, override geçersizdir.
- Oturumlar boot'a bağlıdır (reboot sonrası tekrar giriş); cookie'de `Expires` yoktur.
- Arayüzdeki geri sayımlar sunucunun hesapladığı `remainingSeconds` değerini kullanır (cihazın duvar saati telefonla uyuşmayabilir).
- Duvar saati yalnızca log, audit ve geçmiş kayıtlarında kullanılır.

### Kanal tutarlılığı ve guard durumları

`iw dev ap0 info` fiziksel kanalı esastır. STA kendiliğinden başka kanala bağlanınca (otomatik bağlantı, roaming, reboot) AP yayını devam eder ama `hostapd_cli status` ve `hostapd-ap0.conf` eski kanalı gösterebilir:

1. Panel ve guard bunu **degraded** olarak raporlar (yerel erişim çalışıyor) — AP yeniden başlatılmaz.
2. Uyumsuzluk `DRIFT_DEBOUNCE_SECONDS` (60 sn) boyunca sürerse guard `hostapd-ap0.conf`'a fiziksel kanalı yazar ve `ap-channel.state`'i `SOURCE=sync` yapar — **restart yok**. `hostapd_cli` eski değeri bir sonraki AP başlangıcına kadar göstermeye devam edebilir; bu yalnızca bilgi notudur.
3. Yalnızca gerçek arıza (yayın yok, AP adresi yok, DHCP yok) kurtarma restart'ı tetikler: en az `RECOVERY_MIN_INTERVAL` (120 sn) aralıkla, `RECOVERY_MAX_QUICK` (3) başarısızlıktan sonra `RECOVERY_BACKOFF` (600 sn).

Durum: `/run/rascal-helper/guard.state` (`STATE=healthy|degraded|recovering|unhealthy`). Ortak kilit: `/run/rascal-helper/network.lock` — helper'ın tüm değişiklik komutları bekler, guard tick'i kilit meşgulse atlanır.

Aynı kanal ve bantta hedef ağa geçişte AP yeniden başlatılmaz. Farklı kanala geçişte `AP_CHANNEL_SWITCH=csa` ile hostapd CHAN_SWITCH denenebilir (varsayılan kapalı, Pi'de doğrulanmadı, aynı bant, `iw` ile doğrulanır, olmazsa restart). Bant değişimi her zaman restart'tır.

### İnternet kontrolü (1.1.2)

İnternet durumu Wi-Fi bağlantısından **bağımsızdır** ve hiçbir zaman rollback'e yol açmaz.

* **Hazırlık:** wlan0'da IPv4 adresi ve wlan0 üzerinden default route yoksa sonuç `not_ready` → arayüzde "Checking…" (yanlış "No Internet" yok).
* **Probelar** (`INTERNET_PROBES`): `tcp:host:port`, `dns:name` (Wi-Fi bağlantısının DNS sunucuları, wlan0 adresinden), `https:url` (sertifika doğrulaması **açık**). Her hedef için `ip route get` ile çıkış arayüzü kontrol edilir; wlan0 dışından çıkan hedef sayılmaz (Ethernet varken yanlış pozitif yok).
* **Tekrar:** başarısız/hazır olmayan kontrolden sonra 2, 5, 10 sn; sonra her 30 sn (`INTERNET_CHECK_INTERVAL_SECONDS`).
* **Bayat sonuç:** her sonuç ağ kimliğine (`ssid|bssid|ip`) bağlıdır; ağ değişince eski probe sonucu atılır. Her tamamlanan kontrol `checkedAt`'i günceller.
* **Saat:** `CERT_NOT_YET_VALID`/`CERT_HAS_EXPIRED` gibi hatalar "cihaz saati senkron değil" olarak sınıflanır, İnternet yok sayılmaz; doğrulama kapatılmaz.
* **Captive portal / kısıtlı:** tek bir başarısız HTTPS değil, art arda 3 kontrolde TCP açık ama DNS/HTTPS başarısız ya da yönlendirme görülürse `limited`.

### Saat senkronizasyonu (1.1.2)

İnternet geldiğinde panel helper'ın `time-sync` komutunu çağırır (guard da senkron değilse ve wlan0 default route varsa çağırır): `chronyc online` → `chronyc refresh` → `chronyc burst 4/4`. `chrony` yalnızca hiç kaynak yoksa ve son restart'tan beri `TIME_RESTART_MIN_INTERVAL` (1800 sn) geçtiyse yeniden başlatılır; burst'ler arası en az `TIME_BURST_MIN_INTERVAL` (60 sn). İnternet yoksa hiçbir şey yapılmaz (restart döngüsü yok). Çağrı arka plandadır, bağlantı akışını bekletmez. **NTS kaynakları ve chrony yapılandırması değiştirilmez.** Dashboard: System Time, Time Zone, NTP Status, Clock Synchronized, Last Successful Sync (`GET /api/system/time`, `POST /api/system/time/sync`).

### Durum okumaları ve sudo gürültüsü (1.1.2)

* `wpa_cli status` / `hostapd_cli status` gibi salt-okuma sorguları, servis kullanıcısı kontrol soketine erişebiliyorsa (`netdev` grubu, `ctrl_interface ... GROUP=netdev`) **doğrudan** yapılır (`LINUX_DIRECT_STATUS_READS=true`); erişilemezse helper'a düşülür. Böylece her poll'da bir sudo/PAM oturumu açılmaz. Değişiklik yapan tüm komutlar hâlâ helper üzerinden gider ve audit'e yazılır.
* Guard transaction durumu herkesin okuyabildiği `/run/rascal-helper/transaction.status` dosyasından okunur (sır içermez); yoksa helper `txn-status`.
* Aynı anda gelen istekler birleştirilir (coalescing) ve kısa süreli önbelleklenir; herhangi bir değişiklikten sonra önbellek temizlenir.

### Kanal override'ı ve normal açılış

| Durum | `rascal-ap-setup.sh` kanal kaynağı |
|---|---|
| Panel kanal değişimi istedi | `override` — `/run/rascal-helper/ap-channel.override` (root; süre `/proc/uptime` + boot ID ile; tmpfs → reboot'ta silinir) |
| wlan0 bağlı | `sta` — `iw dev wlan0 info` gerçek kanalı (açılışta `STA_WAIT_SECONDS` beklenir) |
| Panelde AP kanalı seçildi | `saved-default` — `/var/lib/rascal-helper/ap-default-channel` |
| Hiçbiri | `DEFAULT_CHANNEL` = 6 → bağımsız AP |

Son karar `/run/rascal-helper/ap-channel.state` dosyasına yazılır.

## 9. Linux Mode'u adım adım etkinleştirme

1. **Salt-okunur mod** (kurulumdan sonraki varsayılan):
   ```ini
   DEVICE_MODE=linux
   LINUX_ALLOW_SYSTEM_CHANGES=false
   ```
   `sudo systemctl restart rascal-device-manager` → Dashboard, System, Connected Devices ve tarama ekranlarının gerçek verileri gösterdiğini doğrulayın. Bu modda hiçbir değişiklik yapılamaz.
2. **Helper'ı elle test edin:**
   ```bash
   sudo -u rascal sudo -n /usr/local/lib/rascal-device-manager/rascal-helper wifi-status
   sudo -u rascal sudo -n /usr/local/lib/rascal-device-manager/rascal-helper ap-status
   ```
3. **Değişiklikleri açın** (fiziksel erişim varken):
   ```bash
   sudo sed -i 's/^ALLOW_CHANGES=.*/ALLOW_CHANGES=true/' /etc/rascal-device-manager/helper.conf
   sudo sed -i 's/^LINUX_ALLOW_SYSTEM_CHANGES=.*/LINUX_ALLOW_SYSTEM_CHANGES=true/' /etc/rascal-device-manager/rascal.env
   sudo systemctl restart rascal-device-manager
   ```
4. **Test sırası:** aynı kanaldaki bir 2.4 GHz ağa bağlan → yanlış şifre dene (rollback'i doğrula) → farklı kanaldaki bir ağa bağlan (AP kanal değişimini doğrula) → AP SSID değiştir ve onayla → AP değişikliğini onaylamadan bekle (otomatik geri alma).

## 10. Cihaz üzerinde doğrulanacak varsayımlar

Linux provider'ları geliştirme ortamında çalıştırılmadı. Çıktı ayrıştırıcıları birim testleriyle doğrulandı, ancak gerçek cihazda şunlar kontrol edilmelidir:

- [ ] `wpa_cli` çıktı formatları (`scan_results`, `status`, `list_networks`, `get_network`) — Ubuntu sürümüne göre küçük farklar olabilir.
- [ ] `wpa_cli disconnect` sonrası wpa_supplicant kanal değişimi bitene kadar kendiliğinden bağlanmıyor.
- [ ] `wpa_cli reconfigure` sonrası önceki ağa `select_network` ile dönülebiliyor.
- [ ] `rascal-network-guard` timer'ı çalışıyor ve `status` çıktısı doğru.
- [ ] Yanlış şifre tespiti: `[TEMP-DISABLED]` bayrağı ve `4WAY_HANDSHAKE → DISCONNECTED` geçişi.
- [ ] `iw dev ap0 station dump` komutunun root olmadan çalışması (çalışmazsa helper'a taşınmalı).
- [ ] `journalctl` erişimi (`systemd-journal` grubu) ve `systemctl show` çıktıları.
- [ ] `ProtectSystem=strict` altında helper'ın yalnızca `/etc/rascal-device-manager`, `/var/lib/rascal-helper`, `/run/rascal-helper` ve `/tmp`'ye yazdığı.
- [ ] `hostapd_cli -i ap0 status` için kontrol soketinin (`ctrl_interface`) hostapd yapılandırmasında tanımlı olduğu.
- [ ] (1.1.2) `iw phy phyN info` çıktısının ayrıştırılması: kanal bayrakları, `DFS state`, `DFS CAC time`, `DFS_OFFLOAD` (Radio capabilities kartı cihazın gerçek değerlerini göstermeli).
- [ ] (1.1.2) Kanal 100'de AP + STA: CAC sonrası `AP-ENABLED`, istemciler 5 GHz AP'ye bağlanabiliyor (bkz. `MIGRATION-1.1.2.md` §7).
- [ ] (1.1.2) Servis kullanıcısının `wpa_cli`/`hostapd_cli` ile doğrudan durum okuyabildiği (okuyamazsa helper'a düşülür, işlev kaybı yok).
- [ ] (1.1.2) `chronyc online/refresh/burst` helper üzerinden çalışıyor; NTS kaynakları değişmiyor.
- [ ] (1.1.3) Helper `--timeout` sonrası süreç grubu tamamen duruyor, ağ kilidi serbest kalıyor; `systemd-run` ile başlatılan bağımsız rollback panel yeniden başlasa da tamamlanıyor.
- [ ] (1.1.3) Başarısız AP başlangıcında ready script `exit 1` veriyor ve setup script güvenli kanala dönüyor (restart döngüsü yok).

## 11. Sorun giderme

| Belirti | Kontrol |
|---|---|
| Panel açılmıyor | `systemctl status rascal-device-manager`, `journalctl -u rascal-device-manager -n 100`, `ip addr show ap0` |
| "System changes are disabled" | `rascal.env` ve `helper.conf` anahtarlarının ikisi de `true` mu? |
| `sudo: a password is required` | `/etc/sudoers.d/rascal-device-manager` var mı, `visudo -c` hatasız mı? |
| Tarama boş | `sudo wpa_cli -i wlan0 scan_results`, wpa_supplicant servisi aktif mi? |
| Bağlantı sonrası panel kayboldu | AP kanal değiştirdi; cihaz Wi-Fi'ına yeniden bağlanın. Başarısızlıkta panel geri alır; panel de yanıt vermiyorsa guard transaction süresi dolunca geri alır |
| `wpa_cli`/`hostapd_cli` zaman aşımı | Servis tanımında `PrivateTmp=false` ve `ReadWritePaths=… /tmp` olduğunu doğrulayın (`systemctl cat rascal-device-manager`) |
| AP "Degraded" | hostapd çalışıyor ama `ap0` adresi veya DHCP yok: `sudo …/rascal-helper ap-recover` veya guard'ın bir sonraki turunu bekleyin |
| `sudo: … requiretty` / sudo-rs hatası | `/etc/sudoers.d/rascal-device-manager` yalnızca tek kural satırı içermeli |
| Loglar boş | `id rascal` çıktısında `systemd-journal` grubu var mı? |
