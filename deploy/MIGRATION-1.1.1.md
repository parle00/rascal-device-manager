# 1.1.0 → 1.1.1 Geçiş Rehberi (kurulu Raspberry Pi)

Bu rehber, 1.1.0 sürümünün kurulu ve çalışır olduğu cihazı 1.1.1'e yükseltmek içindir. **Sıfırdan kurulum gerekmez.** Mevcut yapılandırma, veritabanı ve kullanıcı hesapları korunur. Komutları cihaz üzerinde siz çalıştırırsınız; paket hazırlama geliştirme bilgisayarında yapılır.

> Fiziksel/konsol erişiminiz varken yapın. Güncelleme sırasında panel ≈10–20 saniye kapalı kalır; AP ve Wi-Fi bağlantısı **yeniden başlatılmaz**.

Tahmini süre: 15–25 dakika (testler dahil).

---

## 1. Bu sürümde ne değişti?

| Sorun (gerçek cihazda görüldü) | Kök neden | 1.1.1 |
|---|---|---|
| Bağlantı DHCP aşamasında kesiliyor | Tüm aşamalar için **tek bir 45 sn** sayaç vardı ve ağ eklenmeden önce başlıyordu. El sıkışma 43 sn sürünce DHCP'ye ≈0,2 sn kaldı | Aşama bazlı bağımsız bütçeler: AP kanal değişimi 45, association 60, kimlik doğrulama 60, DHCP 30, İnternet 20, rollback 150, toplam üst sınır 300 sn (hepsi ayarlanabilir) |
| Başarısız bağlantıdan sonra guard rollback'i devreye giriyor | Rollback doğrulaması önceki ağa yeniden bağlanmak için **sabit 20 sn** bekliyordu; yeniden bağlanma da aynı yavaş el sıkışmadan geçiyordu | Doğrulama süresi association+auth+DHCP bütçeleri kadar (rollback bütçesiyle sınırlı) |
| Neden yavaş olduğu görülemiyordu | Aşama logları yoktu | Her `wpa_state` geçişi, aşama süreleri, el sıkışma tekrarları, tarama döngüleri loglanır (şifresiz). WPA2'deki kısa 802.11 `AUTHENTICATING` adımı artık yanlışlıkla "tekrar" sayılmaz |
| `hostapd_cli` kanal 6, radyo kanal 13 | STA kendiliğinden yeniden bağlanınca radyo kanal değiştiriyor, hostapd eski değeri gösteriyor | Fiziksel kanal (`iw`) esas alınır. Uyumsuzluk "degraded" olarak raporlanır, **AP yeniden başlatılmaz**; 60 sn sürerse guard `hostapd-ap0.conf`'u fiziksel kanala senkronize eder (restart yok) |
| Guard uyumsuzlukta "healthy" diyordu | Yalnızca servis/IP/DHCP kontrol ediliyordu | Durumlar: healthy / degraded / recovering / unhealthy (`/run/rascal-helper/guard.state`) |
| Guard ve panel aynı anda değişiklik yapabilir | Ortak kilit yoktu | Tüm helper değişiklik komutları ve guard aynı root kilidini kullanır (`/run/rascal-helper/network.lock`) |
| Gereksiz AP restart döngüsü riski | Kurtarma sınırsızdı | En az 120 sn aralık, 3 başarısızlıktan sonra 600 sn backoff |
| İnternetsiz açılışta saat 12 Ekim, NTP sonrası 29 Kasım | RTC yok; süreler duvar saatiyle ölçülüyordu (NTP sıçraması transaction'ı erken bitirebilir, geriye sıçrama giriş kilidini haftalarca uzatabilirdi) | Tüm süre/deadline hesapları **monotonic** (Node: boot'tan beri geçen süre; shell: `/proc/uptime`) + **boot ID**. Önceki boot'tan kalan transaction açılışta geri alınır |
| (yeni bulundu) Oturum cookie'si | `Expires` cihazın yanlış saatiyle hesaplanıyordu | Oturum cookie'si artık süresiz (tarayıcı oturumu); süre sunucuda monotonic olarak uygulanır. Oturumlar boot'a bağlıdır: **reboot sonrası tekrar giriş gerekir** |
| Telefon AP'den düşünce arayüz donuyor / sonsuz bekliyor | Tarayıcı "offline" olunca istekler duraklıyordu; işlem dialog'a bağlıydı | İşlem ID'si saklanır; dialog kapansa, sayfa yenilense, cihaz geçici erişilemez olsa bile takip sürer. "Device temporarily unreachable" bildirimi, 5 dk sonra açık yönlendirme, sonsuz spinner yok |
| İşlem sürerken tekrar Connect → 409 | Frontend aktif işlemi bilmiyordu | Butonlar aktif işlemde kapalı; 409'da mevcut işlem takip edilir; rollback adımları gösterilir |
| Aynı kanala geçişte gereksiz AP restart | — | Radyo zaten hedef kanalda ve AP sağlıklıysa restart yapılmaz (helper ve servis seviyesinde) |
| `update.sh` yarım kalırsa | Yalnızca uygulama geri alınıyordu | Helper, kütüphane, guard, unit'ler, tmpfiles ve sudoers birlikte yedeklenir/geri yüklenir; açık transaction varken güncelleme reddedilir |

