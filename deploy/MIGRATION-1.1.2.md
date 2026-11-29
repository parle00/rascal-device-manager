# 1.1.1 → 1.1.2 Geçiş Rehberi (kurulu Raspberry Pi)

Bu rehber 1.1.1'in kurulu ve çalışır olduğu cihazı 1.1.2'ye yükseltmek içindir. **Sıfırdan kurulum gerekmez.** Mevcut yapılandırma (`rascal.env`, `helper.conf`, hostapd/dnsmasq/wpa dosyaları), veritabanı, kullanıcılar, systemd drop-in'leri ve PM2 uygulamaları korunur. Komutları cihazda siz çalıştırırsınız.

> Fiziksel/konsol erişiminiz varken yapın. Güncelleme sırasında panel ≈10–20 sn kapalı kalır; AP ve Wi-Fi bağlantısı **yeniden başlatılmaz**.
>
> **DFS desteği donanımda doğrulanmadı.** 1.1.2 statik DFS engelini dinamik yetenek kontrolüyle değiştirir; kanal 100'de AP + STA'nın sizin cihazınızda çalıştığı ancak §7'deki test ile kanıtlanabilir. Test yapılana kadar DFS ağlarına bağlanmayı üretimde kullanmayın.

Tahmini süre: güncelleme 15 dk, DFS donanım testi ek 20–30 dk.

---

## 1. Bu sürümde ne değişti?

| Sorun | Kök neden | 1.1.2 |
|---|---|---|
| DFS ağlarına (ör. `TURKSAT-KABLONET-5G-hRQy`, kanal 100) bağlanılamıyor | `WifiService` ve `rascal-common.sh` 52–144 kanallarını **sabit** olarak reddediyordu | `iw phy`/`iw reg` ile dinamik karar: kanal bayrakları (disabled, No-IR, radar), DFS durumu (usable/available/unavailable), CAC süresi, `DFS_OFFLOAD`, `#channels`. AP ve STA ayrı değerlendirilir. Regülasyon/radar korumaları kapatılmaz |
| Radar kanalında AP CAC sırasında "başarısız" sayılabilirdi | `rascal-ap-ready.sh` 30 sn bekliyordu, `iw`'de `type AP` görmek yeterliydi | Yalnızca hostapd `state=ENABLED` (AP-ENABLED) başarıdır. `state=DFS` = CAC sürüyor (recovering). Ready script'i, helper, bağlantı bütçesi ve guard süresi CAC'ı içerir |
| `ieee80211h` yoktu | — | Radar kanalında `ieee80211d=1` + `ieee80211h=1` otomatik yazılır, diğer kanallarda `ieee80211h` silinir. `country_code` değiştirilmez |
| Radar algılanınca ne olacağı tanımsızdı | — | Bağlantı başarısız sayılır, doğrulanmış rollback (önceki kanal + önceki ağ); kurtarma izin verilen kanala (sonuçta `DEFAULT_CHANNEL`) döner; kanal `unavailable` iken tekrar denenmez |
| Desteklenmeyen ağda sadece "Not supported" | — | Teknik neden + aynı modemin desteklenen bandı (ör. `TURKSAT-KABLONET-2.4G-hRQy`) önerilir; satıra tıklayınca açıklama + Connect |
| İnternet varken "No Internet" / boş "Last check" | `refresh()` başka (eski) bir bağlantının hâlâ süren probe'unu döndürüyordu; IP/route hazır olmadan test ediliyordu; tekrar yoktu; sonuç ağ kimliğine bağlı değildi; arayüz `unknown`'ı "No Internet" gösteriyordu | Hazırlık kontrolü (wlan0 IP + default route) → "Checking…"; 2/5/10 sn tekrar, sonra 30 sn; sonuçlar `ssid|bssid|ip` kimliğine bağlı (bayat sonuç atılır); her tamamlanan kontrolde `checkedAt`; TCP/DNS/HTTPS probe'ları yalnızca wlan0 üzerinden; saat kaynaklı TLS hatası ayrıca sınıflanır; captive portal ancak art arda 3 kanıtla. **İnternet yokluğu asla rollback yapmaz** |
| İnternet gelince saat hâlâ eski | chrony kaynakları offline kalabiliyor / seyrek deneme | Helper `time-sync`: `chronyc online` → `refresh` → `burst 4/4`; chrony restart yalnızca hiç kaynak yoksa ve 30 dk'da en fazla bir kez. İnternet yokken hiçbir şey yapılmaz. Bağlantıyı bekletmez. NTS kaynaklarına dokunulmaz |
| "Another network operation is in progress" takılı kalıyor (özellikle telefon mobil veriye geçip dönünce) | Fetch isteklerinde zaman aşımı yoktu (mobil verideyken istekler sonsuza kadar asılı kalıyordu); "meşgul" bilgisi bayat aktif-işlem listesinden türetiliyordu | İstek zaman aşımı (okuma 8 sn, yazma 20 sn); meşgul durumu yalnızca backend'in **taze** `networkLock` bilgisinden; 409'da kilit sahibi sorgulanır ve takip edilir ya da tekrar denemeye izin verilir; eski localStorage kayıtları (6 saat) temizlenir; `online`/görünürlük değişiminde yeniden sorgulama; backend her 30 sn kilit/işlem tutarlılığını düzeltir |
| Çok sayıda sudo/PAM satırı | Her durum poll'u helper'ı sudo ile çağırıyordu | Durum okumaları kontrol soketlerinden doğrudan (`netdev` grubu), transaction durumu `/run/rascal-helper/transaction.status`'tan; aynı anda gelen istekler birleştirilir, kısa önbellek; polling yalnızca işlem sırasında hızlı. Değişiklik yapan komutlar ve audit aynen sürer |

