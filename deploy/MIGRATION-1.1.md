# 1.0.0 → 1.1.0 Geçiş Rehberi (kurulu Raspberry Pi)

Bu rehber, panelin zaten kurulu ve çalışır durumda olduğu Raspberry Pi'yi 1.1.0 sürümüne geçirmek içindir. Tüm komutlar **cihaz üzerinde, sizin tarafınızdan** çalıştırılır. Paket hazırlama adımı geliştirme bilgisayarında yapılır.

> **Fiziksel erişim şart.** Geçişi klavye/monitör veya seri konsol erişiminiz varken yapın. Wi-Fi ve AP servisleri yeniden başlatılacak; SSH ve panel bağlantısı birkaç kez kopabilir.

Tahmini süre: 30–45 dakika (testler dahil).

---

## 1. Bu sürümde ne değişti?

| Alan | 1.0.0 | 1.1.0 |
|---|---|---|
| Bağlantı sırası | Önce AP kanalı, sonra STA; mevcut bağlantı kontrolsüz | Yedekle → wlan0'ı kontrollü kes (otomatik yeniden bağlanma engellenir, eski IP silinir) → AP'yi taşı → AP+IP+DHCP doğrula → bağlan → SSID/BSSID/**yeni** DHCP adresi/gerçek kanal doğrula → İnternet → kalıcı kaydet |
| Eski IP | IP görünüyorsa başarılı sayılıyordu | Yalnızca bu deneme sırasında alınan adres kabul edilir |
| Kayıtlı ağ | Aynı SSID'li kayıt kimlik doğrulamadan **önce siliniyordu** | Yeni kayıt eskisinin yanına geçici eklenir; eski kayıt yalnızca doğrulanmış bağlantıdan sonra değiştirilir |
| Snapshot | Yalnızca network ID listesi | Tüm ağların önceliği, etkin/pasif durumu, `wpa-wlan0.conf`'un root'a ait yedeği, AP kanalı |
| Rollback | Doğrulanmadan "rolled back" raporlanabiliyordu | Hedefi kes → AP kanalını geri al → Wi-Fi yapılandırmasını geri yükle → AP IP + DHCP + yayın + önceki bağlantı doğrulanır. Doğrulanamazsa **ROLLBACK_FAILED** raporlanır |
| Çökme durumu | Uygulama içi kurtarma | Ek olarak **bağımsız `rascal-network-guard`** (root systemd timer): panel çökse bile süresi geçen işlemi geri alır, AP'yi ayakta tutar |
| Kanal seçimi | `rascal-ap-setup.sh` paneli ezebiliyordu | Root'a ait, süreli **kanal override**'ı (`/run/rascal-helper`) yalnızca panel isteğinde yazılır; normal açılışta kullanılmaz |
| AP sağlığı | "Servis active" yeterli sayılıyordu | Servis + hostapd yayını + `ap0` üzerinde `192.168.1.1/24` + DHCP + `iw` ile gerçek kanal birlikte kontrol edilir |
| Wi-Fi servisi | `wpa_supplicant@wlan0` sabit | `WIFI_SERVICE` ile ayarlanabilir, varsayılan `netplan-wpa-wlan0.service` |
| systemd | `PrivateTmp=true` | `PrivateTmp=false`, `ReadWritePaths=… /tmp` (cihazda doğrulanan düzeltme) |
| sudoers | `Defaults:rascal !requiretty …` | Yalnızca tek kural satırı (sudo-rs uyumlu) |

## 2. Geliştirme bilgisayarında: paketi hazırlayın

```bash
npm ci
npm test            # 109 test geçmeli
npm run build
npm run package     # → release/rascal-device-manager-1.1.0.tar.gz
```

Paketi cihaza kendi yönteminizle kopyalayın (ör. `scp`).

## 3. Cihazda: mevcut durumu yedekleyin

```bash
sudo mkdir -p /root/rascal-backup-1.0
cd /root/rascal-backup-1.0
sudo tar czf etc-rascal.tgz /etc/rascal-device-manager
sudo cp -a /usr/local/bin/rascal-ap-setup.sh /usr/local/bin/rascal-ap-ready.sh .
sudo cp -a /etc/sudoers.d/rascal-device-manager sudoers.rascal
sudo cp -a /etc/systemd/system/rascal-device-manager.service .
sudo cp -a /etc/systemd/system/rascal-device-manager.service.d . 2>/dev/null || true
systemctl cat rascal-ap.service rascal-dhcp.service netplan-wpa-wlan0.service rascal-device-manager.service | sudo tee units.txt >/dev/null
{ iw dev; ip addr show ap0; ip addr show wlan0; sudo wpa_cli -i wlan0 list_networks; } 2>&1 | sudo tee state-before.txt >/dev/null
```

Not edin: AP kanalı (`iw dev ap0 info | grep channel`), wlan0 bağlı mı ve hangi ağa.

## 4. Değişiklikleri geçici olarak kapatın

Geçiş sırasında panelin ağ değişikliği yapmasını engelleyin:

```bash
sudo sed -i 's/^ALLOW_CHANGES=.*/ALLOW_CHANGES=false/' /etc/rascal-device-manager/helper.conf
```

## 5. Yeni sürümü kurun

```bash
tar xzf rascal-device-manager-1.1.0.tar.gz
cd rascal-device-manager-1.1.0
sudo ./scripts/update.sh
```

`update.sh` şunları yapar ve sağlık kontrolü başarısız olursa önceki sürüme döner:

- `/opt/rascal-device-manager` (önceki sürüm: `/opt/rascal-device-manager.prev`)
- `/usr/local/lib/rascal-device-manager/{rascal-common.sh, rascal-helper, rascal-network-guard}`
- `/etc/tmpfiles.d/rascal-helper.conf` → `/run/rascal-helper`, `/var/lib/rascal-helper`
- `rascal-network-guard.service` + `.timer` (etkinleştirilir)
- yeni systemd unit (PrivateTmp=false, /tmp yazılabilir)
- yeni sudoers kuralı (`visudo -cf` ile doğrulanır; başarısızsa eskisi korunur)

**Dokunmadıkları:** `rascal.env`, `helper.conf`, hostapd/dnsmasq/wpa dosyaları, `/usr/local/bin/rascal-ap-*.sh`, `rascal-ap`/`rascal-dhcp`/`netplan-wpa-wlan0` servisleri.

### 5.1 Elle yapılmış unit değişikliklerini temizleyin

1.0.0'da `PrivateTmp=false` ve `ReadWritePaths=/tmp` ayarlarını elle eklediyseniz bunlar artık unit dosyasının kendisinde var:

```bash
systemctl cat rascal-device-manager.service      # drop-in (…service.d/override.conf) var mı?
sudo systemctl revert rascal-device-manager.service   # yalnızca drop-in'iniz bu iki ayardan ibaretse
sudo systemctl daemon-reload
```

Unit dosyasını doğrudan düzenlediyseniz `update.sh` onu paketle gelen sürümle değiştirmiştir; ek özelleştirmelerinizi yedekteki dosyayla karşılaştırın.

### 5.2 sudoers

```bash
sudo visudo -c
sudo cat /etc/sudoers.d/rascal-device-manager    # tek satır: rascal ALL=(root) NOPASSWD: …/rascal-helper
sudo -u rascal sudo -n /usr/local/lib/rascal-device-manager/rascal-helper wifi-status   # parola sormamalı
```

## 6. `helper.conf` dosyasına yeni anahtarları ekleyin

`helper.conf` dosyanızın üzerine yazılmaz. Eksik anahtarları ekleyin (değerleri kendi sisteminize göre kontrol edin):

```bash
sudo tee -a /etc/rascal-device-manager/helper.conf >/dev/null <<'EOF'

