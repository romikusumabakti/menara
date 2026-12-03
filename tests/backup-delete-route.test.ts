import { beforeEach, expect, it, vi } from "vitest";

// The route only bounds the request loosely, so the service's coded refusals
// (tooManyBackups, invalidBackupFilename, noBackupsSelected) reach the client
// translated instead of a generic validation error.

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const service = vi.hoisted(() => ({
  deleteBackups: vi.fn(async () => ({ deleted: [], failed: [] })),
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
vi.mock("@/server/services/backups", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...service,
}));

const { app } = await import("@/server/app");

const post = (body: unknown) =>
  app.request("/api/backups/delete-backups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => vi.clearAllMocks());

it("hands more than 200 names to the service, which refuses them by code", async () => {
  const names = Array.from({ length: 201 }, (_, i) => `acme_${i}.sql`);
  expect((await post({ environmentId: ENV_ID, filenames: names })).status).toBe(
    200
  );
  expect(service.deleteBackups).toHaveBeenCalledWith(ENV_ID, names);
});

it("hands bad and empty name lists to the service", async () => {
  expect(
    (await post({ environmentId: ENV_ID, filenames: ["../etc/passwd"] })).status
  ).toBe(200);
  expect((await post({ environmentId: ENV_ID, filenames: [] })).status).toBe(
    200
  );
  expect(service.deleteBackups).toHaveBeenCalledTimes(2);
});

it("still refuses an absurd request before the service", async () => {
  const names = Array.from({ length: 5001 }, (_, i) => `acme_${i}.sql`);
  expect((await post({ environmentId: ENV_ID, filenames: names })).status).toBe(
    400
  );
  expect(
    (await post({ environmentId: ENV_ID, filenames: ["x".repeat(5000)] }))
      .status
  ).toBe(400);
  expect(service.deleteBackups).not.toHaveBeenCalled();
});
