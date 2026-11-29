# Mimari

## Genel bakış

Tek repository, tek `package.json`, tek Node.js süreci. Production'da Express hem REST API'yi (`/api/*`) hem React build çıktısını sunar.

```
src/
├── shared/            İstemci + sunucu ortak kodu (saf TypeScript, Node/DOM API'si yok)
│   ├── api.ts         Standart response/error zarfı, hata kodları
│   ├── types.ts       DTO sözleşmeleri (şifre/PSK içermez)
│   └── network.ts     IP/subnet/kanal/sinyal yardımcıları (iki tarafta da doğrulama için)
├── server/
│   ├── index.ts       Giriş noktası: config → container → app → listen, graceful shutdown
│   ├── app.ts         Express uygulaması: middleware zinciri, API, statik dosyalar, SPA fallback
│   ├── container.ts   Composition root (bağımlılık enjeksiyonu)
│   ├── config/        Ortam değişkenleri (Zod ile doğrulanır), versiyon
│   ├── database/      better-sqlite3 bağlantısı, sıralı migration'lar (PRAGMA user_version)
│   ├── models/        Domain modelleri (iç kullanım; gizli alanlar burada kalır)
│   ├── repositories/  SQL erişimi (users, sessions, saved_networks, operations, settings, audit_log)
│   ├── providers/     Donanım soyutlaması
│   │   ├── interfaces/  IWifiProvider, IAccessPointProvider, ISystemProvider
│   │   ├── mock/        MockEnvironment + Mock*Provider (simülasyon)
│   │   └── linux/       Linux*Provider + saf çıktı ayrıştırıcıları (parsers/)
│   ├── services/      İş mantığı (Auth, Wifi, AccessPoint, System, Operation, Connectivity, Audit, Dashboard)
│   ├── controllers/   İnce HTTP katmanı: doğrulanmış girdiyi servise verir, yanıtı zarflar
│   ├── routes/        Router tanımları
│   ├── middleware/    Güvenlik başlıkları, istemci filtresi, rate limit, origin, oturum, CSRF, doğrulama, hata
│   ├── validators/    Zod şemaları
│   ├── dto/           Zod'dan çıkarılan istek tipleri + paylaşılan sözleşmeyle derleme zamanı uyum kontrolü
│   ├── modules/       Sunucu modül kaydı (yeni özellikler buraya eklenir)
│   └── utils/         Logger, hata sınıfları, kripto, CommandRunner, EventBus, async yardımcıları
└── client/
    ├── main.tsx, App.tsx   Router, provider'lar, korumalı rotalar
    ├── modules/registry.tsx İstemci modül kaydı → navigasyon + rotalar buradan üretilir
    ├── auth/               Oturum context'i (CSRF token yönetimi, 401 yakalama)
    ├── lib/                api istemcisi, formatlama, etiketler
    ├── hooks/              TanStack Query hook'ları, tema, zamanlayıcılar
    ├── components/ui/      Kendi hafif bileşen kütüphanesi (Button, Dialog, Toast, Skeleton, …)
    ├── components/layout/  Sidebar, mobil menü, topbar, global bantlar
    └── features/           Ekranlar: dashboard, wifi, saved, access-point, clients, system, settings, auth
```

## İstek akışı

```
HTTP ─► requestContext ─► clientFilter ─► helmet ─► compression
     ─► /api: requestLogger ─► rateLimit ─► json ─► originCheck ─► loadSession
            ─► router ─► requireAuth ─► requireCsrf ─► validate(Zod) ─► Controller ─► Service ─► Provider/Repository
     ─► errorHandler (AppError / Zod / JSON hatası → standart zarf)
```

Yanıt zarfı:

```jsonc
{ "success": true,  "data": { ... } }
{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "...", "details": [{ "path": "password", "message": "..." }], "requestId": "..." } }
```

## Provider deseni

