import { beforeEach, describe, expect, it, vi } from "vitest";

// Activity rows for integration changes (CI, Jira, Cloudflare zones, tunnels,
// remote tunnels): the action and display data are recorded once the write
// succeeded, and never carry a token, webhook secret or account email.

process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");

const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const CI_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const JIRA_ID = "0197f3a0-1b2c-7def-8000-0123456789c2";
const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const ZONE_ID = "0197f3a0-1b2c-7def-8000-0123456789d1";
const SERVER_ID = "0197f3a0-1b2c-7def-8000-0123456789d2";
const TUNNEL_ID = "0197f3a0-1b2c-7def-8000-0123456789d3";
const REMOTE_ID = "0197f3a0-1b2c-7def-8000-0123456789d4";
const CF_TUNNEL_ID = "0197f3a0-1b2c-7def-8000-0123456789d5";
const CI_TOKEN = "s3cret-ci-token";
const FORGE_TOKEN = "s3cret-forge-token";
const JIRA_TOKEN = "s3cret-jira-token";
const WEBHOOK_SECRET = "s3cret-webhook";
const CF_TOKEN = "s3cret-cf-token";
const EMAIL = "pii@example.com";

const state = vi.hoisted(() => ({
  recorded: [] as Record<string, unknown>[],
  selects: [] as (unknown[] | Error)[],
  returned: [] as unknown[][],
  deleteResults: [] as (unknown[] | Error)[],
  ops: [] as string[],
  enqueued: [] as unknown[],
}));

vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.recorded.push(input);
  },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireOrgPermission: async () => ({
    user: { id: USER_ID, role: "admin" },
    session: { signInMethod: "passkey" },
  }),
  requireProjectPermission: async () => ({
    session: { user: { id: USER_ID, role: "admin" } },
    role: "engineer",
    projectId: PROJECT_ID,
  }),
}));
// The project link cores take the session's scope (…For variants).
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  accessScopeFromSession: async () => ({
    userId: USER_ID,
    orgRole: "admin",
    projectRoles: {},
    seesAllProjects: true,
    // The tunnel and Cloudflare cores take the strong seam.
    strongSignIn: true,
  }),
  requireProjectPermissionIn: async () => ({
    role: "engineer",
    projectId: PROJECT_ID,
  }),
}));
vi.mock("@/lib/queue", () => ({
  enqueue: async (...args: unknown[]) => {
    state.enqueued.push(args);
  },
  scheduleJiraSweep: async () => {},
  unscheduleJiraSweep: async () => {},
}));
vi.mock("@/lib/jira/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/client")>()),
  JiraClient: class {
    getProject = async () => ({});
  },
}));
vi.mock("@/lib/jira/sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/sync")>()),
  credentialsFor: () => ({}),
  refreshStatusMap: async () => null,
}));
vi.mock("@/lib/cloudflare/api", () => ({
  listTunnels: async () => [],
}));
vi.mock("@/server/services/cloudflare-account", () => ({
  loadCloudflareAccount: async () => null,
  callCloudflare: async () => [
    { id: CF_TUNNEL_ID, name: "ACME Edge", remoteConfig: true },
  ],
}));

function query(result: () => unknown) {
  const q: unknown = new Proxy(() => {}, {
    get: (_, prop) =>
      prop === "then"
        ? (
            resolve: (v: unknown) => unknown,
            reject: (e: unknown) => unknown
          ) => {
            try {
              return Promise.resolve(result()).then(resolve, reject);
            } catch (error) {
              return Promise.reject(error).then(resolve, reject);
            }
          }
        : () => q,
  });
  return q;
}
vi.mock("@/lib/db", () => ({
  db: {
    select: () =>
      query(() => {
        state.ops.push("select");
        const next = state.selects.shift() ?? [];
        if (next instanceof Error) throw next;
        return next;
      }),
    insert: () => ({
      values: () => query(() => state.returned.shift() ?? []),
    }),
    update: () => query(() => state.returned.shift() ?? []),
    delete: () =>
      query(() => {
        state.ops.push("delete");
        const next = state.deleteResults.shift() ?? [{ id: "x" }];
        if (next instanceof Error) throw next;
        return next;
      }),
  },
}));

