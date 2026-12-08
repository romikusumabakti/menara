// The demo files in the instance's bucket: uploaded before the seed's
// transaction (seed.ts), then written as rows inside it: attachments on demo
// issues with the activity an upload leaves, the knowledge diagram as an
// asset, and the documents that embed or link a file.
//
// Object keys are fixed (seed-data/files demoFileKey), so a re-run overwrites
// the same objects, and an object a failed run left without a row is reused.
// A file that was not stored gets no row, and a document that points at it
// waits for a run that stores it.
import { eq, inArray } from "drizzle-orm";
import {
  activityLog,
  issueAttachments,
  knowledgeAttachments,
  knowledgeDocuments,
} from "@/lib/db/schema";
import type { FixtureSet } from "../seed-data/content-issues";
import {
  CONTENT_DOCUMENTS,
  issueAttachmentUrl,
  knowledgeAssetUrl,
} from "../seed-data/content-knowledge";
import {
  DEMO_FILES,
  type DemoFileName,
  demoFileKey,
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

/**
 * Stores every fixture file, in order, and returns the ones stored. Without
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
  for (const file of DEMO_FILES) {
    const body = file.bytes();
    const stored: StoredFile = {
      key: demoFileKey(file),
      filename: file.filename,
      mime: file.mime,
      sizeBytes: body.byteLength,
    };
    try {
      await storage.put(stored.key, body, stored.mime);
    } catch (error) {
      const left =
        DEMO_FILES.length - files.attachments.size - files.knowledge.size;
      out(
        `demo files skipped: ${left} of ${DEMO_FILES.length} not stored (${reason(error)})`
      );
      return files;
    }
    (file.use === "issue" ? files.attachments : files.knowledge).set(
      file.name,
      stored
    );
  }
  return files;
}

/** A demo issue the content step proved, as the attachments need it. */
export interface AttachmentIssue {
  id: string;
  number: number;
  /** The issue key the activity row shows. */
  key: string;
  set: FixtureSet;
  /** When something `at` (0–1) through the issue's life happened. */
  when: (at: number) => Date;
}

/**
 * The planned files on one demo issue: each stored file that is not attached
 * there yet (by file name), from the first demo account that can see the
 * project, with the activity row recordIssueAttachmentUploaded writes.
 * Returns the attachment id of every planned file on the issue, new or not.
 */
export async function seedIssueAttachments(
  ctx: SeedContext,
  issue: AttachmentIssue,
  files: SeededFiles["attachments"],
  canSee: (userId: string) => boolean
): Promise<Map<DemoFileName, string>> {
  const ids = new Map<DemoFileName, string>();
  const planned = ISSUE_ATTACHMENTS[issue.set][issue.number] ?? [];
  if (planned.length === 0) return ids;
  const { tx } = ctx;
  const existing = await tx
    .select({ id: issueAttachments.id, filename: issueAttachments.filename })
    .from(issueAttachments)
    .where(eq(issueAttachments.issueId, issue.id));
  const have = new Map(existing.map((a) => [a.filename, a.id]));
  for (const [i, name] of planned.entries()) {
    const stored = files.get(name);
    if (!stored) continue;
    const present = have.get(stored.filename);
    if (present) {
      ids.set(name, present);
      continue;
    }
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
    have.set(stored.filename, row.id);
    ids.set(name, row.id);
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
  return ids;
}

/**
 * The content step's knowledge documents, in the demo collections only and
 * only where the slug is free. One embeds the stored diagram (a knowledge
 * asset row, reused by its key); one links `attachments`' report, an
 * attachment on a demo issue. Either waits while its file is missing.
 */
export async function seedKnowledgeContent(
  ctx: SeedContext,
  files: SeededFiles["knowledge"],
  attachments: Map<DemoFileName, string>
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
    if (doc.file?.as === "image") {
      const stored = files.get(doc.file.name);
      if (!stored) continue;
      url = knowledgeAssetUrl(
        await knowledgeAsset(ctx, stored, personId(ctx, doc.author), doc)
      );
    } else if (doc.file?.as === "attachment") {
      const id = attachments.get(doc.file.name);
      if (!id) continue;
      url = issueAttachmentUrl(id);
    }
    const { file: _file, content, ...rest } = doc;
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
