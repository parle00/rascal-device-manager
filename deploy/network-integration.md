# Ağ Entegrasyonu Rehberi (Linux Mode)

Bu belge, Rascal Device Manager'ın gerçek Raspberry Pi üzerinde **Linux Mode** ile çalıştırılması için gereken manuel adımları anlatır. Kurulum script'i (`scripts/install.sh`) bu adımların **hiçbirini** otomatik yapmaz: hostapd, dnsmasq, Netplan, wpa_supplicant ve mevcut `rascal-ap` / `rascal-dhcp` servisleri olduğu gibi bırakılır.

> **Altın kural:** Her adımı cihaza fiziksel erişiminiz varken (klavye + monitör veya seri konsol) uygulayın. Wi-Fi yapılandırması hatalı olursa SSH ve panel erişimi aynı anda kaybolabilir.

---

## 1. Referans mimari

| Bileşen | Değer |
|---|---|
| İşletim sistemi | Ubuntu Server (ARM64) |
| Cihaz | Raspberry Pi 4 (Pi Zero 2 W da desteklenir) |
| Yerel AP arayüzü | `ap0` — hostapd (`rascal-ap.service`) |
| Harici Wi-Fi arayüzü | `wlan0` — wpa_supplicant |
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
                └────────────────────────────────────────┘
```

## 2. Güvenlik modeli (özet)

* Node.js uygulaması **root değildir**; `rascal` sistem kullanıcısıyla çalışır.
* Ayrıcalık gerektiren her işlem tek bir programdan geçer: `/usr/local/lib/rascal-device-manager/rascal-helper` (root:root 0755). `sudoers` kuralı yalnızca bu programa izin verir.
* Helper sabit bir komut listesi kabul eder, her argümanı yeniden doğrular; SSID'ler hex olarak gelir, şifreler/PSK'ler **stdin** üzerinden okunur (process listesinde görünmez).
* Mutasyonlar iki ayrı anahtarla korunur:
  1. `/etc/rascal-device-manager/rascal.env` → `LINUX_ALLOW_SYSTEM_CHANGES=true`
  2. `/etc/rascal-device-manager/helper.conf` → `ALLOW_CHANGES=true`

  İkisi de varsayılan olarak `false`'tur. Yalnızca biri açıksa hiçbir değişiklik yapılamaz.
* İstisna: `service-restart rascal-ap.service|rascal-dhcp.service` her zaman izinlidir; bu, "yerel erişimi geri yükleme" mekanizmasının değişiklikler kapalıyken bile çalışabilmesi içindir.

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

## 5. Yönetilen hostapd kopyası (AP ayarlarını panelden değiştirmek için)

Helper orijinal hostapd dosyanıza **asla** dokunmaz; yalnızca `/etc/rascal-device-manager/hostapd-ap0.conf` kopyasını düzenler. AP ayarlarının panelden değiştirilebilmesi için `rascal-ap.service`'in bu kopyayı kullanması gerekir. Bu tamamen manuel ve geri alınabilir bir adımdır.

```bash
# 1) Mevcut servis tanımını inceleyin; hostapd hangi dosyayı kullanıyor?
systemctl cat rascal-ap.service

# 2) Kopyayı oluşturun (kaynak yolu kendi sisteminize göre değiştirin)
sudo cp -p /etc/hostapd/rascal-ap.conf /etc/rascal-device-manager/hostapd-ap0.conf
sudo chown root:root /etc/rascal-device-manager/hostapd-ap0.conf
sudo chmod 0600 /etc/rascal-device-manager/hostapd-ap0.conf

# 3) Panelin okuyabilmesi için (şifre içermeyen alanları okur) grup okuma izni:
sudo chgrp rascal /etc/rascal-device-manager/hostapd-ap0.conf
sudo chmod 0640 /etc/rascal-device-manager/hostapd-ap0.conf

