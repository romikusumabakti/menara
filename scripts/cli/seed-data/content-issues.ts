// What the content step adds to the demo issues: markdown descriptions for
// the issues the issue fixture leaves without one, comment threads, QA test
// runs, DEMO/DEMOPORTAL milestones and parent links, and saved views. The text
// is Indonesian (client and QA staff writing); every person, company, number
// and address in it is fictional. Comments and test runs are generated from
// templates with a generator seeded per issue, so every run plans the same
// text.
import {
  DEMO_PROJECT_ISSUES,
  type DemoIssue,
  type DemoMilestone,
  type PersonRef,
  PROJECT_ISSUES,
} from "./issues";
import { DEMO_STAFF } from "./people";
import { between, prng } from "./random";

const F = "```";

/** The demo projects the content step fills in, in the order it does. */
export const DEMO_PROJECT_KEYS = [
  "DEMO",
  "DEMOPORTAL",
  "NPMB",
  "NPCP",
  "BSAC",
] as const;

/** The fixture a demo project's issues come from (DEMO and DEMOPORTAL share one). */
export type FixtureSet = "DEMO" | "NPMB" | "NPCP" | "BSAC";

export function fixtureSet(projectKey: string): FixtureSet | null {
  if (projectKey === "DEMO" || projectKey === "DEMOPORTAL") return "DEMO";
  if (projectKey === "NPMB" || projectKey === "NPCP" || projectKey === "BSAC") {
    return projectKey;
  }
  return null;
}

export function fixtureIssues(projectKey: string): readonly DemoIssue[] {
  const set = fixtureSet(projectKey);
  if (!set) return [];
  return set === "DEMO" ? DEMO_PROJECT_ISSUES : (PROJECT_ISSUES[set] ?? []);
}