**Bilinçli davranışlar:**
- Aynı kanala geçişte AP restart edilmez (1.1.1'deki gibi). `AP_CHANNEL_SWITCH=csa` varsayılan olarak kapalıdır ve DFS hedeflerinde hiç kullanılmaz.
- DFS kanalına geçişte AP, CAC boyunca (kanal 100: 60 sn) **yayın yapmaz**; telefon AP'den düşer. Panel bunu önceden açıkça söyler; işlem sunucuda sürer ve geri dönünce sonucu gösterilir.
- Hava radarı kanalları (120–128, CAC 600 sn) `DFS_MAX_CAC_SECONDS=120` nedeniyle AP için reddedilir.

## 2. Geliştirme bilgisayarında: paket

```bash
npm ci
npm test            # 170 test geçmeli
npm run build
npm run package     # → release/rascal-device-manager-1.1.2.tar.gz
```

## 3. Cihazda: ön kontroller ve yedek

```bash
sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status    # transaction=none olmalı

sudo mkdir -p /root/rascal-backup-1.1.1 && cd /root/rascal-backup-1.1.1
sudo tar czf etc-rascal.tgz /etc/rascal-device-manager
sudo tar czf var-rascal.tgz /var/lib/rascal-device-manager /var/lib/rascal-helper
sudo cp -a /usr/local/bin/rascal-ap-setup.sh /usr/local/bin/rascal-ap-ready.sh .
systemctl cat rascal-device-manager.service rascal-ap.service netplan-wpa-wlan0.service | sudo tee units.txt >/dev/null
pm2 ls 2>/dev/null | sudo tee pm2.txt >/dev/null || true     # yalnızca kayıt; dokunulmaz
```

## 4. Güncellemeyi çalıştırın

```bash
tar xzf rascal-device-manager-1.1.2.tar.gz
cd rascal-device-manager-1.1.2
sudo ./scripts/update.sh
```

`update.sh` 1.1.1'deki gibi çalışır: önce hazırlık ve `visudo -cf` doğrulaması, sonra bileşen yedeği (`/var/lib/rascal-helper/update-backup/<zaman>/`), atomik kopyalama, doğrulama; herhangi bir adım başarısızsa hepsi birlikte geri yüklenir. Açık transaction varken güncelleme reddedilir.

Güncellenen root dosyaları: helper, `rascal-common.sh`, `rascal-network-guard`, `rascal-network-guard.service` (`TimeoutStartSec=600`), tmpfiles, panel unit'i. sudoers değişmedi (helper'ın yeni `time-sync` alt komutu mevcut kuralla çalışır, keyfi komut yoktur).

Dokunulmayanlar: `/etc/rascal-device-manager/*` (canlı yapılandırma), SQLite veritabanı, `*.service.d/` drop-in'leri, `/usr/local/bin/rascal-ap-*.sh`, chrony yapılandırması ve NTS kaynakları, PM2 uygulamaları. Veritabanı şeması değişmedi; 1.1.2 güncellemesi oturumları geçersiz kılmaz.

