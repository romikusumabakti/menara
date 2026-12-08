import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { extractText, getDocumentProxy } from "unpdf";
import { describe, expect, it } from "vitest";
import { sniffImage } from "@/lib/image-sniff";
import {
  fixtureIssues,
  fixtureSet,
} from "@/scripts/cli/seed-data/content-issues";
import {
  CONTENT_DOCUMENTS,
  knowledgeAssetUrl,
} from "@/scripts/cli/seed-data/content-knowledge";
import {
  DEMO_FILES,
  demoObjectKey,
  ISSUE_ATTACHMENTS,
} from "@/scripts/cli/seed-data/files";
import { crc32 } from "@/scripts/cli/seed-data/files/png";
import {
  DEMO_COLLECTIONS,
  DEMO_DOCUMENTS,
} from "@/scripts/cli/seed-data/knowledge";
import {
  attachmentSlot,
  imageSlot,
  plannedUploads,
  type SeedStorage,
  uploadDemoFiles,
} from "@/scripts/cli/seed-steps/content-files";

// The demo files the seed stores, and the upload step with a fake bucket; the
// scratch suite (cli-seed.test.ts) covers the rows written for them.

const fileOf = (name: string) => {
  const file = DEMO_FILES.find((f) => f.name === name);
  if (!file) throw new Error(`no fixture ${name}`);
  return file;
};

/** A PNG's chunks, each CRC checked; throws on a malformed file. */
function readPng(bytes: Uint8Array) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  expect([...bytes.subarray(0, 8)]).toEqual(signature);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: { type: string; data: Uint8Array }[] = [];
  let at = 8;
  while (at < bytes.length) {
    const length = view.getUint32(at);
    const type = new TextDecoder().decode(bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    expect(view.getUint32(at + 8 + length), type).toBe(
      crc32(bytes.subarray(at + 4, at + 8 + length))
    );
    chunks.push({ type, data });
    at += 12 + length;
  }
  return chunks;
}

