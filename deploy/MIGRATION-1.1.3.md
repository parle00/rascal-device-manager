# 1.1.2 → 1.1.3 Geçiş Rehberi (kurulu Raspberry Pi)

Bu rehber 1.1.2'nin kurulu olduğu cihazı 1.1.3'e yükseltmek içindir. **Sıfırdan kurulum gerekmez.** Mevcut yapılandırma (`rascal.env`, `helper.conf`, hostapd/dnsmasq/wpa dosyaları), SQLite veritabanı, kullanıcılar, systemd drop-in'leri ve PM2 uygulamaları korunur. Komutları cihazda siz çalıştırırsınız.

> Fiziksel veya konsol erişiminiz varken yapın. Güncelleme sırasında panel ≈10–20 sn kapalı kalır. AP ve Wi-Fi bağlantısı **yeniden başlatılmaz**.
>
> **DFS donanımda doğrulanmadı.** 1.1.2 testinde kanal 100 çalışmadı. 1.1.3 DFS'yi **deneysel ve varsayılan olarak kapalı** hale getirir. 2.4 GHz ve DFS dışı 5 GHz kanalları (36–48) etkilenmez.

Tahmini süre: güncelleme 15–20 dk. İsteğe bağlı DFS donanım testi ek 30 dk.

---

## 1. Gerçek cihaz bulguları ve 1.1.3'teki karşılıkları

| # | Bulgu (Pi 4, BCM4345/6, brcmfmac 7.45.265, hostapd 2.11, kernel 7.3.0-1003-raspi) | Kök neden | 1.1.3 |
|---|---|---|---|
| 1 | hostapd ve wpa_supplicant `TR` iken Kablonet modemi country IE ile `CN` bildiriyor, kanal 100 `disabled` oluyor | 802.11d: kernel, STA'nın bağlı olduğu AP'nin ülke bilgisini uygular | Regülasyon durumu (`iw reg get`: global + phy) okunur ve değişiklikler kaydedilir; nedeni "country IE" olarak gösterilir. Kanal izni bağlantının **her kritik aşamasında** yeniden doğrulanır: plan, AP geçişinden hemen önce ve STA bağlandıktan sonra. İzin kalkarsa doğrulanmış rollback yapılır. Ülke kodu **asla zorlanmaz** (`iw reg set` hiçbir yerde yok) |
| 2 | `iw reg set TR` sonrası global `98`, phy `99` | 98 = çakışan istekler birleşmiş (kullanıcı ayarı × country IE), 99 = sürücünün kendi alanı | 98, 99 ve 00 gerçek ülke sayılmaz. DFS için global alan `country_code` ile **aynı ülke** olmalı ve bir DFS bölgesi taşımalı; phy 98 olmamalı |
| 3 | Kanal 100: hostapd 92 sn `COUNTRY_UPDATE`'te kalıyor, CAC ve AP-ENABLED olayı yok | Kernel istenen regülasyon değişikliğini hiç onaylamıyor; `DFS_OFFLOAD` ilanı DFS'nin çalıştığını garanti etmiyor | DFS deneysel ve varsayılan kapalı. hostapd aşamaları ayrı bütçelerle izlenir: `COUNTRY_UPDATE` en çok `COUNTRY_UPDATE_TIMEOUT` (20 sn), `DFS` (CAC) en çok CAC + 15 sn, sonra `ENABLED`. Başarısızlık nedeni (`country_update_timeout`, `cac_timeout`, …) panelde görünür |
| 4 | `rascal-ap-ready.sh` süre dolunca `exit 1` vermiyor; AP yayında değilken IP atayıp başarılı sayılıyordu | `iw … type AP` yedeği ve döngü sonunda koşulsuz IP ataması | Yalnızca `state=ENABLED` başarıdır. `type AP` yedeği kaldırıldı (script, helper, panel). Başarısızlıkta adres atanmaz ve `exit 1` döner. Hata kaydedilir, teşhis paketi alınır |
| 5 | systemd başarısız AP'yi aynı DFS kanalında sürekli yeniden başlatıyor; cihaz dakikalarca erişilemiyor | `rascal-ap-setup.sh` override'ı / STA kanalını körü körüne tekrar kullanıyordu | Başarısız DFS kanalı **karantinaya** alınır (1 sa, tekrarında ×4, en çok 24 sa). Setup script bu boot'ta başarısız olmuş kanalı reddeder (DFS: 1 hata, diğerleri: 2 hata) ve **son doğrulanmış güvenli kanala** döner. O kanaldaki STA bağlantısı kesilir: tek radyo ikisine birden hizmet veremez ve yerel erişim önceliklidir |
| 6 | Rollback'te helper 15/75/30 sn timeout'ları, ağ kilidi meşgul kaldı, rollback 287 sn sürdü, `verified=false` | Panel timeout'ta `sudo`'yu **SIGKILL** ile öldürüyordu. sudo bunu helper'a iletemez, root helper ve alt süreçleri yetim kalıp kilidi tutmaya devam etti. Kilit bekleme (90 sn) panel timeout'undan (15 sn) uzundu. `systemctl restart` CAC boyunca bloklanıyordu | Ayrıntılar §2'de |
| 7 | Frontend başarısız rollback adımlarını yeşil tikle gösteriyor | Adım sonuçları kaydedilmiyordu; arayüz "ulaşıldı = başarılı" varsayıyordu | Her adımın gerçek sonucu gösterilir: başarılı ✓, başarısız ✗, zaman aşımı ⏱, atlandı –, sonradan kurtarıldı 🛡. Eski kayıtlarda sonuç bilinmiyorsa "?" görünür |
| 8 | Preflight `dfs_state=n/a`, oysa `iw` "DFS state: usable" diyor | Modern iw DFS durumunu `iw phy info` içinde basmıyor, `iw phy <phy> channels` içinde basıyor | Kanal verisi önce `iw phy <phy> channels`'tan okunur (bayraklar ayrı satırlarda), yoksa `info`'ya düşülür (birleşik bayraklar: `(no IR, radar detection)`). Panel ve shell aynı formatları anlar |

