# PrivPay

[![CI](https://github.com/Fannysbth/PI_PrivPay/actions/workflows/ci.yml/badge.svg)](https://github.com/Fannysbth/PI_PrivPay/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/node-24-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![NestJS](https://img.shields.io/badge/NestJS-microservices-E0234E?logo=nestjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)

**Prototipe e-wallet berarsitektur microservices dengan _Privacy-by-Design_ dan pseudonimisasi dinamis.**
Layanan hilir (transaksi, fraud, notifikasi, rekonsiliasi) bekerja tanpa pernah menerima identitas asli pengguna.

> Artefak penelitian (skripsi), bukan produk produksi. Seluruh data uji fiktif.

## Masalah yang diselesaikan

Pada e-wallet biasa, `customer_id`, nomor rekening, NIK, dan nama mengalir ke hampir semua layanan dan ikut tertulis di basis data serta log. Satu kebocoran di layanan mana pun membuka identitas pengguna.

PrivPay memindahkan identitas ke **satu** tempat (Privacy Service). Layanan lain hanya memegang **pseudonim** (`PSEU-XXXXXXXX`) yang terikat pada tiga hal: layanan, tujuan (_purpose_), dan masa berlaku. Pseudonim satu layanan tidak bisa dipakai atau digabungkan di layanan lain.

Sistem dibangun dalam dua mode di atas kode yang sama (`PRIVACY_MODE=baseline|proposed`) supaya dampak pseudonimisasi terhadap paparan data dan kinerja bisa dibandingkan secara adil.

## Arsitektur

```mermaid
flowchart LR
    C[Klien] --> K[Kong + plugin privacy-tokenizer]
    K --> G[Gateway]
    G -->|identitas mentah, hanya di sini| P[(Privacy Service<br/>token, audit, brankas identitas)]
    G -->|hanya pseudonim| T[Transaction]
    T -->|tukar token| P
    T --> F[Fraud]
    T --> N[Notification]
    R[Reconciliation] -->|token| P
    KC[Keycloak] -. JWT .-> K
```

| Layanan | Tugas | Memegang data mentah? |
| --- | --- | --- |
| Gateway (Kong + plugin Lua `privacy-tokenizer`) | Routing, validasi JWT, rate limit, tokenisasi pertama, buang NIK/nama/email | Hanya transit |
| Auth (Keycloak) | Autentikasi, peran, akun layanan | Identitas login |
| Privacy Service | Penerbitan/pertukaran/pembukaan token, Policy Engine, brankas identitas terenkripsi, audit | Ya, terenkripsi; satu-satunya |
| Transaction | Proses pembayaran, orkestrasi Fraud dan Notification | Tidak |
| Fraud | Skor risiko berbasis aturan berbobot | Tidak |
| Notification | Registrasi kontak, kirim notifikasi | Hanya nomor HP |
| Reconciliation | Pencocokan settlement dan permintaan audit | Tidak |
| Bank & SMS simulator | Pihak luar tiruan | Tidak |

Setiap layanan punya basis data sendiri (tanpa foreign key lintas basis data).

### Invarian keamanan

1. Hanya Gateway dan Privacy Service yang boleh menerima `customer_id`/nomor rekening mentah.
2. Layanan hilir meminta token baru dengan `source_pseudonym`, tidak pernah dengan `subject_id`.
3. Privacy Service tidak memanggil layanan lain; panggilan searah dari Gateway ke bawah.
4. Token satu layanan tidak berlaku di layanan lain (tidak ada _join_ lewat pseudonim).
5. Log aplikasi hanya memuat token dan `transaction_id`.
6. Identitas pemanggil (`requesting_service`) selalu dari klaim JWT, tidak pernah dari body.
7. Privacy Service mati berarti **gagal tertutup** (503), tanpa fallback ke data mentah.

## Fitur utama

- **Pseudonimisasi sadar-konteks**: token = `HMAC-SHA256(K_token, subjek ‖ layanan ‖ purpose ‖ nonce)`, dipakai ulang selama masih aktif, berganti menurut layanan, tujuan, dan siklus hidup.
- **Policy Engine** berbasis tabel kebijakan: konteks di luar tabel ditolak (`POLICY_NOT_ALLOWED`) tanpa menulis mapping.
- **Kripto minimal dan terpisah**: AES-256-GCM untuk brankas identitas, HMAC-SHA256 untuk token dan _blind index_, tiga kunci berbeda, hanya modul `node:crypto`.
- **Pembukaan identitas bersyarat**: dua pihak (pemohon dan penyetuju harus berbeda, dipaksa basis data), sekali pakai, kedaluwarsa, hanya atribut yang disetujui.
- **Audit append-only**: tiap operasi token menulis tepat satu baris (SUCCESS/DENIED) tanpa nilai identitas; hak `UPDATE/DELETE` dicabut di PostgreSQL.
- **Idempotensi transaksi** lewat `Idempotency-Key`, dan konkurensi penerbitan token dijaga indeks unik parsial.
- **Format error seragam**; ke klien eksternal hanya delapan kode error.

## Teknologi

TypeScript (_strict_, tanpa `any`) · NestJS · Node 24 · PostgreSQL (driver `pg`, migrasi SQL maju-saja, tanpa ORM) · zod untuk validasi batas · Kong + Lua · Keycloak · Docker Compose · Jest + Supertest · k6 · Postman/Newman · Prometheus + Grafana · pnpm workspaces.

## Struktur repositori

| Folder | Isi |
| --- | --- |
| `services/` | Gateway, Auth, Privacy, Transaction, Fraud, Notification, Reconciliation, simulator bank dan SMS |
| `packages/common` | Tipe, error, logger berredaksi, klien HTTP (timeout/retry), skema zod bersama |
| `tools/dev-idp` | Penerbit JWT tiruan untuk pengembangan lokal |
| `tests/` | Fungsional, keamanan, pemindai PII, kinerja |
| `deploy/` | Compose, konfigurasi Kong, Keycloak, Prometheus, Grafana |
| `scripts/` | Skrip pengembangan, basis data, Docker, dan kinerja |
| `docs/` | PRD ringkas, keputusan desain, ADR, spesifikasi, checklist keamanan dan QA |

## Memulai

Prasyarat: Node 24 (`.nvmrc`), pnpm lewat corepack, PostgreSQL lokal. Bila `pnpm` tidak ada di PATH, pakai `corepack pnpm <perintah>`.

```bash
pnpm install --frozen-lockfile
pnpm hooks:install        # sekali per klon: hook pre-commit gitleaks
pnpm dev:keys             # buat tiga kunci Privacy di secrets/ (tidak menimpa)
pnpm db:migrate           # buat/perbarui skema basis data pengembangan
pnpm dev:up               # jalankan semua layanan (mode proposed; --mode baseline untuk pembanding)
```

Rahasia (kunci, kata sandi) hanya dibaca dari berkas lewat variabel `<NAME>_FILE`; isi `secrets/` tidak pernah masuk git. Lihat `secrets/README.md`.

### Tumpukan penuh dengan Docker

```bash
pnpm docker:secrets                                        # sekali: rahasia dan sertifikat TLS dev
pnpm docker:compose proposed up -d --build --wait          # atau: baseline
pnpm newman proposed                                       # koleksi Postman lewat Kong
```

Docker butuh memori yang cukup; lihat `CLAUDE.md` bagian lingkungan Docker untuk panduan memisahkan _build_ dan _run_.

## Pengujian dan kualitas

```bash
pnpm lint && pnpm typecheck
pnpm test                 # unit
pnpm test:integration     # PostgreSQL asli, tes terhubung sebagai peran basis data sungguhan
pnpm test:security        # kasus keamanan sisi Privacy
pnpm pii-scan             # pemindai nilai kenari di payload, basis data, dan log
pnpm audit --prod --audit-level high
```

- Tes ditulis lebih dulu, dan kasus negatif keamanan diperlakukan setara dengan jalur sukses.
- Integrasi memakai PostgreSQL asli untuk indeks unik parsial, `FOR UPDATE`, dan `REVOKE/GRANT`, bukan mock.
- CI menjalankan lint, typecheck, tes, pemindaian secret (gitleaks), analisis statis (Semgrep, CodeQL), dan audit dependensi.

## Dokumentasi

| Dokumen | Isi |
| --- | --- |
| [`docs/PRD_RINGKAS.md`](docs/PRD_RINGKAS.md) | Ringkasan kebutuhan, tabel kebijakan token, algoritma inti |
| [`docs/DESIGN_DECISIONS.md`](docs/DESIGN_DECISIONS.md) | Keputusan desain yang sudah final |
| [`docs/adr/`](docs/adr) | _Architecture Decision Records_ |
| [`SECURITY.md`](SECURITY.md) | Kebijakan dan model keamanan |
| [`CHANGELOG.md`](CHANGELOG.md) | Riwayat perubahan |

## Batasan yang diakui

- Jenis pseudonimisasi adalah _regular_ (bukan _blind_): Privacy Service mengetahui identitas asli.
- Token bersifat semi-dinamis: dipakai ulang selama masa berlaku aktif, tidak berganti tiap permintaan.
- Hanya dua kondisi pembanding, `baseline` dan `proposed`.
- Angka kinerja dari lingkungan pengembangan lokal tidak dipakai sebagai hasil penelitian.

## Lisensi

[MIT](LICENSE). Untuk mengutip, gunakan tombol "Cite this repository" di GitHub atau berkas [`CITATION.cff`](CITATION.cff).
