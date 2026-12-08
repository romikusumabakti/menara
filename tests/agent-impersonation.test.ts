import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// An admin impersonating a person must not be able to set an agent to work
// as them: no Assistant turn and no MCP grant in an impersonated session, so
// every agent scope derives from the person's own sign-in (batch 12b Task 4).

const state = vi.hoisted(() => ({ impersonatedBy: null as string | null }));
vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: "u1" },
    session: { impersonatedBy: state.impersonatedBy },
  })),
}));

const { refuseWhileImpersonating } = await import("@/server/impersonation");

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

describe("the guards are wired", () => {
  it("refuses the Assistant's turn starters", () => {
    const source = readFileSync("server/routes/assistant.ts", "utf8");
    for (const path of [
      "/send-message",
      "/retry-answer",
      "/edit-last-question",
    ]) {
      expect(source).toMatch(
        new RegExp(
          `\\.use\\("${path}", async \\(_c, next\\) => \\{\\s*await refuseWhileImpersonating\\(\\)`
        )
      );
    }
  });

  it("refuses MCP authorize and consent in an impersonated session", () => {
    const hook = readFileSync("lib/auth.ts", "utf8");
    expect(hook).toMatch(
      /ctx\.path === "\/oauth2\/authorize" \|\|\s*ctx\.path === "\/oauth2\/consent"[\s\S]*?session\?\.session\.impersonatedBy[\s\S]*?agent_impersonation/
    );
    expect(readFileSync("server/routes/oauth-consent.ts", "utf8")).toMatch(
      /session\.session\.impersonatedBy\) throw agentImpersonation\(\)/
    );
  });

  it("words the refusal in every locale", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      );
      expect(messages.actionErrors.agentImpersonation, locale).toBeTruthy();
    }
  });
});