// Descriptions for the issues the issue fixture has none for, by fixture set
// and issue number. Short ones are a note, medium ones steps to reproduce or
// acceptance criteria, long ones a small spec.
export const ISSUE_DESCRIPTIONS: Record<FixtureSet, Record<number, string>> = {
  DEMO: {
    1: `Impor peserta dari file Excel berhenti di baris kosong pertama, sehingga peserta di bawahnya tidak ikut terimpor.

**Langkah:**
1. Buka menu Peserta → Impor.
2. Unggah file dengan satu baris kosong di tengah data.
3. Klik Proses.

**Diharapkan:** baris kosong dilewati dan dilaporkan di ringkasan impor.
**Aktual:** impor berhenti dengan pesan "Format file tidak valid".`,
    2: `## Latar belakang

Tim operasional saat ini merekap iuran per perusahaan secara manual dari ekspor transaksi. Laporan ini menggantikan rekap manual tersebut.

## Kebutuhan

- Filter periode (bulan dan tahun) dan perusahaan.
- Total iuran pemberi kerja, iuran peserta dan iuran sukarela.
- Ekspor ke Excel dan PDF.

| Kolom | Sumber | Catatan |
| --- | --- | --- |
| Perusahaan | data pemberi kerja | urut abjad |
| Jumlah peserta | peserta aktif | per akhir periode |
| Total iuran | transaksi iuran | dibulatkan ke rupiah |

## Contoh respons API

${F}json
{
  "periode": "2026-10",
  "perusahaan": "PT Contoh Sejahtera",
  "jumlahPeserta": 128,
  "totalIuran": 245750000
}
${F}

Format mengikuti [template laporan iuran](https://dokumen.example.invalid/template/rekap-iuran.xlsx).`,
    3: `Checklist rilis QA belum tertulis, setiap rilis caranya berbeda.

**Isi minimal:**
- Uji regresi menu utama (login, peserta, iuran, laporan).
- Cek versi aplikasi di halaman Tentang.
- Simpan bukti uji di folder rilis.

Checklist disimpan di knowledge base supaya bisa dipakai tim lain.`,
    4: `Endpoint ekspor lama sudah tidak dipakai sejak laporan baru rilis.

**Yang dihapus:**
- Endpoint ekspor lama beserta job terjadwalnya.
- Menu "Ekspor (lama)" di halaman Laporan.

**Sebelum dihapus:** pastikan log akses 30 hari terakhir tidak menunjukkan pemakaian.`,
  },
  NPMB: {
    5: `Impor peserta dari Excel gagal seluruhnya bila ada satu peserta tanpa tanggal lahir.

**Langkah:**
1. Siapkan file impor 50 peserta, kosongkan tanggal lahir di baris 17.
2. Impor lewat menu Peserta → Impor.

**Diharapkan:** baris 17 ditolak dengan pesan yang jelas, 49 baris lain tetap masuk.
**Aktual:** seluruh impor dibatalkan dengan pesan "Terjadi kesalahan".`,
    7: `## Ringkasan

Perubahan data penting peserta tidak langsung berlaku, tetapi menunggu persetujuan supervisor.

## Field yang butuh persetujuan

| Field | Butuh persetujuan | Keterangan |
| --- | --- | --- |
| Nama | Ya | sesuai KTP |
| NIK | Ya | 16 digit |
| Tanggal lahir | Ya | memengaruhi usia pensiun |
| Rekening bank | Ya | untuk pembayaran manfaat |
| Alamat | Tidak | langsung berlaku |

## Alur

1. Operator mengubah data, status menjadi *menunggu persetujuan*.
2. Supervisor menyetujui atau menolak dengan alasan.
3. Data lama disimpan di riwayat perubahan.

## Contoh payload

${F}json
{
  "pesertaId": "P-0001234",
  "field": "rekeningBank",
  "nilaiBaru": "1234567890",
  "diajukanOleh": "operator.satu"
}
${F}

Rincian aturan ada di [dokumen kebutuhan v2](https://dokumen.example.invalid/brd/persetujuan-perubahan-data-v2.pdf).`,
    9: `Peserta menerima email setiap kali iuran bulanan diterima dan dibukukan.

**Kriteria penerimaan:**
- Email berisi periode, jumlah iuran dan saldo terbaru.
- Dikirim paling lambat satu jam setelah pembukuan.
- Peserta bisa mematikan notifikasi dari profil.`,
    10: `Setelah koreksi iuran disetujui, saldo peserta harus dihitung ulang dari periode koreksi sampai bulan berjalan.

**Langkah:**
1. Ajukan koreksi iuran periode Agustus untuk satu peserta.
2. Setujui koreksi sebagai supervisor.
3. Buka saldo peserta.

**Diharapkan:** saldo September dan Oktober ikut berubah.
**Aktual:** hanya saldo Agustus yang berubah.`,
    11: `Nomor peserta di kartu kadang 8 digit, kadang 10 digit.

**Langkah:**
1. Buka detail peserta lama (terdaftar sebelum 2020).
2. Cetak kartu peserta.

**Diharapkan:** nomor 10 digit dengan nol di depan.
**Aktual:** nol di depan hilang, nomor tercetak 8 digit.`,
    13: `## Tujuan

Setiap perubahan data rekening peserta tercatat untuk kebutuhan audit internal.

## Yang dicatat

- Nilai lama dan nilai baru (nomor rekening disamarkan kecuali 4 digit terakhir).
- Siapa yang mengubah dan kapan.
- Alasan perubahan bila diisi.

| Kolom | Tipe | Wajib |
| --- | --- | --- |
| peserta_id | teks | ya |
| nilai_lama | teks | ya |
| nilai_baru | teks | ya |
| diubah_oleh | teks | ya |
| alasan | teks | tidak |

## Contoh query laporan

${F}sql
select peserta_id, diubah_oleh, dibuat_pada
from audit_rekening
where dibuat_pada >= date '2026-10-01'
order by dibuat_pada desc;
${F}

Lihat juga [kebijakan audit data](https://dokumen.example.invalid/kebijakan/audit-data.pdf).`,
    14: "Data uji QA perlu diperbarui untuk skenario manfaat pensiun di rilis 1.4, termasuk peserta yang sudah memasuki usia pensiun.",
    15: `## Masalah

Usia pensiun normal saat ini tertulis tetap 56 tahun di kode. Beberapa pemberi kerja memakai 55 atau 58 tahun sesuai peraturan perusahaan.

## Kebutuhan

- Usia pensiun normal bisa diatur per pemberi kerja.
- Nilai bawaan tetap 56 tahun.
- Perubahan hanya berlaku untuk perhitungan setelah tanggal perubahan.

| Pemberi kerja | Usia pensiun | Berlaku sejak |
| --- | --- | --- |
| PT Contoh Sejahtera | 56 | bawaan |
| PT Maju Bersama Fiktif | 58 | 1 Januari 2027 |

## Konfigurasi

${F}yaml
usiaPensiun:
  bawaan: 56
  minimum: 50
  maksimum: 60
${F}

Dasar aturan: [ringkasan peraturan dana pensiun](https://dokumen.example.invalid/regulasi/ringkasan-usia-pensiun.pdf).`,
  },
  NPCP: {
    2: `## Ringkasan

Peserta mengajukan klaim manfaat dari portal tanpa datang ke kantor.

## Isi form

1. Jenis klaim (pensiun normal, dipercepat, meninggal dunia).
2. Rekening tujuan pembayaran.
3. Unggah dokumen pendukung.
4. Pernyataan kebenaran data.

| Jenis klaim | Dokumen wajib |
| --- | --- |
| Pensiun normal | KTP, buku rekening |
| Pensiun dipercepat | KTP, buku rekening, surat keterangan berhenti kerja |
| Meninggal dunia | KTP ahli waris, akta kematian, kartu keluarga |

## Validasi

${F}ts
if (usia < usiaPensiunDipercepat) {
  return { ok: false, kode: "klaim.usia_belum_memenuhi" };
}
${F}

Desain layar ada di [mockup klaim portal](https://dokumen.example.invalid/desain/klaim-portal-v4.png).`,
    3: `## Ringkasan

Status klaim ditampilkan sebagai linimasa supaya peserta tahu posisi pengajuannya.

## Tahapan

| Tahap | Pemicu | Ditampilkan ke peserta |
| --- | --- | --- |
| Diajukan | peserta mengirim form | tanggal pengajuan |
| Diverifikasi | petugas memeriksa dokumen | catatan petugas bila ada |
| Disetujui | supervisor menyetujui | estimasi tanggal bayar |
| Dibayar | transfer berhasil | nominal dan rekening tujuan |

## Kriteria penerimaan

- Setiap tahap menampilkan tanggal dan jam.
- Klaim yang ditolak menampilkan alasan penolakan.

## Contoh data

${F}json
{ "tahap": "diverifikasi", "pada": "2026-11-03T09:12:00+07:00" }
${F}

Ikon tahapan mengikuti [panduan gaya portal](https://dokumen.example.invalid/desain/panduan-gaya-portal.pdf).`,
    5: `Peserta yang lupa kata sandi bisa mengatur ulang lewat email.

**Kriteria penerimaan:**
- Tautan reset berlaku 30 menit dan hanya bisa dipakai sekali.
- Kata sandi baru minimal 10 karakter.
- Semua sesi lain keluar setelah kata sandi diganti.`,
    7: `Di layar ponsel, kolom saldo pada tabel mutasi terpotong dan tidak bisa digeser.

**Langkah:**
1. Login portal dari ponsel (lebar layar 375 px).
2. Buka menu Mutasi.

**Diharapkan:** tabel bisa digeser ke samping atau berubah menjadi kartu.
**Aktual:** kolom saldo hilang di luar layar.`,
    8: `## Ringkasan

Peserta bisa mengunduh sertifikat kepesertaan dalam PDF dari portal.

## Isi sertifikat

- Nama dan nomor peserta.
- Nama pemberi kerja dan tanggal kepesertaan.
- Kode QR untuk verifikasi keaslian.

| Elemen | Posisi | Catatan |
| --- | --- | --- |
| Logo | kiri atas | versi hitam putih untuk cetak |
| Kode QR | kanan bawah | mengarah ke halaman verifikasi |
| Tanda tangan | tengah bawah | gambar, bukan tanda tangan digital |

## Contoh URL verifikasi

${F}
https://verifikasi.example.invalid/sertifikat/NP-2026-000123
${F}

Template disetujui klien, lihat [contoh sertifikat](https://dokumen.example.invalid/template/sertifikat-kepesertaan.pdf).`,
    9: "Portal perlu pilihan bahasa Inggris untuk peserta ekspatriat. Bahasa Indonesia tetap bawaan.",
    10: `## Masalah

Peserta yang mengisi form klaim lebih dari 10 menit dikeluarkan dari portal dan isian form hilang.

## Langkah reproduksi

1. Login portal.
2. Buka form klaim, isi sebagian.
3. Diamkan 11 menit, lalu klik Simpan.

## Diharapkan vs aktual

| | Diharapkan | Aktual |
| --- | --- | --- |
| Sesi | diperpanjang selama ada aktivitas | berakhir setelah 10 menit |
| Isian form | tersimpan sebagai draf | hilang |

## Log

${F}
WARN  sesi kedaluwarsa: idle 600 detik
INFO  redirect ke /login?alasan=sesi
${F}

Batas sesi sesuai [kebijakan keamanan portal](https://dokumen.example.invalid/kebijakan/keamanan-portal.pdf): 15 menit tanpa aktivitas.`,
    11: `Grafik pertumbuhan saldo 12 bulan terakhir di dashboard peserta.

**Kriteria penerimaan:**
- Satu titik per bulan, saldo akhir bulan.
- Arahkan kursor untuk melihat angka lengkap.
- Peserta baru (kurang dari 12 bulan) hanya melihat bulan yang ada.`,
    12: `Teks kebijakan privasi di footer masih versi 2024.

**Yang perlu dilakukan:**
- Ganti teks dengan versi terbaru dari tim legal klien.
- Tampilkan tanggal berlaku di bawah judul.
- Peserta yang sudah login diminta menyetujui ulang saat login berikutnya.`,
    13: `Login gagal berulang kali belum dibatasi.

**Kriteria penerimaan:**
- Setelah 5 kali gagal, akun dikunci 15 menit.
- Peserta mendapat email pemberitahuan saat akun dikunci.
- Petugas bisa membuka kunci lebih awal dari aplikasi back office.`,
    14: `## Tujuan

Uji regresi penuh portal sebelum rilis 2.1 ke environment Demo.

## Cakupan

- Login, OTP dan reset kata sandi.
- Dashboard, mutasi dan grafik saldo.
- Form klaim dan status klaim.
- Unduh sertifikat.

| Area | Penguji | Target selesai |
| --- | --- | --- |
| Login dan akun | QA 1 | hari ke-1 |
| Dashboard dan mutasi | QA 2 | hari ke-1 |
| Klaim | QA 1 | hari ke-2 |

## Perintah uji otomatis

${F}sh
bun run test:e2e --project=portal --grep @regresi
${F}

Hasil dicatat di [lembar uji rilis 2.1](https://dokumen.example.invalid/uji/regresi-portal-2.1.xlsx).`,
    15: "Di Safari versi lama, ikon menu hamburger tidak tampil sehingga menu tidak bisa dibuka.",
  },
  BSAC: {
    2: `## Ringkasan

Laporan perubahan aset neto untuk laporan keuangan tahunan dana pensiun.

## Struktur laporan

1. Aset neto awal periode.
2. Penambahan: iuran, hasil investasi, pendapatan lain.
3. Pengurangan: pembayaran manfaat, beban operasional.
4. Aset neto akhir periode.

| Pos | Sumber akun | Tanda |
| --- | --- | --- |
| Iuran normal | 4-1100 | + |
| Hasil investasi | 4-2000 | + |
| Pembayaran manfaat | 5-1000 | − |
| Beban operasional | 5-3000 | − |

## Cek konsistensi

${F}sql
select sum(case when tanda = '+' then nilai else -nilai end) as selisih
from pos_aset_neto
where periode = '2026';
${F}

Format mengikuti [contoh laporan tahunan](https://dokumen.example.invalid/laporan/contoh-aset-neto.pdf).`,
    3: `Neraca perlu kolom pembanding tahun lalu di sebelah kolom tahun berjalan.

**Kriteria penerimaan:**
- Kolom tahun lalu diambil dari saldo tutup buku tahun lalu.
- Selisih ditampilkan dalam rupiah dan persen.
- Ekspor Excel ikut menampilkan kolom pembanding.`,
    4: `Jurnal penyesuaian tidak bisa disimpan bila kolom memo kosong, padahal memo tidak wajib.

**Langkah:**
1. Buat jurnal penyesuaian baru.
2. Isi akun dan nominal, kosongkan memo.
3. Klik Simpan.

**Diharapkan:** jurnal tersimpan.
**Aktual:** muncul pesan "Gagal menyimpan" tanpa keterangan.`,
    5: `## Ringkasan

Tutup buku bulanan hanya bisa dilakukan bila saldo seimbang dan semua jurnal sudah disetujui.

## Validasi sebelum tutup buku

- Total debit sama dengan total kredit.
- Tidak ada jurnal berstatus draf di periode tersebut.
- Rekonsiliasi bank periode tersebut sudah selesai.

| Validasi | Bila gagal |
| --- | --- |
| Saldo seimbang | tutup buku ditolak |
| Jurnal draf | daftar jurnal ditampilkan |
| Rekonsiliasi bank | peringatan, bisa dilanjutkan oleh supervisor |

## Contoh pesan galat

${F}json
{ "kode": "tutup_buku.jurnal_draf", "params": { "jumlah": 3 } }
${F}

Lihat [prosedur tutup buku](https://dokumen.example.invalid/prosedur/tutup-buku-bulanan.pdf).`,
    6: `## Ringkasan

Mutasi bank diimpor dari file CSV supaya tim keuangan tidak mengetik ulang.

## Format file

| Kolom | Contoh | Wajib |
| --- | --- | --- |
| tanggal | 2026-10-31 | ya |
| keterangan | SETORAN IURAN PT CONTOH | ya |
| debit | 0 | ya |
| kredit | 12500000 | ya |
| saldo | 845000000 | tidak |

## Contoh isi file

${F}csv
tanggal,keterangan,debit,kredit,saldo
2026-10-31,SETORAN IURAN PT CONTOH,0,12500000,845000000
2026-10-31,BIAYA ADMIN,15000,0,844985000
${F}

## Catatan

- Baris duplikat (tanggal, keterangan dan nominal sama) dilewati.
- Format bank lain menyusul, lihat [daftar format bank](https://dokumen.example.invalid/keuangan/format-mutasi-bank.pdf).`,
    7: `Transaksi valas dicatat dengan kurs tanggal pembayaran, bukan kurs tanggal transaksi, sehingga muncul selisih kurs yang tidak semestinya.

**Langkah:**
1. Catat transaksi USD tanggal 3 dengan kurs tanggal 3.
2. Bayar tanggal 10.

**Diharapkan:** selisih kurs dicatat sebagai laba/rugi kurs.
**Aktual:** nilai transaksi awal ikut berubah.`,
    8: `Daftar akun (COA) perlu bisa diekspor ke Excel untuk direviu auditor.

**Kriteria penerimaan:**
- Kolom: kode akun, nama akun, tipe, akun induk, status aktif.
- Urut berdasarkan kode akun.
- Akun nonaktif ikut diekspor dengan penanda.`,
    9: `## Ringkasan

Hanya pengguna dengan hak approver yang bisa menyetujui jurnal.

## Aturan

- Pembuat jurnal tidak bisa menyetujui jurnalnya sendiri.
- Approver bisa dibatasi per jenis jurnal.
- Riwayat persetujuan tampil di detail jurnal.

| Jenis jurnal | Approver | Batas nominal |
| --- | --- | --- |
| Jurnal umum | supervisor keuangan | tanpa batas |
| Jurnal penyesuaian | manajer keuangan | tanpa batas |
| Jurnal kas kecil | supervisor keuangan | Rp5.000.000 |

## Contoh pesan galat

${F}json
{ "kode": "jurnal.approver_sendiri", "params": {} }
${F}

Matriks wewenang lengkap ada di [dokumen otorisasi](https://dokumen.example.invalid/keuangan/matriks-otorisasi.pdf).`,
    10: `## Masalah

Buku besar untuk periode Januari–Desember butuh lebih dari 40 detik dan kadang gagal dengan timeout.

## Langkah reproduksi

1. Buka Laporan → Buku Besar.
2. Pilih akun kas, periode satu tahun.
3. Klik Tampilkan.

## Pengukuran

| Periode | Jumlah baris | Waktu |
| --- | --- | --- |
| 1 bulan | 1.200 | 2 detik |
| 6 bulan | 7.400 | 18 detik |
| 12 bulan | 15.100 | 43 detik |

## Rencana query

${F}sql
explain analyze
select * from jurnal_detail
where akun_id = $1 and tanggal between $2 and $3
order by tanggal, id;
${F}

Batas waktu laporan menurut [standar layanan](https://dokumen.example.invalid/kebijakan/standar-layanan-laporan.pdf): 10 detik.`,
    11: "Nomor jurnal dibuat otomatis per bulan dengan format JU/2026/10/0001.",
    12: "Klien menanyakan apakah laporan keuangan yang diunduh perlu tanda tangan digital. Menunggu keputusan tim legal klien.",
    13: `## Ringkasan

Mutasi bank yang sudah diimpor dicocokkan otomatis dengan jurnal kas.

## Aturan pencocokan

1. Nominal sama dan tanggal sama.
2. Nominal sama, tanggal selisih paling banyak 3 hari.
3. Sisanya dicocokkan manual.

| Hasil | Tindakan |
| --- | --- |
| Cocok otomatis | ditandai, bisa dibatalkan |
| Lebih dari satu kandidat | dipilih manual |
| Tidak ada kandidat | dibuatkan jurnal baru |

## Contoh hasil

${F}json
{ "cocok": 184, "kandidatGanda": 6, "tanpaKandidat": 11 }
${F}

Mengikuti [prosedur rekonsiliasi bank](https://dokumen.example.invalid/prosedur/rekonsiliasi-bank.pdf).`,
    14: `Uji tutup buku November di environment QA dengan data salinan Oktober.

**Skenario:**
1. Tutup buku dengan saldo seimbang.
2. Tutup buku dengan satu jurnal draf (harus ditolak).
3. Buka kembali periode oleh supervisor.`,
    15: `Voucher jurnal bisa dicetak ke PDF untuk arsip fisik.

**Kriteria penerimaan:**
- Satu voucher per halaman A4.
- Memuat nomor jurnal, tanggal, akun, nominal dan tanda tangan pembuat serta approver.
- Bisa mencetak banyak voucher sekaligus.`,
  },
};

