# 1.1.3 → 1.1.4 Geçiş Rehberi

Bu sürüm iki konuyu kapsar:

1. **Sonsuz rollback döngüsünün düzeltilmesi** (USB → SD taşımasından sonra görüldü).
2. **AP ağının 192.168.1.1/24'ten 192.168.50.1/24'e taşınması.** Ağ artık tek merkezi dosyadan yönetilir ve geçiş korumalıdır.

**Sıfırdan kurulum gerekmez.** Wi-Fi kayıtları (`wpa-wlan0.conf`), kullanıcılar, SQLite veritabanı, cihaz kimliği, hostapd SSID/parola/kanal ayarları ve PM2 uygulamaları korunur.

> **İki aşama vardır:**
> - **A. `update.sh`:** AP adresini **değiştirmez**. Mevcut ağ (192.168.1.1/24) `ap-network.conf` dosyasına kaydedilir ve cihaz aynı adreste çalışmaya devam eder.
> - **B. `migrate-ap-network.sh`:** Adresi 192.168.50.1'e taşır. Geçiş sırasında eski adres de `ap0` üzerinde kalır. Siz onaylamazsanız her şey kendiliğinden geri döner.

---

## 1. Sonsuz rollback döngüsü: gerçek neden

| Gözlem | Neden |
|---|---|
| `transaction=wifi.connect remaining=0s previous_boot=1 attempts=16` | `rascal_rollback` doğrulanamayan her denemeden sonra `ATTEMPTS`'i artırıp transaction'ı **açık** bırakıyordu. Bir **üst sınır yoktu**. Guard her 30 sn'de bir yeniden deniyordu |
| Her deneme başarısız | Rollback'in Wi-Fi adımı önce `wpa_cli reconfigure`, olmazsa `systemctl restart netplan-wpa-wlan0.service` çalıştırıyordu. SD karttaki sistemde bu unit **yok**; wlan0'ı NetworkManager + wpa_supplicant yönetiyor. Adım her seferinde "failed" oldu, bu yüzden rollback hiç "verified" olmadı |
| AP tekrar tekrar kesiliyor | Her deneme AP'yi önceki kanala taşımaya ya da yeniden başlatmaya çalışıyordu, AP sağlıklı olsa bile. Önceki açılıştan kalan bir transaction için wlan0 bağlantısı da her seferinde kesiliyordu |
| Yerel erişim koruması devre dışı | Süresi geçmiş transaction varken guard `check` rollback'ten sonra çıkıyordu. Normal AP denetimi (`supervise`) hiç çalışmıyordu |
| Panel kilitli | Açık transaction yüzünden "New connections are blocked" uyarısı kalıcı oldu |

**1.1.4'te yapılanlar:**

- **En çok 3 deneme** (`ROLLBACK_MAX_ATTEMPTS=3`). Denemeler arasında en az `ROLLBACK_RETRY_INTERVAL=120` sn bırakılır.
- **Terminal durum:**
  - Sınır aşılınca transaction **FAILED** olarak kapatılır.
  - Kayıt `/var/lib/rascal-helper/transaction.failed` dosyasında korunur; rollback adımları ayrıca `transaction.failed.rollback` dosyasına yazılır.
  - Guard bu kayıt nedeniyle bir daha ağa müdahale etmez.
  - Panel bir uyarı gösterir ("An earlier rollback was stopped after N attempts"). "Dismiss" uyarıyı gizler, kayıt silinmez.
  - Sizin durumunuzdaki gibi zaten 3'ten fazla denemesi olan bir kayıt, **ilk guard turunda hiçbir ağ işlemi yapılmadan** kapatılır.
- **Önceki açılıştan kalan transaction:**
  - Yarıda kalan bağlantı yalnızca bellekteydi ve reboot ile kayboldu. Bu yüzden wlan0 **kesilmez**.
  - Wi-Fi yapılandırması yalnızca yedekten farklıysa ve çalışan wpa_supplicant gerçekten o dosyayı kullanıyorsa geri yüklenir.
  - Sağlıklı AP'ye dokunulmaz.