**Bulgu 6'nın düzeltmesi (helper, alt süreç ve kilit yönetimi):**

- Panel her helper çağrısına kendi süre sınırını iletir: `rascal-helper --timeout <sn> <komut>`. Bu süre, panelin bekleme süresinden 5 sn kısadır.
- Helper komutu ayrı bir oturum ve süreç grubunda (`setsid`) çalıştırır. Süre dolarsa ya da panel SIGTERM gönderirse:
  1. Önce **tüm süreç grubu** durdurulur.
  2. Ağ kilidi ancak ondan sonra serbest kalır, çünkü kilidi tutan son süreçle birlikte kapanır.
  3. Uzun yaşayan alt süreçler kilit fd'sini kapatarak başlatılır.
  - Aktif bir güvenlik işleminin kilidi asla zorla kaldırılmaz.
- Panel timeout'ta önce SIGTERM gönderir, 8 sn sonra SIGKILL. Süreç gerçekten bitmeden sonucu raporlamaz.
- Helper kilidi en fazla kendi süresinin üçte biri kadar bekler. Kilit meşgulse `exit 75` ile döner ve kilidi kimin tuttuğunu bildirir (komut, pid, süre). `/run/rascal-helper/network.lock.owner` dosyası yalnızca teşhis içindir.
- AP yeniden başlatma `systemctl restart --no-block` ve aşama takibiyle yapılır, bloklanmaz.
- **Bağımsız rollback:**
  - İlk başarısız veya zaman aşımına uğrayan panel adımında kalan iş guard'a devredilir; kalan panel adımları "atlandı" olarak raporlanır.
  - Guard rollback'i kendi geçici systemd biriminde (`rascal-rollback-<id>`) çalışır. Panel çökse ya da yeniden başlasa bile devam eder.
  - Süresi `ROLLBACK_MAX_SECONDS` (300 sn) ile sınırlıdır.
  - Her adımın sonucu `/run/rascal-helper/rollback.status` dosyasına yazılır. Panel bu dosyayı sudo olmadan okur ve ardından kendi doğrulamasını yapar.
  - Önceki kanal artık izinli değilse (karantina veya regülasyon), son doğrulanmış güvenli kanal kullanılır.
  - Doğrulanamayan bir rollback'i guard sonradan tamamlarsa işlem "sonradan kurtarıldı" olarak işaretlenir.

**Teşhis:**

