// The demo files in the instance's bucket: uploaded before the seed's
// transaction (seed.ts), then written as rows inside it: attachments on demo
// issues with the activity an upload leaves, and the knowledge diagram as an
// asset embedded in its document.
//
// Every attachment and every embedded image has an object of its own, at a
// key fixed by where it is used (seed-data/files demoObjectKey): deleting one
// in the app never breaks another, a re-run overwrites the same objects, and
// an object a failed run left without a row is reused. A file that was not
// stored gets no row, and a document that embeds it waits for a run that
// stores it.
import { eq, inArray } from "drizzle-orm";
import {
  activityLog,
  issueAttachments,
  knowledgeAttachments,
  knowledgeDocuments,
} from "@/lib/db/schema";
import {
  DEMO_PROJECT_KEYS,
  type FixtureSet,
  fixtureSet,
} from "../seed-data/content-issues";
import {
  CONTENT_DOCUMENTS,
  knowledgeAssetUrl,
} from "../seed-data/content-knowledge";
import {
  DEMO_FILES,
  type DemoFile,
  type DemoFileName,
  demoObjectKey,
  ISSUE_ATTACHMENTS,
  UPLOADERS,
} from "../seed-data/files";
import type { DemoDocument } from "../seed-data/knowledge";
import { workTime } from "../seed-data/random";
import type { SeededFiles, StoredFile } from "./content";
import { count, personId, type SeedContext } from "./context";
import { demoCollectionIds, insertDemoDocuments } from "./knowledge";

/** Where the seed puts the files: the instance's bucket, or a test's fake. */
export type SeedStorage = {
  put(key: string, body: Uint8Array, mime: string): Promise<void>;
};

const reason = (error: unknown) =>
  (error instanceof Error ? `${error.name}: ${error.message}` : String(error))
    .split("\n")[0]
    ?.slice(0, 200);

/** Where a planned attachment is in SeededFiles.attachments. */
export const attachmentSlot = (
  projectKey: string,
  number: number,
  name: DemoFileName
) => `${projectKey}/${number}/${name}`;

/** Where a document's image is in SeededFiles.knowledge. */
export const imageSlot = (slug: string, name: DemoFileName) =>
  `${slug}/${name}`;

const fileNamed = (name: DemoFileName): DemoFile => {
  const file = DEMO_FILES.find((f) => f.name === name);
  if (!file) throw new Error(`no demo file ${name}`);
  return file;
};

/**
 * Every object the seed stores, in upload order: each planned attachment of
 * each demo project's fixture issues, then each document's image. Computed
 * from the fixtures alone, before any row is read.
 */
export function plannedUploads(): {
  use: "issue" | "knowledge";
  slot: string;
  file: DemoFile;
  key: string;
}[] {
  const issues = DEMO_PROJECT_KEYS.flatMap((projectKey) => {
    const set = fixtureSet(projectKey);
    if (!set) return [];
    return Object.entries(ISSUE_ATTACHMENTS[set])
      .map(([n, names]) => [Number(n), names] as const)
      .sort(([a], [b]) => a - b)
      .flatMap(([number, names]) =>
        names.map((name) => {
          const file = fileNamed(name);
          return {
            use: "issue" as const,
            slot: attachmentSlot(projectKey, number, name),
            file,
            key: demoObjectKey(file, `${projectKey}/${number}`),
          };
        })
      );
  });
  const images = CONTENT_DOCUMENTS.flatMap((doc) => {
    if (!doc.image) return [];
    const file = fileNamed(doc.image);
    return [
      {
        use: "knowledge" as const,
        slot: imageSlot(doc.slug, doc.image),
        file,
        key: demoObjectKey(file, doc.slug),
      },
    ];
  });
  return [...issues, ...images];
}

/**
 * Stores every planned object, in order, and returns the ones stored. Without
 * storage, or at the first failure (an unreachable bucket would fail every
 * one, slowly), it stops with one line saying why. It never throws.
 */
export async function uploadDemoFiles(
  storage: SeedStorage | null,
  out: (line: string) => void
): Promise<SeededFiles> {
  const files: SeededFiles = { attachments: new Map(), knowledge: new Map() };
  if (!storage) {
    out(
      "demo files skipped: no object storage (S3_ENDPOINT or S3_BUCKET unset)"
    );
    return files;
  }
  const uploads = plannedUploads();
  for (const [i, upload] of uploads.entries()) {
    const body = upload.file.bytes();
    const stored: StoredFile = {
      key: upload.key,
      filename: upload.file.filename,
      mime: upload.file.mime,
      sizeBytes: body.byteLength,
    };
    try {
      await storage.put(stored.key, body, stored.mime);
    } catch (error) {
      out(
        `demo files skipped: ${uploads.length - i} of ${uploads.length} not stored (${reason(error)})`
      );
      return files;
    }
    (upload.use === "issue" ? files.attachments : files.knowledge).set(
      upload.slot,
      stored
    );
  }
  return files;
}