const { updateCiConnection } = await import("@/server/services/ci-connections");
const {
  createJiraConnection,
  updateJiraConnection,
  deleteJiraConnection,
  saveJiraLink,
  unlinkJiraProject,
  syncJiraProjectNow,
} = await import("@/server/services/jira");
const {
  createCloudflareZone,
  updateCloudflareZone,
  deleteCloudflareZone,
  createTunnel,
  updateTunnel,
  deleteTunnel,
} = await import("@/server/services/tunnels");
const { registerRemoteTunnel, deleteRemoteTunnel } = await import(
  "@/server/services/remote-tunnels"
);

function noSecrets() {
  const all = JSON.stringify(state.recorded);
  for (const secret of [
    CI_TOKEN,
    FORGE_TOKEN,
    JIRA_TOKEN,
    WEBHOOK_SECRET,
    CF_TOKEN,
    EMAIL,
  ]) {
    expect(all).not.toContain(secret);
  }
}

beforeEach(() => {
  state.recorded.length = 0;
  state.selects.length = 0;
  state.returned.length = 0;
  state.deleteResults.length = 0;
  state.ops.length = 0;
  state.enqueued.length = 0;
});

describe("CI connection activity", () => {
  const before = {
    id: CI_ID,
    name: "ACME CI",
    baseUrl: "https://ci.example.com",
    forgeUsername: "ops",
    apiToken: "enc",
    forgeToken: null,
  };

  it("records changed fields and token flags, never the tokens", async () => {
    state.selects.push([before]);
    state.returned.push([{ ...before, name: "ACME CI 2", forgeToken: "enc2" }]);
    await updateCiConnection(CI_ID, {
      name: "ACME CI 2",
      forgeToken: FORGE_TOKEN,
      apiToken: CI_TOKEN,
    });
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "ciConnection.updated",
        entityType: "ciConnection",
        entityId: CI_ID,
        data: {
          connection: "ACME CI 2",
          changed: "name,apiToken,forgeToken",
          nameFrom: "ACME CI",
          nameTo: "ACME CI 2",
          apiTokenChanged: "true",
          forgeTokenChanged: "true",
        },
      },
    ]);
    noSecrets();
  });

  it("shows a base URL move and records nothing for a no-op save", async () => {
    state.selects.push([before]);
    state.returned.push([{ ...before, baseUrl: "https://ci2.example.com" }]);
    await updateCiConnection(CI_ID, {
      baseUrl: "https://ci2.example.com",
      apiToken: CI_TOKEN,
    });
    expect(state.recorded[0]?.data).toMatchObject({
      baseUrlFrom: "https://ci.example.com",
      baseUrlTo: "https://ci2.example.com",
    });
    state.recorded.length = 0;
    state.selects.push([before]);
    state.returned.push([before]);
    await updateCiConnection(CI_ID, { name: "ACME CI" });
    expect(state.recorded).toEqual([]);
  });

  it("strips URL credentials from the logged base URL", async () => {
    state.selects.push([
      { ...before, baseUrl: "https://user:s3cretpw@ci.example.com" },
    ]);
    state.returned.push([{ ...before, baseUrl: "https://ci2.example.com" }]);
    await updateCiConnection(CI_ID, {
      baseUrl: "https://ci2.example.com",
      apiToken: CI_TOKEN,
    });
    expect(state.recorded[0]?.data).toMatchObject({
      baseUrlFrom: "https://ci.example.com",
    });
    expect(JSON.stringify(state.recorded)).not.toContain("s3cretpw");
  });

  it("still saves when the before-read fails", async () => {
    state.selects.push(new Error("db down"));
    state.returned.push([before]);
    const result = await updateCiConnection(CI_ID, { name: "ACME CI" });
    expect(result.name).toBe("ACME CI");
    expect(state.recorded).toEqual([]);
  });
});

