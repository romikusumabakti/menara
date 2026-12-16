import { expect, it, vi } from "vitest";

// The reaction routes leave the emoji's verdict to the service: an empty,
// overlong or junk value gets the coded 400 (invalidEmoji) the client can
// word, not the validator's generic "Invalid request".

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: "user-1", role: "engineer" },
    session: { signInMethod: "passkey" },
  })),
  getServerSession: vi.fn(async () => ({
    user: { id: "user-1", role: "engineer" },
    session: { signInMethod: "passkey" },
  })),
}));
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  accessScopeFromSession: vi.fn(async () => ({
    userId: "user-1",
    orgRole: "engineer",
    projectRoles: {},
    seesAllProjects: false,
  })),
}));

const { app } = await import("@/server/app");

const COMMENT_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";

it.each([
  ["add", ""],
  ["add", "👍".repeat(40)],
  ["add", "abc"],
  ["remove", ""],
  ["remove", "x".repeat(200)],
])("%s with %j answers the coded invalidEmoji 400", async (verb, emoji) => {
  const response = await app.request(`/api/issues/${verb}-comment-reaction`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ commentId: COMMENT_ID, emoji }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: "invalidEmoji" });
});