/** A demo issue the content step proved, as the attachments need it. */
export interface AttachmentIssue {
  id: string;
  projectKey: string;
  number: number;
  /** The issue key the activity row shows. */
  key: string;
  set: FixtureSet;
  /** When something `at` (0–1) through the issue's life happened. */
  when: (at: number) => Date;
}

/**
 * The planned files on one demo issue: each one stored for this issue that
 * is not attached there yet (by file name), from the first demo account that
 * can see the project, with the activity row recordIssueAttachmentUploaded
 * writes.
 */
export async function seedIssueAttachments(
  ctx: SeedContext,
  issue: AttachmentIssue,
  files: SeededFiles["attachments"],
  canSee: (userId: string) => boolean
): Promise<void> {
  const planned = ISSUE_ATTACHMENTS[issue.set][issue.number] ?? [];
  if (planned.length === 0) return;
  const { tx } = ctx;
  const existing = await tx
    .select({ id: issueAttachments.id, filename: issueAttachments.filename })
    .from(issueAttachments)
    .where(eq(issueAttachments.issueId, issue.id));
  const have = new Set(existing.map((a) => a.filename));
  for (const [i, name] of planned.entries()) {
    const stored = files.get(
      attachmentSlot(issue.projectKey, issue.number, name)
    );
    if (!stored || have.has(stored.filename)) continue;
    const uploadedById = UPLOADERS[name]
      .map((ref) => personId(ctx, ref))
      .find((id): id is string => id !== null && canSee(id));
    if (!uploadedById) continue;
    // Early in the issue's life: a file comes with the report or soon after.
    const at = issue.when(0.05 + 0.1 * i);
    const [row] = await tx
      .insert(issueAttachments)
      .values({
        issueId: issue.id,
        storageKey: stored.key,
        filename: stored.filename,
        mime: stored.mime,
        sizeBytes: stored.sizeBytes,
        uploadedById,
        createdAt: at,
      })
      .returning({ id: issueAttachments.id });
    if (!row) continue;
    count(ctx, "attachments");
    have.add(stored.filename);
    await tx.insert(activityLog).values({
      actorId: uploadedById,
      action: "issue.attachmentUploaded",
      entityType: "issue",
      entityId: issue.id,
      data: {
        key: issue.key,
        filename: stored.filename,
        mime: stored.mime,
        sizeBytes: stored.sizeBytes,
        attachmentId: row.id,
      },
      createdAt: at,
    });
    count(ctx, "activity");
  }
}

/**
 * The content step's knowledge documents, in the demo collections only and
 * only where the slug is free. The one with an image embeds it the way the
 * editor saves an upload, through a knowledge asset row (reused by its key);
 * it waits while its image is not stored.
 */
export async function seedKnowledgeContent(
  ctx: SeedContext,
  files: SeededFiles["knowledge"]
): Promise<void> {
  const { tx } = ctx;
  const collectionIds = await demoCollectionIds(ctx);
  if (collectionIds.size === 0) return;
  const taken = await tx
    .select({ slug: knowledgeDocuments.slug })
    .from(knowledgeDocuments)
    .where(
      inArray(
        knowledgeDocuments.slug,
        CONTENT_DOCUMENTS.map((d) => d.slug)
      )
    );
  const slugs = new Set(taken.map((d) => d.slug));
  const docs: DemoDocument[] = [];
  for (const doc of CONTENT_DOCUMENTS) {
    if (slugs.has(doc.slug) || !collectionIds.has(doc.collection)) continue;
    let url = "";
    if (doc.image) {
      const stored = files.get(imageSlot(doc.slug, doc.image));
      if (!stored) continue;
      url = knowledgeAssetUrl(
        await knowledgeAsset(ctx, stored, personId(ctx, doc.author), doc)
      );
    }
    const { image: _image, content, ...rest } = doc;
    docs.push({ ...rest, content: content(url) });
  }
  await insertDemoDocuments(ctx, docs, collectionIds);
}

/** The knowledge asset row of a stored file, added when missing. */
async function knowledgeAsset(
  ctx: SeedContext,
  stored: StoredFile,
  uploadedById: string | null,
  doc: { daysAgo: number }
): Promise<string> {
  const [existing] = await ctx.tx
    .select({ id: knowledgeAttachments.id })
    .from(knowledgeAttachments)
    .where(eq(knowledgeAttachments.storageKey, stored.key))
    .limit(1);
  if (existing) return existing.id;
  const [row] = await ctx.tx
    .insert(knowledgeAttachments)
    .values({
      storageKey: stored.key,
      mime: stored.mime,
      sizeBytes: stored.sizeBytes,
      uploadedById,
      // Uploaded while the document was first written.
      createdAt: workTime(ctx.now, doc.daysAgo, 50),
    })
    .returning({ id: knowledgeAttachments.id });
  if (!row) throw new Error("knowledge asset insert returned no row");
  count(ctx, "knowledgeAssets");
  return row.id;
}