/** The description an issue should end up with: its fixture's, or ours. */
export function descriptionFor(projectKey: string, issue: DemoIssue): string {
  const set = fixtureSet(projectKey);
  return (
    issue.description ??
    (set ? ISSUE_DESCRIPTIONS[set][issue.number] : undefined) ??
    ""
  );
}

// DEMO and DEMOPORTAL had no milestones; like the client projects, one is
// past (overdue, still open) and one is next.
export const DEMO_MILESTONES: readonly DemoMilestone[] = [
  {
    slot: "past",
    name: "Rilis 0.9 — Uji Coba Peserta",
    description: "Uji coba registrasi dan kartu peserta dengan data fiktif.",
    dueInDays: -5,
  },
  {
    slot: "next",
    name: "Rilis 1.0 — Peluncuran Demo",
    description: "Rekap iuran dan data uji siap untuk demo klien.",
    dueInDays: 14,
  },
];

// Half of the DEMO/DEMOPORTAL issues, by number, planned into a milestone.
export const DEMO_MILESTONE_ISSUES: Record<"past" | "next", readonly number[]> =
  {
    past: [3, 7],
    next: [2, 5],
  };

// DEMO/DEMOPORTAL have no epic: the contribution report story is the parent
// of the two tasks that prepare it. The client projects' epics already have
// their children in the issue fixture.
export const DEMO_PARENT = { parent: 2, children: [6, 8] } as const;

