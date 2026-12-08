// The files the demo seed stores in the instance's bucket: two screenshots, a
// report PDF, a CSV and a log for issue attachments, and a diagram for the
// knowledge base. Each is generated here, byte for byte the same on every
// run, so the CLI bundle (dist/cli.js) carries them with no asset files to
// ship. All content is fictional.
import { createHash } from "node:crypto";
import type { PersonRef } from "../issues";
import { textPdf } from "./pdf";
import { Canvas, encodePng, hex } from "./png";

export type DemoFileName =
  | "screenshot-error"
  | "screenshot-dashboard"
  | "report"
  | "csv"
  | "log"
  | "diagram";

export interface DemoFile {
  /** Fixture name: what SeededFiles is keyed by. */
  name: DemoFileName;
  /** Stable identity; object keys are derived from it (demoObjectKey). */
  path: string;
  /** The name shown in the app (sanitized as an upload would be). */
  filename: string;
  mime: string;
  use: "issue" | "knowledge";
  bytes: () => Uint8Array;
}

const shared = {
  white: hex("#ffffff"),
  page: hex("#f4f5f7"),
  bar: hex("#1f3a5f"),
  line: hex("#d0d5dd"),
  field: hex("#eef1f5"),
  blue: hex("#2563eb"),
  muted: hex("#c3cad5"),
};

/** A sign-in form with a red error banner above the fields. */
function errorScreenshot(): Uint8Array {
  const c = new Canvas(800, 480, shared.page);
  c.rect(0, 0, 800, 56, shared.bar).rect(24, 20, 120, 16, shared.muted);
  c.box(220, 96, 360, 320, shared.white, shared.line);
  c.rect(252, 124, 160, 14, shared.muted);
  c.box(252, 156, 296, 44, hex("#fde2e1"), hex("#d93025"), 2);
  c.rect(268, 172, 200, 12, hex("#d93025"));
  for (const y of [222, 286]) {
    c.rect(252, y, 90, 10, shared.muted);
    c.box(252, y + 18, 296, 34, shared.field, shared.line);
  }
  c.rect(252, 362, 296, 36, shared.blue).rect(360, 374, 80, 12, shared.white);
  return encodePng(c);
}

/** A dashboard: side menu, three stat cards and a bar chart, one bar flagged. */
function dashboardScreenshot(): Uint8Array {
  const c = new Canvas(800, 480, shared.page);
  c.rect(0, 0, 800, 56, shared.bar).rect(24, 20, 120, 16, shared.muted);
  c.rect(0, 56, 176, 424, hex("#e8ecf1"));
  for (let i = 0; i < 6; i++) c.rect(20, 84 + i * 36, 120, 12, shared.muted);
  for (let i = 0; i < 3; i++) {
    const x = 200 + i * 196;
    c.box(x, 80, 180, 88, shared.white, shared.line);
    c.rect(x + 16, 100, 80, 10, shared.muted);
    c.rect(x + 16, 124, 120, 24, i === 1 ? hex("#ea580c") : shared.bar);
  }
  c.box(200, 188, 572, 268, shared.white, shared.line);
  const heights = [96, 120, 110, 142, 150, 138, 166, 172, 160, 188, 196, 210];
  heights.forEach((h, i) => {
    const color = i === 9 ? hex("#ea580c") : shared.blue;
    c.rect(228 + i * 44, 432 - h, 28, h, color);
  });
  c.rect(220, 432, 540, 2, shared.line);
  return encodePng(c);
}

/** Dev → QA → Demo, three boxes joined by arrows. */
function releaseDiagram(): Uint8Array {
  const c = new Canvas(720, 240, shared.white);
  const boxes = [hex("#dbeafe"), hex("#fef3c7"), hex("#dcfce7")];
  const borders = [hex("#2563eb"), hex("#d97706"), hex("#16a34a")];
  boxes.forEach((fill, i) => {
    const x = 40 + i * 240;
    c.box(x, 70, 160, 100, fill, borders[i] ?? shared.bar, 3);
    c.rect(x + 40, 112, 80, 16, borders[i] ?? shared.bar);
    if (i < 2) {
      c.rect(x + 166, 118, 62, 4, shared.bar);
      c.arrowhead(x + 234, 120, 10, shared.bar);
    }
  });
  return encodePng(c);
}

function regressionReport(): Uint8Array {
  return textPdf("Laporan Uji Regresi Portal Peserta (contoh fiktif)", [
    "Rilis: 2.1.0-rc.2    Environment: QA    Penguji: Tim QA",
    "",
    "Ringkasan",
    "  Skenario dijalankan : 48",
    "  Lulus               : 45",
    "  Gagal               : 2",
    "  Ditunda             : 1",
    "",
    "Skenario gagal",
    "  REG-17  Saldo di dashboard berbeda dengan mutasi bulan berjalan",
    "  REG-31  Tabel mutasi terpotong pada layar 360 px",
    "",
    "Catatan",
    "  Data uji memakai peserta contoh PST-0001 s.d. PST-0050.",
    "  Semua nama, nomor dan nominal di laporan ini fiktif.",
  ]);
}