**Davranış değişiklikleri (bilinçli):**
- Güncellemeden sonra ve her reboot'tan sonra panele tekrar giriş yapmak gerekir.
- `WIFI_CONNECT_TIMEOUT_SECONDS` artık kullanılmaz (ayarlıysa yalnızca uyarı loglanır).
- Önceki rollback'i doğrulanamamış bir guard transaction'ı açıkken yeni bağlantı başlatılamaz; Wi-Fi sayfasında **Retry recovery now** butonu vardır.

## 2. Geliştirme bilgisayarında: paket

```bash
npm ci
npm test            # 138 test geçmeli
npm run build
npm run package     # → release/rascal-device-manager-1.1.1.tar.gz
```

## 3. Cihazda: ön kontroller ve yedek

```bash
# Açık bir ağ işlemi olmamalı (update.sh bunu ayrıca kontrol eder)
sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status    # transaction=none

# Yedek (update.sh da bileşen yedeği alır; bu, ek güvence)
sudo mkdir -p /root/rascal-backup-1.1.0 && cd /root/rascal-backup-1.1.0
sudo tar czf etc-rascal.tgz /etc/rascal-device-manager
sudo tar czf var-rascal.tgz /var/lib/rascal-device-manager /var/lib/rascal-helper
sudo cp -a /usr/local/bin/rascal-ap-setup.sh /usr/local/bin/rascal-ap-ready.sh .
systemctl cat rascal-device-manager.service rascal-ap.service netplan-wpa-wlan0.service | sudo tee units.txt >/dev/null
pm2 ls 2>/dev/null | sudo tee pm2.txt >/dev/null || true     # yalnızca kayıt; dokunulmaz
```

## 4. Güncellemeyi çalıştırın

```bash
tar xzf rascal-device-manager-1.1.1.tar.gz
cd rascal-device-manager-1.1.1
sudo ./scripts/update.sh
```

`update.sh` sırası:
1. Yeni uygulamayı geçici dizinde hazırlar (`npm ci --omit=dev`), yeni sudoers kuralını `visudo -cf` ile doğrular — bu aşamada canlı sisteme dokunulmaz.
2. **Yedek:** `/var/lib/rascal-helper/update-backup/<zaman>/` altına helper, `rascal-common.sh`, guard, panel ve guard unit dosyaları, tmpfiles kuralı, sudoers; `/opt/rascal-device-manager.prev`.
3. Guard timer'ını durdurur (yarım kopyalanmış kütüphaneyle çalışmasın), uygulamayı değiştirir, root dosyalarını atomik yazar.
4. Doğrular: `sudo -u rascal sudo -n …/rascal-helper txn-status`, `rascal-network-guard status`, `/api/health`.
5. Herhangi bir adım başarısız olursa **hepsini birlikte** geri yükler ve önceki sürümü başlatır.

Dokunulmayanlar: `/etc/rascal-device-manager/{rascal.env, helper.conf, wpa-wlan0.conf, hostapd-ap0.conf, dnsmasq-ap0.conf}`, SQLite veritabanı ve kullanıcılar, `*.service.d/` drop-in'leri, `/usr/local/bin/rascal-ap-*.sh`, PM2 uygulamaları.

> İlk açılışta veritabanı migration'ı (oturum tablosuna boot/monotonic alanlar) otomatik uygulanır; eski oturumlar geçersiz olur.

