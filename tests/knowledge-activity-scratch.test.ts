import { execFileSync, spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";
import type { KnowledgeActor } from "@/server/services/knowledge";

// Activity rows of knowledge changes, written by the real write cores against
// a real Postgres (the local menara-postgres container, a scratch database
// migrated with `menara migrate`, dropped afterwards). A collection that is
// not open to every audit:read role is recorded by id only: no title, slug or
// name of it (or of its documents) may reach the feed.
//
//   KNOWLEDGE_ACTIVITY_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/knowledge-activity-scratch.test.ts
const enabled = process.env.KNOWLEDGE_ACTIVITY_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "knowledge_activity_scratch";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({
    user: { id: "00000000-0000-7000-8000-00000000f001", role: "admin" },
    session: { signInMethod: "passkey" },
  });
  return { requireSession: current, getServerSession: current };
});

function psql(db: string, args: string[]) {
  return execFileSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-d",
      db,
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

function one<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("expected a row");
  return row;
}

const ADMIN = "00000000-0000-7000-8000-00000000f001";
const QA = "00000000-0000-7000-8000-00000000f002";
const admin: KnowledgeActor = { userId: ADMIN, role: "admin" };
const qa: KnowledgeActor = { userId: QA, role: "qa" };

// Names that must never appear in a row about the restricted collection.
const PUBLISHED = "2026-01-01T00:00:00Z";
const HIDDEN = ["Zeta Vault", "Zeta Runbook", "zeta-runbook", "Zeta Renamed"];

