// Knowledge documents the content step adds to the demo collections: more
// how-tos and technical notes, one with an embedded diagram and one linking a
// report attached to a demo issue. Indonesian, fictional, in the editor's
// stored format (markdown; an image is `![alt](/api/knowledge/asset/<id>)`,
// as the editor saves an uploaded image).
import type { DemoFileName } from "./files";
import type { DemoDocument } from "./knowledge";

const F = "```";

export interface ContentDocument extends Omit<DemoDocument, "content"> {
  /**
   * A stored file the body points at: an image embedded through the
   * knowledge asset route, or an issue attachment linked for download. The
   * document waits (is not added) until the file is stored.
   */
  file?: { name: DemoFileName; as: "image" | "attachment" };
  /** The body; `url` is the file's link when `file` is set. */
  content: (url: string) => string;
}

/** The markdown the editor stores for an uploaded image. */
export const knowledgeImage = (alt: string, url: string) => `![${alt}](${url})`;

export const knowledgeAssetUrl = (id: string) =>
  `/api/knowledge/asset/${id.toLowerCase()}`;

export const issueAttachmentUrl = (id: string) =>
  `/api/issues/attachments/${id}`;

export const CONTENT_DOCUMENTS: readonly ContentDocument[] = [
  {
    slug: "demo-diagram-alur-rilis",
    collection: "Panduan Operasional",
    title: "Diagram alur rilis Dev, QA dan Demo",
    docType: "doc",
    author: "fajar",
    daysAgo: 22,
    published: true,
    file: { name: "diagram", as: "image" },
    content: (url) => `# Diagram alur rilis Dev, QA dan Demo

Setiap build berjalan dari kiri ke kanan. Sebuah tag hanya naik ke environment berikutnya setelah lolos di environment sebelumnya.

${knowledgeImage("Alur rilis: Dev, lalu QA, lalu Demo", url)}

| Environment | Siapa yang deploy | Kapan |
| --- | --- | --- |
| Dev | Engineer | Setiap merge ke branch utama |
| QA | Engineer, atas permintaan QA | Setelah build hijau |
| Demo | Infra | Setelah QA memberi tanda lulus |

Langkah rinci deploy ke QA ada di [Alur rilis ke environment QA](/knowledge/demo-alur-rilis-ke-qa).`,
  },
  {
    slug: "demo-hasil-uji-regresi-rilis-2-1",
    collection: "Panduan Operasional",
    title: "Hasil uji regresi rilis 2.1",
    docType: "doc",
    author: "gita",
    project: "NPCP",
    daysAgo: 6,
    published: true,
    file: { name: "report", as: "attachment" },
    content: (url) => `# Hasil uji regresi rilis 2.1

Uji regresi kandidat rilis **2.1.0-rc.2** selesai di environment QA.

- 48 skenario dijalankan: 45 lulus, 2 gagal, 1 ditunda.
- Dua skenario yang gagal sudah dibuatkan issue dan ditautkan ke milestone rilis.

Laporan lengkap: [laporan-uji-regresi.pdf](${url})

Checklist yang dipakai ada di [Checklist uji regresi portal peserta](/knowledge/demo-checklist-uji-regresi-portal).`,
  },
  {
    slug: "demo-cara-melaporkan-bug",
    collection: "Panduan Operasional",
    title: "Cara melaporkan bug yang mudah ditindaklanjuti",
    docType: "runbook",
    author: "citra",
    daysAgo: 18,
    published: true,
    content: () => `# Cara melaporkan bug yang mudah ditindaklanjuti

Laporan yang lengkap memotong waktu tanya-jawab di komentar.

## Isi minimal

1. **Judul**: apa yang salah, di halaman mana.
2. **Langkah reproduksi**, bernomor.
3. **Hasil yang diharapkan** dan **hasil yang terjadi**.
4. Environment dan versi build (lihat footer aplikasi).

## Lampiran

- Tangkapan layar untuk masalah tampilan.
- Potongan log untuk error di server; hapus dulu data pribadi peserta.
- Berkas contoh (CSV, Excel) bila masalahnya saat impor.

> Satu issue untuk satu masalah. Bila menemukan dua, buat dua issue dan tautkan.`,
  },
  {
    slug: "demo-jadwal-rilis-mingguan",
    collection: "Panduan Operasional",
    title: "Jadwal rilis mingguan",
    docType: "doc",
    author: "joko",
    daysAgo: 14,
    published: true,
    content: () => `# Jadwal rilis mingguan

| Hari | Kegiatan |
| --- | --- |
| Senin | Perencanaan dan pembagian issue |
| Rabu | Batas merge untuk rilis minggu ini |
| Kamis | Deploy ke QA dan uji regresi |
| Jumat | Deploy ke Demo setelah QA lulus |

Deploy ke Demo tidak dilakukan setelah pukul 16.00 WIB pada hari Jumat.`,
  },
  {
    slug: "demo-konvensi-branch-dan-tag",
    collection: "Catatan Teknis",
    title: "Konvensi penamaan branch dan tag",
    docType: "doc",
    author: "dimas",
    daysAgo: 20,
    published: true,
    content: () => `# Konvensi penamaan branch dan tag

- Branch fitur: \`feat/<nomor-issue>-<ringkas>\`, misalnya \`feat/12-simulasi-manfaat\`.
- Branch perbaikan: \`fix/<nomor-issue>-<ringkas>\`.
- Tag rilis mengikuti semver: \`v2.1.0\`, kandidat \`v2.1.0-rc.1\`.

${F}bash
git switch -c feat/12-simulasi-manfaat
git tag v2.1.0-rc.1
${F}

Build dari tag kandidat boleh naik ke QA; hanya tag tanpa akhiran yang naik ke Demo.`,
  },
  {
    slug: "demo-format-impor-peserta",
    collection: "Catatan Teknis",
    title: "Format berkas impor peserta",
    docType: "spec",
    author: "bima",
    project: "NPMB",
    daysAgo: 16,
    published: true,
    content: () => `# Format berkas impor peserta

Impor menerima CSV (UTF-8, pemisah koma) atau Excel dengan satu sheet bernama \`Peserta\`.

| Kolom | Wajib | Keterangan |
| --- | --- | --- |
| nomor_peserta | ya | Format \`PST-0000\` |
| nama | ya | Nama lengkap |
| tanggal_lahir | ya | \`YYYY-MM-DD\` |
| iuran_pemberi_kerja | tidak | Rupiah, tanpa titik |
| iuran_peserta | tidak | Rupiah, tanpa titik |

${F}csv
nomor_peserta,nama,tanggal_lahir,iuran_pemberi_kerja,iuran_peserta
PST-0001,Peserta Contoh 01,1985-04-12,350000,150000
${F}

Baris dengan kolom wajib kosong ditolak dan dilaporkan; baris lain tetap disimpan.`,
  },
  {
    slug: "demo-keputusan-penyimpanan-lampiran",
    collection: "Catatan Teknis",
    title: "Keputusan: lampiran disimpan di object storage",
    docType: "doc",
    author: "fajar",
    daysAgo: 11,
    published: true,
    content: () => `# Keputusan: lampiran disimpan di object storage

## Konteks

Lampiran issue dan gambar dokumen sempat disimpan di disk server aplikasi, sehingga hilang saat server dipindah.

## Keputusan

Semua lampiran disimpan di bucket object storage (S3-compatible). Aplikasi hanya menyimpan kunci objek dan metadata (nama berkas, tipe, ukuran).

## Konsekuensi

- Backup bucket dijadwalkan terpisah dari backup database.
- Unduhan tetap lewat aplikasi, sehingga hak akses tetap diperiksa.`,
  },
  {
    slug: "demo-glosarium-dana-pensiun",
    collection: "Catatan Teknis",
    title: "Glosarium istilah dana pensiun",
    docType: "doc",
    author: "eka",
    daysAgo: 9,
    published: false,
    content: () => `# Glosarium istilah dana pensiun (draf)

- **Iuran**: setoran rutin pemberi kerja dan/atau peserta.
- **Kepesertaan**: status seseorang sebagai peserta, sejak terdaftar sampai berhenti.
- **Manfaat Pensiun**: pembayaran kepada peserta saat mencapai usia pensiun.
- **Saldo akhir**: akumulasi iuran dan hasil pengembangan pada tanggal tertentu.

Istilah lain menyusul; tambahkan di bawah dengan urutan abjad.`,
  },
];
