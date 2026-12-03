import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { ISSUE_SORTS } from "@/lib/issue-query";
import { encodeCursor } from "@/lib/keyset";

// Keyset cursor pages of the global issue list against a real Postgres: ties
// on updated_at/priority, many unassigned rows, a row inserted mid-scroll.
// Same setup as issue-key-resolve-scratch.test.ts (local menara-postgres
// container, scratch database dropped afterwards).
//
//   ISSUE_KEYSET_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/issues-keyset-scratch.test.ts
const enabled = process.env.ISSUE_KEYSET_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "issues_keyset_scratch";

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
const USERS = [1, 2, 3].map((n) => `00000000-0000-7000-8000-0000000000c${n}`);
const PAGE = 20;
const TOTAL = 130;

describe.skipIf(!enabled)("issue keyset pages on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let service: typeof import("@/server/services/issues");
  const scope: AccessScope = {
    userId: USERS[0] as string,
    orgRole: "engineer",
    projectRoles: { [ACME]: "engineer", [BETA]: "engineer" },
    seesAllProjects: false,
  };

  const drain = async (
    query: import("@/server/services/issues").IssueQuery,
    between?: () => Promise<void>
  ) => {
    const pages: Awaited<ReturnType<typeof service.listAllIssuesFor>>[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.listAllIssuesFor(scope, {
        status: "all",
        limit: PAGE,
        cursor,
        ...query,
      });
      pages.push(page);
      cursor = page.nextCursor ?? undefined;
      if (pages.length === 1) await between?.();
    } while (cursor);
    return pages;
  };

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
      (${ACME}::uuid, 'ACME', 'ACME'), (${BETA}::uuid, 'Beta', 'BETA')`;
    for (const [i, id] of USERS.entries()) {
      await client`insert into users (id, name, email) values
        (${id}::uuid, ${`User ${i}`}, ${`user${i}@example.com`})`;
    }
    const statuses = ["open", "in_progress", "resolved", "closed"];
    const priorities = ["low", "medium", "high", "urgent"];
    for (let n = 1; n <= TOTAL; n++) {
      const project = n % 2 === 0 ? ACME : BETA;
      // Few distinct values so every sort key has many ties.
      const assignee = n % 4 === 0 ? (USERS[n % 3] ?? null) : null;
      const updated = `2026-03-0${1 + (n % 3)} 10:00:00.${String(n % 5).padStart(6, "0")}`;
      await client`insert into issues
        (project_id, number, title, status, priority, assignee_id, created_at, updated_at)
        values (${project}::uuid, ${n}, ${`Issue ${n % 7}`},
          ${statuses[n % 4] as string}::issue_status,
          ${priorities[n % 3] as string}::issue_priority,
          ${assignee}::uuid, ${`2026-02-0${1 + (n % 2)} 09:00:00`}::timestamp,
          ${updated}::timestamp)`;
    }
  }, 180_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  for (const sort of ISSUE_SORTS) {
    for (const desc of [true, false]) {
      it(`pages ${sort} ${desc ? "desc" : "asc"} without gaps or repeats`, async () => {
        const pages = await drain({ sort, desc });
        const keyed = pages.flatMap((p) => p.rows.map((r) => r.id));
        expect(new Set(keyed).size).toBe(keyed.length);
        expect(keyed.length).toBe(TOTAL);
        // The same order as one big page (the cursor-free query).
        const whole = await service.listAllIssuesFor(scope, {
          status: "all",
          sort,
          desc,
          limit: 200,
        });
        expect(keyed).toEqual(whole.rows.map((r) => r.id));
        expect(pages.at(-1)?.nextCursor).toBeNull();
      });
    }
  }

  it("orders by the sort column itself, in both directions", async () => {
    const all = async (
      sort: "assignee" | "updatedAt" | "priority",
      desc: boolean
    ) => (await drain({ sort, desc })).flatMap((p) => p.rows);
    for (const desc of [true, false]) {
      // Unassigned rows are last in both directions, assigned ones ordered.
      const rows = await all("assignee", desc);
      const firstNull = rows.findIndex((r) => r.assignee === null);
      expect(firstNull).toBeGreaterThan(0);
      expect(rows.slice(firstNull).every((r) => r.assignee === null)).toBe(
        true
      );
      const names = rows.slice(0, firstNull).map((r) => r.assignee?.name ?? "");
      const sorted = [...names].sort();
      expect(names).toEqual(desc ? sorted.reverse() : sorted);

      const times = (await all("updatedAt", desc)).map((r) =>
        r.updatedAt.getTime()
      );
      for (let i = 1; i < times.length; i++) {
        const [a, b] = [times[i - 1] as number, times[i] as number];
        expect(desc ? a >= b : a <= b).toBe(true);
      }

      const ranks = (await all("priority", desc)).map((r) =>
        ["low", "medium", "high", "urgent"].indexOf(r.priority)
      );
      for (let i = 1; i < ranks.length; i++) {
        const [a, b] = [ranks[i - 1] as number, ranks[i] as number];
        expect(desc ? a >= b : a <= b).toBe(true);
      }
    }
  });

  it("throws on an unexpected database error instead of ending the list", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Passes cursor validation (any text) but Postgres refuses a NUL byte.
    const cursor = encodeCursor(["a\u0000b", ACME]);
    await expect(
      service.listAllIssuesFor(scope, { sort: "title", cursor })
    ).rejects.toThrow();
    spy.mockRestore();
  });

  it("returns the total on the first page only", async () => {
    const pages = await drain({});
    expect(pages[0]?.total).toBe(TOTAL);
    for (const page of pages.slice(1)) expect(page.total).toBeNull();
  });

  it("does not show a row inserted after page one, and skips nothing", async () => {
    const before = await drain({});
    const expected = before.flatMap((p) => p.rows.map((r) => r.id));
    let insertedId = "";
    const pages = await drain({}, async () => {
      const [row] = await client`insert into issues
        (project_id, number, title, updated_at)
        values (${ACME}::uuid, 9999, 'Late', '2030-01-01 00:00:00')
        returning id`;
      insertedId = row?.id as string;
    });
    const seen = pages.flatMap((p) => p.rows.map((r) => r.id));
    expect(seen.slice(PAGE)).toEqual(expected.slice(PAGE));
    expect(seen.slice(PAGE)).not.toContain(insertedId);
    await client`delete from issues where id = ${insertedId}::uuid`;
  });

  it("refuses a garbage cursor with 400 invalid_cursor", async () => {
    await expect(
      service.listAllIssuesFor(scope, { cursor: "not-a-cursor" })
    ).rejects.toMatchObject({ status: 400, code: "invalid_cursor" });
  });

  it("ignores offset when a cursor is present", async () => {
    const first = await service.listAllIssuesFor(scope, {
      status: "all",
      limit: PAGE,
    });
    const next = await service.listAllIssuesFor(scope, {
      status: "all",
      limit: PAGE,
      offset: 100,
      cursor: first.nextCursor as string,
    });
    const whole = await service.listAllIssuesFor(scope, {
      status: "all",
      limit: 200,
    });
    expect(next.rows.map((r) => r.id)).toEqual(
      whole.rows.slice(PAGE, PAGE * 2).map((r) => r.id)
    );
  });
});
