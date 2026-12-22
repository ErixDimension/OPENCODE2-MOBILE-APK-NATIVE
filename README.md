# OPENCODE2-MOBILE-APK-NATIVE — Komponen

Komponen unduhan first-run APK OpenCode2. APK awal kecil; saat pertama
dibuka, aplikasi mengunduh komponen dari repo ini sesuai `manifest.json`.

## Struktur
- `bootstrap/` — lingkungan shell (fork Termux, package kita)
- `runtime/` — Node.js, Python, Git
- `backend/` — backend OpenCode hasil modifikasi
- `adapter/` — server penghubung (terminal, installer, koneksi)
- `config-awal/` — plugin, skill, agent bawaan
- `manifest.json` — versi, ukuran, hash SHA-256, URL tiap komponen

## Aturan keras
Tidak ada kredensial di repo ini: tanpa password, API key provider,
kunci 9Router/FreeLLMAPI, token, cookie, kunci sertifikat/Tailscale,
dan signing key. Kredensial dibuat/diisi pengguna di HP-nya sendiri.
Paket dipindai sebelum unggah; kredensial yang bocor dianggap hangus.

## Update
- UI native baru: APK baru menimpa lama (package + signing sama).
- Komponen baru: aplikasi mengecek manifest dan mengunduh dari sini.