describe("Jira connection activity", () => {
  const input = {
    name: "ACME Jira",
    baseUrl: "https://acme.example.com",
    flavor: "cloud" as const,
    email: EMAIL,
    apiToken: JIRA_TOKEN,
  };

  it("records a created connection without token, secret or email", async () => {
    state.returned.push([
      { id: JIRA_ID, ...input, apiToken: "enc", webhookSecret: WEBHOOK_SECRET },
    ]);
    const result = await createJiraConnection(input);
    expect(result.success).toBe(true);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "jiraConnection.created",
        entityType: "jiraConnection",
        entityId: JIRA_ID,
        data: {
          connection: "ACME Jira",
          baseUrl: "https://acme.example.com",
          flavor: "cloud",
        },
      },
    ]);
    noSecrets();
  });

  it("records an update as changed fields; token and email without values", async () => {
    state.selects.push([
      {
        name: "ACME Jira",
        baseUrl: "https://acme.example.com",
        flavor: "cloud",
        email: "old@example.com",
      },
    ]);
    state.returned.push([{ id: JIRA_ID, name: "ACME Jira 2" }]);
    const result = await updateJiraConnection(JIRA_ID, {
      name: "ACME Jira 2",
      email: EMAIL,
      apiToken: JIRA_TOKEN,
    });
    expect(result.success).toBe(true);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "jiraConnection.updated",
        entityType: "jiraConnection",
        entityId: JIRA_ID,
        data: {
          connection: "ACME Jira 2",
          changed: "name,email,apiToken",
          nameFrom: "ACME Jira",
          nameTo: "ACME Jira 2",
          apiTokenChanged: "true",
        },
      },
    ]);
    noSecrets();
    expect(JSON.stringify(state.recorded)).not.toContain("old@example.com");
  });

  it("records a delete with the linked projects, read before the delete", async () => {
    state.selects.push(
      [{ projectId: PROJECT_ID }],
      [{ name: "ACME Jira" }],
      [{ name: "ACME Alpha" }, { name: "ACME Beta" }]
    );
    const result = await deleteJiraConnection(JIRA_ID);
    expect(result.success).toBe(true);
    expect(state.ops.lastIndexOf("select")).toBeLessThan(
      state.ops.indexOf("delete")
    );
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "jiraConnection.deleted",
        entityType: "jiraConnection",
        entityId: JIRA_ID,
        data: {
          connection: "ACME Jira",
          count: 2,
          projects: "ACME Alpha, ACME Beta",
        },
      },
    ]);
  });

  it("strips URL credentials and caps the project names", async () => {
    const creds = "https://user:s3cretpw@jira.example.com";
    state.returned.push([
      { id: JIRA_ID, ...input, baseUrl: creds, apiToken: "enc" },
    ]);
    await createJiraConnection({ ...input, baseUrl: creds });
    expect(state.recorded[0]?.data).toMatchObject({
      baseUrl: "https://jira.example.com",
    });
    state.recorded.length = 0;
    state.selects.push([
      { name: "ACME Jira", baseUrl: creds, flavor: "cloud", email: null },
    ]);
    state.returned.push([{ id: JIRA_ID, name: "ACME Jira" }]);
    await updateJiraConnection(JIRA_ID, {
      baseUrl: "https://user:s3cretpw@jira2.example.com",
      apiToken: JIRA_TOKEN,
    });
    expect(state.recorded[0]?.data).toMatchObject({
      baseUrlFrom: "https://jira.example.com",
      baseUrlTo: "https://jira2.example.com",
    });
    expect(JSON.stringify(state.recorded)).not.toContain("s3cretpw");
    state.recorded.length = 0;
    state.selects.push(
      [],
      [{ name: "ACME Jira" }],
      Array.from({ length: 40 }, (_, i) => ({ name: `ACME Project ${i}` }))
    );
    await deleteJiraConnection(JIRA_ID);
    const data = state.recorded[0]?.data as { count: number; projects: string };
    expect(data.count).toBe(40);
    expect(data.projects).toHaveLength(201);
    expect(data.projects.endsWith("…")).toBe(true);
  });

  it("still deletes when the name lookups fail, and skips a missing row", async () => {
    state.selects.push(
      [{ projectId: PROJECT_ID }],
      new Error("x"),
      new Error("y")
    );
    const result = await deleteJiraConnection(JIRA_ID);
    expect(result.success).toBe(true);
    expect(state.recorded[0]?.data).toEqual({
      connection: "",
      count: 0,
      projects: "",
    });
    state.recorded.length = 0;
    state.deleteResults.push([]);
    await deleteJiraConnection(JIRA_ID);
    expect(state.recorded).toEqual([]);
  });
});