interface People {
  // Writes the code: progress updates and fixes.
  engineers: readonly PersonRef[];
  // Reproduces and verifies.
  qa: readonly PersonRef[];
  // Asks about scope and rollout.
  others: readonly PersonRef[];
}

// Who comments in each fixture set: people who can see its projects.
export const COMMENTERS: Record<FixtureSet, People> = {
  DEMO: {
    engineers: ["demo-engineer"],
    qa: ["demo-qa"],
    others: ["demo-ba", "demo-admin"],
  },
  NPMB: {
    engineers: ["ayu", "bima", "fajar"],
    qa: ["citra", "gita"],
    others: ["fajar", "demo-admin"],
  },
  NPCP: {
    engineers: ["ayu", "dimas", "hadi"],
    qa: ["citra", "gita"],
    others: ["fajar", "demo-admin"],
  },
  BSAC: {
    engineers: ["bima", "hadi"],
    qa: ["eka", "gita"],
    others: ["fajar", "demo-admin"],
  },
};

/** The display name a person is mentioned by (the comment box inserts it). */
export function displayName(ref: PersonRef): string {
  return DEMO_STAFF.find((s) => s.handle === ref)?.name ?? ref;
}

type Template = (v: { env: string; branch: string }) => string;

const TRIAGE_BUG: readonly Template[] = [
  ({ env }) =>
    `Bisa direproduksi di ${env}. Langkahnya sama persis dengan deskripsi, terjadi di Firefox dan Chrome.`,
  () =>
    "Terjadi juga untuk data perusahaan lain, jadi sepertinya bukan masalah data. Prioritas saya naikkan.",
  ({ env }) =>
    `Potongan log dari ${env}:\n\n${F}\nERROR request gagal: status 500 (durasi 1834 ms)\nWARN  percobaan ulang 1/3 dijadwalkan\n${F}`,
  () =>
    "Hanya terjadi untuk peserta yang terdaftar sebelum migrasi data. Peserta baru aman.",
];