- **Sağlıklı AP'yi koruma:** yeniden denemelerde sağlıklı AP yeniden başlatılmaz. Rollback'in sonunda yerel erişim doğrulanır.
- **Wi-Fi yöneticisi tespiti (`rascal_wifi_manager`):**
  - `WIFI_SERVICE`, `netplan-wpa-wlan0.service` veya `wpa_supplicant@wlan0.service`: yalnızca **kurulu ve aktifse** yeniden başlatılabilir.
  - NetworkManager wlan0'ı yönetiyorsa: `nmcli device connect wlan0` çağrılır; NetworkManager **asla yeniden başlatılmaz**.
  - Yalnızca kontrol soketi varsa: `wpa_cli`.
  - Hiçbiri yoksa: Wi-Fi adımı "skipped" olur ve hiçbir servis yeniden başlatılmaz.
  - Tespit sonucu `/run/rascal-helper/wifi-manager.status` dosyasına ve `rascal-network-guard status` çıktısına yazılır.
- **Yerel erişim denetimi** rollback sonucundan bağımsız olarak her turda çalışır. Bekleyen işlem yokken guard yalnızca AP gerçekten bozuksa müdahale eder (önceki gibi hız sınırlı).
- Helper `service-restart` komutu, kurulu olmayan bir unit'i yeniden başlatmayı reddeder.

## 2. AP ağı: 192.168.50.1/24

| | Eski | Yeni |
|---|---|---|
| AP adresi | 192.168.1.1/24 | **192.168.50.1/24** |
| DHCP | 192.168.1.10 – 192.168.1.200 | **192.168.50.10 – 192.168.50.200** |
| Panel | http://192.168.1.1 | **http://192.168.50.1** |

**Tek kaynak:** `/etc/rascal-device-manager/ap-network.conf` (`AP_ADDRESS`, `AP_DHCP_START`, `AP_DHCP_END`). Bu dosyayı okuyanlar:

- panel: `HOST=ap`, `ALLOWED_CLIENT_CIDRS=ap`, sağlık kontrolü, AP ekranı
- `rascal-ap-ready.sh` (ap0 adresi; eski adresler kaldırılır)
- guard ve rollback
- geçiş betiği (`dnsmasq-ap0.conf` ve `rascal.env`'i birlikte günceller)

Adres artık birden fazla dosyada sabit yazılı değildir.

**Eski rollback kayıtları eski adrese döndüremez:**

- AP adresi hiçbir zaman yedekten alınmaz, yalnızca merkezi dosyadan okunur.
- `ap-restore` ve guard rollback'i başka subnet'e ait DHCP (`dnsmasq`) yedeklerini geri yüklemez, yalnızca loglar.
- `confirm` adımında eski DHCP yedekleri arşive taşınır.
- Geçiş kendisi bir transaction değildir. Geri dönüş yalnızca bilinçli `revert` ile ya da onaylanmamış geçişin zamanlayıcısıyla olur.

**Uplink çakışması:**

- Bağlanılan Wi-Fi ağı AP ile aynı subnet'teyse (ör. 192.168.50.0/24 kullanan bir modem) bağlantı `subnet_conflict` ile reddedilir ve geri alınır.
- Hata mesajı çakışan adresi ve ne yapılacağını söyler.
- Geçiş betiği de hedef subnet'i kullanan bir arayüz varsa (wlan0, eth0, VPN…) **başlamaz**.

**Firewall:** depoda firewall kuralı yoktur. Geçiş betiği `iptables`/`nft` kurallarında eski subnet'i görürse yalnızca uyarır; kurallar değiştirilmez.

---

## 3. Geliştirme bilgisayarında: paket

```bash
npm ci
npm test             # 220 test geçmeli
npm run build
npm run package      # → release/rascal-device-manager-1.1.4.tar.gz
```

## 4. Cihazda — A: güncelleme (adres değişmez)

Şu anki durumunuz: guard timer durdurulmuş, transaction dosyası yedeklenip kaldırılmış, AP sağlıklı. Bu durum güncelleme için uygundur (`update.sh` açık transaction varken çalışmaz).

```bash
# Ön kontrol
sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status    # transaction=none
ip -4 addr show ap0                                                     # 192.168.1.1/24
systemctl is-active NetworkManager wpa_supplicant netplan-wpa-wlan0 2>&1 | paste -sd' '

# Ek yedek
sudo mkdir -p /root/rascal-backup-1.1.3 && cd /root/rascal-backup-1.1.3
sudo tar czf etc-rascal.tgz /etc/rascal-device-manager
sudo tar czf var-rascal.tgz /var/lib/rascal-device-manager /var/lib/rascal-helper
sudo cp -a /usr/local/bin/rascal-ap-setup.sh /usr/local/bin/rascal-ap-ready.sh .

# Güncelleme
tar xzf rascal-device-manager-1.1.4.tar.gz && cd rascal-device-manager-1.1.4
sudo ./scripts/update.sh
```

`update.sh`:

- `ap-network.conf` yoksa **mevcut** ağı kaydeder ("Recording the current AP network … 192.168.1.1/24 (unchanged)").
- Bileşenleri günceller ve sağlığı doğrular. Başarısız olursa her şeyi geri yükler.
- Sonunda guard timer'ını **yeniden etkinleştirir** (`enable --now`). Yeni guard sınırlı deneme yaptığı için güvenlidir.

AP başlangıç script'ini güncelleyin. Bu adım **gerekli**: adres artık merkezi dosyadan atanıyor ve eski adresler temizleniyor.

```bash
diff -u /usr/local/bin/rascal-ap-ready.sh /opt/rascal-device-manager/deploy/system/rascal-ap-ready.sh
sudo install -m 0755 -o root -g root /opt/rascal-device-manager/deploy/system/rascal-ap-ready.sh /usr/local/bin/rascal-ap-ready.sh
sudo install -m 0755 -o root -g root /opt/rascal-device-manager/deploy/system/rascal-ap-setup.sh /usr/local/bin/rascal-ap-setup.sh
```

İsteğe bağlı: `helper.conf`'a deneme sınırı ayarlarını ekleyin (varsayılanlar zaten bu değerlerdir). `WIFI_SERVICE` satırına dokunmanız gerekmez, gerçek yönetici otomatik tespit edilir.

```bash
sudo tee -a /etc/rascal-device-manager/helper.conf >/dev/null <<'EOF'

# --- 1.1.4 ---
ROLLBACK_MAX_ATTEMPTS=3
ROLLBACK_RETRY_INTERVAL=120
EOF
```

Kontrol:

```bash
sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status
#   ap_network=192.168.1.1/24 … source=ap-network.conf
#   wifi_manager=networkmanager (ya da service/wpa-ctrl) configured=netplan-wpa-wlan0.service(not-installed)
#   transaction=none
systemctl is-active rascal-network-guard.timer     # active
cat /etc/rascal-device-manager/ap-network.conf
```

Daha önce kaldırdığınız transaction yedeğini geri koymayın. Koyarsanız (ör. `ATTEMPTS=16` ile) ilk guard turu onu ağa dokunmadan FAILED olarak kapatır ve panelde bir uyarı gösterir; döngü oluşmaz.

## 5. Cihazda — B: AP ağını 192.168.50.1'e taşıma

> Mümkünse SSH'ı **Ethernet** üzerinden yapın. AP üzerinden yapıyorsanız da bağlantınız kopmaz: eski adres `confirm` adımına kadar `ap0` üzerinde kalır.

```bash
M=/opt/rascal-device-manager/scripts/migrate-ap-network.sh
sudo $M plan                 # salt-okuma: mevcut → hedef, kontroller
```

`plan` şunları kontrol eder; `BLOCKED` satırı varsa hiçbir şey değiştirilmez:

| Kontrol | Engel durumu |
|---|---|
| Açık işlemler | Açık transaction veya bekleyen başka bir geçiş var |
| Uplink çakışması | Başka bir arayüz (wlan0/eth0/VPN) zaten 192.168.50.0/24 içinde |
| Proje dışı dosyalar | `/etc/netplan`, `/etc/systemd/network`, `/etc/NetworkManager/system-connections`, `/etc/network/interfaces*` veya `/etc/dhcpcd.conf` içinde eski AP adresi geçiyor. Bu dosyalar adresi geri getirir; önce elle düzeltin |
| dnsmasq | Dönüştürülmüş `dnsmasq-ap0.conf` içinde eski subnet'e ait başka adres (ör. statik kiralama) kalıyor, ya da dosya `dnsmasq --test`'ten geçmiyor |

Yalnızca uyarı verilir (engellemez): firewall kurallarında veya `/etc/hosts`'ta eski subnet.

```bash
sudo $M apply                # varsayılan: --to 192.168.50.1/24 --dhcp 192.168.50.10,192.168.50.200 --confirm-within 15
```

`apply` şunları yapar:

1. Yedek alır: `/var/lib/rascal-helper/ap-network-migration/<zaman>/`.
2. Yapılandırmayı yazar:
   - `ap-network.conf` → yeni ağ
   - `dnsmasq-ap0.conf` → yeni aralık (eski AP adresi ve DHCP sınırları birebir değiştirilir; diğer ayarlar korunur)
   - `rascal.env` → `HOST=ap` ve `ALLOWED_CLIENT_CIDRS=ap`; `AP_ADDRESS` satırları kaldırılır
   - `helper.conf` → eski `AP_ADDRESS` satırı kaldırılır
3. `ap0`'a yeni adresi **ekler** (eski adres kalır), DHCP'yi ve paneli yeniden başlatır.
4. Panel 45 sn içinde `http://192.168.50.1/api/health` adresinde yanıt vermezse **hemen geri döner**.
5. SSH'tan bağımsız bir zamanlayıcı kurar (`rascal-ap-network-revert`). 15 dk içinde onaylanmazsa her şey eski haline döner.

Onaydan önce:

1. Telefon veya bilgisayarı cihazın Wi-Fi'ına yeniden bağlayın (ya da DHCP kiralamasını yenileyin). 192.168.50.x adresi almalı.
2. **http://192.168.50.1** adresini açın, giriş yapın ve Wi-Fi ile AP sayfalarını kontrol edin.
3. Onaylayın:

```bash
sudo $M confirm              # eski adres ap0'dan kaldırılır, zamanlayıcı iptal edilir, eski DHCP yedekleri arşivlenir
sudo $M status
```

Geri almak isterseniz: `confirm`'den önce `sudo $M revert`. `confirm`'den sonra geri dönmek bilinçli yeni bir geçiştir: `sudo $M apply --to 192.168.1.1/24`.

> Geçiş penceresinde cihaz yeniden başlarsa zamanlayıcı kaybolur. Cihaz yeni ağla tutarlı şekilde açılır: `ap-network.conf`, dnsmasq ve panel aynı adresi kullanır. Eski adres eklenmez.

## 6. Kabul testleri

| # | Test | Beklenen |
|---|---|---|
| 1 | `rascal-network-guard status` | `transaction=none`, `wifi_manager=` gerçek yönetici, `configured=netplan-wpa-wlan0.service(not-installed)` |
| 2 | Kayıtlı ağa bağlanma, yanlış şifre | Yanlış şifrede rollback "verified". Wi-Fi adımı NetworkManager için "skipped/ok" olur, `netplan-wpa-wlan0` restart denenmez |
| 3 | `journalctl -t rascal-network-guard --since -30min` | Dakikada bir tekrarlayan "rollback of …" satırı **yok** |
| 4 | (geçişten sonra) Telefon → Rascal-Device | 192.168.50.x adresi, http://192.168.50.1 açılıyor |
| 5 | `ip -4 addr show ap0` (`confirm` sonrası) | Yalnızca `192.168.50.1/24` |
| 6 | 192.168.50.0/24 kullanan bir ağa bağlanma (varsa) | "Network Conflicts With the Device Network", rollback, önceki ağ geri gelir |
| 7 | Wi-Fi kayıtları, kullanıcılar, SSID/şifre | Değişmedi |

## 7. Geri dönüş

- **Geçişten önce:** `update.sh` başarısızlıkta bileşenleri kendisi geri yükler. Elle geri dönüş adımları için [MIGRATION-1.1.3.md](MIGRATION-1.1.3.md) §9'a bakın. `ap-network.conf` 1.1.3 tarafından yok sayılır; kalabilir.
- **Geçişten sonra, 1.1.3'e dönmeden önce:** AP ağını eski haline getirin (`sudo $M apply --to 192.168.1.1/24` → `confirm`). 1.1.3 `HOST=ap` değerini tanımaz; yine de dönecekseniz `rascal.env` içinde `HOST=192.168.1.1` ve `ALLOWED_CLIENT_CIDRS=192.168.1.0/24` yazın.

## 8. Gerçek donanımda doğrulanması gerekenler

- [ ] `rascal_wifi_manager` NetworkManager'ı doğru tespit ediyor (`nmcli -g GENERAL.STATE device show wlan0`).
- [ ] FAILED kaydı panelde görünüyor, "Dismiss" ile gizleniyor, `/var/lib/rascal-helper/transaction.failed` dosyası kalıyor.
- [ ] Geçiş: `plan` engelsiz; `apply` sonrası iki adres var, SSH kopmuyor, yeni adreste panel açılıyor; `confirm` sonrası yalnızca yeni adres kalıyor.
- [ ] Dead-man: `apply` sonrası onay vermeden 15 dk beklenince eski ağa dönülüyor (isteğe bağlı test; `--confirm-within 3` ile kısaltılabilir).
- [ ] dnsmasq'in yeni aralıktan adres dağıttığı: `journalctl -u rascal-dhcp | grep DHCPACK`.
