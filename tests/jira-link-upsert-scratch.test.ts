import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// saveJiraLink's created/updated detection (`xmax = 0` on the upsert) against
// a real Postgres. Same setup as issue-key-resolve-scratch.test.ts.
//
//   JIRA_LINK_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/jira-link-upsert-scratch.test.ts
const enabled = process.env.JIRA_LINK_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "jira_link_upsert_scratch";
const PROJECT = "00000000-0000-7000-8000-0000000000a1";
const CONNECTION = "00000000-0000-7000-8000-0000000000b1";
const CONNECTION_2 = "00000000-0000-7000-8000-0000000000b2";
const USER = "00000000-0000-7000-8000-0000000000c1";

const recorded: Record<string, unknown>[] = [];
const remote = vi.hoisted(() => ({
  statuses: [
    { id: "1", name: "Open", category: "new" },
    { id: "2", name: "Review", category: "indeterminate" },
  ] as { id: string; name: string; category: string }[],
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    recorded.push(input);
  },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireProjectPermission: async () => ({
    session: { user: { id: USER } },
    role: "engineer",
    projectId: PROJECT,
  }),
}));
vi.mock("@/lib/queue", () => ({
  enqueue: async () => {},
  scheduleJiraSweep: async () => {},
  unscheduleJiraSweep: async () => {},
}));
vi.mock("@/lib/jira/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/client")>()),
  JiraClient: class {
    getProject = async () => ({});
    getProjectStatuses = async () => remote.statuses;
  },
}));
vi.mock("@/lib/jira/sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/sync")>()),
  credentialsFor: () => ({}),
}));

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

describe.skipIf(!enabled)("Jira link upsert on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;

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
    await client`insert into projects (id, name, key) values (${PROJECT}::uuid, 'ACME Alpha', 'ACME')`;
    await client`insert into jira_connections (id, name, base_url, flavor, api_token, webhook_secret)
      values (${CONNECTION}::uuid, 'ACME Jira', 'https://acme.example.com', 'datacenter', 'enc', 'hook')`;
    await client`insert into jira_connections (id, name, base_url, flavor, api_token, webhook_secret)
      values (${CONNECTION_2}::uuid, 'Other Jira', 'https://other.example.com', 'datacenter', 'enc', 'hook2')`;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("records created, then updated, for the same project", async () => {
    const { saveJiraLink } = await import("@/server/services/jira");
    const link = {
      projectId: PROJECT,
      connectionId: CONNECTION,
      jiraProjectKey: "ACME",
      enabled: false,
      pushEnabled: false,
    };
    expect((await saveJiraLink(link)).success).toBe(true);
    expect((await saveJiraLink({ ...link, enabled: true })).success).toBe(true);
    expect(
      recorded.map((r) => (r.data as { created: string }).created)
    ).toEqual(["true", "false"]);
    expect(recorded[0]?.data).toMatchObject({
      project: "ACME Alpha",
      connection: "ACME Jira",
    });
  });

  const link = {
    projectId: PROJECT,
    connectionId: CONNECTION,
    jiraProjectKey: "ACME",
    enabled: false,
    pushEnabled: false,
  };

  it("keeps the stored overrides when the form does not send them", async () => {
    const { saveJiraLink } = await import("@/server/services/jira");
    await client`delete from jira_project_links`;
    await saveJiraLink({
      ...link,
      mappingOverrides: { status: { review: "resolved" } },
    });
    await saveJiraLink(link);
    const [row] =
      await client`select mapping_overrides from jira_project_links`;
    expect(row?.mapping_overrides).toEqual({ status: { review: "resolved" } });
  });

  it("moves synced issues when a mapping changes", async () => {
    const { saveJiraLink } = await import("@/server/services/jira");
    await client`delete from issues`;
    await client`delete from jira_project_links`;
    await saveJiraLink(link);
    await client`insert into issues (project_id, number, title, status, jira_status_id)
      values (${PROJECT}::uuid, 1, 'In review', 'in_progress', '2'),
             (${PROJECT}::uuid, 2, 'Fresh', 'open', '1')`;
    const result = await saveJiraLink({
      ...link,
      statusMap: [
        { id: "1", status: "open", isDefault: true },
        { id: "2", status: "resolved", isDefault: true },
      ],
    });
    expect(result.success).toBe(true);
    const rows =
      await client`select number, status from issues order by number`;
    expect(rows.map((r) => r.status)).toEqual(["resolved", "open"]);
  });

  it("drops the stored map when the link moves to another connection", async () => {
    const { saveJiraLink } = await import("@/server/services/jira");
    await client`delete from jira_project_links`;
    await saveJiraLink({
      ...link,
      statusMap: [
        { id: "1", status: "open", isDefault: true },
        { id: "2", status: "resolved", isDefault: true },
      ],
    });
    remote.statuses = [{ id: "2", name: "Review", category: "indeterminate" }];
    try {
      await saveJiraLink({ ...link, connectionId: CONNECTION_2 });
    } finally {
      remote.statuses = [
        { id: "1", name: "Open", category: "new" },
        { id: "2", name: "Review", category: "indeterminate" },
      ];
    }
    const [row] = await client`select status_map from jira_project_links`;
    // The old choice ("2" -> resolved) is gone: rebuilt from the defaults.
    expect(row?.status_map).toMatchObject([{ id: "2", status: "in_progress" }]);
  });
});
