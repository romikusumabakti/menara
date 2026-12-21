import { execFileSync, spawnSync } from "node:child_process";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";

// GET /api/issues/list-jira-status-maps against a real Postgres: the issue
// list's per-project Jira status maps, for the projects the caller sees only
// (project visibility is the access boundary), and only for links that push
// with a non-empty map (as the issue page). Same setup as
// issue-writes-scratch.test.ts: the local menara-postgres container, a scratch
// database migrated with `menara migrate` and dropped afterwards; no other
// database is touched.
//
//   ISSUES_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/issue-jira-status-maps-scratch.test.ts
const enabled = process.env.ISSUES_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "issue_jira_status_maps_scratch";

const session = vi.hoisted(() => ({
  user: { id: "", role: "admin" },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({
    user: session.user,
    session: { signInMethod: "passkey" },
  });
  return { requireSession: current, getServerSession: current };
});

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

function one<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("expected a row");
  return row;
}

const ADMIN = "00000000-0000-7000-8000-00000000e001";
const QA = "00000000-0000-7000-8000-00000000e002";

const entry = (
  id: string,
  name: string,
  status: schema.JiraStatusMapEntry["status"]
): schema.JiraStatusMapEntry => ({
  id,
  name,
  category: "indeterminate",
  status,
  isDefault: false,
});

describe.skipIf(!enabled)("list-jira-status-maps on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  const ids = { acme: "", globex: "", initech: "", umbrella: "" };
  const MAP_ACME = [entry("10", "UAT", "in_progress")];
  const MAP_GLOBEX = [entry("20", "Ready for QA", "in_progress")];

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
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    d = drizzle({ client });

    for (const [id, role] of [
      [ADMIN, "admin"],
      [QA, "qa"],
    ] as const) {
      await d
        .insert(schema.users)
        .values({ id, name: role, email: `${role}@example.com`, role });
    }
    const project = async (key: string) =>
      one(
        await d.insert(schema.projects).values({ name: key, key }).returning()
      ).id;
    ids.acme = await project("ACME");
    ids.globex = await project("GLOBEX");
    ids.initech = await project("INITECH");
    ids.umbrella = await project("UMBRELLA");
    // The qa user sees ACME and INITECH only.
    await d.insert(schema.projectMembers).values([
      { projectId: ids.acme, userId: QA },
      { projectId: ids.initech, userId: QA },
    ]);
    const connection = one(
      await d
        .insert(schema.jiraConnections)
        .values({
          name: "ACME Jira",
          baseUrl: "https://jira.example.com",
          flavor: "cloud",
          email: "bot@example.com",
          apiToken: "token",
          webhookSecret: "secret",
        })
        .returning()
    ).id;
    await d.insert(schema.jiraProjectLinks).values([
      {
        projectId: ids.acme,
        connectionId: connection,
        jiraProjectKey: "ACME",
        pushEnabled: true,
        statusMap: MAP_ACME,
      },
      {
        projectId: ids.globex,
        connectionId: connection,
        jiraProjectKey: "GLOBEX",
        pushEnabled: true,
        statusMap: MAP_GLOBEX,
      },
      // Pull-only: the issue page offers no Jira statuses, nor does the list.
      {
        projectId: ids.initech,
        connectionId: connection,
        jiraProjectKey: "INITECH",
        pushEnabled: false,
        statusMap: [entry("30", "Doing", "in_progress")],
      },
      // Pushes, but no map yet.
      {
        projectId: ids.umbrella,
        connectionId: connection,
        jiraProjectKey: "UMBRELLA",
        pushEnabled: true,
        statusMap: [],
      },
    ]);
  });

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  async function maps() {
    const { app } = await import("@/server/app");
    const response = await app.request("/api/issues/list-jira-status-maps");
    expect(response.status).toBe(200);
    return response.json();
  }

  it("returns only the maps of the projects the caller sees", async () => {
    session.user = { id: QA, role: "qa" };
    // GLOBEX is invisible to qa: its map never leaves the server.
    expect(await maps()).toEqual({ [ids.acme]: MAP_ACME });
  });

  it("an admin sees every pushing link with a map", async () => {
    session.user = { id: ADMIN, role: "admin" };
    expect(await maps()).toEqual({
      [ids.acme]: MAP_ACME,
      [ids.globex]: MAP_GLOBEX,
    });
  });

  it("a disabled link drops out", async () => {
    session.user = { id: ADMIN, role: "admin" };
    await client`update jira_project_links set enabled = false
      where project_id = ${ids.globex}`;
    expect(await maps()).toEqual({ [ids.acme]: MAP_ACME });
  });
});