# --- 1.1.0 ---
WIFI_SERVICE=netplan-wpa-wlan0.service
WPA_CONF=/etc/rascal-device-manager/wpa-wlan0.conf
WPA_CTRL=/run/wpa_supplicant
AP_ADDRESS=192.168.1.1/24
AP_READY_SCRIPT=/usr/local/bin/rascal-ap-ready.sh
DEFAULT_CHANNEL=6
DEFAULT_HW_MODE=g
STA_WAIT_SECONDS=10
EOF
```

Kontroller:

```bash
grep -E '^(ctrl_interface|update_config)' /etc/rascal-device-manager/wpa-wlan0.conf
# ctrl_interface=DIR=/run/wpa_supplicant …   → WPA_CTRL ile aynı dizin olmalı
# update_config=1                            → save_config için zorunlu
systemctl cat netplan-wpa-wlan0.service | grep -E 'ExecStart|wpa-wlan0.conf'
# wpa_supplicant'ın /etc/rascal-device-manager/wpa-wlan0.conf ile başladığını doğrulayın
```

`rascal.env` için yeni anahtarlar opsiyoneldir; varsayılanlar gerçek cihaza göre ayarlıdır (`WIFI_SERVICE=netplan-wpa-wlan0.service`, `AP_ADDRESS=192.168.1.1/24`). Farklıysa ekleyin.

## 7. AP başlangıç script'lerini birleştirin (kanal override uyumluluğu)

Mevcut `rascal-ap-setup.sh`, harici Wi-Fi bağlıysa onun kanalını, değilse 6'yı kullanıyor. Kanal değişimi sırasında wlan0 kasıtlı olarak bağlantısız olduğu için bu script, panelin istediği kanalı **6 ile eziyordu**. 1.1.0 ile gelen referans script'ler kanalı şu öncelikle seçer:

1. **override** — yalnızca panelin açık isteğiyle helper tarafından yazılan, root'a ait, süreli dosya (`/run/rascal-helper/ap-channel.override`; `/run` tmpfs olduğu için yeniden başlatmada silinir)
2. **sta** — wlan0 şu an bağlıysa `iw` ile okunan gerçek kanal (yalnızca açılışta, wlan0'ın bağlanması için `STA_WAIT_SECONDS` kadar beklenir)
3. **saved-default** — panelin AP ayarlarında açıkça seçilmiş kanal
4. **DEFAULT_CHANNEL** — 6 (harici Wi-Fi yokken bağımsız AP)

Sizin script'lerinizi görmediğim için referans sürümlerle **karşılaştırıp birleştirin**:

```bash
diff -u /usr/local/bin/rascal-ap-setup.sh /opt/rascal-device-manager/deploy/system/rascal-ap-setup.sh
diff -u /usr/local/bin/rascal-ap-ready.sh /opt/rascal-device-manager/deploy/system/rascal-ap-ready.sh
```

Mevcut script'leriniz yalnızca arayüz oluşturma + kanal seçimi + IP atama yapıyorsa referans sürümleri doğrudan kullanabilirsiniz:

```bash
sudo install -m 0755 -o root -g root /opt/rascal-device-manager/deploy/system/rascal-ap-setup.sh /usr/local/bin/rascal-ap-setup.sh
sudo install -m 0755 -o root -g root /opt/rascal-device-manager/deploy/system/rascal-ap-ready.sh /usr/local/bin/rascal-ap-ready.sh
```

Ek işler yapıyorlarsa (iptables, MAC ayarı vb.) bunları koruyun ve yalnızca **kanal seçimi bölümünü** referanstaki `rascal_override_read → rascal_sta_channel → saved-default → DEFAULT_CHANNEL` sırasıyla değiştirin. Referans script'ler `/usr/local/lib/rascal-device-manager/rascal-common.sh` dosyasını kullanır (5. adımda kuruldu).

`rascal-ap.service`'in bu script'leri çalıştırdığını doğrulayın:

```bash
systemctl cat rascal-ap.service | grep -E 'ExecStartPre|ExecStartPost|ExecStart='
```

Çalıştırmıyorsa örnek drop-in: `deploy/system/rascal-ap.service.d-override.conf.example`.

Test (AP birkaç saniye kopar):

```bash
sudo systemctl restart rascal-ap.service rascal-dhcp.service
cat /run/rascal-helper/ap-channel.state        # CHANNEL=…, SOURCE=sta|saved-default|default
journalctl -t rascal-ap-setup -t rascal-ap-ready -n 20 --no-pager
```

## 8. Servisleri yeniden başlatın ve kontrol edin

```bash
sudo systemctl daemon-reload
sudo systemctl restart rascal-device-manager.service
systemctl status rascal-device-manager.service rascal-network-guard.timer --no-pager
sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status
# ap=healthy channel=…   transaction=none   override=none
sudo -u rascal sudo -n /usr/local/lib/rascal-device-manager/rascal-helper txn-status    # none
```

Panelde **Access Point** sayfasındaki sağlık kutucuklarının (Broadcasting, Address 192.168.1.1, DHCP server, AP service) yeşil olduğunu kontrol edin. hostapd ile fiziksel kanal farklıysa sayfada uyarı görünür.

## 9. Değişiklikleri yeniden açın

```bash
sudo sed -i 's/^ALLOW_CHANGES=.*/ALLOW_CHANGES=true/' /etc/rascal-device-manager/helper.conf
grep LINUX_ALLOW_SYSTEM_CHANGES /etc/rascal-device-manager/rascal.env    # true olmalı
sudo systemctl restart rascal-device-manager.service
```

## 10. Kabul testleri

İkinci bir terminalde logları izleyin:

```bash
journalctl -f -u rascal-device-manager -t rascal-helper -t rascal-network-guard -t rascal-ap-setup -t rascal-ap-ready
```

| # | Test | Beklenen |
|---|---|---|
| 1 | Aynı kanaldaki bir ağa bağlan | Aşamalar: Backing up → Disconnecting → Connecting → … → Saving configuration → Connected. AP kanalı değişmez |
| 2 | Kayıtlı bir ağa **yanlış şifre** gir | Incorrect Password; "Previous connection … restored and verified". `sudo wpa_cli -i wlan0 list_networks` çıktısı teste öncekiyle aynı (eski kayıt silinmemiş) |
| 3 | Farklı kanaldaki ağa bağlan | Moving access point → Verifying access point → bağlantı. Telefon AP'ye otomatik yeniden bağlanır. `cat /run/rascal-helper/ap-channel.state` → `SOURCE=override`; işlem bitince override silinmiş olmalı (`guard status` → `override=none`) |
| 4 | DHCP vermeyen bir ağ (varsa) | Connection Failed (DHCP), önceki ağ ve AP kanalı geri gelir |
| 5 | **Çökme testi**: farklı kanallı bir bağlantı başlatın, "Connecting" görünürken `sudo systemctl kill -s SIGKILL rascal-device-manager` | Panel yeniden başlar (Restart=always) ve açılışta yarım işlemi guard ile geri alır. Panel de başlamasa guard, işlemin süresi dolunca (varsayılan ≈5 dk) geri alır. Hızlandırmak için: `sudo …/rascal-network-guard rollback` |
| 6 | **Bağımsız AP açılışı**: harici ağı kapatın (veya kayıtlı ağları devre dışı bırakın) ve `sudo reboot` | AP kanal 6'da (veya panelde seçilen varsayılanda) yayın yapar, `SOURCE=default`/`saved-default`. Panel `http://192.168.1.1` adresinden açılır |
| 7 | Harici ağ varken reboot | `SOURCE=sta`, AP ve wlan0 aynı kanalda (`iw dev`) |

