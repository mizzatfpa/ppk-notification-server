# ppk-push-server

Server notifikasi PPK berbasis Node.js (tanpa Firebase Cloud Functions/Blaze dan tanpa FCM SDK). Server mengawasi perubahan Firestore, menulis inbox `users/{uid}/notifications`, mengantre pengiriman di `push_delivery`, lalu mengirim lewat Expo Push Service. Antrean diproses ulang untuk retry dan pengecekan receipt.

Server ini juga melayani seluruh aksi aplikasi yang sebelumnya memakai Cloud Functions: buka sesi, QR presensi, penempatan lab, checkout denda, dan rekap presensi Aslab. Aplikasi memanggilnya dengan Firebase ID token; tidak ada klien yang menulis dokumen terlindungi langsung.

## Trigger

| Kejadian            | Dokumen                     | Perubahan                                         |
| ------------------- | --------------------------- | ------------------------------------------------- |
| `session_scheduled` | `sessions/{id}`             | dokumen baru dengan status `scheduled`            |
| `session_opened`    | `sessions/{id}`             | `scheduled` → `open`                              |
| `schedule_changed`  | `sessions/{id}`             | `startsAt`, `endsAt`, `lab`, atau `labId` berubah |
| `leave_decided`     | `leave_requests/{id}`       | `pending` → `approved`/`rejected`                 |
| `fine_issued`       | `fines/{id}`                | dokumen denda baru dengan status `unpaid`         |
| `payment_success`   | `payment_transactions/{id}` | status menjadi `success`                          |
| `payment_failed`    | `payment_transactions/{id}` | status menjadi `failed`                           |

Inbox selalu ditulis untuk semua kejadian di atas, walau push sudah lewat jendela 60 menit atau perangkat tidak punya token. ID dokumen inbox dan antrean deterministik, jadi pemicu yang diulang tidak membuat notifikasi ganda.

Listener sengaja dibatasi agar initial snapshot tidak membaca seluruh riwayat:

| Collection            | Query listener                     | Alasan                                              |
| --------------------- | ---------------------------------- | --------------------------------------------------- |
| `sessions`            | `status in [scheduled, open]`      | Sesi closed/cancelled tidak pernah memicu notifikasi |
| `fines`               | `status == unpaid`                 | Hanya denda baru `unpaid` yang memicu notifikasi     |
| `leave_requests`      | `status == pending`                | Keputusan keluar dari query sebagai `removed` dengan data terbaru |
| `payment_transactions`| tidak dipantau                     | Hanya ditulis worker ini; notifikasi dikirim langsung dari aksi pembayaran |
| `push_delivery`       | `dueAt >= 0`                       | Timer hanya query bila ada job yang jatuh tempo     |

Dokumen yang masuk ke query karena statusnya berubah (misalnya pengajuan izin ditolak lalu diajukan ulang) tidak memicu notifikasi "baru": `createTime` dan `updateTime`-nya berbeda.

Auto-close sesi memakai cache listener `sessions`; query `status == open` hanya dipakai sebelum listener siap atau setelah listener error. Antrean push memakai listener `push_delivery` untuk menyimpan `dueAt`, sehingga timer tidak melakukan query saat antrean sepi. `enqueue` tetap memaksa proses agar push baru langsung dikirim. Semua query hanya memakai field tunggal yang diindeks otomatis, jadi tidak ada aturan atau index komposit baru yang perlu dideploy.

## Penyiapan (WSL/Linux)

```bash
cp .env.example .env
# isi .env: EXPO_PUSH_ACCESS_TOKEN, GOOGLE_APPLICATION_CREDENTIALS,
# ATTENDANCE_QR_SECRET, MIDTRANS_SERVER_KEY, dan TUNNEL_TOKEN bila perlu
# taruh serviceAccount.json di root repo (jangan commit)
chmod +x scripts/*.sh
./scripts/setup.sh
```

Variabel lingkungan:

| Nama                             | Wajib          | Keterangan                                                                                      |
| -------------------------------- | -------------- | ----------------------------------------------------------------------------------------------- |
| `GOOGLE_APPLICATION_CREDENTIALS` | ya             | path ke file service account Firebase Admin                                                     |
| `EXPO_PUSH_ACCESS_TOKEN`         | ya             | token akses Expo Push Service                                                                   |
| `PORT`                           | tidak          | default `8787` untuk endpoint `/health`                                                         |
| `LOG_FILE`                       | tidak          | default `./logs/server.log`                                                                     |
| `QUEUE_INTERVAL_MS`              | tidak          | interval pemrosesan antrean, default `60000`                                                    |
| `SESSION_CLOSE_INTERVAL_MS`      | tidak          | interval auto-close sesi `open` setelah `endsAt + 10 menit`, default `60000`                    |
| `ATTENDANCE_QR_SECRET`           | ya di produksi | rahasia HMAC QR presensi; tanpanya worker memakai secret sementara dan token gugur saat restart |
| `MIDTRANS_SERVER_KEY`            | ya untuk denda | kunci server Midtrans untuk checkout dan verifikasi webhook                                     |
| `TUNNEL_TOKEN`                   | tidak          | dipakai profile Cloudflare Tunnel                                                               |

Aktifkan Firestore TTL pada field `expireAt` koleksi `push_delivery` agar riwayat antrean dibersihkan otomatis (7 hari setelah kejadian).

## Endpoint HTTP