const TRIAGE_WORK: readonly Template[] = [
  () =>
    "Kebutuhan sudah dibahas di rapat mingguan. Estimasi awal dua hari kerja termasuk pengujian.",
  () =>
    "Mohon dipastikan kriteria penerimaan di deskripsi sudah final sebelum mulai dikerjakan.",
  () =>
    "Saya pecah jadi dua tahap: backend dulu, lalu tampilan. Tahap kedua menunggu desain final.",
  () =>
    "Dokumen BA terbaru sudah saya cek, tidak ada perubahan untuk bagian ini.",
];

const PROGRESS: readonly Template[] = [
  ({ env, branch }) =>
    `Sedang dikerjakan di branch \`${branch}\`. Target masuk ${env} besok.`,
  ({ env }) =>
    `Perubahan sudah di-merge dan ter-deploy ke ${env}. Silakan dites.`,
  () => "Ada kendala di data lama, butuh satu hari tambahan.",
  () => "Unit test untuk kasus ini sudah ditambahkan supaya tidak terulang.",
  () =>
    `Penyebabnya query tanpa indeks. Sudah ditambahkan:\n\n${F}sql\ncreate index concurrently transaksi_peserta_tanggal_idx\n  on transaksi (peserta_id, tanggal);\n${F}`,
  () =>
    `Contoh respons setelah perbaikan:\n\n${F}json\n{ "status": "ok", "total": 12500000, "jumlahBaris": 128 }\n${F}`,
  () =>
    `Pembulatan sekarang di akhir, bukan per baris:\n\n${F}ts\nconst total = rows.reduce((sum, r) => sum + r.nominal, 0);\nreturn Math.round(total);\n${F}`,
];

