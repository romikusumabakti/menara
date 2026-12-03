import { beforeEach, expect, it, vi } from "vitest";

// Select-all on an infinite list can name every loaded row, well past one page.

const bulk = vi.hoisted(() => ({
  bulkSetStatus: vi.fn(async () => ({ success: true })),
  bulkSetAssignee: vi.fn(async () => ({ success: true })),
  bulkDeleteIssues: vi.fn(async () => ({ success: true })),
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: "user-1", role: "admin" },
    session: { signInMethod: "passkey" },
  })),
  getServerSession: vi.fn(async () => ({
    user: { id: "user-1", role: "admin" },
    session: { signInMethod: "passkey" },
  })),
}));
vi.mock("@/server/services/issues", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...bulk,
}));

const { app } = await import("@/server/app");

const idsOf = (n: number) =>
  Array.from(
    { length: n },
    (_, i) => `0197f3a0-1b2c-7def-8000-${String(i).padStart(12, "0")}`
  );
const post = (path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => vi.clearAllMocks());

it("accepts a bulk action over more than 500 loaded rows", async () => {
  const ids = idsOf(600);
  expect(
    (await post("/api/issues/bulk-set-status", { ids, status: "closed" }))
      .status
  ).toBe(200);
  expect(
    (
      await post("/api/issues/bulk-set-assignee", {
        ids,
        assigneeId: null,
      })
    ).status
  ).toBe(200);
  expect((await post("/api/issues/bulk-delete-issues", { ids })).status).toBe(
    200
  );
  expect(bulk.bulkDeleteIssues).toHaveBeenCalledWith(ids);
});

it("still refuses a request naming more than 5000 rows", async () => {
  const response = await post("/api/issues/bulk-delete-issues", {
    ids: idsOf(5001),
  });
  expect(response.status).toBe(400);
  expect(bulk.bulkDeleteIssues).not.toHaveBeenCalled();
});
