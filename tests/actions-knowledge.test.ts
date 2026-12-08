import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";

// The knowledge base beyond the document tools, for agents (batch 12b Task
// 2): collections, the tree, recent edits, backlinks and revisions (reads)
// and collection create/update/move, revision restore (plain writes) and
// collection and document deletes (irreversible: approval). Each action runs
// the same scope-taking core the knowledge routes call (the `…For(actor, …,
// via?)` cores, which gained `moveCollectionFor` and `deleteCollectionFor`),
// and the reads the same loaders with the viewer the scope builds. The
// database is a scripted queue; the loaders' visibility SQL is covered by
// knowledge-visibility.test.ts.

const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const COLLECTION_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const COLLECTION_2_ID = "0197f3a0-1b2c-7def-8000-0123456789c2";
const DOC_ID = "0197f3a0-1b2c-7def-8000-0123456789d1";
const REVISION_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};

const state = vi.hoisted(() => ({
  queue: [] as unknown[],
  activity: [] as Record<string, unknown>[],
  loaders: {
    collections: [] as Record<string, unknown>[],
    document: null as Record<string, unknown> | null,
  },
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
vi.mock("@/lib/db", () => {
  // Every awaited query takes the next queued result ([] when none); a
  // transaction runs its callback on the same handle.
  const chain: unknown = new Proxy(() => {}, {
    get(_target, prop) {
      if (prop === "then") {
        return (resolve: (value: unknown) => void) =>
          resolve(state.queue.length > 0 ? state.queue.shift() : []);
      }
      if (prop === "transaction") {
        return async (fn: (tx: unknown) => Promise<unknown>) => fn(chain);
      }
      if (prop === "query") {
        return { knowledgeRevisions: { findFirst: () => chain } };
      }
      return () => chain;
    },
    apply: () => chain,
  });
  return { db: chain, pgClient: vi.fn() };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

const loaders = vi.hoisted(() => ({
  loadCollections: vi.fn(),
  loadTreeNodes: vi.fn(),
  listRecentlyEdited: vi.fn(),
  loadBacklinks: vi.fn(),
  loadRevisions: vi.fn(),
  loadDocumentBySlug: vi.fn(),
}));
vi.mock("@/lib/knowledge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/knowledge")>()),
  ...loaders,
  appendCollectionRank: vi.fn(async () => "a5"),
}));

const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => null
  ),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async () => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(
    async (): Promise<{ status: string; id?: string }> => ({ status: "none" })
  ),
  peekApproval: vi.fn(async () => "none"),
}));
vi.mock("@/lib/approvals/store", () => approvals);

const knowledgeService = await import("@/server/services/knowledge");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { offeredTo } = await import("@/lib/actions/offer");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");

function scopeOf(orgRole: AccessScope["orgRole"]): AccessScope {
  return {
    userId: USER_ID,
    orgRole,
    projectRoles: {},
    seesAllProjects: false,
  };
}
const admin = scopeOf("admin");
const qa = scopeOf("qa");
const staff = scopeOf("staff");

const caller = (scope: AccessScope) => ({
  scope,
  via: VIA,
  bindingKey: "client-1",
});

const collection = (extra: Record<string, unknown> = {}) => ({
  id: COLLECTION_ID,
  name: "Runbooks",
  description: "How we operate",
  icon: null,
  rank: "a0",
  restricted: false,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  ...extra,
});

const collectionRow = (extra: Record<string, unknown> = {}) => ({
  ...collection(),
  visibleToRoles: [],
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  createdById: USER_ID,
  ...extra,
});

const docRow = (extra: Record<string, unknown> = {}) => ({
  id: DOC_ID,
  slug: "restore-guide",
  title: "Restore guide",
  version: 3,
  collectionId: COLLECTION_ID,
  content: "",
  publishedAt: new Date("2026-12-02T00:00:00Z"),
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.queue = [];
  state.activity = [];
  consumed.consumedApproval.mockResolvedValue(null);
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  loaders.loadCollections.mockResolvedValue([collection()]);
  loaders.loadDocumentBySlug.mockResolvedValue(docRow());
  loaders.loadTreeNodes.mockResolvedValue([]);
  loaders.listRecentlyEdited.mockResolvedValue([]);
  loaders.loadBacklinks.mockResolvedValue([]);
  loaders.loadRevisions.mockResolvedValue([]);
});