## 5. Yapılandırma (opsiyonel — hepsinin güvenli varsayılanı var)

### 5.1 `rascal.env`

Yeni anahtarlar eklenmezse varsayılanlar kullanılır:

```ini
# INTERNET_PROBES=tcp:1.1.1.1:443,tcp:8.8.8.8:443,tcp:9.9.9.9:53,dns:connectivity-check.ubuntu.com
INTERNET_CHECK_INTERVAL_SECONDS=30
WIFI_DFS_MAX_CAC_SECONDS=120
WIFI_RADIO_MODE=shared            # dual: yalnızca ileride ikinci bir Wi-Fi modülü eklenirse
TIME_SYNC_ENABLED=true
LINUX_DIRECT_STATUS_READS=true
LINUX_WPA_CTRL=/run/wpa_supplicant
LINUX_HOSTAPD_CTRL=/run/hostapd
```

`INTERNET_CHECK_TARGETS` tanımlıysa ve `INTERNET_PROBES` yoksa eski liste TCP probe olarak kullanılmaya devam eder. HTTPS probe eklemek isterseniz (sertifika doğrulaması her zaman açıktır): `https:https://connectivity-check.ubuntu.com/`.

### 5.2 `helper.conf`

```bash
sudo tee -a /etc/rascal-device-manager/helper.conf >/dev/null <<'EOF'

# --- 1.1.2 ---
ALLOW_DFS=auto
DFS_MAX_CAC_SECONDS=120
TIME_BURST_MIN_INTERVAL=60
TIME_RESTART_MIN_INTERVAL=1800
EOF
```

`ALLOW_DFS=auto`: AP radar kanalını yalnızca sürücü `DFS_OFFLOAD` bildiriyorsa, kanal `disabled`/`unavailable` değilse, CAC sınırın altındaysa ve `country_code` ayarlıysa kullanır. `ALLOW_DFS=false` DFS'yi AP için tamamen kapatır (eski davranış). Bu anahtar eklenmese de varsayılan `auto`'dur.

### 5.3 `rascal-ap.service` başlangıç süresi (DFS kullanılacaksa **gerekli**)

`rascal-ap-ready.sh` artık AP-ENABLED için CAC + 30 sn'ye kadar bekler; systemd'nin varsayılan 90 sn'si CAC sırasında unit'i öldürebilir:

```bash
sudo install -d /etc/systemd/system/rascal-ap.service.d
sudo install -m 0644 /opt/rascal-device-manager/deploy/system/rascal-ap.service.d-dfs-timeout.conf.example \
  /etc/systemd/system/rascal-ap.service.d/20-dfs-timeout.conf
sudo systemctl daemon-reload
systemctl show -p TimeoutStartUSec rascal-ap.service      # 4min
```

Bu adım AP'yi yeniden başlatmaz.

### 5.4 AP başlangıç script'leri (DFS kullanılacaksa **gerekli**)

1.1.1 `rascal-ap-ready.sh` CAC'ı beklemez ve `iw`'de AP görmeyi yeterli sayar; 1.1.2 sürümü yalnızca `state=ENABLED`'ı kabul eder. 1.1.2 `rascal-ap-setup.sh` izin verilmeyen bir kanalla (ör. radar nedeniyle `unavailable`) asla başlamaz, `DEFAULT_CHANNEL`'a düşer.

```bash
diff -u /usr/local/bin/rascal-ap-ready.sh /opt/rascal-device-manager/deploy/system/rascal-ap-ready.sh
diff -u /usr/local/bin/rascal-ap-setup.sh /opt/rascal-device-manager/deploy/system/rascal-ap-setup.sh
sudo install -m 0755 -o root -g root /opt/rascal-device-manager/deploy/system/rascal-ap-ready.sh /usr/local/bin/rascal-ap-ready.sh
sudo install -m 0755 -o root -g root /opt/rascal-device-manager/deploy/system/rascal-ap-setup.sh /usr/local/bin/rascal-ap-setup.sh
```

Script'ler bir sonraki AP başlangıcında kullanılır; şimdi AP yeniden başlatılmaz.

### 5.5 Doğrudan durum okumaları (sudo/PAM gürültüsü)

Panel unit'i zaten `SupplementaryGroups=netdev` ile çalışır. Kontrol soketlerinin bu gruba açık olup olmadığını kontrol edin:

```bash
ls -l /run/wpa_supplicant/ /run/hostapd/
sudo -u rascal -g rascal sg netdev -c 'wpa_cli -p /run/wpa_supplicant -i wlan0 status | head -3'
sudo -u rascal -g rascal sg netdev -c 'hostapd_cli -p /run/hostapd -i ap0 status | head -3'
```

- Çalışıyorsa: bu okumalar artık sudo kullanmaz.
- Çalışmıyorsa (ör. hostapd soketi `root:root`): **işlev kaybı yoktur**, okumalar helper üzerinden yapılır. İsterseniz yönetilen `hostapd-ap0.conf`'a `ctrl_interface_group=netdev` ekleyebilirsiniz (bir sonraki AP başlangıcında etkin olur). Tamamen kapatmak için `LINUX_DIRECT_STATUS_READS=false`.

## 6. Kontrol

```bash
systemctl status rascal-device-manager rascal-network-guard.timer --no-pager
sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status
cat /run/rascal-helper/transaction.status
journalctl -u rascal-device-manager -n 50 --no-pager | grep -E 'internet|time|radio|connect:'
```

Panelde:
- **Access Point → Radio capabilities**: DFS offload *yes*, ülke `TR`, kanal 100 *radar, usable, CAC 60 s*, `#channels 1` görünmeli. Bu değerler doğrudan `iw`'den okunur; beklenenden farklıysa §7'ye geçmeyin.
- **Dashboard → Time**: System Time, Time Zone, NTP Status, Clock Synchronized, Last Successful Sync.
- **Wi-Fi**: DFS ağlarında "DFS" rozeti; desteklenmeyen ağlarda neden ve alternatif.

## 7. Kanal 100 AP + STA donanım testi (dead-man kurtarmalı)

Amaç: AP'nin kanal 100'de CAC'tan sonra AP-ENABLED olduğunu, STA'nın aynı kanaldaki DFS ağına bağlandığını ve istemcilerin 5 GHz AP'ye erişebildiğini **kanıtlamak**. Test, SSH veya panel bağlantısı koparsa bile kendi kendine eski hale döner.

### 7.1 Güvenlik modeli

`deploy/tools/rascal-dfs-hwtest.sh`:
- `arm` → `hostapd-ap0.conf` ve `wpa-wlan0.conf`'u `/var/lib/rascal-helper/dfs-test/<zaman>/` altına yedekler ve **`systemd-run` ile bağımsız bir zamanlayıcı** (`rascal-dfs-test-recovery.timer`) kurar. Zamanlayıcı SSH oturumuna, panele veya bu terminale bağlı değildir.
- `disarm` çalıştırılmazsa süre sonunda zamanlayıcı yedekleri geri yükler, AP'yi önceki kanalda yeniden başlatır, Wi-Fi'yi geri getirir ve sağlığı doğrular.
- Panelin kendi guard'ı ve transaction rollback'i de çalışmaya devam eder (ikinci güvenlik ağı).
- Script DFS, radar algılama veya regülasyon ayarlarını kapatmaz; yalnızca okur ve helper'ın normal (doğrulamalı) komutlarını kullanır.

> İdeal olarak test sırasında Ethernet veya konsol bağlantısı kullanın; SSH'ı Rascal-Device AP'si üzerinden yapıyorsanız CAC sırasında (≈60 sn) bağlantınız mutlaka kopacaktır — bu beklenir, kurtarma zamanlayıcısı bunun için vardır.

### 7.2 Ön koşullar

- §5.3 drop-in kurulu (`TimeoutStartUSec=4min`), §5.4 script'leri güncel.
- `helper.conf`: `ALLOW_CHANGES=true`, `ALLOW_DFS=auto`.
- Telefon/dizüstü 5 GHz destekliyor (2.4 GHz-only istemciler kanal 100'de AP'yi göremez).
- Açık panel işlemi yok: `rascal-network-guard status` → `transaction=none`.

### 7.3 Adımlar

```bash
T=/opt/rascal-device-manager/deploy/tools/rascal-dfs-hwtest.sh

# 1) Salt-okuma ön kontrol — hiçbir şeyi değiştirmez
sudo $T preflight 100
```