# 4) Servisi drop-in ile yeni dosyaya yönlendirin (orijinal unit dosyası değişmez)
sudo systemctl edit rascal-ap.service
```

Açılan editöre (mevcut `ExecStart` satırını kendi sisteminizdekiyle eşleştirerek):

```ini
[Service]
ExecStart=
ExecStart=/usr/sbin/hostapd /etc/rascal-device-manager/hostapd-ap0.conf
```

```bash
sudo systemctl daemon-reload
sudo systemctl restart rascal-ap.service
systemctl status rascal-ap.service      # active (running) olmalı
```

**Geri alma:** `sudo systemctl revert rascal-ap.service && sudo systemctl restart rascal-ap.service`

> Kopyada `ssid=` yerine `ssid2=<hex>` kullanılması normaldir; helper SSID'yi hex yazar (özel karakterler güvenli olur).

### dnsmasq

* Bağlı istemci listesi `LINUX_DHCP_LEASES_FILE` (varsayılan `/var/lib/misc/dnsmasq.leases`) dosyasından okunur. `rascal` kullanıcısının okuyabildiğini doğrulayın: `sudo -u rascal cat /var/lib/misc/dnsmasq.leases`.
* DHCP aralığı yalnızca görüntülenir (`LINUX_DNSMASQ_CONFIG` dosyasından). Linux Mode'da IP/subnet/DHCP değişikliği **desteklenmez** (`canChangeNetwork=false`), çünkü Netplan değişikliği gerektirir ve uzaktan yapılması erişimi kalıcı olarak kesebilir.

## 6. wpa_supplicant gereksinimleri

`wlan0` yönetimi `wpa_cli` üzerinden yapılır. wpa_supplicant yapılandırmanızda şunlar olmalı:

```ini
ctrl_interface=DIR=/run/wpa_supplicant GROUP=netdev
update_config=1          # save_config ile ağların kalıcı olarak kaydedilebilmesi için
country=TR               # ülke kodu (5 GHz kanalları ve güç limitleri için zorunlu)
```

* Servis adı: `wpa_supplicant@wlan0.service` (farklıysa `LinuxSystemProvider` servis listesini güncelleyin).
* DHCP, `wlan0` için systemd-networkd tarafından yapılır (Netplan'da `dhcp4: true`). Helper bağlantı sonrası `networkctl renew wlan0` çağırır.
* Panelin kaydettiği ağlar hem SQLite'ta (meta veri + türetilmiş PSK) hem wpa_supplicant yapılandırmasında tutulur. WPA/WPA2 için düz şifre yerine **PBKDF2 ile türetilmiş 64 hex PSK** kullanılır; düz şifre helper'a hiç ulaşmaz. WPA3-SAE PSK desteklemediği için SAE şifresi stdin ile iletilir.

## 7. AP + STA tek kanal kısıtı

Tek radyolu çipte (`brcmfmac`) `ap0` ve `wlan0` aynı anda farklı kanallarda çalışamaz. Uygulamanın bu kısıtı ele alışı:

1. **Tarama sonuçlarında etki gösterimi** (`apChannelImpact`):
   * `none` — aynı kanal, kesinti yok
   * `channel-change` — AP aynı bantta başka kanala taşınacak (istemciler birkaç saniye kopar)
   * `band-change` — AP 2.4 ⇄ 5 GHz değiştirecek; yalnızca 2.4 GHz destekleyen cihazlar paneli kaybedebilir
   * `unsupported` — DFS (52–144) veya 6 GHz kanalı; AP bu kanallarda yayın yapamaz, bağlantıya izin verilmez
2. **Bağlantı akışı:** yedekle → AP'yi hedef kanala taşı (`ap-set-channel`) → wlan0'ı bağla → gerçek kanalı doğrula, gerekirse tekrar hizala → İnternet kontrolü.
3. **Başarısızlıkta:** önceki wlan0 yapılandırması geri yüklenir, AP önceki kanalına döner, AP/DHCP servislerinin çalıştığı doğrulanır.
4. Bağlantı sırasında AP yeniden başlarken tarayıcı geçici olarak kopar. Arayüz bunu "Device not reachable" bandıyla gösterir ve işlem durumunu sorgulamaya devam eder; işlem sunucuda yürümeye devam eder ve sonucu SQLite'ta saklanır.

**Cihaz üzerinde doğrulanması gerekenler:**

* `iw list` çıktısında `valid interface combinations` bölümünde `#{ managed } <= 1, #{ AP } <= 1, ... #channels <= 1` olmalı.
* Bazı sürücülerde STA'nın farklı kanala bağlanması AP'yi otomatik düşürür; bu durumda helper'daki `ap-set-channel` sırası (önce AP, sonra STA) korunmalıdır.
* 5 GHz AP için hostapd yapılandırmasında `country_code`, `ieee80211d=1`, `hw_mode=a` ve uygun `ht_capab/vht` ayarları gerekebilir. Güvenilirlik için STA ağlarının 2.4 GHz'de tutulması önerilir.