const QUESTION: readonly Template[] = [
  () => "Apakah perubahan ini perlu diinformasikan ke klien sebelum rilis?",
  () => "Untuk data historis apakah ikut disesuaikan, atau hanya data baru?",
  () => "Mohon dicatat juga di catatan rilis supaya tim operasional tahu.",
  () =>
    "Apakah ada dampak ke laporan bulanan? Klien biasanya menarik laporan tanggal 5.",
];

const FOLLOW_UP: readonly Template[] = [
  () => "Ada kabar untuk issue ini? Klien menanyakannya di rapat kemarin.",
  () => "Masih menunggu konfirmasi dari tim klien, saya kabari lagi besok.",
];

const VERIFY: readonly Template[] = [
  ({ env }) =>
    `Sudah dites ulang di ${env} dengan data bulan lalu, hasilnya sesuai.`,
  () => "Lulus uji regresi. Issue saya tutup.",
  () => "Dicek di Chrome, Firefox dan Safari, semua aman.",
];

const MENTION_ASKS = [
  "mohon dicek juga.",
  "untuk info.",
  "bisa bantu konfirmasi?",
  "tolong di-review ya.",
];

export interface PlannedComment {
  author: PersonRef;
  body: string;
  // Where in the issue's lifetime it was written, 0 (opened) to 1 (now, or
  // when it was resolved). Increasing along the thread.
  at: number;
  // The person the body @mentions, if any.
  mentions?: PersonRef;
}