- Başarısız her AP başlangıcında `/var/lib/rascal-helper/diag/` altına bir paket yazılır (root 0600, en çok 20 adet). İçeriği:
  - hostapd aşamaları ve durumu
  - `iw reg get`
  - 5 GHz kanal listesi
  - DFS_OFFLOAD ve interface combinations bilgisi
  - parolaları çıkarılmış `hostapd-ap0.conf`
  - son 15 dakikanın hostapd journal'ı, kernel (cfg80211/brcmfmac) kayıtları ve `iw event` kaydı
- DFS denemelerinde (`DFS_DEBUG=true`) hostapd log seviyesi DEBUG'a çıkarılır ve `iw event` kaydedilir.
- Paketler panelde **Access Point → Radio capabilities → Diagnostic bundles** altında görüntülenebilir.

**Bilinçli davranış değişiklikleri:**

- 1.1.2'den kalan `ALLOW_DFS=auto` artık DFS'yi **açmaz** (`false` sayılır, günlüğe bir kez not düşülür). Kanal 100 gibi DFS ağları "Not supported here" olarak görünür. Aynı modemin 2.4 GHz SSID'si alternatif olarak önerilir.
- Panelde DFS'yi açmak için iki anahtar birlikte gerekir: `rascal.env` → `WIFI_DFS_EXPERIMENTAL=true` ve `helper.conf` → `ALLOW_DFS=experimental`. Yalnızca test içindir (§7).
- Sağlık kontrolünde hostapd durumu okunamazsa AP "yayında" sayılmaz. Bu durumda `hostapd_cli` erişimini kontrol edin (§5.5).

## 2. Geliştirme bilgisayarında: paket

```bash
npm ci
npm test            # 190 test geçmeli
npm run build
npm run package     # → release/rascal-device-manager-1.1.3.tar.gz
```

## 3. Cihazda: ön kontroller ve yedek

```bash
sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status    # transaction=none olmalı
command -v setsid systemd-run flock ps     # hepsi bulunmalı (util-linux, systemd, procps)
command -v fuser || echo "psmisc yok: yalnızca kilit teşhisi daha az ayrıntılı olur"

sudo mkdir -p /root/rascal-backup-1.1.2 && cd /root/rascal-backup-1.1.2
sudo tar czf etc-rascal.tgz /etc/rascal-device-manager
sudo tar czf var-rascal.tgz /var/lib/rascal-device-manager /var/lib/rascal-helper
sudo cp -a /usr/local/bin/rascal-ap-setup.sh /usr/local/bin/rascal-ap-ready.sh .
systemctl cat rascal-device-manager.service rascal-ap.service netplan-wpa-wlan0.service | sudo tee units.txt >/dev/null
pm2 ls 2>/dev/null | sudo tee pm2.txt >/dev/null || true     # yalnızca kayıt; dokunulmaz
```

Kanal 100 testinden kalan bir AP override'ı veya açık test zamanlayıcısı olmamalıdır:

```bash
systemctl list-timers 'rascal-dfs-test-recovery*' --no-pager
iw dev ap0 info | grep channel          # AP DFS dışı bir kanalda olmalı (ör. 6)
```

## 4. Güncellemeyi çalıştırın

```bash
tar xzf rascal-device-manager-1.1.3.tar.gz
cd rascal-device-manager-1.1.3
sudo ./scripts/update.sh
```

`update.sh` 1.1.x'teki gibi çalışır: hazırlık ve `visudo -cf`, bileşen yedeği (`/var/lib/rascal-helper/update-backup/<zaman>/`), atomik kopyalama, doğrulama. Herhangi bir adım başarısız olursa her şey birlikte geri yüklenir. Açık bir transaction varken güncelleme reddedilir.

- **Güncellenenler:** helper, `rascal-common.sh`, `rascal-network-guard`, guard unit'leri, tmpfiles, panel unit'i, `deploy/tools/rascal-dfs-hwtest.sh`.
- **sudoers değişmedi.** Yeni alt komutlar (`txn-rollback-request`, `dfs-quarantine-clear`, `diag-*`) mevcut tek satırlık kuralla çalışır. Keyfi komut çalıştırılamaz.
- **Dokunulmayanlar:** `/etc/rascal-device-manager/*`, veritabanı, `*.service.d/`, `/usr/local/bin/rascal-ap-*.sh` (bkz. §5.3), chrony/NTS yapılandırması, PM2.