Beklenen: `DFS_OFFLOAD: yes`, `channel 100: disabled=0 no_ir=… radar=1 dfs_state=usable cac=60000ms`, `country_code=TR`, `TimeoutStartSec 4min`, son satır `VERDICT: the AP is ALLOWED on channel 100`. `NOT allowed` görürseniz **durun**; gösterilen neden donanım/regülasyon kısıtıdır ve aşılmamalıdır.

```bash
# 2) Kurtarma zamanlayıcısını kur (15 dk; 5–120 arası)
sudo $T arm 15
journalctl -f -t rascal-dfs-hwtest -t rascal-helper -t hostapd -t rascal-network-guard &   # ayrı terminalde de olabilir
```

```bash
# 3a) Tam test (önerilen): panelden Wi-Fi → TURKSAT-KABLONET-5G-hRQy → Connect
#     Bağlan penceresinde "DFS channel 100: about 60 s radar check" bilgisi görünür.
#     Telefon Rascal-Device'tan düşer; ≈60–90 sn sonra 5 GHz Rascal-Device'a tekrar bağlanın.
#
# 3b) Yalnızca AP testi (STA bağlantısı olmadan): AP'yi kanal 100'e taşır, STA'yı ayırır
sudo $T switch 100
```

```bash
# 4) Durum
sudo $T status
```

Başarı ölçütleri (hepsi):

| # | Kontrol | Beklenen |
|---|---|---|
| 1 | `journalctl -t hostapd` | `DFS-CAC-START freq=5500 … cac_time=60s` → ≈60 sn sonra `DFS-CAC-COMPLETED success=1` → `AP-ENABLED` |
| 2 | `hostapd_cli -i ap0 status` | `state=ENABLED`, `channel=100`, `freq=5500` |
| 3 | `iw dev ap0 info` / `iw dev wlan0 info` | Her ikisi de `channel 100 (5500 MHz)` |
| 4 | `grep -E 'ieee80211[dh]|country_code' /etc/rascal-device-manager/hostapd-ap0.conf` | `country_code=TR`, `ieee80211d=1`, `ieee80211h=1` |
| 5 | (3a) panel işlemi | `succeeded`; `wpa_cli -i wlan0 status` → `wpa_state=COMPLETED`, `ssid=TURKSAT-KABLONET-5G-hRQy`, wlan0 IP |
| 6 | Telefondan | 5 GHz Rascal-Device'a bağlanır, IP alır (192.168.1.x), `http://192.168.1.1` açılır |
| 7 | Panel | Dashboard'da Internet önce "Checking…", sonra "Internet available"; zaman senkronize |

```bash
# 5a) Test başarılı → kurtarmayı iptal et (yeni durum kalır)
sudo $T disarm

# 5b) Başarısız ya da emin değilseniz → hiçbir şey yapmayın; süre dolunca otomatik kurtarma çalışır.
#     Hemen geri dönmek için:
sudo systemctl start rascal-dfs-test-recovery.service
```

Kurtarma sonrası: `journalctl -t rascal-dfs-hwtest` → `RECOVERY: local access restored on channel N`. AP hâlâ sağlıksızsa network guard denemeye devam eder; son çare olarak konsoldan `sudo /usr/local/lib/rascal-device-manager/rascal-helper ap-recover`.

`switch` (3b) ile yapılan testte AP, `disarm` sonrası override süresi (30 dk) dolana kadar kanal 100'de kalır, sonra bir sonraki AP başlangıcında normal kanal seçimine döner; STA ayrılmış kalır — panelden tekrar bağlanın.

### 7.4 Ek testler (opsiyonel, zamanlayıcı kuruluyken)

| Test | Beklenen |
|---|---|
| Kanal 100'deyken panelden 2.4 GHz ağa (`TURKSAT-KABLONET-2.4G-hRQy`) geçiş | Bant değişimi, CAC yok; başarılı |
| `preflight 120` | `NOT allowed … CAC 600 s exceeds DFS_MAX_CAC_SECONDS=120` |
| Radar (gerçek radar tetiklenemez; yalnızca gözlem) | `DFS-RADAR-DETECTED` görülürse: panel işlemi başarısız + rollback, kanal `unavailable` (≈30 dk), AP izin verilen kanala döner |
| İnterneti modemde kesip açma | Wi-Fi bağlantısı kalır (rollback yok); durum "No Internet" → otomatik "Internet available" |

### 7.5 Raporlanacak bilgiler