const ENV_NAMES = { dev: "Dev", qa: "QA", demo: "Demo" } as const;

function pick<T>(next: () => number, list: readonly T[]): T {
  return list[between(next, 0, list.length - 1)] as T;
}

/** `count` distinct items of `list` (all of it when shorter), in random order. */
function draw<T>(next: () => number, list: readonly T[], count: number): T[] {
  const pool = [...list];
  const out: T[] = [];
  while (out.length < count && pool.length > 0) {
    out.push(pool.splice(between(next, 0, pool.length - 1), 1)[0] as T);
  }
  return out;
}

/**
 * The thread the content step adds to an issue: together with the fixture's
 * own comments 2–6 comments, at least 2 of them generated, opening with a
 * triage note, closing with a verification once the issue is done. About one
 * in four mentions someone. Bodies are distinct within the issue, so
 * (author, body) identifies each.
 */
export function planComments(
  projectKey: string,
  issue: DemoIssue
): PlannedComment[] {
  const set = fixtureSet(projectKey);
  if (!set) return [];
  const people = COMMENTERS[set];
  const next = prng(`content:${projectKey}-${issue.number}:comments`);
  const existing = issue.comments?.length ?? 0;
  const total = Math.max(2, between(next, 2, 6) - existing);
  const done = issue.status === "resolved" || issue.status === "closed";
  const vars = {
    env: ENV_NAMES[issue.environment ?? "qa"],
    branch: `${issue.type === "bug" ? "fix" : "feat"}/${projectKey.toLowerCase()}-${issue.number}`,
  };

  const engineer = () => issue.assignee ?? pick(next, people.engineers);
  const qa = () =>
    issue.createdBy && people.qa.includes(issue.createdBy)
      ? issue.createdBy
      : pick(next, people.qa);
  const triage = issue.type === "bug" ? TRIAGE_BUG : TRIAGE_WORK;

  const steps: { author: PersonRef; template: Template }[] = [
    {
      author: issue.type === "bug" ? qa() : engineer(),
      template: pick(next, triage),
    },
  ];
  const middle = total - 1 - (done ? 1 : 0);
  const choices = [
    ...PROGRESS.map((template) => ({ template, kind: "progress" as const })),
    ...QUESTION.map((template) => ({ template, kind: "question" as const })),
    ...(done
      ? []
      : FOLLOW_UP.map((template) => ({ template, kind: "followUp" as const }))),
  ];
  for (const choice of draw(next, choices, middle)) {
    steps.push({
      author:
        choice.kind === "progress"
          ? engineer()
          : choice.kind === "question"
            ? pick(next, people.others)
            : qa(),
      template: choice.template,
    });
  }
  if (done) steps.push({ author: qa(), template: pick(next, VERIFY) });

  const everyone = [
    ...new Set([...people.engineers, ...people.qa, ...people.others]),
  ];
  // One slot of the issue's life per comment, so a thread spreads out
  // instead of bunching up.
  const times = steps.map((_, i) => (i + 0.1 + next() * 0.8) / steps.length);
  return steps.map((step, i) => {
    let body = step.template(vars);
    let mentions: PersonRef | undefined;
    if (next() < 0.25) {
      const others = everyone.filter((p) => p !== step.author);
      if (others.length > 0) {
        mentions = pick(next, others);
        body = `${body}\n\n@${displayName(mentions)} ${pick(next, MENTION_ASKS)}`;
      }
    }
    return {
      author: step.author,
      body,
      at: times[i] ?? 0.5,
      ...(mentions ? { mentions } : {}),
    };
  });
}

