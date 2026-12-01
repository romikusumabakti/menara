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
const USER = "00000000-0000-7000-8000-0000000000c1";

const recorded: Record<string, unknown>[] = [];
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
});
