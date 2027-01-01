import { describe, expect, it, vi } from "vitest";

// An admin impersonating a person must not be able to set an agent to work
// as them: no Assistant turn and no MCP grant in an impersonated session, so
// every agent scope derives from the person's own sign-in (batch 12b Task 4).
// The route guards run through the app in tests/assistant-api.test.ts.

const state = vi.hoisted(() => ({ impersonatedBy: null as string | null }));
vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: "u1" },
    session: { impersonatedBy: state.impersonatedBy },
  })),
}));

const { refuseWhileImpersonating } = await import("@/server/impersonation");
const { isOpenWhileImpersonating, refuseImpersonatedAuth } = await import(
  "@/lib/auth-impersonation"
);

describe("refuseWhileImpersonating", () => {
  it("lets a person's own session through", async () => {
    state.impersonatedBy = null;
    await expect(refuseWhileImpersonating()).resolves.toBeUndefined();
  });

  it("refuses an impersonated session with a coded 403", async () => {
    state.impersonatedBy = "admin-1";
    await expect(refuseWhileImpersonating()).rejects.toMatchObject({
      status: 403,
      code: "agentImpersonation",
    });
  });
});

describe("the auth endpoint guard", () => {
  const refuse = (): never => {
    throw new Error("refused");
  };
  const session = (impersonatedBy: string | null) => async () => ({
    session: { impersonatedBy },
  });

  it.each(["/oauth2/authorize", "/oauth2/consent", "/oauth2/continue"])(
    "refuses %s in an impersonated session and passes a normal one",
    async (path) => {
      await expect(
        refuseImpersonatedAuth(path, session("admin-1"), refuse)
      ).rejects.toThrow("refused");
      await expect(
        refuseImpersonatedAuth(path, session(null), refuse)
      ).resolves.toBeUndefined();
      // No session at all: the endpoint sends the browser to sign in.
      await expect(
        refuseImpersonatedAuth(path, async () => null, refuse)
      ).resolves.toBeUndefined();
    }
  );

  it.each([
    "/oauth2/get-client",
    "/change-password",
    "/passkey/verify-registration",
    "/an-endpoint-nobody-listed",
  ])("refuses %s, which the list does not name", async (path) => {
    await expect(
      refuseImpersonatedAuth(path, session("a"), refuse)
    ).rejects.toThrow("refused");
  });

  it("leaves the endpoints a client calls with its own credentials alone", async () => {
    const lookup = vi.fn(session("admin-1"));
    for (const path of [
      "/oauth2/token",
      "/oauth2/introspect",
      "/oauth2/revoke",
      "/oauth2/userinfo",
      "/oauth2/register",
      "/sign-in/email",
    ]) {
      expect(isOpenWhileImpersonating(path), path).toBe(true);
      await refuseImpersonatedAuth(path, lookup, refuse);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("fails closed when the session lookup fails", async () => {
    await expect(
      refuseImpersonatedAuth(
        "/oauth2/continue",
        async () => {
          throw new Error("lookup failed");
        },
        refuse
      )
    ).rejects.toThrow("lookup failed");
  });
});
