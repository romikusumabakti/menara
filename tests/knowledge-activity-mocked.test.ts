import { beforeEach, describe, expect, it, vi } from "vitest";

// Always-run privacy check: the real write cores against a scripted database
// (each awaited query takes the next queued result) and a mocked
// recordActivity. The Postgres-backed suite covers the rest but is opt-in.
const mocks = vi.hoisted(() => {
  const queue: unknown[] = [];
  const chain: unknown = new Proxy(() => {}, {
    get(_target, prop) {
      if (prop === "then") {
        return (resolve: (value: unknown) => void) =>
          resolve(queue.length > 0 ? queue.shift() : []);
      }
      return () => chain;
    },
    apply: () => chain,
  });
  return { queue, chain, record: vi.fn(async () => {}) };
});
vi.mock("@/lib/db", () => ({ db: mocks.chain }));
vi.mock("@/lib/activity", () => ({ recordActivity: mocks.record }));
vi.mock("@/lib/auth-session", () => ({ requireSession: vi.fn() }));

import type { KnowledgeActor } from "@/server/services/knowledge";

const admin: KnowledgeActor = {
  userId: "00000000-0000-7000-8000-00000000a001",
  role: "admin",
};
const DOC = "00000000-0000-7000-8000-00000000a0d1";
const COLLECTION = "00000000-0000-7000-8000-00000000a0c1";

const doc = (publishedAt: Date | null) => ({
  id: DOC,
  collectionId: COLLECTION,
  title: "Quiet Runbook",
  slug: "quiet-runbook",
  publishedAt,
});

beforeEach(() => {
  mocks.queue.length = 0;
  mocks.record.mockClear();
});

describe("knowledge activity privacy (scripted database)", () => {
  it("records a document in a restricted collection by id only", async () => {
    const { deleteDocumentFor } = await import("@/server/services/knowledge");
    mocks.queue.push(
      [doc(new Date())],
      [{ name: "Zeta Vault", visibleToRoles: ["infra"] }],
      [{ id: DOC }]
    );
    await deleteDocumentFor(admin, DOC);
    expect(mocks.record).toHaveBeenCalledTimes(1);
    const call = mocks.record.mock.calls[0] as unknown[];
    expect(call[0]).toMatchObject({
      action: "knowledge.documentDeleted",
      entityId: DOC,
      data: { restricted: "true" },
    });
    expect(JSON.stringify(call)).not.toMatch(/Quiet|Zeta/);
  });

  it("records a draft in an open collection by id only", async () => {
    const { deleteDocumentFor } = await import("@/server/services/knowledge");
    mocks.queue.push(
      [doc(null)],
      [{ name: "Guides", visibleToRoles: [] }],
      [{ id: DOC }]
    );
    await deleteDocumentFor(admin, DOC);
    const call = mocks.record.mock.calls[0] as unknown[];
    expect(call[0]).toMatchObject({ data: { restricted: "true" } });
    expect(JSON.stringify(call)).not.toMatch(/Quiet|quiet|Guides/);
  });

  it("names a published document in an open collection", async () => {
    const { deleteDocumentFor } = await import("@/server/services/knowledge");
    mocks.queue.push(
      [doc(new Date())],
      [{ name: "Guides", visibleToRoles: [] }],
      [{ id: DOC }]
    );
    await deleteDocumentFor(admin, DOC);
    const call = mocks.record.mock.calls[0] as unknown[];
    expect(call[0]).toMatchObject({
      data: { title: "Quiet Runbook", collection: "Guides" },
    });
  });

  it("records a restricted collection's update without its names", async () => {
    const { updateCollectionFor } = await import("@/server/services/knowledge");
    const row = (name: string, visibleToRoles: string[]) => ({
      id: COLLECTION,
      name,
      description: null,
      icon: null,
      visibleToRoles,
    });
    mocks.queue.push(
      [row("Zeta Vault", ["infra"])],
      [row("Zeta Renamed", ["infra"])]
    );
    await updateCollectionFor(admin, COLLECTION, { name: "Zeta Renamed" });
    const call = mocks.record.mock.calls[0] as unknown[];
    expect(call[0]).toMatchObject({
      action: "knowledge.collectionUpdated",
      data: { restricted: "true" },
    });
    expect(JSON.stringify(call)).not.toContain("Zeta");
  });
});