Servisler yalnızca arayüzleri bilir. `DEVICE_MODE` değerine göre `providers/index.ts` uygun implementasyonu seçer; Linux provider'ları **lazy import** edilir, böylece Mock Mode'da komut çalıştıran kod hiç yüklenmez.

| Arayüz | Mock | Linux |
|---|---|---|
| `IWifiProvider` | `MockWifiProvider` — simüle edilmiş radyo ortamı ve senaryolar | `LinuxWifiProvider` — wpa_cli, iw, ip, resolvectl, TCP probe |
| `IAccessPointProvider` | `MockAccessPointProvider` — yapılandırma SQLite'ta | `LinuxAccessPointProvider` — yönetilen hostapd kopyası, dnsmasq leases, iw station dump |
| `ISystemProvider` | `MockSystemProvider` — Pi 4 metrikleri, sahte loglar, simüle reboot | `LinuxSystemProvider` — /proc, /sys, systemctl, journalctl |
| `INetworkGuard` | `MockNetworkGuard` — kalıcı transaction + simüle timer | `LinuxNetworkGuard` — `txn-*` helper komutları + `rascal-network-guard` |

Mock provider'lar ortak bir `MockEnvironment` paylaşır (ör. STA bağlanınca AP kanalı da değişir), bu sayede ekranlar arası tutarlılık gerçeğe yakındır.

## Uzun süren işlemler (operations)

Wi-Fi tarama/bağlantı/bağlantı kesme, AP yapılandırması ve güç işlemleri `202 Accepted` + `{ operationId }` döner. İstemci `GET /api/operations/:id` ile durumu sorgular.

```
operations: id, type, status, stage, message, error_code, payload, result, history[], deadline_at, ...
status: running → succeeded | failed | rolled_back | interrupted   (AP: running → awaiting_confirmation → succeeded | rolled_back)
```

Wi-Fi bağlantı durum makinesi (1.1.0):

```
queued → backing_up → disconnecting → [aligning_channel → verifying_ap] → connecting → authenticating → obtaining_ip
       → verifying_connection → verifying_internet → committing → connected | connected_no_internet
hata:  incorrect_password | network_unavailable | connection_failed | channel_alignment_failed | timeout
       → rolling_back → [restoring_ap] → restoring_wifi → verifying_rollback → [guard_rollback] → (final: hata aşaması)
```

Provider yaşam döngüsü: `snapshot → suspend → connect (geçici kayıt) → commit` veya `abort → restore → verifyRestored`. Sonuçta `rollbackVerified`, `rollbackIssues`, `localAccessVerified` alanları raporlanır; doğrulanamayan rollback `ROLLBACK_FAILED` kodu alır.

**Bağımsız guard (`INetworkGuard`):** Her ağ işlemi başlamadan önce Node.js dışındaki root'a ait bir dosyaya transaction yazılır (`/var/lib/rascal-helper/transaction`: tür, son tarih, Wi-Fi/AP yedek ID'leri, önceki kanal). Başarılı commit veya doğrulanmış rollback transaction'ı kapatır. `rascal-network-guard.timer` her 30 saniyede süresi geçmiş transaction'ı geri alır; panel açılışta açık transaction bulursa aynı geri almayı hemen çalıştırır. Mock Mode'da `MockNetworkGuard` aynı davranışı simüle eder.