const IDS = [
  "knowledge.listCollections",
  "knowledge.tree",
  "knowledge.recent",
  "knowledge.backlinks",
  "knowledge.revisions",
  "knowledge.createCollection",
  "knowledge.updateCollection",
  "knowledge.moveCollection",
  "knowledge.restoreRevision",
  "knowledge.deleteCollection",
  "knowledge.deleteDocument",
];

describe("the knowledge actions' definitions", () => {
  it.each(IDS)(
    "%s is registered, not strong, with no environment rule",
    (id) => {
      const def = getAction(id);
      expect(def, id).toBeDefined();
      expect(def?.strong).toBe(false);
      expect(def?.environment).toBe("none");
      expect(def?.mcpName).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  );

  it("asks an approval only for the two deletes (irreversible)", () => {
    const needed = IDS.filter((id) => {
      const def = getAction(id);
      if (!def) throw new Error(id);
      return needsApproval(def, {}, null, admin).needed;
    });
    expect(needed).toEqual([
      "knowledge.deleteCollection",
      "knowledge.deleteDocument",
    ]);
    const def = getAction("knowledge.deleteCollection");
    if (!def) throw new Error("missing");
    expect(needsApproval(def, {}, null, admin).reasons).toEqual([
      "irreversible",
    ]);
  });

  it("needs knowledge:write for the writes' scope, read for the reads", () => {
    for (const id of IDS) {
      const def = getAction(id);
      if (!def) throw new Error(id);
      expect(actionScope(def), id).toBe(
        def.risk === "read" ? "read" : "knowledge:write"
      );
    }
  });

  it("offers revisions to a role that writes knowledge, not to staff", () => {
    const revisions = getAction("knowledge.revisions");
    const list = getAction("knowledge.listCollections");
    if (!revisions || !list) throw new Error("missing");
    expect(offeredTo(qa, revisions)).toBe(true);
    expect(offeredTo(staff, revisions)).toBe(false);
    expect(offeredTo(staff, list)).toBe(true);
  });
});

describe("the reads run the loaders as the scope's viewer", () => {
  it("lists collections for a role that cannot manage, without the role list", async () => {
    loaders.loadCollections.mockResolvedValue([
      collection(),
      collection({ id: COLLECTION_2_ID, name: "Vault", restricted: true }),
    ]);
    const result = await runAgentAction(
      caller(qa),
      "knowledge.listCollections",
      {}
    );
    expect(loaders.loadCollections).toHaveBeenCalledWith({
      userId: USER_ID,
      role: "qa",
      canManage: false,
    });
    expect(result).toEqual({
      status: "ok",
      output: {
        collections: [
          {
            id: COLLECTION_ID,
            name: "Runbooks",
            description: "How we operate",
            icon: null,
            restricted: false,
          },
          {
            id: COLLECTION_2_ID,
            name: "Vault",
            description: "How we operate",
            icon: null,
            restricted: true,
          },
        ],
      },
    });
  });

  it("shows an administrator which roles a collection is limited to", async () => {
    loaders.loadCollections.mockResolvedValue([
      collection({ restricted: true, visibleToRoles: ["infra"] }),
    ]);
    const result = await runAgentAction(
      caller(admin),
      "knowledge.listCollections",
      {}
    );
    expect(loaders.loadCollections).toHaveBeenCalledWith(
      expect.objectContaining({ role: "admin", canManage: true })
    );
    expect(result).toMatchObject({
      output: { collections: [{ visibleToRoles: ["infra"] }] },
    });
  });

  it("reads the tree of one collection by name, with the viewer", async () => {
    loaders.loadTreeNodes.mockResolvedValue([
      {
        id: DOC_ID,
        collectionId: COLLECTION_ID,
        parentId: null,
        title: "Restore guide",
        docType: "runbook",
        slug: "restore-guide",
        rank: "a0",
        publishedAt: null,
      },
    ]);
    const result = await runAgentAction(caller(qa), "knowledge.tree", {
      collection: "runbooks",
    });
    expect(loaders.loadTreeNodes).toHaveBeenCalledWith(COLLECTION_ID, {
      userId: USER_ID,
      role: "qa",
      canManage: false,
    });
    expect(result).toEqual({
      status: "ok",
      output: {
        documents: [
          {
            id: DOC_ID,
            slug: "restore-guide",
            title: "Restore guide",
            type: "runbook",
            collectionId: COLLECTION_ID,
            parentId: null,
            published: false,
          },
        ],
        truncated: false,
      },
    });
  });

  it("refuses a collection the viewer cannot see like an unknown one", async () => {
    loaders.loadCollections.mockResolvedValue([]);
    await expect(
      runAgentAction(caller(qa), "knowledge.tree", { collection: "Vault" })
    ).resolves.toMatchObject({ status: "refused", code: "unknownCollection" });
    expect(loaders.loadTreeNodes).not.toHaveBeenCalled();
  });

  it("lists recent edits with the limit", async () => {
    loaders.listRecentlyEdited.mockResolvedValue([
      {
        slug: "restore-guide",
        title: "Restore guide",
        docType: "runbook",
        collection: { id: COLLECTION_ID, name: "Runbooks" },
        editedAt: new Date("2026-12-07T01:02:03Z"),
        editedBy: { id: USER_ID, name: "Ada" },
      },
    ]);
    const result = await runAgentAction(caller(staff), "knowledge.recent", {
      limit: 3,
    });
    expect(loaders.listRecentlyEdited).toHaveBeenCalledWith(
      { userId: USER_ID, role: "staff", canManage: false },
      3
    );
    expect(result).toEqual({
      status: "ok",
      output: {
        documents: [
          {
            slug: "restore-guide",
            title: "Restore guide",
            type: "runbook",
            collection: "Runbooks",
            editedAt: "2026-12-07T01:02:03.000Z",
            editedBy: "Ada",
          },
        ],
      },
    });
  });

  it("lists backlinks of a visible document", async () => {
    loaders.loadBacklinks.mockResolvedValue([
      { id: "x", slug: "overview", title: "Overview" },
    ]);
    const result = await runAgentAction(caller(staff), "knowledge.backlinks", {
      document: "restore-guide",
    });
    expect(loaders.loadDocumentBySlug).toHaveBeenCalledWith(
      "restore-guide",
      expect.objectContaining({ role: "staff", canManage: false })
    );
    expect(loaders.loadBacklinks).toHaveBeenCalledWith(
      DOC_ID,
      expect.objectContaining({ role: "staff" })
    );
    expect(result).toEqual({
      status: "ok",
      output: { backlinks: [{ slug: "overview", title: "Overview" }] },
    });
  });

  it("answers a hidden document like a missing one", async () => {
    loaders.loadDocumentBySlug.mockResolvedValue(null);
    await expect(
      runAgentAction(caller(qa), "knowledge.revisions", {
        document: "secret-draft",
      })
    ).resolves.toMatchObject({ status: "refused", code: "documentNotFound" });
    expect(loaders.loadRevisions).not.toHaveBeenCalled();
  });

  it("lists revisions for a role that writes, and refuses staff", async () => {
    loaders.loadRevisions.mockResolvedValue([
      {
        id: REVISION_ID,
        title: "Restore guide",
        createdAt: new Date("2026-12-03T00:00:00Z"),
        editedBy: { id: USER_ID, name: "Ada", image: null },
      },
    ]);
    await expect(
      runAgentAction(caller(qa), "knowledge.revisions", {
        document: "restore-guide",
      })
    ).resolves.toEqual({
      status: "ok",
      output: {
        revisions: [
          {
            revisionId: REVISION_ID,
            title: "Restore guide",
            editedAt: "2026-12-03T00:00:00.000Z",
            editedBy: "Ada",
          },
        ],
      },
    });
    loaders.loadDocumentBySlug.mockClear();
    await expect(
      runAgentAction(caller(staff), "knowledge.revisions", {
        document: "restore-guide",
      })
    ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
    expect(loaders.loadDocumentBySlug).not.toHaveBeenCalled();
  });
});

describe("the writes run the routes' cores and record the via", () => {
  it("creates a collection for an administrator", async () => {
    state.queue.push([collectionRow({ name: "Guides" })]);
    const result = await runAgentAction(
      caller(admin),
      "knowledge.createCollection",
      { name: "Guides", visibleToRoles: [] }
    );
    expect(result).toEqual({
      status: "ok",
      output: { id: COLLECTION_ID, name: "Guides" },
    });
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action: "knowledge.collectionCreated",
        data: expect.objectContaining({
          collection: "Guides",
          viaChannel: "mcp",
          viaClient: "ACME Agent",
          viaClientId: "client-1",
        }),
      }),
    ]);
  });

  it("refuses a QA creating a collection before the core runs", async () => {
    await expect(
      runAgentAction(caller(qa), "knowledge.createCollection", {
        name: "Guides",
      })
    ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
    expect(state.activity).toEqual([]);
  });

  it("answers an unknown role in visibleToRoles with the core's coded refusal", async () => {
    await expect(
      runAgentAction(caller(admin), "knowledge.createCollection", {
        name: "Guides",
        visibleToRoles: ["wizard"],
      })
    ).resolves.toMatchObject({
      status: "refused",
      code: "knowledgeVisibilityInvalid",
    });
  });

  it("changes a collection found by name", async () => {
    state.queue.push(
      [collectionRow()],
      [collectionRow({ description: "Changed", visibleToRoles: ["infra"] })]
    );
    const result = await runAgentAction(
      caller(admin),
      "knowledge.updateCollection",
      {
        collection: "Runbooks",
        description: "Changed",
        visibleToRoles: ["infra"],
      }
    );
    expect(result).toEqual({
      status: "ok",
      output: { id: COLLECTION_ID, name: "Runbooks" },
    });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "knowledge.collectionUpdated",
        entityId: COLLECTION_ID,
        data: expect.objectContaining({
          viaChannel: "mcp",
          viaClient: "ACME Agent",
        }),
      }),
    ]);
  });

  it("moves a collection to the top, between nothing and the first", async () => {
    loaders.loadCollections.mockResolvedValue([
      collection({ id: COLLECTION_2_ID, name: "Guides", rank: "a1" }),
      collection(),
    ]);
    state.queue.push([collectionRow({ rank: "a0V" })]);
    const result = await runAgentAction(
      caller(admin),
      "knowledge.moveCollection",
      { collection: "Runbooks" }
    );
    expect(result).toEqual({
      status: "ok",
      output: { id: COLLECTION_ID, name: "Runbooks" },
    });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "knowledge.collectionMoved",
        entityId: COLLECTION_ID,
        data: expect.objectContaining({ viaClient: "ACME Agent" }),
      }),
    ]);
  });

  it("refuses to place a collection after itself", async () => {
    await expect(
      runAgentAction(caller(admin), "knowledge.moveCollection", {
        collection: "Runbooks",
        after: "Runbooks",
      })
    ).resolves.toMatchObject({ status: "refused", code: "toolRefused" });
    expect(state.activity).toEqual([]);
  });

  it("restores a revision on the route's core without an approval", async () => {
    state.queue.push(
      [docRow()],
      { id: REVISION_ID, title: "Old", content: "" },
      [],
      [docRow({ title: "Old", version: 4 })],
      [{ name: "Runbooks", visibleToRoles: [] }]
    );
    const result = await runAgentAction(
      caller(qa),
      "knowledge.restoreRevision",
      { document: "restore-guide", revisionId: REVISION_ID }
    );
    expect(result).toEqual({
      status: "ok",
      output: { slug: "restore-guide", version: 4 },
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "knowledge.revisionRestored",
        data: expect.objectContaining({
          revisionId: REVISION_ID,
          viaClient: "ACME Agent",
        }),
      }),
    ]);
  });
});