describe("Jira link activity", () => {
  const link = {
    projectId: PROJECT_ID,
    connectionId: JIRA_ID,
    jiraProjectKey: "ACME",
    jqlFilter: "x".repeat(300),
    enabled: true,
    pushEnabled: false,
  };

  it("records created vs updated with the settings, filter truncated", async () => {
    state.selects.push(
      [{ id: JIRA_ID, name: "ACME Jira" }],
      [],
      [{ name: "ACME Alpha" }]
    );
    state.returned.push([{ created: true }]);
    const result = await saveJiraLink(link);
    expect(result.success).toBe(true);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "jiraLink.saved",
        entityType: "project",
        entityId: PROJECT_ID,
        data: {
          project: "ACME Alpha",
          connection: "ACME Jira",
          jiraProjectKey: "ACME",
          enabled: "true",
          pushEnabled: "false",
          jqlFilter: `${"x".repeat(200)}…`,
          created: "true",
        },
      },
    ]);
    state.recorded.length = 0;
    state.selects.push(
      [{ id: JIRA_ID, name: "ACME Jira" }],
      [],
      [{ name: "ACME Alpha" }]
    );
    state.returned.push([{ created: false }]);
    await saveJiraLink({ ...link, jqlFilter: null });
    expect(state.recorded[0]?.data).toMatchObject({ created: "false" });
    expect(state.recorded[0]?.data).not.toHaveProperty("jqlFilter");
  });

  it("records an unlink with the previous key, read before the delete", async () => {
    state.selects.push(
      [{ jiraProjectKey: "ACME", connection: "ACME Jira" }],
      [{ name: "ACME Alpha" }]
    );
    const result = await unlinkJiraProject(PROJECT_ID);
    expect(result.success).toBe(true);
    expect(state.ops.lastIndexOf("select")).toBeLessThan(
      state.ops.indexOf("delete")
    );
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "jiraLink.unlinked",
        entityType: "project",
        entityId: PROJECT_ID,
        data: {
          project: "ACME Alpha",
          connection: "ACME Jira",
          jiraProjectKey: "ACME",
        },
      },
    ]);
  });

  it("records a requested sync with the full flag", async () => {
    state.selects.push([{ enabled: true }], [{ name: "ACME Alpha" }]);
    const result = await syncJiraProjectNow(PROJECT_ID, true);
    expect(result.success).toBe(true);
    expect(state.enqueued).toHaveLength(1);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "jiraLink.syncRequested",
        entityType: "project",
        entityId: PROJECT_ID,
        data: { project: "ACME Alpha", full: "true" },
      },
    ]);
  });
});

describe("Cloudflare zone activity", () => {
  it("records a created zone without its token", async () => {
    state.returned.push([
      { id: ZONE_ID, name: "example.com", zoneId: "a".repeat(32) },
    ]);
    const result = await createCloudflareZone({
      name: "example.com",
      zoneId: "a".repeat(32),
      apiToken: CF_TOKEN,
    });
    expect(result.success).toBe(true);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "cloudflareZone.created",
        entityType: "cloudflareZone",
        entityId: ZONE_ID,
        data: {
          zone: "example.com",
          zoneId: "a".repeat(32),
          hasOwnToken: "true",
        },
      },
    ]);
    noSecrets();
  });

  it("records changed fields and tokenChanged on update", async () => {
    state.selects.push([{ name: "example.com", zoneId: "a".repeat(32) }]);
    state.returned.push([{ id: ZONE_ID, name: "example.net" }]);
    await updateCloudflareZone(ZONE_ID, {
      name: "example.net",
      apiToken: CF_TOKEN,
    });
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "cloudflareZone.updated",
        entityType: "cloudflareZone",
        entityId: ZONE_ID,
        data: {
          zone: "example.net",
          changed: "name,apiToken",
          nameFrom: "example.com",
          nameTo: "example.net",
          apiTokenChanged: "true",
        },
      },
    ]);
    noSecrets();
  });

  it("records a delete by name, read before the delete", async () => {
    state.selects.push([{ name: "example.com" }]);
    await deleteCloudflareZone(ZONE_ID);
    expect(state.ops).toEqual(["select", "delete"]);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "cloudflareZone.deleted",
        entityType: "cloudflareZone",
        entityId: ZONE_ID,
        data: { zone: "example.com" },
      },
    ]);
  });

  it("records nothing when a restricted delete fails", async () => {
    state.selects.push([{ name: "example.com" }]);
    state.deleteResults.push(new Error("fk"));
    const result = await deleteCloudflareZone(ZONE_ID);
    expect(result.success).toBe(false);
    expect(state.recorded).toEqual([]);
  });
});