## 5. Yapılandırma

### 5.1 `rascal.env` (opsiyonel; varsayılanlar güvenli)

```ini
WIFI_DFS_EXPERIMENTAL=false          # varsayılan; yalnızca §7 testi için true
WIFI_AP_COUNTRY_UPDATE_SECONDS=20    # helper.conf COUNTRY_UPDATE_TIMEOUT ile aynı tutun
```

### 5.2 `helper.conf`

`ALLOW_DFS=auto` satırı varsa (1.1.2 rehberi eklemişti) `false` yapın. Değiştirmezseniz de `false` gibi davranır:

```bash
sudo sed -i 's/^ALLOW_DFS=auto$/ALLOW_DFS=false/' /etc/rascal-device-manager/helper.conf
sudo tee -a /etc/rascal-device-manager/helper.conf >/dev/null <<'EOF'

# --- 1.1.3 ---
COUNTRY_UPDATE_TIMEOUT=20
AP_ENABLE_TIMEOUT=25
CAC_MARGIN_SECONDS=15
DFS_QUARANTINE_SECONDS=3600
DFS_DEBUG=true
HELPER_LOCK_WAIT=60
ROLLBACK_MAX_SECONDS=300
EOF
```

### 5.3 AP başlangıç script'leri (**gerekli**)

`rascal-ap-ready.sh` hatasını canlı cihazda elle düzelttiniz. 1.1.3 sürümü bunun yerine geçer: yalnızca `state=ENABLED` kabul eder, aşamaları izler, başarısızlığı kaydeder ve adres atamadan `exit 1` döner. `rascal-ap-setup.sh` ise başarısız veya izinsiz kanalı reddeder ve son güvenli kanala döner. Önce farkları inceleyin, sonra kurun:

```bash
diff -u /usr/local/bin/rascal-ap-ready.sh /opt/rascal-device-manager/deploy/system/rascal-ap-ready.sh
diff -u /usr/local/bin/rascal-ap-setup.sh /opt/rascal-device-manager/deploy/system/rascal-ap-setup.sh
sudo install -m 0755 -o root -g root /opt/rascal-device-manager/deploy/system/rascal-ap-ready.sh /usr/local/bin/rascal-ap-ready.sh
sudo install -m 0755 -o root -g root /opt/rascal-device-manager/deploy/system/rascal-ap-setup.sh /usr/local/bin/rascal-ap-setup.sh
```

Canlı script'e kendi eklediğiniz özel satırlar varsa (farklı arayüz adı gibi) diff'e göre birleştirin. Yeni script'ler bir sonraki AP başlangıcında devreye girer; AP şimdi yeniden başlatılmaz.

### 5.4 `rascal-ap.service` drop-in

```bash
sudo install -d /etc/systemd/system/rascal-ap.service.d
sudo install -m 0644 /opt/rascal-device-manager/deploy/system/rascal-ap.service.d-dfs-timeout.conf.example \
  /etc/systemd/system/rascal-ap.service.d/20-dfs-timeout.conf
sudo systemctl daemon-reload
systemctl show -p TimeoutStartUSec -p RestartUSec rascal-ap.service     # 4min / 5s
```

`TimeoutStartSec=240` DFS dışında da zararsızdır: başarısız bir başlangıç zaten ready script'in kendi bütçesiyle (non-DFS: en çok 45 sn) sonlanır. `RestartSec=5`, setup script'in güvenli kanala dönmesine zaman tanır.

### 5.5 hostapd durumu okunabiliyor mu?

1.1.3'te hostapd durumu okunamayan bir AP "yayında" sayılmaz. Helper root olarak her zaman okuyabilir; panel doğrudan okuyamazsa helper'a düşer:

```bash
sudo hostapd_cli -i ap0 status | grep -E '^(state|channel)='       # state=ENABLED görünmeli
```

## 6. Kontrol

```bash
systemctl status rascal-device-manager rascal-network-guard.timer --no-pager
sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status
cat /run/rascal-helper/dfs.status            # ALLOW_DFS=false, QUARANTINE=
cat /run/rascal-helper/ap-start.status       # bir sonraki AP başlangıcından sonra oluşur
sudo -u rascal sudo -n /usr/local/lib/rascal-device-manager/rascal-helper --timeout 10 txn-status   # "none"
iw phy phy0 channels | sed -n '/\[100\]/,/CAC/p'   # DFS state satırı görünmeli
```