describe("the deletes wait for approval and run once", () => {
  it("asks an approval to delete a collection, then deletes it and records it", async () => {
    await expect(
      runAgentAction(caller(admin), "knowledge.deleteCollection", {
        collection: "Runbooks",
      })
    ).resolves.toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["irreversible"], strong: false })
    );
    expect(state.activity).toEqual([]);

    state.queue.push(
      [{ name: "Runbooks", visibleToRoles: [] }],
      [{ count: 2 }],
      [{ id: COLLECTION_ID }]
    );
    approvals.consumeApproval.mockResolvedValueOnce({
      status: "consumed",
      id: "approval-7",
    });
    await expect(
      runAgentAction(caller(admin), "knowledge.deleteCollection", {
        collection: "Runbooks",
      })
    ).resolves.toEqual({ status: "ok", output: { deleted: "Runbooks" } });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "knowledge.collectionDeleted",
        entityId: COLLECTION_ID,
        data: expect.objectContaining({
          collection: "Runbooks",
          documentCount: 2,
          viaClient: "ACME Agent",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("asks an approval to delete a document, then deletes it once", async () => {
    await expect(
      runAgentAction(caller(admin), "knowledge.deleteDocument", {
        document: "restore-guide",
      })
    ).resolves.toMatchObject({ status: "approvalRequired" });
    expect(state.activity).toEqual([]);

    state.queue.push(
      [docRow()],
      [{ name: "Runbooks", visibleToRoles: [] }],
      [{ id: DOC_ID }]
    );
    approvals.consumeApproval.mockResolvedValueOnce({
      status: "consumed",
      id: "approval-8",
    });
    await expect(
      runAgentAction(caller(admin), "knowledge.deleteDocument", {
        document: "restore-guide",
      })
    ).resolves.toEqual({ status: "ok", output: { deleted: "restore-guide" } });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "knowledge.documentDeleted",
        entityId: DOC_ID,
        data: expect.objectContaining({
          title: "Restore guide",
          viaClient: "ACME Agent",
          approvalId: "approval-8",
        }),
      }),
    ]);
  });

  it("refuses a QA's delete before any approval", async () => {
    await expect(
      runAgentAction(caller(qa), "knowledge.deleteDocument", {
        document: "restore-guide",
      })
    ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });
});

describe("the new scope cores take an actor and check it", () => {
  it("moveCollectionFor and deleteCollectionFor refuse a role without manage", async () => {
    await expect(
      knowledgeService.moveCollectionFor(
        { userId: USER_ID, role: "qa" },
        { collectionId: COLLECTION_ID, rank: "a1" }
      )
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      knowledgeService.deleteCollectionFor(
        { userId: USER_ID, role: "qa" },
        COLLECTION_ID
      )
    ).rejects.toMatchObject({ status: 403 });
    expect(state.activity).toEqual([]);
  });

  it("a UI write records no via", async () => {
    state.queue.push([collectionRow()]);
    await knowledgeService.moveCollectionFor(
      { userId: USER_ID, role: "admin" },
      { collectionId: COLLECTION_ID, rank: "a1" }
    );
    const data = state.activity[0]?.data as Record<string, unknown>;
    expect(data).toEqual({ collection: "Runbooks" });
  });
});

describe("the knowledge refusal codes", () => {
  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the knowledge actions can emit in %s",
    async (locale) => {
      const { REFUSALS } = await import("@/lib/actions/areas/knowledge");
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { actionErrors?: Record<string, unknown> };
      for (const code of REFUSALS) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  );
});