## 5. Yapılandırmayı gözden geçirin (opsiyonel)

### 5.1 `rascal.env`

```bash
grep -E 'WIFI_CONNECT_TIMEOUT_SECONDS' /etc/rascal-device-manager/rascal.env
```

Satır varsa silin (artık kullanılmıyor). Varsayılan bütçeler gerçek cihaz loglarına göre seçildi. Değiştirmek isterseniz:

```ini
WIFI_AP_SWITCH_TIMEOUT_SECONDS=45
WIFI_ASSOCIATION_TIMEOUT_SECONDS=60
WIFI_AUTH_TIMEOUT_SECONDS=60
WIFI_DHCP_TIMEOUT_SECONDS=30
WIFI_INTERNET_TIMEOUT_SECONDS=20
WIFI_ROLLBACK_TIMEOUT_SECONDS=150
WIFI_TOTAL_TIMEOUT_SECONDS=300
GUARD_MARGIN_SECONDS=90      # guard süresi = TOTAL + ROLLBACK + MARGIN = 540 sn
```

### 5.2 `helper.conf` (yeni anahtarlar, hepsinin varsayılanı var)

```bash
sudo tee -a /etc/rascal-device-manager/helper.conf >/dev/null <<'EOF'

# --- 1.1.1 ---
AP_CHANNEL_SWITCH=restart
DRIFT_DEBOUNCE_SECONDS=60
RECOVERY_MIN_INTERVAL=120
RECOVERY_BACKOFF=600
RECOVERY_MAX_QUICK=3
EOF
```

`AP_CHANNEL_SWITCH=csa` (hostapd CHAN_SWITCH) **varsayılan olarak kapalıdır.** Raspberry Pi'de doğrulanmadı; aynı bantta denenir, `iw` yeni kanalı 10 sn içinde göstermezse kanıtlanmış restart yöntemine düşer. Bant değişiminde (2.4 ⇄ 5 GHz) her zaman restart yapılır ve kesintisiz geçiş garanti edilmez.

### 5.3 AP başlangıç script'i

1.1.0 referans `rascal-ap-setup.sh`'i kullanıyorsanız, 1.1.1 sürümüyle değiştirin. Yeni sürüm, override süresini `/proc/uptime` + boot ID ile kontrol eder ve yeni AP başlangıcında bekleyen uyumsuzluk kaydını siler:

```bash
diff -u /usr/local/bin/rascal-ap-setup.sh /opt/rascal-device-manager/deploy/system/rascal-ap-setup.sh
sudo install -m 0755 -o root -g root /opt/rascal-device-manager/deploy/system/rascal-ap-setup.sh /usr/local/bin/rascal-ap-setup.sh
```

Not: Script ortak kütüphaneyi kullandığı için, kütüphane güncellendikten sonra **eski** 1.1.0 setup script'i de çalışmaya devam eder (override okuma fonksiyonu kütüphanededir). Bu adım yalnızca yorum/durum dosyası iyileştirmesi içindir. `rascal-ap-ready.sh` değişmedi.

### 5.4 "account rascal has password changed in future" uyarısı

Bu uyarı uygulamadan değil PAM'den gelir: `rascal` hesabı NTP sonrası doğru saatte (29 Kasım) oluşturuldu, cihaz internetsiz açılınca saat 12 Ekim'de başladığı için "son şifre değişikliği gelecekte" görünüyor. Hesabın şifresi yoktur (nologin; sudo NOPASSWD), işlevsel etkisi yoktur. Uyarıyı kaldırmak isterseniz son değişiklik tarihini geçmişe çekin (şifre yaşlandırma devre dışı kalır, hesap kilitlenmez):

```bash
sudo chage -l rascal                 # mevcut değerler
sudo chage -d 2000-01-01 -M -1 rascal   # son değişiklik: 2000-01-01, maksimum yaş: sınırsız
sudo -u rascal sudo -n /usr/local/lib/rascal-device-manager/rascal-helper txn-status   # hâlâ çalışmalı
```

Kalıcı çözüm cihaza bir RTC modülü (ör. DS3231) eklemektir; panel RTC olmadan da doğru çalışacak şekilde tasarlandı.

## 6. Kontrol