export interface PlannedTestRun {
  tester: PersonRef;
  passed: boolean;
  // The note QA types; the run's description and output (as recorded by
  // server/services/test-runs).
  note: string;
  at: number;
}

const FAIL_NOTES = [
  "Skenario 1–3 lulus, skenario 4 gagal: total di rekap selisih Rp1.",
  "Gagal di Firefox: tombol simpan tidak merespons setelah validasi.",
  "Gagal untuk data peserta lama, peserta baru lulus.",
  "Timeout setelah 30 detik untuk data satu tahun.",
];

const PASS_NOTES = [
  "Semua skenario lulus dengan data uji terbaru.",
  "Lulus di Chrome dan Firefox, data bulan lalu.",
  "Lulus uji regresi, tidak ada temuan baru.",
];

/**
 * QA results for an issue pinned to the QA environment: 1–3 runs, a failure
 * or two before the last one, and the last one passes once the issue is done.
 * Notes are numbered, so each run's note is distinct within its issue.
 */
export function planTestRuns(
  projectKey: string,
  issue: DemoIssue
): PlannedTestRun[] {
  const set = fixtureSet(projectKey);
  if (!set || issue.environment !== "qa") return [];
  const next = prng(`content:${projectKey}-${issue.number}:tests`);
  const done = issue.status === "resolved" || issue.status === "closed";
  const n = between(next, 1, 3);
  const fails = draw(next, FAIL_NOTES, n);
  return Array.from({ length: n }, (_, i) => {
    const last = i === n - 1;
    const passed = last ? done || next() < 0.5 : false;
    const text = passed ? pick(next, PASS_NOTES) : (fails[i] ?? "Gagal.");
    return {
      tester: pick(next, COMMENTERS[set].qa),
      passed,
      note: `Uji ${i + 1}: ${text}`,
      at: (i + 1) / (n + 1),
    };
  });
}

// The two issue views each sign-in account has saved. The step writes them in
// the filter shape the issues page saves (lib/issue-query ISSUE_FILTER_KEYS,
// `label` and `project` holding ids): "myBugs" is mine=1 with the bug label,
// "board" a project's board grouped by assignee.
export const SAVED_VIEWS = [
  { kind: "myBugs", name: "Bug terbuka saya" },
  { kind: "board", name: "Papan proyek" },
] as const;