describe.skipIf(!enabled)("knowledge activity on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;

  const rows = (action: string) =>
    d
      .select()
      .from(schema.activityLog)
      .where(eq(schema.activityLog.action, action));
  const last = async (action: string) => {
    const found = await rows(action);
    const row = found[found.length - 1];
    if (!row) throw new Error(`no ${action} row`);
    return row;
  };

  beforeAll(async () => {
    const password = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        CONTAINER,
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const url = `postgres://postgres:${password}@127.0.0.1:5432/${DB_NAME}`;
    psql("postgres", [
      "-c",
      `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`,
      "-c",
      `CREATE DATABASE ${DB_NAME}`,
    ]);
    const result = spawnSync("bun", ["scripts/cli.ts", "migrate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: url,
      },
    });
    if (result.status !== 0)
      throw new Error(`migrate failed: ${result.stderr}`);
    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    client = postgres(url, { max: 1, onnotice: () => {} });
    d = drizzle({ client });
    for (const [id, role] of [
      [ADMIN, "admin"],
      [QA, "qa"],
    ] as const) {
      await d.insert(schema.users).values({
        id,
        name: `User ${role}`,
        email: `${role}@example.com`,
        role,
      });
    }
  });

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("records the lifecycle of an open collection with names", async () => {
    const svc = await import("@/server/services/knowledge");
    const created = await svc.createCollectionFor(admin, {
      name: "Guides",
      visibleToRoles: [],
    });
    if (!created.success) throw new Error("create failed");
    const id = created.data.id;
    const createdRow = await last("knowledge.collectionCreated");
    expect(createdRow).toMatchObject({
      actorId: ADMIN,
      entityType: "knowledgeCollection",
      entityId: id,
    });
    expect(createdRow.data).toMatchObject({ collection: "Guides" });
    expect(createdRow.data).not.toHaveProperty("restricted");

    const renamed = await svc.updateCollectionFor(admin, id, {
      name: "Handbooks",
      visibleToRoles: ["infra"],
    });
    expect(renamed.success).toBe(true);
    // Open before, restricted after: the stricter side wins, so no names.
    const updated = await last("knowledge.collectionUpdated");
    expect(updated.data).toEqual({
      restricted: "true",
      visibilityChanged: "true",
    });

    const open = await svc.createCollectionFor(admin, { name: "Notes" });
    if (!open.success) throw new Error("create failed");
    await svc.updateCollectionFor(admin, open.data.id, {
      name: "Field Notes",
    });
    const renamedRow = await last("knowledge.collectionUpdated");
    expect(renamedRow.data).toMatchObject({
      collection: "Field Notes",
      changed: "name",
      nameFrom: "Notes",
      nameTo: "Field Notes",
    });
    // A no-op update leaves no row.
    const before = (await rows("knowledge.collectionUpdated")).length;
    await svc.updateCollectionFor(admin, open.data.id, {
      name: "Field Notes",
    });
    expect((await rows("knowledge.collectionUpdated")).length).toBe(before);

    await svc.moveCollection({ collectionId: open.data.id, rank: "a5" });
    const moved = await last("knowledge.collectionMoved");
    expect(moved.entityId).toBe(open.data.id);
    expect(moved.data).toMatchObject({ collection: "Field Notes" });
  });

  it("records a visibility change of an open collection as role lists", async () => {
    const svc = await import("@/server/services/knowledge");
    const made = await svc.createCollectionFor(admin, {
      name: "Shared",
      visibleToRoles: ["infra", "observer", "qa"],
    });
    if (!made.success) throw new Error("create failed");
    await svc.updateCollectionFor(admin, made.data.id, {
      visibleToRoles: ["infra", "observer", "qa", "pm"],
    });
    const row = await last("knowledge.collectionUpdated");
    expect(row.data).toMatchObject({
      collection: "Shared",
      changed: "visibleToRoles",
      visibleToRolesFrom: "infra, observer, qa",
      visibleToRolesTo: "infra, observer, pm, qa",
    });
  });

  it("records document create, edit, move, restore and delete with names", async () => {
    const svc = await import("@/server/services/knowledge");
    const guides = one(
      await d
        .select()
        .from(schema.knowledgeCollections)
        .where(eq(schema.knowledgeCollections.name, "Field Notes"))
    );
    const other = await svc.createCollectionFor(admin, { name: "Archive" });
    if (!other.success) throw new Error("create failed");

    const parent = await svc.createDocumentFor(qa, {
      collectionId: guides.id,
      publishedAt: PUBLISHED,
      title: "Index",
      content: "root",
    });
    if (!parent.success) throw new Error("create failed");
    const created = await svc.createDocumentFor(qa, {
      collectionId: guides.id,
      publishedAt: PUBLISHED,
      parentId: parent.data.id,
      title: "Deploy Guide",
      content: "body one",
    });
    if (!created.success) throw new Error("create failed");
    const docId = created.data.id;
    const createdRow = await last("knowledge.documentCreated");
    expect(createdRow).toMatchObject({
      actorId: QA,
      entityType: "knowledgeDocument",
      entityId: docId,
    });
    expect(createdRow.data).toMatchObject({
      title: "Deploy Guide",
      slug: "deploy-guide",
      collection: "Field Notes",
      parent: "Index",
    });

    await svc.updateDocumentFor(qa, docId, {
      title: "Deploy Handbook",
      content: "SECRET BODY TWO",
    });
    const edited = await last("knowledge.documentUpdated");
    expect(edited.entityId).toBe(docId);
    expect(edited.data).toMatchObject({
      title: "Deploy Handbook",
      collection: "Field Notes",
      version: 1,
      slugFrom: "deploy-guide",
      slugTo: "deploy-handbook",
      titleFrom: "Deploy Guide",
      titleTo: "Deploy Handbook",
      contentChanged: "true",
    });
    expect(edited.data.changed).toContain("content");
    expect(JSON.stringify(edited)).not.toContain("SECRET BODY");

    // Saving the same text again changes nothing, so it logs nothing.
    const updatedBefore = (await rows("knowledge.documentUpdated")).length;
    await svc.updateDocumentFor(qa, docId, {
      title: "Deploy Handbook",
      content: "SECRET BODY TWO",
    });
    expect((await rows("knowledge.documentUpdated")).length).toBe(
      updatedBefore
    );

    await svc.moveDocumentFor(qa, {
      documentId: docId,
      collectionId: other.data.id,
      rank: "a6",
    });
    const movedRow = await last("knowledge.documentMoved");
    expect(movedRow.data).toMatchObject({
      title: "Deploy Handbook",
      from: "Field Notes",
      to: "Archive",
      collectionChanged: "true",
    });

    const revision = one(
      await d
        .select()
        .from(schema.knowledgeRevisions)
        .where(eq(schema.knowledgeRevisions.documentId, docId))
    );
    const restored = await svc.restoreRevisionFor(qa, docId, revision.id);
    expect(restored.success).toBe(true);
    const restoredRow = await last("knowledge.revisionRestored");
    expect(restoredRow.data).toMatchObject({
      title: "Deploy Guide",
      revisionId: revision.id,
      collection: "Archive",
    });
    expect(restoredRow.data.version).toBeGreaterThan(1);

    await svc.deleteDocumentFor(admin, docId);
    const deleted = await last("knowledge.documentDeleted");
    expect(deleted).toMatchObject({ entityId: docId });
    expect(deleted.data).toMatchObject({
      title: "Deploy Guide",
      collection: "Archive",
    });
    // Deleting a document that is gone leaves no second row.
    const count = (await rows("knowledge.documentDeleted")).length;
    await svc.deleteDocumentFor(admin, docId);
    expect((await rows("knowledge.documentDeleted")).length).toBe(count);

    // A failed write records nothing.
    const failedBefore = (await rows("knowledge.documentCreated")).length;
    await svc.createDocumentFor(qa, { collectionId: "nope", title: "x" });
    expect((await rows("knowledge.documentCreated")).length).toBe(failedBefore);
  });

  it("records deleting a collection with the document count read first", async () => {
    const svc = await import("@/server/services/knowledge");
    const made = await svc.createCollectionFor(admin, { name: "Scratch" });
    if (!made.success) throw new Error("create failed");
    for (const title of ["One", "Two"]) {
      await svc.createDocumentFor(admin, {
        collectionId: made.data.id,
        title,
        content: "x",
      });
    }
    await svc.deleteCollection(made.data.id);
    const row = await last("knowledge.collectionDeleted");
    expect(row.entityId).toBe(made.data.id);
    expect(row.data).toMatchObject({
      collection: "Scratch",
      documentCount: 2,
    });
  });

  it("never records the names or titles of a restricted collection", async () => {
    const svc = await import("@/server/services/knowledge");
    const before = (await d.select().from(schema.activityLog)).length;

    const vault = await svc.createCollectionFor(admin, {
      name: "Zeta Vault",
      visibleToRoles: ["infra"],
    });
    if (!vault.success) throw new Error("create failed");
    const other = await svc.createCollectionFor(admin, { name: "Zeta Open" });
    if (!other.success) throw new Error("create failed");
    const doc = await svc.createDocumentFor(admin, {
      collectionId: vault.data.id,
      title: "Zeta Runbook",
      content: "zeta body",
    });
    if (!doc.success) throw new Error("create failed");
    await svc.updateDocumentFor(admin, doc.data.id, {
      title: "Zeta Renamed",
      content: "zeta body two",
    });
    // A move out of a restricted collection is restricted too.
    await svc.moveDocumentFor(admin, {
      documentId: doc.data.id,
      collectionId: other.data.id,
      rank: "a7",
    });
    await svc.moveDocumentFor(admin, {
      documentId: doc.data.id,
      collectionId: vault.data.id,
      rank: "a8",
    });
    const revision = one(
      await d
        .select()
        .from(schema.knowledgeRevisions)
        .where(eq(schema.knowledgeRevisions.documentId, doc.data.id))
    );
    await svc.restoreRevisionFor(admin, doc.data.id, revision.id);
    await svc.moveCollection({ collectionId: vault.data.id, rank: "a9" });
    await svc.updateCollectionFor(admin, vault.data.id, {
      name: "Zeta Vault 2",
      visibleToRoles: ["infra", "qa"],
    });
    await svc.deleteDocumentFor(admin, doc.data.id);
    await svc.deleteCollection(vault.data.id);

    const all = (await d.select().from(schema.activityLog)).slice(before);
    const restrictedRows = all.filter(
      (r) =>
        r.entityId === vault.data.id ||
        r.entityId === doc.data.id ||
        (r.data as Record<string, unknown>).restricted === "true"
    );
    // create(c), create(d), update(d), move x2, restore, move(c), update(c),
    // delete(d), delete(c) = 10 rows, all restricted.
    expect(restrictedRows).toHaveLength(10);
    for (const row of restrictedRows) {
      expect((row.data as Record<string, unknown>).restricted).toBe("true");
      const text = JSON.stringify(row);
      for (const hidden of HIDDEN) expect(text).not.toContain(hidden);
      expect(text).not.toContain("Zeta");
      expect(text).not.toContain("zeta");
    }
    expect(JSON.stringify(all)).not.toContain("zeta body");
    const updated = restrictedRows.find(
      (r) => r.action === "knowledge.collectionUpdated"
    );
    expect(updated?.data).toEqual({
      restricted: "true",
      visibilityChanged: "true",
    });
    const deletedCollection = restrictedRows.find(
      (r) => r.action === "knowledge.collectionDeleted"
    );
    expect(deletedCollection?.data).toMatchObject({ documentCount: 0 });
  });

  it("keeps the titles of draft documents out of the feed, even in an open collection", async () => {
    const svc = await import("@/server/services/knowledge");
    const before = (await d.select().from(schema.activityLog)).length;
    const open = await svc.createCollectionFor(admin, { name: "Open Drafts" });
    if (!open.success) throw new Error("create failed");
    const other = await svc.createCollectionFor(admin, { name: "Open Other" });
    if (!other.success) throw new Error("create failed");
    const make = async (
      title: string,
      publishedAt?: string,
      parentId?: string
    ) => {
      const made = await svc.createDocumentFor(admin, {
        collectionId: open.data.id,
        title,
        content: "quiet body",
        ...(publishedAt && { publishedAt }),
        ...(parentId && { parentId }),
      });
      if (!made.success) throw new Error("create failed");
      return made.data;
    };
    const draft = await make("Quiet Draft");
    // A published document under a draft parent names the parent: restricted.
    const child = await make("Quiet Child", PUBLISHED, draft.id);
    const draftChild = await make("Quiet Sub Draft", undefined, undefined);
    await svc.updateDocumentFor(admin, draft.id, { title: "Quiet Renamed" });
    // Publishing a draft: the draft side is still hidden from auditors.
    await svc.updateDocumentFor(admin, draftChild.id, {
      publishedAt: PUBLISHED,
    });
    await svc.moveDocumentFor(admin, {
      documentId: draft.id,
      collectionId: other.data.id,
      rank: "a2",
    });
    const revision = one(
      await d
        .select()
        .from(schema.knowledgeRevisions)
        .where(eq(schema.knowledgeRevisions.documentId, draft.id))
    );
    await svc.restoreRevisionFor(admin, draft.id, revision.id);
    await svc.deleteDocumentFor(admin, draft.id);

    const rowsAfter = (await d.select().from(schema.activityLog)).slice(before);
    const documentRows = rowsAfter.filter(
      (r) =>
        r.action.startsWith("knowledge.document") ||
        r.action === "knowledge.revisionRestored"
    );
    // create x3, update x2, move, restore, delete = 8, all restricted.
    expect(documentRows).toHaveLength(8);
    for (const row of documentRows) {
      expect((row.data as Record<string, unknown>).restricted).toBe("true");
      const text = JSON.stringify(row);
      expect(text).not.toContain("Quiet");
      expect(text).not.toContain("quiet");
    }
    expect(child.id).toBeTruthy();
  });
});
