import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const row = vi.hoisted(() => ({
  id: "j1",
  name: "Acme",
  baseUrl: "https://acme.atlassian.net",
  flavor: "cloud",
  email: "bot@acme.test",
  apiToken: "x",
  webhookSecret: "s3cret",
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
}));

vi.mock("@/lib/authz", () => ({
  requireOrgPermission: vi.fn(async () => undefined),
  requireProjectPermission: vi.fn(async () => undefined),
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({ orderBy: async () => [row] }),
    }),
  },
}));

const { getJiraConnectionsFor } = await import("@/server/services/jira");

const admin = {
  userId: "u1",
  orgRole: "admin" as const,
  projectRoles: {},
  seesAllProjects: true,
  strongSignIn: true,
};

describe("getJiraConnections", () => {
  beforeEach(() => {
    vi.stubEnv("BETTER_AUTH_URL", "https://app.test");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("lists each connection with its webhook URL and no secrets", async () => {
    const [first] = await getJiraConnectionsFor(admin);
    expect(first?.webhookUrl).toBe("https://app.test/api/jira/webhook/s3cret");
    expect(first && "webhookSecret" in first).toBe(false);
    expect(first && "apiToken" in first).toBe(false);
  });
});