## 11. Sorun olursa: geri dönüş

```bash
# Uygulama
sudo systemctl stop rascal-device-manager
sudo rm -rf /opt/rascal-device-manager && sudo mv /opt/rascal-device-manager.prev /opt/rascal-device-manager
sudo cp /root/rascal-backup-1.0/rascal-device-manager.service /etc/systemd/system/
# AP script'leri (değiştirdiyseniz)
sudo cp /root/rascal-backup-1.0/rascal-ap-setup.sh /root/rascal-backup-1.0/rascal-ap-ready.sh /usr/local/bin/
# sudoers (1.0 helper'ı ile de çalışır; sudo-rs kullanıyorsanız !requiretty'siz sürümü koruyun)
# Guard'ı durdurun (1.0 helper'ı transaction komutlarını bilmez)
sudo systemctl disable --now rascal-network-guard.timer
sudo systemctl daemon-reload
sudo systemctl restart rascal-ap.service rascal-dhcp.service rascal-device-manager.service
```

1.0 helper'ını geri yüklemek için: `sudo install -m 0755 /opt/rascal-device-manager/deploy/helper/rascal-helper /usr/local/lib/rascal-device-manager/rascal-helper` (geri alınmış `/opt` dizininden).

## 12. Cihazda doğrulanması gereken varsayımlar

Bu sürümün Linux kod yolu wpa_supplicant/hostapd simülasyonuyla test edildi; aşağıdakiler gerçek donanımda kontrol edilmeli:

- [ ] `wpa_cli disconnect` sonrası `netplan-wpa-wlan0` kendi başına yeniden bağlanmıyor (kanal değişimi sırasında).
- [ ] `ip -4 addr flush dev wlan0 scope global` systemd-networkd'nin sonraki DHCP'sini bozmuyor (`networkctl renew wlan0` ile yeni adres geliyor).
- [ ] `wpa_cli reconfigure` sonrası ağ ID'leri dosya sırasıyla yeniden atanıyor ve önceki ağa `select_network` ile dönülebiliyor.
- [ ] `hostapd_cli -i ap0 status` çalışıyor (hostapd yapılandırmasında `ctrl_interface` tanımlı). Değilse sağlık kontrolü `iw dev ap0 info` ile yedeklenir.
- [ ] Guard'ın `ap.config` geri alması, `hostapd-ap0.conf` yedeğiyle doğru çalışıyor.
- [ ] `STA_WAIT_SECONDS=10` açılışta wlan0'ın bağlanması için yeterli (gerekirse artırın).