Test sonucunu paylaşırken: `preflight` çıktısı, `status` çıktısı, `journalctl -t hostapd --since -30min | grep -E 'DFS-|AP-'`, panel işlem geçmişi (Operations), telefonun 5 GHz'de bağlanıp bağlanmadığı.

## 8. Kabul testleri (DFS dışı — 1.1.1 davranışları korunmalı)

| # | Test | Beklenen |
|---|---|---|
| 1 | 2.4 GHz ağa bağlanma (ör. kanal 6 / 13) | 1.1.1'deki gibi başarılı |
| 2 | Aynı kanaldaki ağa geçiş | AP restart yok |
| 3 | Non-DFS 5 GHz (36–48) | Bant değişimi, CAC yok, başarılı |
| 4 | Yanlış şifre | Incorrect Password, doğrulanmış rollback |
| 5 | Bağlantıdan hemen sonra İnternet durumu | "Checking…" → birkaç sn içinde gerçek durum; "Last check" her zaman dolu |
| 6 | Telefonu bağlantı sırasında mobil veriye geçirip geri dönme | "Device temporarily unreachable"; dönünce sonuç; işlem bittikten sonra Connect butonu **etkin** |
| 7 | İşlem sürerken ikinci sekmeden Connect | 409 → mevcut işlem takip edilir |
| 8 | İnternetsiz reboot, sonra İnternet | Dashboard Time kartında "Not synchronized" → İnternet gelince otomatik senkron, uyarı kalkar; `journalctl -t rascal-helper \| grep time-sync` |
| 9 | `journalctl _COMM=sudo --since -10min | wc -l` (panel açıkken, işlem yokken) | 1.1.1'e göre belirgin şekilde az |

## 9. Geri dönüş

`update.sh` başarısızlıkta tüm bileşenleri zaten geri yükler. Başarılı bir güncellemeden sonra elle:

```bash
B=$(ls -1d /var/lib/rascal-helper/update-backup/* | tail -n1); echo "$B"
sudo systemctl stop rascal-device-manager rascal-network-guard.timer
sudo rm -rf /opt/rascal-device-manager && sudo mv /opt/rascal-device-manager.prev /opt/rascal-device-manager
sudo cp -a "$B/files/." /
sudo systemctl daemon-reload
sudo systemctl start rascal-network-guard.timer rascal-device-manager
# §5.4'te script'leri değiştirdiyseniz:
sudo cp -a /root/rascal-backup-1.1.1/rascal-ap-setup.sh /root/rascal-backup-1.1.1/rascal-ap-ready.sh /usr/local/bin/
```

Geri dönmeden önce AP'nin DFS dışı bir kanalda olduğundan emin olun (1.1.1 DFS kanallarını tanımaz): `iw dev ap0 info`. Değilse önce panelden 2.4 GHz bir ağa geçin veya `rascal-helper ap-set-channel 6 g 0`. Eklenen `helper.conf`/`rascal.env` anahtarları 1.1.1 tarafından yok sayılır; drop-in kalabilir.

## 10. Cihazda doğrulanması gerekenler

- [ ] Radio capabilities kartındaki değerler `iw phy phy0 info` çıktısıyla aynı (kanal 100: radar, usable, CAC 60000 ms; DFS_OFFLOAD).
- [ ] §7 testi: CAC sonrası AP-ENABLED, AP + STA kanal 100, istemciler bağlanıyor.
- [ ] brcmfmac'ın DFS_OFFLOAD ile CAC'ı firmware'de yaptığı ve hostapd'ye `DFS-CAC-COMPLETED` bildirdiği (bazı firmware sürümleri olayları farklı raporlayabilir; bu durumda `state` alanı esas alınır).
- [ ] Radar sonrası davranış (gözlem fırsatı olursa).
- [ ] `rascal-ap.service` CAC sırasında zaman aşımına uğramıyor.
- [ ] Doğrudan `wpa_cli`/`hostapd_cli` okumaları servis kullanıcısıyla çalışıyor; sudo log satırları azaldı.
- [ ] İnternet probe'ları Ethernet takılıyken bile yalnızca wlan0 üzerinden sayılıyor.
- [ ] `chronyc online/refresh/burst` sonrası senkronizasyon; `/etc/chrony/` değişmemiş (`sudo git -C /etc diff` veya `ls -l --time-style=full-iso /etc/chrony`).