```bash
systemctl status rascal-device-manager rascal-network-guard.timer --no-pager
sudo /usr/local/lib/rascal-device-manager/rascal-network-guard status
cat /run/rascal-helper/guard.state
journalctl -u rascal-device-manager -n 50 --no-pager | grep -E 'connect:|rollback:|deprecated'
```

Panelde: tekrar giriş yapın → Access Point sayfasında sağlık durumu (Healthy/Degraded/Recovering/Unhealthy) ve varsa uyarılar görünür.

## 7. Kabul testleri

Logları izleyin:

```bash
journalctl -f -u rascal-device-manager -t rascal-helper -t rascal-network-guard -t rascal-ap-setup
```

| # | Test | Beklenen |
|---|---|---|
| 1 | Daha önce zaman aşımına düşen ağa bağlanın (kanal 13) | Başarılı. Log: `connect: wpa_state … 4WAY_HANDSHAKE@…ms`, `connect: authenticated {associationMs, authenticationMs}`, `connect: lease obtained {dhcpMs}` — yavaşlığın hangi aşamada olduğu görünür |
| 2 | Aynı kanaldaki başka bir ağa geçin | `AP already on the target channel, no AP restart`; telefon AP'den düşmez |
| 3 | Yanlış şifre | Incorrect Password, rollback doğrulanır; önceki ağa yeniden bağlanma uzun sürse de guard devreye girmez |
| 4 | Bağlantı sürerken telefonu Rascal-Device'tan ayırın, 1 dk sonra tekrar bağlayın | Panel "Device temporarily unreachable" gösterir, bağlanınca işlemin gerçek sonucunu gösterir |
| 5 | Bağlantı sürerken sayfayı yenileyin | Sağ altta işlem paneli geri gelir ve sonuç gösterilir |
| 6 | İşlem sürerken başka bir ağa Connect | Buton devre dışı / mevcut işlem takip edilir |
| 7 | Kanal uyumsuzluğu: STA'nın kendiliğinden başka kanala bağlanmasını bekleyin (veya reboot sonrası) | `guard.state` önce `degraded`, ≈60 sn sonra `channel drift synced … no restart`, `healthy`. AP yeniden başlamaz (`journalctl -t hostapd` AP-DISABLED yok) |
| 8 | İnternetsiz reboot, sonra internet gelince | Saat sıçraması sonrası panel çalışmaya devam eder; yeni oturum geçerli kalır; guard transaction'ı erken bitmez |
| 9 | Bağlantı sırasında güç kesintisi (opsiyonel) | Açılışta guard: `transaction from an earlier boot … rolled back` |

## 8. Geri dönüş

`update.sh` başarısızlıkta zaten tüm bileşenleri geri yükler. Başarılı bir güncellemeden sonra elle geri dönmek için:

```bash
B=$(ls -1d /var/lib/rascal-helper/update-backup/* | tail -n1); echo "$B"
sudo systemctl stop rascal-device-manager rascal-network-guard.timer
sudo rm -rf /opt/rascal-device-manager && sudo mv /opt/rascal-device-manager.prev /opt/rascal-device-manager
sudo cp -a "$B/files/." /       # helper, kütüphane, guard, unit'ler, tmpfiles, sudoers (1.1.0 halleri)
sudo systemctl daemon-reload
sudo systemctl start rascal-network-guard.timer rascal-device-manager
```

Veritabanı migration'ı (sütun ekleme) 1.1.0 ile uyumludur; geri dönüşte ek işlem gerekmez.

## 9. Cihazda doğrulanması gerekenler

- [ ] Yeni bütçelerle 43 sn'lik el sıkışmalı ağ başarıyla bağlanıyor; loglardaki aşama süreleri makul.
- [ ] `iw dev ap0 info` ve `iw dev wlan0 info` çıktısında `channel N (F MHz)` satırı var (fiziksel kanal okuma bu satıra dayanır).
- [ ] Guard'ın drift senkronizasyonu `hostapd-ap0.conf`'u değiştirdikten sonra bir sonraki AP başlangıcı doğru kanalda.
- [ ] `flock` ile ortak kilit: panel bağlantısı sırasında guard tick'leri atlanıyor (`journalctl -t rascal-network-guard` sessiz).
- [ ] `AP_CHANNEL_SWITCH=csa` ancak ayrı bir testte, aynı bantta denenmeli.
- [ ] Reboot sonrası panele tekrar giriş gerekiyor (beklenen).