Panelde **Access Point → Radio capabilities** bölümünü kontrol edin:

| Alan | Beklenen |
|---|---|
| Regulatory domain | `global TR · DFS-ETSI (country) — radio 99 (driver-built)` gibi bir değer |
| DFS for the access point | `Off (experimental, not verified)` |
| DFS offload | `Advertised by the driver · NOT verified` |
| Uyarı kutusu | Kablonet 5G/2.4G'ye bağlıyken CN görünüyorsa "Regulatory domain differs…" |

## 7. İsteğe bağlı: DFS donanım testi (deneysel, dead-man kurtarmalı)

1.1.2 testinin bulguları ışığında kanal 100'ün bu donanımda **çalışması beklenmez**. Bu test teşhis içindir ve kalıcı bir açma değildir.

1. `preflight` regülasyon durumunu gösterir. Kablonet'e bağlıyken global alan `CN` ise kanal 100 zaten kapalıdır. Önce STA bağlantısı olmadan, yalnızca AP ile deneyin (`switch`).
2. `arm` şunları yedekler: `hostapd-ap0.conf`, `wpa-wlan0.conf`, `helper.conf` (`ALLOW_DFS` değeri dahil). Ardından SSH'tan bağımsız bir systemd zamanlayıcısı kurar. `disarm` zamanında çalıştırılmazsa kanal, Wi-Fi, `ALLOW_DFS` ve yerel erişim kendiliğinden geri yüklenir.
3. `enable-dfs` yalnızca test kuruluyken `ALLOW_DFS=experimental` yapar. `disarm` veya `recover` eski değeri geri yükler.

```bash
T=/opt/rascal-device-manager/deploy/tools/rascal-dfs-hwtest.sh
sudo $T preflight 100        # salt-okuma: regülasyon (global/phy), kanal 100 DFS state/CAC, politika, karantina
sudo $T arm 15               # yedek + bağımsız kurtarma zamanlayıcısı (15 dk)
sudo $T enable-dfs           # ALLOW_DFS=experimental (yalnızca bu test)
sudo $T switch 100           # STA ayrılır, AP kanal 100'e; aşamalar izlenir
sudo $T status               # hostapd aşamaları, ap-start.status, dfs.status, regülasyon
sudo $T collect              # ek teşhis paketi
sudo $T disarm               # sonucu tut, ALLOW_DFS eski değere döner
```

Beklenen sonuçlar:

| Sonuç | Göstergeler |
|---|---|
| Başarısız (1.1.2 bulgusuna göre beklenen) | `DFS AP start FAILED: country_update_timeout (phases: COUNTRY_UPDATE@0)` ≈20 sn içinde. Kanal 100 karantinada. AP son güvenli kanalda (ör. 6), yerel erişim çalışıyor. Teşhis paketi oluştu. Sonsuz restart **olmamalı**: `journalctl -u rascal-ap --since -10min` içinde kanal 100 için tek bir başlangıç görünür |
| Başarılı (henüz gözlenmedi) | `COUNTRY_UPDATE@0,DFS@…,ENABLED@…`; `hostapd_cli status` → `state=ENABLED channel=100`; `dfs.status` → `VERIFIED_CHANNEL=100`. Telefon 5 GHz Rascal-Device'a bağlanabiliyor |

Panelden tam AP+STA testi yapılacaksa ek olarak:

1. `rascal.env` dosyasına `WIFI_DFS_EXPERIMENTAL=true` ekleyin ve paneli yeniden başlatın.
2. Kablonet'in country IE'si nedeniyle beklenen akış şudur:
   - AP kanal 100'e geçer (CAC tamamlanırsa).
   - STA bağlanır ve kernel CN'ye geçer.
   - Bağlantı sonrası kontrol izni kaldırılmış bulur ve doğrulanmış rollback yapılır.
   - Mesajda CN ve country IE açıkça yazar.
3. Test bitince `WIFI_DFS_EXPERIMENTAL=false` yapın.

Paylaşmanız gerekenler:

- `preflight` ve `status` çıktıları
- `/var/lib/rascal-helper/diag/` altındaki ilgili paket (parola içermez)
- `journalctl -u rascal-ap -t rascal-ap-ready -t rascal-helper --since -30min`