## 8. Zaman aşımı, yedekleme ve otomatik rollback

| Mekanizma | Nerede | Davranış |
|---|---|---|
| Bağlantı zaman aşımı | `WIFI_CONNECT_TIMEOUT_SECONDS` (45 sn) | Süre dolarsa işlem `timeout` ile biter ve rollback yapılır |
| Önceki yapılandırmayı yedekleme | `IWifiProvider.snapshot()`, `ap-backup` | wpa_supplicant ağ listesi + seçili ağ; hostapd/dnsmasq kopyaları `/var/lib/rascal-helper/backups` (son 10) |
| Otomatik rollback (Wi-Fi) | `WifiService.failAndRollback` | Yeni eklenen kaydedilmemiş ağlar silinir, önceki ağ seçilir, AP kanalı geri alınır |
| Commit/confirm (AP) | `AP_CONFIRM_TIMEOUT_SECONDS` (120 sn) | SSID/şifre/kanal değişikliğinden sonra kullanıcı yeni ağa bağlanıp "Keep changes" demezse otomatik geri alınır |
| Bağlantı doğrulama | `verifying_internet` aşaması | wlan0 IP'sine bağlı TCP denemesi (1.1.1.1:53 vb.); Wi-Fi bağlantısı ile İnternet erişimi ayrı raporlanır |
| Yerel erişimi geri yükleme | `ensureUp()` | AP servisi aktif değilse `rascal-ap` ve `rascal-dhcp` yeniden başlatılır (her rollback sonrası ve açılışta) |
| İşlem durumunu saklama | SQLite `operations` tablosu | Uygulama çökerse açılışta yarım kalan işlemler `interrupted` olarak işaretlenir; süresi geçmiş onay bekleyen AP değişiklikleri geri alınır |

**Ek güvenlik ağı (önerilen):** Uygulamadan bağımsız basit bir watchdog, panel tamamen çökse bile AP'nin ayakta kalmasını sağlar:

```ini
# /etc/systemd/system/rascal-ap-watchdog.service
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'systemctl is-active --quiet rascal-ap.service || systemctl restart rascal-ap.service rascal-dhcp.service'

# /etc/systemd/system/rascal-ap-watchdog.timer
[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
[Install]
WantedBy=timers.target
```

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

- [ ] `wpa_cli` çıktı formatları (`scan_results`, `status`, `list_networks`) — Ubuntu sürümüne göre küçük farklar olabilir.
- [ ] Yanlış şifre tespiti: `[TEMP-DISABLED]` bayrağı ve `4WAY_HANDSHAKE → DISCONNECTED` geçişi.
- [ ] `iw dev ap0 station dump` komutunun root olmadan çalışması (çalışmazsa helper'a taşınmalı).
- [ ] `journalctl` erişimi (`systemd-journal` grubu) ve `systemctl show` çıktıları.
- [ ] `ProtectSystem=strict` altında helper'ın `/etc/rascal-device-manager` ve `/var/lib/rascal-helper` dışına yazmaya ihtiyaç duymadığı.
- [ ] `hostapd_cli -i ap0 status` için kontrol soketinin (`ctrl_interface`) hostapd yapılandırmasında tanımlı olduğu.

## 11. Sorun giderme

| Belirti | Kontrol |
|---|---|
| Panel açılmıyor | `systemctl status rascal-device-manager`, `journalctl -u rascal-device-manager -n 100`, `ip addr show ap0` |
| "System changes are disabled" | `rascal.env` ve `helper.conf` anahtarlarının ikisi de `true` mu? |
| `sudo: a password is required` | `/etc/sudoers.d/rascal-device-manager` var mı, `visudo -c` hatasız mı? |
| Tarama boş | `sudo wpa_cli -i wlan0 scan_results`, wpa_supplicant servisi aktif mi? |
| Bağlantı sonrası panel kayboldu | AP kanal değiştirdi; cihaz Wi-Fi'ına yeniden bağlanın. 1–2 dk içinde rollback/ensureUp devreye girer |
| Loglar boş | `id rascal` çıktısında `systemd-journal` grubu var mı? |