describe("tunnel activity", () => {
  const input = {
    zoneId: ZONE_ID,
    serverId: SERVER_ID,
    name: "ACME Tunnel",
    tunnelId: CF_TUNNEL_ID,
    stackDir: "/srv/tunnel",
    configPath: "config.yml",
    containerName: "cloudflared",
  };

  it("records a created tunnel with server and zone names", async () => {
    state.returned.push([{ id: TUNNEL_ID, ...input }]);
    state.selects.push([{ name: "ACME Host" }], [{ name: "example.com" }]);
    const result = await createTunnel(input);
    expect(result.success).toBe(true);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "tunnel.created",
        entityType: "tunnel",
        entityId: TUNNEL_ID,
        data: {
          tunnel: "ACME Tunnel",
          tunnelId: CF_TUNNEL_ID,
          server: "ACME Host",
          zone: "example.com",
          stackDir: "/srv/tunnel",
        },
      },
    ]);
  });

  it("records changed fields on update, nothing for a no-op", async () => {
    state.selects.push([input]);
    state.returned.push([{ id: TUNNEL_ID, name: "ACME Tunnel 2" }]);
    await updateTunnel(TUNNEL_ID, {
      name: "ACME Tunnel 2",
      stackDir: "/srv/t2",
    });
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "tunnel.updated",
        entityType: "tunnel",
        entityId: TUNNEL_ID,
        data: {
          tunnel: "ACME Tunnel 2",
          changed: "name,stackDir",
          nameFrom: "ACME Tunnel",
          nameTo: "ACME Tunnel 2",
          stackDirFrom: "/srv/tunnel",
          stackDirTo: "/srv/t2",
        },
      },
    ]);
    state.recorded.length = 0;
    state.selects.push([input]);
    state.returned.push([{ id: TUNNEL_ID }]);
    await updateTunnel(TUNNEL_ID, { name: "ACME Tunnel" });
    expect(state.recorded).toEqual([]);
  });

  it("records a delete by name, read before the delete", async () => {
    state.selects.push([{ name: "ACME Tunnel" }]);
    await deleteTunnel(TUNNEL_ID);
    expect(state.ops).toEqual(["select", "delete"]);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "tunnel.deleted",
        entityType: "tunnel",
        entityId: TUNNEL_ID,
        data: { tunnel: "ACME Tunnel" },
      },
    ]);
  });
});

describe("remote tunnel activity", () => {
  it("records a registered remote tunnel with its server name", async () => {
    state.selects.push(
      [{ id: SERVER_ID }], // serverExists
      [], // getRemoteTunnelByServer
      [{ id: "acct" }], // getAccountRowId
      [], // getRemoteTunnelByCloudflareId
      [{ name: "ACME Host" }] // server name
    );
    state.returned.push([{ id: REMOTE_ID }]);
    await registerRemoteTunnel({
      serverId: SERVER_ID,
      tunnelId: CF_TUNNEL_ID,
      originHost: "localhost",
    });
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "tunnel.remoteRegistered",
        entityType: "remoteTunnel",
        entityId: REMOTE_ID,
        data: {
          tunnel: "ACME Edge",
          tunnelId: CF_TUNNEL_ID,
          server: "ACME Host",
          originHost: "localhost",
        },
      },
    ]);
  });

  it("records a deleted remote tunnel, server read before the delete", async () => {
    state.selects.push(
      [{ id: REMOTE_ID, name: "ACME Edge", serverId: SERVER_ID }], // getRemoteTunnel
      [{ count: 0 }], // countBindings
      [{ name: "ACME Host" }] // server name
    );
    await deleteRemoteTunnel(REMOTE_ID);
    expect(state.ops.lastIndexOf("select")).toBeLessThan(
      state.ops.indexOf("delete")
    );
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "tunnel.remoteDeleted",
        entityType: "remoteTunnel",
        entityId: REMOTE_ID,
        data: { tunnel: "ACME Edge", server: "ACME Host" },
      },
    ]);
  });
});
