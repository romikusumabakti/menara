import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { encodeCursor } from "@/lib/keyset";
import { USER_UNKNOWN } from "@/lib/runs-facets";

// Keyset pages of an environment's run history against a real Postgres: ties
// on run_at, each filter, the unknown-user sentinel, first-page facets.
// Same setup as issues-keyset-scratch.test.ts (local menara-postgres
// container, scratch database dropped afterwards).
//
//   RUNS_PAGE_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/runs-page-scratch.test.ts
const enabled = process.env.RUNS_PAGE_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "runs_page_scratch";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
// Access is covered by getEnvironmentRuns' own tests; here the guard passes.
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireProjectPage: vi.fn(async () => undefined),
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
const ENV = "00000000-0000-7000-8000-0000000000e1";
const OTHER_ENV = "00000000-0000-7000-8000-0000000000e2";
const USERS = [1, 2].map((n) => `00000000-0000-7000-8000-0000000000c${n}`);
const PAGE = 20;
const TOTAL = 120;

describe.skipIf(!enabled)("environment run pages on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let service: typeof import("@/server/services/runs");

  const drain = async (
    query: Parameters<typeof service.listEnvironmentRunsPage>[1] = {}
  ) => {
    const pages: Awaited<ReturnType<typeof service.listEnvironmentRunsPage>>[] =
      [];
    let cursor: string | undefined;
    do {
      const page = await service.listEnvironmentRunsPage(ENV, {
        limit: PAGE,
        cursor,
        ...query,
      });
      pages.push(page);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return pages;
  };
  const ids = (pages: { rows: { id: string }[] }[]) =>
    pages.flatMap((p) => p.rows.map((r) => r.id));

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
    service = await import("@/server/services/runs");

    await client`insert into projects (id, name, key) values (${ACME}::uuid, 'ACME', 'ACME')`;
    await client`insert into environments (id, project_id, name, slug) values
      (${ENV}::uuid, ${ACME}::uuid, 'prod', 'prod'),
      (${OTHER_ENV}::uuid, ${ACME}::uuid, 'staging', 'staging')`;
    for (const [i, id] of USERS.entries()) {
      await client`insert into users (id, name, email) values
        (${id}::uuid, ${`User ${i}`}, ${`user${i}@example.com`})`;
    }
    const kinds = ["backup", "restore", null, "deploy"];
    const statuses = ["success", "failed", "started"];
    for (let n = 1; n <= TOTAL; n++) {
      // Only 3 distinct run_at values: every page boundary lands in a tie.
      // Rows 1-30 belong to user 0; 31-40 are auto runs triggered by user 1's
      // email (no user_id); the rest have nobody.
      const userId = n <= 30 ? USERS[0] : null;
      const triggeredBy = n > 30 && n <= 40 ? "USER1@example.com" : null;
      await client`insert into runs
        (environment_id, user_id, triggered_by, description, status, kind, run_at)
        values (${ENV}::uuid, ${userId as string | null}::uuid, ${triggeredBy},
          ${`Run ${n} ${n % 10 === 0 ? "Special" : "plain"}`},
          ${statuses[n % 3] as string}::run_status,
          ${kinds[n % 4] as string | null}::run_kind,
          ${`2026-03-0${1 + (n % 3)} 10:00:00`}::timestamp)`;
    }
    await client`insert into runs (environment_id, description, status, kind, run_at)
      values (${OTHER_ENV}::uuid, 'Elsewhere', 'success', 'provision', '2026-03-01 10:00:00')`;
  }, 180_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("pages every run exactly once in run_at desc, id desc order despite ties", async () => {
    const pages = await drain();
    const all = ids(pages);
    expect(all).toHaveLength(TOTAL);
    expect(new Set(all).size).toBe(TOTAL);
    const [row] = await client<{ expected: string[] }[]>`
      select array_agg(id::text order by run_at desc, id desc) as expected
      from runs where environment_id = ${ENV}::uuid`;
    expect(all).toEqual(row?.expected);
    expect(pages[0]?.total).toBe(TOTAL);
    for (const page of pages.slice(1)) expect(page.total).toBeNull();
    expect(pages.at(-1)?.nextCursor).toBeNull();
  });

  it("returns facets only on the first page, over the whole environment", async () => {
    const pages = await drain({ statuses: ["failed"] });
    expect(pages[0]?.facets).not.toBeNull();
    for (const page of pages.slice(1)) expect(page.facets).toBeNull();
    const facets = pages[0]?.facets;
    expect(facets?.users.map((u) => u.id).sort()).toEqual([...USERS].sort());
    expect(facets?.users.find((u) => u.id === USERS[1])?.name).toBe("User 1");
    expect(facets?.hasUnknownUser).toBe(true);
    expect(facets?.kinds.sort()).toEqual(
      ["backup", "deploy", "other", "restore"].sort()
    );
  });

  it("filters by status", async () => {
    const pages = await drain({ statuses: ["failed", "started"] });
    const rows = pages.flatMap((p) => p.rows);
    expect(rows.length).toBe(80);
    expect(rows.every((r) => r.status !== "success")).toBe(true);
    expect(pages[0]?.total).toBe(80);
  });

  it("filters by kind, with 'other' matching runs without a kind", async () => {
    const other = (await drain({ kinds: ["other"] })).flatMap((p) => p.rows);
    expect(other.length).toBe(30);
    expect(other.every((r) => r.kind === null)).toBe(true);
    const mixed = (await drain({ kinds: ["backup", "other"] })).flatMap(
      (p) => p.rows
    );
    expect(mixed.length).toBe(60);
  });

  it("searches the description case-insensitively", async () => {
    const rows = (await drain({ q: "special" })).flatMap((p) => p.rows);
    expect(rows.length).toBe(12);
    expect(rows.every((r) => r.description.includes("Special"))).toBe(true);
  });

  it("filters by user, matching auto-deploy users by email", async () => {
    const first = (await drain({ users: [USERS[0] as string] })).flatMap(
      (p) => p.rows
    );
    expect(first.length).toBe(30);
    const auto = (await drain({ users: [USERS[1] as string] })).flatMap(
      (p) => p.rows
    );
    expect(auto.length).toBe(10);
    expect(auto.every((r) => r.userId === null && r.autoUser !== null)).toBe(
      true
    );
  });

  it("filters the unknown user: no user and no auto-deploy match", async () => {
    const rows = (await drain({ users: [USER_UNKNOWN] })).flatMap(
      (p) => p.rows
    );
    expect(rows.length).toBe(80);
    expect(rows.every((r) => r.user === null && r.autoUser === null)).toBe(
      true
    );
    const combined = (
      await drain({ users: [USER_UNKNOWN, USERS[1] as string] })
    ).flatMap((p) => p.rows);
    expect(combined.length).toBe(90);
  });

  it("rejects a malformed cursor with 400 invalid_cursor", async () => {
    await expect(
      service.listEnvironmentRunsPage(ENV, { cursor: "not-a-cursor" })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.listEnvironmentRunsPage(ENV, {
        cursor: encodeCursor(["nope", "nope"]),
      })
    ).rejects.toMatchObject({ status: 400 });
  });
});
