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
| AP başlangıç script'leri | `/usr/local/bin/rascal-ap-setup.sh` (arayüz + kanal), `/usr/local/bin/rascal-ap-ready.sh` (hostapd sonrası `192.168.1.1/24`) → ardından DHCP |
| DHCP | dnsmasq (`rascal-dhcp.service`), aralık 192.168.1.10 – 192.168.1.200 |
| Yerel IP / gateway | 192.168.1.1 |
| Ağ yapılandırması | Netplan + systemd-networkd (NetworkManager bu arayüzleri yönetmiyor) |
| Radyo | Tek fiziksel Wi-Fi çipi, AP + STA aynı anda → **iki arayüz aynı kanalı paylaşmak zorunda** |

```
                ┌───────────── Raspberry Pi ─────────────┐
 Telefon/PC ))) │ ap0 (hostapd) 192.168.1.1              │
  192.168.1.x   │   └─ dnsmasq DHCP                      │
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

## 4. Port 80 ve 192.168.1.1 üzerinden erişim

Panel `http://192.168.1.1` adresinden açılmalıdır. 1024 altındaki portlar normalde root gerektirir. Kullanılan yöntem ve alternatifler:

| Yöntem | Açıklama | Durum |
|---|---|---|
| **`AmbientCapabilities=CAP_NET_BIND_SERVICE`** | systemd, root olmayan sürece yalnızca düşük port bağlama yetkisi verir | **Varsayılan** (`deploy/rascal-device-manager.service`) |
| `sysctl net.ipv4.ip_unprivileged_port_start=80` | Tüm kullanıcılar için port 80+ serbest | Alternatif, sistem geneli etkiler |
| iptables/nftables `REDIRECT 80 → 3000` | Uygulama 3000'de, kernel yönlendirir | Alternatif, `PORT=3000` ile |
| Reverse proxy (Caddy/nginx) | HTTPS için de gerekir, bkz. `docs/SECURITY.md` | Opsiyonel |

**Bağlanma adresi:**

```ini
# /etc/rascal-device-manager/rascal.env
HOST=192.168.1.1
PORT=80
ALLOWED_CLIENT_CIDRS=192.168.1.0/24
```

* `HOST=192.168.1.1` → panel yalnızca AP arayüzünde dinler; `wlan0`'ın katıldığı harici ağdan (ev/ofis ağı) **erişilemez**.
* `ALLOWED_CLIENT_CIDRS` → uygulama seviyesinde ikinci savunma hattı.
* Servis açılışta `ap0` henüz IP almadıysa `EADDRNOTAVAIL` ile kapanır ve `Restart=always` sayesinde 3 sn sonra tekrar dener. Bunu istemiyorsanız `HOST=0.0.0.0` kullanın (bu durumda `ALLOWED_CLIENT_CIDRS` **mutlaka** ayarlanmalı) veya `sysctl net.ipv4.ip_nonlocal_bind=1`.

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
   * `unsupported` — DFS (52–144) veya 6 GHz kanalı; AP bu kanallarda yayın yapamaz, bağlantıya izin verilmez
2. **Bağlantı akışı (1.1.0):**
   1. *backing_up* — wlan0 snapshot'ı (tüm ağların önceliği ve etkin/pasif durumu, `wpa-wlan0.conf` yedeği), AP kanalı; helper ile root'a ait **guard transaction** açılır
   2. *disconnecting* — `wpa_cli disconnect` (wpa_supplicant `select_network`/`reconnect` gelene kadar kendiliğinden bağlanmaz), `ip -4 addr flush dev wlan0` (eski adres yeni lease sanılamaz)
   3. *aligning_channel* — helper süreli bir **kanal override**'ı yazar, `hostapd-ap0.conf` kanalını değiştirir, `rascal-ap` yeniden başlar; `rascal-ap-setup.sh` override'ı kullanır
   4. *verifying_ap* — servis + hostapd yayını + `ap0` üzerinde `192.168.1.1/24` + DHCP + `iw` ile gerçek kanal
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