## 8. Kabul testleri (DFS dışı davranış korunmalı)

| # | Test | Beklenen |
|---|---|---|
| 1 | 2.4 GHz ağa bağlanma (Rascal-Home, Kablonet 2.4G) | 1.1.2'deki gibi başarılı; İnternet önce "Checking…" sonra gerçek durum |
| 2 | DFS dışı 5 GHz (36–48) | Bant değişimi, başarılı |
| 3 | Aynı kanaldaki ağa geçiş | AP restart yok |
| 4 | Yanlış şifre | Incorrect Password. Rollback adımları ✓ ile, gerçek sonuçlarıyla görünür |
| 5 | Kablonet 5G (kanal 100) | "Not supported here", neden "experimental and disabled", 2.4G alternatifi önerilir |
| 6 | Rollback sırasında `journalctl -t rascal-helper` | `network is busy … waited` satırı varsa kilidi tutan belirtilir. Timeout'ta `stopping '<cmd>' (timeout …): terminating its process group`. Kilit sonsuza kadar meşgul kalmaz |
| 7 | `sudo ls /run/rascal-helper/` | `rollback.status`, `dfs.status`, `ap-start.status`, `network.lock.owner` |
| 8 | Saat senkronizasyonu, İnternet kontrolü, yerel panel, kullanıcılar, PM2 | Değişmedi |

## 9. Geri dönüş

`update.sh` başarısızlıkta zaten hepsini geri yükler. Başarılı bir güncellemeden sonra elle geri dönmek için:

```bash
B=$(ls -1d /var/lib/rascal-helper/update-backup/* | tail -n1); echo "$B"
sudo systemctl stop rascal-device-manager rascal-network-guard.timer
sudo rm -rf /opt/rascal-device-manager && sudo mv /opt/rascal-device-manager.prev /opt/rascal-device-manager
sudo cp -a "$B/files/." /
sudo systemctl daemon-reload
sudo systemctl start rascal-network-guard.timer rascal-device-manager
# §5.3'te script'leri değiştirdiyseniz:
sudo cp -a /root/rascal-backup-1.1.2/rascal-ap-setup.sh /root/rascal-backup-1.1.2/rascal-ap-ready.sh /usr/local/bin/
```

- Yeni `helper.conf` ve `rascal.env` anahtarları 1.1.2 tarafından yok sayılır.
- `/var/lib/rascal-helper/dfs-quarantine`, `ap-last-good*` ve `diag/` dosyaları zararsızdır, kalabilir.
- 1.1.2'ye dönerseniz `ALLOW_DFS=auto` **eklemeyin**, çünkü 1.1.2 DFS'yi o zaman yeniden açar.

## 10. Gerçek donanımda doğrulanması gerekenler

- [ ] `setsid` ile çalışan helper süreç grubu süre dolunca tamamen duruyor ve kilit hemen serbest kalıyor. Test için `sudo -u rascal sudo -n …/rascal-helper --timeout 3 ap-recover` komutu sağlıklı AP'de hızlı biter; asıl gözlem rollback sırasında yapılır.
- [ ] `sudo` (sudo-rs) panelden gelen SIGTERM'ü helper'a iletiyor: timeout sonrası journal'da `stopping '…' (signal …)` görünüyor.
- [ ] `systemd-run` ile başlatılan `rascal-rollback-<id>` birimi panel yeniden başlatılsa da tamamlanıyor (`journalctl -u 'rascal-rollback-*'`).
- [ ] `iw phy phy0 channels` çıktısı panelde ve preflight'ta aynı DFS state/CAC değerlerini veriyor.
- [ ] Başarısız bir AP başlangıcında ready script `exit 1` veriyor, adres atanmıyor, setup script ikinci denemede güvenli kanala geçiyor (`journalctl -t rascal-ap-setup`).
- [ ] Kablonet'e bağlanınca regülasyon değişikliği panelde "Regulatory changes" altında görünüyor (CN, country IE).
- [ ] `hostapd_cli log_level DEBUG` ve `iw event` kaydı teşhis paketinde yer alıyor (DFS denemesinde).
- [ ] DFS'nin kendisi: §7 testi. Başarı gözlenmeden DFS desteği "çalışıyor" kabul edilmemelidir.
