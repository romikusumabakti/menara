import { execFileSync, spawnSync } from "node:child_process";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import * as schema from "@/lib/db/schema";
import type { IssueListOptions } from "@/server/services/issues";

// The issue search in comment bodies (issueListWhere) against a real
// Postgres through listAllIssuesFor and countIssuesByStatusFor. Same setup as
// issue-writes-scratch.test.ts: the local menara-postgres container, a
// scratch database migrated with `menara migrate` and dropped afterwards; no
// other database is touched. The job queue is mocked (no Valkey needed).
//
//   ISSUES_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/issue-search-scratch.test.ts
const enabled = process.env.ISSUES_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "issue_search_scratch";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: async () => {},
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

function one<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("expected a row");
  return row;
}

const ADMIN = "00000000-0000-7000-8000-00000000f001";

describe.skipIf(!enabled)("issue search in comments on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  const admin: AccessScope = {
    userId: ADMIN,
    orgRole: "admin",
    projectRoles: {},
    seesAllProjects: true,
  };
  // Sees one project, BETA; the searched comments are all on ACME's issues.
  let outsider: AccessScope;

  const search = async (
    q: string,
    scope: AccessScope = admin,
    options?: IssueListOptions
  ) => {
    const { listAllIssuesFor } = await import("@/server/services/issues");
    const page = await listAllIssuesFor(
      scope,
      { status: "all", q, limit: 200 },
      options
    );
    return { total: page.total, titles: page.rows.map((r) => r.title).sort() };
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
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    d = drizzle({ client });

    await d.insert(schema.users).values({
      id: ADMIN,
      name: "admin",
      email: "admin@example.com",
      role: "admin",
    });
    const project = async (key: string) =>
      one(
        await d.insert(schema.projects).values({ name: key, key }).returning()
      ).id;
    const acme = await project("ACME");
    const beta = await project("BETA");
    outsider = {
      userId: ADMIN,
      orgRole: "qa",
      projectRoles: { [beta]: "engineer" },
      seesAllProjects: false,
    };

    let number = 0;
    const issue = async (
      title: string | { title: string; description: string },
      ...comments: Array<{ body: string; deletedAt?: Date }>
    ) => {
      number += 1;
      const { id } = one(
        await d
          .insert(schema.issues)
          .values({
            projectId: acme,
            number,
            ...(typeof title === "string" ? { title } : title),
            createdById: ADMIN,
          })
          .returning()
      );
      await d
        .insert(schema.issueComments)
        .values(comments.map((c) => ({ ...c, issueId: id, authorId: ADMIN })));
    };
    await issue(
      "twice",
      { body: "The payment gateway timed out." },
      { body: "Gateway timed out again after the restart." }
    );
    await issue("deleted", {
      body: "Rollback the ledger export.",
      deletedAt: new Date(),
    });
    await issue("literal", { body: "Discount shows 100%_x on the invoice." });
    // Matches `100%_x` only if `%` and `_` were read as wildcards.
    await issue("wildcard decoy", { body: "Retried 100 times, then exit." });
  });

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("finds an issue once by text only its comments hold", async () => {
    expect(await search("gateway timed out")).toEqual({
      total: 1,
      titles: ["twice"],
    });
    const { countIssuesByStatusFor } = await import("@/server/services/issues");
    expect(
      await countIssuesByStatusFor(admin, { q: "gateway timed out" })
    ).toMatchObject({ open: 1 });
  });

  it("does not search deleted comments", async () => {
    expect(await search("ledger export")).toEqual({ total: 0, titles: [] });
  });

  it("finds nothing in a project outside the scope", async () => {
    expect(await search("gateway timed out", outsider)).toEqual({
      total: 0,
      titles: [],
    });
  });

  it("matches a comment's text literally", async () => {
    expect(await search("100%_x")).toEqual({ total: 1, titles: ["literal"] });
  });

  describe("for a reader who may not see all of the text", () => {
    const hide = (text: string) => text.replace(/^.*hunter2.*$/gm, "");
    const searchShown = (q: string, scope?: AccessScope) =>
      search(q, scope, { hide });

    beforeAll(async () => {
      const [project] = await d
        .insert(schema.projects)
        .values({ name: "GAMMA", key: "GAMMA" })
        .returning();
      if (!project) throw new Error("expected a row");
      const secret = "Steps\nlogin: hunter2\nSee the Invoice page";
      const rows = await d
        .insert(schema.issues)
        .values(
          [
            { title: "in the description", description: secret },
            { title: "in a comment" },
            { title: "login: hunter2" },
            // More than are read at a time.
            ...Array.from({ length: 600 }, (_, i) => ({
              title: `filler ${i}`,
              description:
                i === 599 ? "the last Invoice again" : "hunter2 again",
            })),
          ].map((row, i) => ({
            ...row,
            projectId: project.id,
            number: i + 1,
            createdById: ADMIN,
          }))
        )
        .returning();
      await d.insert(schema.issueComments).values([
        { issueId: rows[1]?.id ?? "", authorId: ADMIN, body: secret },
        { issueId: rows[1]?.id ?? "", authorId: ADMIN, body: "no more" },
      ]);
    });

    it.each(["hunter2", "hunt", "login: h", "HUNTER"])(
      "finds and counts nothing by what is hidden: %s",
      async (q) => {
        expect((await search(q)).total).toBeGreaterThan(2);
        expect(await searchShown(q)).toEqual({ total: 0, titles: [] });
      }
    );

    it("still finds the same issues by the rest", async () => {
      expect(await searchShown("invoice page")).toEqual({
        total: 2,
        titles: ["in a comment", "in the description"],
      });
      expect(await searchShown("the last invoice")).toEqual({
        total: 1,
        titles: ["filler 599"],
      });
      // Past the first texts that are read, which all hide it.
      expect((await searchShown("again")).titles).toEqual([
        "filler 599",
        "twice",
      ]);
      for (const q of ["100%_x", "gateway timed out", "ledger export"]) {
        expect(await searchShown(q)).toEqual(await search(q));
      }
    });

    it("finds by the key, and only in the scope", async () => {
      expect(await searchShown("gamma-3")).toEqual(await search("gamma-3"));
      expect((await searchShown("gamma-603")).titles).toEqual(["filler 599"]);
      expect((await searchShown("invoice", outsider)).total).toBe(0);
    });
  });
});