const CSV = `nomor_peserta,nama,periode,iuran_pemberi_kerja,iuran_peserta,total
PST-0001,Peserta Contoh 01,2026-10,350000,150000,500000
PST-0002,Peserta Contoh 02,2026-10,420000,180000,600000
PST-0003,Peserta Contoh 03,2026-10,,175000,175000
PST-0004,Peserta Contoh 04,2026-10,280000,120000,400000
PST-0005,Peserta Contoh 05,2026-10,315000,135000,450001
`;

const LOG = `2026-11-03T02:14:07.112Z INFO  import-worker started job=imp-20261103-01 file=peserta-november.xlsx rows=250
2026-11-03T02:14:07.538Z INFO  import-worker parsed sheet=Peserta rows=250
2026-11-03T02:14:08.004Z WARN  import-worker row=118 tanggal_lahir kosong, baris dilewati
2026-11-03T02:14:08.019Z ERROR import-worker row=119 gagal diproses
java.lang.NullPointerException: tanggalLahir is null
    at demo.membership.importer.RowMapper.toPeserta(RowMapper.java:88)
    at demo.membership.importer.ImportJob.process(ImportJob.java:142)
    at demo.membership.importer.ImportJob.run(ImportJob.java:61)
2026-11-03T02:14:08.020Z ERROR import-worker job=imp-20261103-01 dihentikan: 118 baris tersimpan, 132 belum diproses
2026-11-03T02:14:08.021Z INFO  import-worker job=imp-20261103-01 status=FAILED durasi=0.9s host=sandbox-1.invalid
`;

const text = (value: string) => () => new TextEncoder().encode(value);

export const DEMO_FILES: readonly DemoFile[] = [
  {
    name: "screenshot-error",
    path: "seed-data/files/tangkapan-layar-error.png",
    filename: "tangkapan-layar-error.png",
    mime: "image/png",
    use: "issue",
    bytes: errorScreenshot,
  },
  {
    name: "screenshot-dashboard",
    path: "seed-data/files/tangkapan-layar-dashboard.png",
    filename: "tangkapan-layar-dashboard.png",
    mime: "image/png",
    use: "issue",
    bytes: dashboardScreenshot,
  },
  {
    name: "report",
    path: "seed-data/files/laporan-uji-regresi.pdf",
    filename: "laporan-uji-regresi.pdf",
    mime: "application/pdf",
    use: "issue",
    bytes: regressionReport,
  },
  {
    name: "csv",
    path: "seed-data/files/data-iuran-contoh.csv",
    filename: "data-iuran-contoh.csv",
    mime: "text/csv",
    use: "issue",
    bytes: text(CSV),
  },
  {
    name: "log",
    path: "seed-data/files/import-peserta.log",
    filename: "import-peserta.log",
    mime: "text/plain",
    use: "issue",
    bytes: text(LOG),
  },
  {
    name: "diagram",
    path: "seed-data/files/diagram-alur-rilis.png",
    filename: "diagram-alur-rilis.png",
    mime: "image/png",
    use: "knowledge",
    bytes: releaseDiagram,
  },
];

/**
 * The bucket key of one use of a fixture: `owner` is where it is used (the
 * issue, `<projectKey>/<number>`, or the knowledge document's slug). One
 * object per attachment or embedded image, so deleting one in the app never
 * breaks another; fixed, so a re-run overwrites the same object.
 */
export function demoObjectKey(
  file: Pick<DemoFile, "path" | "use">,
  owner: string
): string {
  const hash = createHash("sha256")
    .update(`${owner}/${file.path}`)
    .digest("hex");
  return `${file.use === "issue" ? "issues" : "knowledge"}/demo-${hash.slice(0, 16)}`;
}

// Who attaches each kind of file, in order of preference: the first one who
// can see the project. QA attaches screenshots and logs, the analyst reports
// and data; the org-wide accounts stand in on projects with no members.
export const UPLOADERS: Record<
  Exclude<DemoFileName, "diagram">,
  readonly PersonRef[]
> = {
  "screenshot-error": ["demo-qa", "demo-engineer", "demo-admin", "demo-infra"],
  "screenshot-dashboard": [
    "demo-qa",
    "demo-engineer",
    "demo-admin",
    "demo-infra",
  ],
  log: ["demo-engineer", "demo-qa", "demo-infra", "demo-admin"],
  report: ["demo-ba", "demo-qa", "demo-admin", "demo-infra"],
  csv: ["demo-ba", "demo-qa", "demo-admin", "demo-infra"],
};

/**
 * The files attached to demo issues, by fixture set and issue number: about a
 * third of the issues, a file that fits each (a screenshot on a UI bug, the
 * import log on an import bug, a report on a reporting story).
 */
export const ISSUE_ATTACHMENTS: Record<
  "DEMO" | "NPMB" | "NPCP" | "BSAC",
  Record<number, readonly Exclude<DemoFileName, "diagram">[]>
> = {
  DEMO: {
    1: ["csv", "log"],
    2: ["report"],
    5: ["screenshot-error"],
    7: ["screenshot-error", "log"],
  },
  NPMB: {
    4: ["csv"],
    5: ["log"],
    6: ["report"],
    8: ["screenshot-dashboard", "log"],
    14: ["csv"],
  },
  NPCP: {
    4: ["log"],
    6: ["screenshot-dashboard"],
    7: ["screenshot-error"],
    10: ["log"],
    14: ["report"],
  },
  BSAC: {
    4: ["screenshot-error"],
    6: ["csv"],
    10: ["log"],
    15: ["report"],
  },
};