Semua endpoint aksi memakai `POST` dengan header `Authorization: Bearer <Firebase ID token>` dan body JSON. Respons sukses `{ "ok": true, "data": ... }`; kegagalan `{ "ok": false, "reason": "...", "message": "..." }`. Worker memverifikasi token, peran, dan cakupan data (mis. `managedCourseIds` untuk Aslab) sebelum menulis.

| Endpoint                            | Kegunaan                                                            |
| ----------------------------------- | ------------------------------------------------------------------- |
| `GET /health`                       | Status listener, antrean, dan auto-close sesi                       |
| `POST /openSession`                 | Membuka sesi; jendela `startsAt - 15 menit` sampai `endsAt`         |
| `POST /issueAttendanceQr`           | Membuat QR presensi HMAC dengan slot 30 detik                       |
| `POST /submitQrCheckIn`             | Memverifikasi QR, jendela sesi, izin, dan geofence                  |
| `POST /getLabSessionRoster`         | Rekap presensi per sesi                                             |
| `POST /resolveStudentByEmail`       | Mencari praktikan untuk penempatan lab                              |
| `POST /importLab`                   | Mengimpor laboratorium beserta penempatan peserta                   |
| `POST /changeLabAssignment`         | Menambah atau memindahkan penempatan lab                            |
| `POST /deleteLabSafely`             | Menghapus lab yang belum dipakai                                    |
| `POST /createFineCheckout`          | Membuat transaksi denda Midtrans                                    |
| `POST /webhooks/midtrans`           | Menerima notifikasi pembayaran (dipanggil Midtrans, bukan aplikasi) |
| `POST /getAslabAttendanceAnalytics` | Rekap presensi lintas mata kuliah yang dikelola Aslab               |
| `POST /getAslabAttendanceRoster`    | Daftar presensi per sesi untuk Aslab                                |

Aplikasi memanggil endpoint di atas lewat `callServerAction` dengan base URL `EXPO_PUBLIC_NOTIFICATION_SERVER_URL`. Endpoint baru hanya aktif setelah worker di-deploy/di-restart; `404` berarti worker lama masih berjalan. Set `ATTENDANCE_QR_SECRET` dan `MIDTRANS_SERVER_KEY` di environment worker sebelum produksi.

Midtrans saat ini memakai URL sandbox (`app.sandbox.midtrans.com` / `api.sandbox.midtrans.com`). Untuk produksi, ganti ke `app.midtrans.com` / `api.midtrans.com` dan daftarkan webhook `/webhooks/midtrans` pada host worker di Midtrans MAP.

## Script

- `npm run check` — pemeriksaan sintaks sumber.
- `npm test` — tes pembentuk event/inbox/push, aturan QR dan Midtrans, agregasi Aslab, aksi sesi, dan penulisan antrean.
- `./scripts/setup.sh` — auto setup: buat `.env` jika belum ada, cek file wajib, build+start.
- `./scripts/start.sh` — start server (`--tunnel` untuk ikut jalankan Cloudflare Tunnel).
- `./scripts/stop.sh` — stop semua service termasuk tunnel.

## Manual Docker

```bash
docker compose up -d --build
docker compose logs -f
curl http://localhost:8787/health
docker compose down
```

Endpoint `/health` menampilkan status `ready` tiap koleksi yang dipantau, waktu terakhir antrean diproses, dan waktu terakhir auto-close sesi dijalankan.

## Aksi sesi

`POST /openSession` membuka sesi dengan header `Authorization: Bearer <Firebase ID token>` dan body `{ "sessionId": "..." }`. Respons sukses `{ "ok": true, "sessionId": "..." }`; kegagalan memakai `{ "ok": false, "reason": "...", "message": "..." }` dengan `reason`: `unauthenticated`, `forbidden`, `session_not_found`, `invalid_status`, `outside_window`, atau `active_session_conflict`.

Server juga menutup sesi `open` yang sudah lewat `endsAt + 10 menit` tiap `SESSION_CLOSE_INTERVAL_MS`. Sesi yang masih `scheduled` tidak ditutup otomatis.

## Cloudflare Tunnel (opsional)

1. Buat tunnel di Cloudflare Zero Trust > Networks > Tunnels.
2. Ambil token tunnel, isi `TUNNEL_TOKEN=` di `.env`.
3. Di konfigurasi Public Hostname tunnel, arahkan service ke `http://push-server:8787` (karena cloudflared jalan di Docker network yang sama).
4. Jalankan:
   ```bash
   ./scripts/start.sh --tunnel
   ```

## Logs

- Persisten di `logs/server.log` (mounted volume, timestamp ISO).
- Cek cepat:
  ```bash
  tail -f logs/server.log
  docker compose logs -f
  ```

## Catatan

- Cloud Functions **tidak dipakai** lagi oleh aplikasi: buka/tutup sesi, QR presensi, penempatan lab, checkout denda, dan rekap Aslab berjalan di server ini. Notifikasi yang semula direncanakan memakai FCM juga digantikan Expo Push Service di server ini.
- Proses harus selalu berjalan agar real-time; antrean yang tertinggal diproses saat server mulai lagi.
- Token device dibaca dari `users/{uid}/push_tokens/{installationId}`. Token yang ditolak Expo (`DeviceNotRegistered`) dihapus hanya jika nilainya masih sama.
- `serviceAccount.json`, `.env`, `logs/`, dan credential Cloudflare jangan di-commit.