describe("demo fixture files", () => {
  it("are small, stable, and one of each kind the spec lists", () => {
    const total = DEMO_FILES.reduce((n, f) => n + f.bytes().length, 0);
    expect(total).toBeLessThan(200 * 1024);
    for (const file of DEMO_FILES) {
      expect(file.bytes(), file.name).toEqual(file.bytes());
    }
    const issueMimes = DEMO_FILES.filter((f) => f.use === "issue").map(
      (f) => f.mime
    );
    expect(issueMimes.sort()).toEqual([
      "application/pdf",
      "image/png",
      "image/png",
      "text/csv",
      "text/plain",
    ]);
    expect(
      DEMO_FILES.filter((f) => f.use === "knowledge").map((f) => f.mime)
    ).toEqual(["image/png"]);
  });

  it("are valid PNG images the knowledge upload would accept", () => {
    for (const file of DEMO_FILES.filter((f) => f.mime === "image/png")) {
      const bytes = file.bytes();
      expect(sniffImage(Buffer.from(bytes))?.mime, file.name).toBe("image/png");
      const chunks = readPng(bytes);
      expect(chunks.map((c) => c.type)).toEqual(["IHDR", "IDAT", "IEND"]);
      const header = chunks[0]?.data ?? new Uint8Array();
      const view = new DataView(header.buffer, header.byteOffset);
      const [width, height] = [view.getUint32(0), view.getUint32(4)];
      expect([...header.subarray(8)]).toEqual([8, 2, 0, 0, 0]);
      const raw = inflateSync(chunks[1]?.data ?? new Uint8Array());
      expect(raw.length).toBe(height * (1 + width * 3));
    }
  });

  it("include a PDF a reader opens, and well-formed CSV and log text", async () => {
    const pdf = await getDocumentProxy(fileOf("report").bytes());
    const { totalPages, text } = await extractText(pdf, { mergePages: true });
    expect(totalPages).toBe(1);
    expect(text).toContain("Laporan Uji Regresi Portal Peserta");

    const csv = new TextDecoder().decode(fileOf("csv").bytes());
    const rows = csv.trim().split("\n");
    expect(rows.length).toBeGreaterThan(2);
    expect(new Set(rows.map((r) => r.split(",").length)).size).toBe(1);

    const log = new TextDecoder().decode(fileOf("log").bytes());
    expect(log).toMatch(/ERROR/);
    expect(log).not.toMatch(/password|secret|token/i);
  });

  it("go to fixed keys, one object per attachment and per embedded image", () => {
    for (const file of DEMO_FILES) {
      const hash = createHash("sha256")
        .update(`DEMO/2/${file.path}`)
        .digest("hex");
      const prefix = file.use === "issue" ? "issues" : "knowledge";
      expect(demoObjectKey(file, "DEMO/2")).toBe(
        `${prefix}/demo-${hash.slice(0, 16)}`
      );
    }
    const uploads = plannedUploads();
    // DEMO 6, DEMOPORTAL 6, NPMB 6, NPCP 5, BSAC 4, and the diagram.
    expect(uploads).toHaveLength(28);
    const keys = uploads.map((u) => u.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(plannedUploads()).toEqual(uploads);
    expect(uploads.filter((u) => u.use === "knowledge")).toEqual([
      {
        use: "knowledge",
        slot: imageSlot("demo-diagram-alur-rilis", "diagram"),
        file: fileOf("diagram"),
        key: demoObjectKey(fileOf("diagram"), "demo-diagram-alur-rilis"),
      },
    ]);
    expect(uploads[0]?.slot).toBe(attachmentSlot("DEMO", 1, "csv"));
    expect(uploads[0]?.key).toBe(demoObjectKey(fileOf("csv"), "DEMO/1"));
  });
});

describe("demo attachment plan", () => {
  const sets = ["DEMO", "NPMB", "NPCP", "BSAC"] as const;

  it("attaches files to about a third of the demo issues", () => {
    const all = sets.flatMap((key) => fixtureIssues(key));
    const attached = sets.flatMap((key) => Object.keys(ISSUE_ATTACHMENTS[key]));
    const share = attached.length / all.length;
    expect(share).toBeGreaterThan(0.28);
    expect(share).toBeLessThan(0.4);
  });

  it("names only fixture issues and issue files, every file at least once", () => {
    const used = new Set<string>();
    for (const key of sets) {
      expect(fixtureSet(key)).toBe(key);
      const numbers = new Set(fixtureIssues(key).map((i) => i.number));
      for (const [n, names] of Object.entries(ISSUE_ATTACHMENTS[key])) {
        expect(numbers.has(Number(n)), `${key}-${n}`).toBe(true);
        expect(new Set(names).size).toBe(names.length);
        for (const name of names) {
          expect(fileOf(name).use).toBe("issue");
          used.add(name);
        }
      }
    }
    expect([...used].sort()).toEqual(
      DEMO_FILES.filter((f) => f.use === "issue")
        .map((f) => f.name)
        .sort()
    );
  });
});

describe("demo knowledge documents with files", () => {
  it("adds about eight documents to the demo collections, new slugs only", () => {
    expect(CONTENT_DOCUMENTS.length).toBe(8);
    const names = new Set(DEMO_COLLECTIONS.map((c) => c.name));
    const taken = new Set(DEMO_DOCUMENTS.map((d) => d.slug));
    for (const doc of CONTENT_DOCUMENTS) {
      expect(names.has(doc.collection), doc.slug).toBe(true);
      expect(taken.has(doc.slug), doc.slug).toBe(false);
      taken.add(doc.slug);
    }
  });

  it("embeds the diagram the way the editor stores an uploaded image", () => {
    const withImage = CONTENT_DOCUMENTS.filter((d) => d.image);
    expect(withImage).toHaveLength(1);
    const [doc] = withImage;
    expect(doc?.image).toBe("diagram");
    const id = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    const body = doc?.content(knowledgeAssetUrl(id)) ?? "";
    // `![alt](/api/knowledge/asset/<id>)`; lib/knowledge loadVisibleAttachment
    // finds the asset by that lowercase path in a visible body.
    expect(body).toMatch(
      new RegExp(`!\\[[^\\]]+\\]\\(/api/knowledge/asset/${id}\\)`)
    );
  });

  it("links no document to a non-image file (knowledge has image assets only)", () => {
    for (const doc of CONTENT_DOCUMENTS) {
      const body = doc.content("/api/knowledge/asset/x");
      expect(body, doc.slug).not.toContain("/api/issues/attachments/");
    }
  });
});

describe("uploadDemoFiles", () => {
  const fake = (failAt?: number) => {
    const puts: { key: string; size: number; mime: string }[] = [];
    let calls = 0;
    const storage: SeedStorage = {
      async put(key, body, mime) {
        calls += 1;
        if (calls === failAt) throw new Error("connect ECONNREFUSED");
        puts.push({ key, size: body.byteLength, mime });
      },
    };
    return { storage, puts };
  };

  it("stores every planned object and returns where each went", async () => {
    const { storage, puts } = fake();
    const lines: string[] = [];
    const files = await uploadDemoFiles(storage, (l) => lines.push(l));
    expect(lines).toEqual([]);
    const uploads = plannedUploads();
    expect(puts.map((p) => p.key)).toEqual(uploads.map((u) => u.key));
    expect(files.attachments.size).toBe(27);
    expect([...files.knowledge.keys()]).toEqual([
      imageSlot("demo-diagram-alur-rilis", "diagram"),
    ]);
    for (const upload of uploads) {
      const stored = (
        upload.use === "issue" ? files.attachments : files.knowledge
      ).get(upload.slot);
      expect(stored).toEqual({
        key: upload.key,
        filename: upload.file.filename,
        mime: upload.file.mime,
        sizeBytes: upload.file.bytes().byteLength,
      });
    }
  });

  it("returns only what was stored before a failure, with one line", async () => {
    const { storage, puts } = fake(3);
    const lines: string[] = [];
    const files = await uploadDemoFiles(storage, (l) => lines.push(l));
    expect(puts).toHaveLength(2);
    expect([...files.attachments.keys()]).toEqual(
      plannedUploads()
        .slice(0, 2)
        .map((u) => u.slot)
    );
    expect(files.knowledge.size).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^demo files skipped: 26 of 28 not stored \(Error: connect ECONNREFUSED\)$/
    );
  });

  it("skips everything without storage, with one line, never throwing", async () => {
    const lines: string[] = [];
    const files = await uploadDemoFiles(null, (l) => lines.push(l));
    expect(files.attachments.size + files.knowledge.size).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^demo files skipped: /);

    const throwing: SeedStorage = {
      put: () => {
        throw new TypeError("not a promise");
      },
    };
    const none = await uploadDemoFiles(throwing, (l) => lines.push(l));
    expect(none.attachments.size).toBe(0);
    expect(lines).toHaveLength(2);
  });
});
