import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Resolving an issue key (Menara key, then Jira key) against a real Postgres,
// within the projects the viewer can see.
// Same setup as knowledge-writes-scratch.test.ts: the local menara-postgres
// container, a scratch database migrated with `menara migrate` and dropped
// afterwards; no other database is touched.
//
//   ISSUE_KEY_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/issue-key-resolve-scratch.test.ts
const enabled = process.env.ISSUE_KEY_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "issue_key_resolve_scratch";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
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

const ACME = "00000000-0000-7000-8000-0000000000a1";
const BETA = "00000000-0000-7000-8000-0000000000b1";
const USER = "00000000-0000-7000-8000-0000000000c1";

describe.skipIf(!enabled)("issue key resolution on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let service: typeof import("@/server/services/issues");

  const scope = (projectIds: string[]) => ({
    userId: USER,
    orgRole: "engineer" as const,
    projectRoles: Object.fromEntries(
      projectIds.map((id) => [id, "engineer" as const])
    ),
    seesAllProjects: false,
  });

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
    service = await import("@/server/services/issues");

    await client`insert into projects (id, name, key) values
      (${ACME}::uuid, 'ACME', 'ACME'), (${BETA}::uuid, 'BETA', 'BETA')`;
    // ACME-1 mirrors Jira BETA-7; ACME-2 mirrors Jira BETA-8.
    await client`insert into issues (project_id, number, title, jira_key, jira_synced_at) values
      (${ACME}::uuid, 1, 'one', 'BETA-7', '2026-03-02'),
      (${ACME}::uuid, 2, 'two', 'BETA-8', '2026-03-01'),
      (${ACME}::uuid, 3, 'three', 'ZED-3', null),
      (${BETA}::uuid, 7, 'seven', null, null)`;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("resolves a Menara key", async () => {
    expect(
      await service.resolveIssueKeyFor(scope([ACME, BETA]), "acme-3")
    ).toEqual({ projectKey: "ACME", number: 3 });
  });

  it("resolves a Jira key to its mirrored issue", async () => {
    expect(await service.resolveIssueKeyFor(scope([ACME]), "ZED-3")).toEqual({
      projectKey: "ACME",
      number: 3,
    });
  });

  it("prefers the Menara key when both match", async () => {
    expect(
      await service.resolveIssueKeyFor(scope([ACME, BETA]), "BETA-7")
    ).toEqual({ projectKey: "BETA", number: 7 });
  });

  it("resolves a Jira key held by one issue", async () => {
    expect(await service.resolveIssueKeyFor(scope([ACME]), "BETA-8")).toEqual({
      projectKey: "ACME",
      number: 2,
    });
  });

  it("refuses a second issue with the same Jira key", async () => {
    await expect(
      client`insert into issues (project_id, number, title, jira_key) values
        (${ACME}::uuid, 4, 'four', 'BETA-7')`
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("builds the hover card of a visible issue under its displayed key", async () => {
    expect(await service.getIssueCardFor(scope([ACME]), "BETA-8")).toEqual({
      key: "BETA-8",
      title: "two",
      status: "open",
      type: "task",
      priority: "medium",
      projectName: "ACME",
      assignee: null,
    });
  });

  it("has no card for an issue outside the viewer's projects", async () => {
    expect(await service.getIssueCardFor(scope([BETA]), "ACME-3")).toBeNull();
    expect(await service.getIssueCardFor(scope([]), "ACME-3")).toBeNull();
  });

  it("lists the key prefixes a viewer can link", async () => {
    expect(
      [...(await service.listIssueKeyPrefixesFor(scope([ACME])))].sort()
    ).toEqual(["ACME", "BETA", "ZED"]);
    expect(
      [...(await service.listIssueKeyPrefixesFor(scope([BETA])))].sort()
    ).toEqual(["BETA"]);
    expect([...(await service.listIssueKeyPrefixesFor(scope([])))]).toEqual([]);
  });

  it("answers null for a number past the issue number column", async () => {
    expect(
      await service.resolveIssueKeyFor(scope([ACME]), "ACME-99999999999")
    ).toBeNull();
  });

  it("finds an issue by its Jira key", async () => {
    const byKey = async (q: string, projectIds: string[]) =>
      (await service.listAllIssuesFor(scope(projectIds), { q, status: "all" }))
        .rows;
    // ACME-1 mirrors Jira BETA-7; its own Menara key is ACME-1.
    const found = await byKey("beta-7", [ACME]);
    expect(found.map((row) => row.title)).toEqual(["one"]);
    expect((await byKey("ZED-3", [ACME])).map((row) => row.title)).toEqual([
      "three",
    ]);
    expect(await byKey("ZED-3", [BETA])).toEqual([]);
  });

  it("hides keys of invisible projects", async () => {
    expect(
      await service.resolveIssueKeyFor(scope([BETA]), "ACME-1")
    ).toBeNull();
    expect(await service.resolveIssueKeyFor(scope([BETA]), "ZED-3")).toBeNull();
    expect(await service.resolveIssueKeyFor(scope([]), "BETA-7")).toBeNull();
  });
});