**Süre bütçeleri ve saat:** `config.network.budgets` her aşamaya (AP kanal değişimi, association, kimlik doğrulama, DHCP, İnternet, rollback) ayrı bir süre ve tüm bağlantıya bir üst sınır verir. Aşamalar provider içinde (`PhaseBudgets`) ölçülür; üst sınır `AbortController` ile uygulanır; guard süresi = toplam + rollback + marj. Tüm ölçümler `utils/clock.ts` üzerinden monotonic saatle yapılır (`monoNow()` = boot'tan beri ms, `bootId()`); `Date.now()` yalnızca görüntüleme/log içindir. Mock Mode'da bütçeler `MOCK_SPEED` ile ölçeklenir, böylece simülasyon gerçek oranları korur.

**Frontend işlem takibi:** `features/operations/OperationTracker.tsx` takip edilen operation ID'yi `localStorage`'a yazar, backend'den durumunu sorgular (backend tek doğruluk kaynağı), cihaza erişilemediğinde "reconnecting" / 5 dk sonra "stalled" gösterir, sayfa yenilenince işlemi geri yükler, 409'da mevcut işlemi takip eder ve aktif işlem varken yeni ağ işlemlerini engeller. Saf mantık `lib/operationTracking.ts` içindedir (birim testli).

**AP sağlığı:** `getHealth()` servis + yayın + AP adresi + DHCP + `iw` ile fiziksel kanalı birlikte döndürür. `state`: `healthy | degraded | recovering | unhealthy`; `issues` (yerel erişimi bozan sorunlar, kurtarma tetikler) ve `warnings` (ör. hostapd'nin eski kanal göstermesi — asla restart tetiklemez) ayrıdır.

* Ağ değiştiren işlemler `KeyedLock('network')` ile seri hale getirilir (`409 OPERATION_IN_PROGRESS`).
* Arka plan görevleri `TaskTracker` ile izlenir; kapanışta veritabanı kapatılmadan önce beklenir.
* Açılışta yarım kalan işlemler `interrupted` olur; süresi geçmiş AP onayları geri alınır.

## Genişletilebilirlik

Yeni bir modül (ör. GPIO) eklemek için:

1. `src/shared/types.ts` → DTO'lar.
2. `providers/interfaces/IGpioProvider.ts` + `mock/MockGpioProvider.ts` + `linux/LinuxGpioProvider.ts`; `DeviceProviders` ve `createProviders` içine ekleyin.
3. `services/GpioService.ts` (iş mantığı), `validators/gpio.ts`, `controllers/GpioController.ts`, `routes/gpio.routes.ts`.
4. `modules/index.ts` → `coreModules` listesine `{ id: 'gpio', basePath: 'gpio', requiresAuth: true, createRouter }`. Kimlik doğrulama ve CSRF otomatik uygulanır.
5. İstemci: `features/gpio/GpioPage.tsx` + `modules/registry.tsx` içine bir kayıt. Navigasyon ve rota otomatik oluşur.
6. Ayrıcalık gerekiyorsa `rascal-helper`'a yeni, argümanları doğrulanan bir alt komut ve `HELPER_SUBCOMMANDS` listesine karşılığı.

**Gerçek zamanlı iletişim (WebSocket / SignalR):** Servisler durum değişikliklerini `EventBus` üzerinden yayınlar (`operation.updated`, `wifi.status.changed`, `ap.config.changed`, …). Bir WebSocket gateway'i (`ws` paketi, HTTP server'ın `upgrade` olayı + oturum cookie doğrulaması) bu olaylara abone olup istemcilere iletebilir; servislerde değişiklik gerekmez. İstemcide TanStack Query önbelleği bu olaylarla `invalidateQueries` çağrılarak güncellenebilir; mevcut polling yedek olarak kalır.

## Kaynak kullanımı

* Runtime bağımlılıkları: `express`, `better-sqlite3`, `zod`, `helmet`, `compression`. Frontend paketleri yalnızca build zamanında gerekir (`devDependencies`), cihazda `npm ci --omit=dev` ile kurulmaz.
* Sunucu esbuild ile tek dosyaya paketlenir (~170 KB). İstemci ~126 KB gzip JS + 6 KB CSS.
* Dashboard tek istekte (`/api/dashboard/summary`) toplanır; kaynak örnekleri 2 sn önbelleklenir; polling GET'leri debug seviyesinde loglanır (SD kart yazımını azaltır). SQLite WAL + `synchronous=NORMAL`, eski operasyon ve audit kayıtları budanır.
* systemd: `--max-old-space-size=128`, `MemoryMax=300M`.
