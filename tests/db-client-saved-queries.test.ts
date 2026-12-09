import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { IntlMessageFormat } from "intl-messageformat";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { locales } from "@/i18n/locales";
import type { AccessScope } from "@/lib/access-scope";

// The DB client's history and saved queries
// (server/services/db-client-queries.ts). History is private to its author,
// pruned to 90 days and 500 runs per user per database; saved queries are
// their author's, and the shared ones are visible to the project's members
// who hold database:query; only the author edits one (an org admin may also
// delete a shared one, e.g. of someone who left).
//
// The rules run always; the SQL runs against a scratch database on the
// local menara-postgres container (postgres 18) through its published port,
// with the container's superuser password read from the container and never
// printed. It creates a scratch database, migrates it with `menara migrate`
// and drops it afterwards; no other database is touched.
//
//   DB_CLIENT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/db-client-saved-queries.test.ts
const enabled = process.env.DB_CLIENT_SCRATCH_DB === "1";

const CONTAINER = "menara-postgres";
const DB_NAME = "db_client_queries_scratch";

// lib/db opens its pool from DATABASE_URL on first use, and importing the
// auth stack (through lib/access-scope) already uses it: point it at the
// scratch database before anything is imported.
const previousUrl = process.env.DATABASE_URL;
const scratchUrl = enabled
  ? `postgres://postgres:${encodeURIComponent(
      execFileSync("podman", [
        "exec",
        CONTAINER,
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    )}@127.0.0.1:5432/${DB_NAME}`
  : undefined;
if (scratchUrl) process.env.DATABASE_URL = scratchUrl;

const PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a1";
const OTHER_PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a2";
const ENV = "0197f3a0-1b2c-7def-8000-00000000e0e1";
const OTHER_ENV = "0197f3a0-1b2c-7def-8000-00000000e0e2";
const AUTHOR = "0197f3a0-1b2c-7def-8000-0000000000b1";
const TESTER = "0197f3a0-1b2c-7def-8000-0000000000b2";
const VIEWER = "0197f3a0-1b2c-7def-8000-0000000000b3";
const ADMIN = "0197f3a0-1b2c-7def-8000-0000000000b4";
const OUTSIDER = "0197f3a0-1b2c-7def-8000-0000000000b5";

const author: AccessScope = {
  userId: AUTHOR,
  orgRole: "engineer",
  projectRoles: { [PROJECT]: "engineer" },
  seesAllProjects: false,
};
const tester: AccessScope = {
  userId: TESTER,
  orgRole: "qa",
  projectRoles: { [PROJECT]: "qa" },
  seesAllProjects: false,
};
const viewer: AccessScope = {
  userId: VIEWER,
  orgRole: "observer",
  projectRoles: { [PROJECT]: "viewer", [OTHER_PROJECT]: "viewer" },
  seesAllProjects: true,
};
const admin: AccessScope = {
  userId: ADMIN,
  orgRole: "admin",
  projectRoles: { [PROJECT]: "engineer", [OTHER_PROJECT]: "engineer" },
  seesAllProjects: true,
};
const outsider: AccessScope = {
  userId: OUTSIDER,
  orgRole: "engineer",
  projectRoles: { [OTHER_PROJECT]: "engineer" },
  seesAllProjects: false,
};

const codeOf = (error: unknown) => (error as { code?: string }).code;
const statusOf = (error: unknown) => (error as { status?: number }).status;

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return { status: statusOf(error), code: codeOf(error) };
  }
  throw new Error("expected a refusal");
}

describe("rules", () => {
  it("lets the author edit and delete, an org admin only delete, others neither", async () => {
    const { savedQueryRights } = await import(
      "@/server/services/db-client-queries"
    );
    expect(savedQueryRights(author, { userId: AUTHOR })).toEqual({
      edit: true,
      delete: true,
    });
    expect(savedQueryRights(admin, { userId: AUTHOR })).toEqual({
      edit: false,
      delete: true,
    });
    expect(savedQueryRights(tester, { userId: AUTHOR })).toEqual({
      edit: false,
      delete: false,
    });
  });

  it("refuses a blank or long name and a long text by code", async () => {
    const { savedQueryFields, SAVED_QUERY_NAME_LIMIT, SAVED_QUERY_TEXT_LIMIT } =
      await import("@/server/services/db-client-queries");
    expect(
      savedQueryFields({ name: "  Open orders ", text: "select 1" })
    ).toEqual({ name: "Open orders", text: "select 1" });
    for (const [input, reason] of [
      [{ name: "   " }, "name"],
      [{ name: "x".repeat(SAVED_QUERY_NAME_LIMIT + 1) }, "name"],
      [{ text: "" }, "text"],
      [{ text: "x".repeat(SAVED_QUERY_TEXT_LIMIT + 1) }, "text"],
      [{ database: "" }, "database"],
      [{ database: "x".repeat(257) }, "database"],
    ] as const) {
      let error: unknown;
      try {
        savedQueryFields(input);
      } catch (e) {
        error = e;
      }
      expect(codeOf(error), reason).toBe("dbClientSavedQueryInvalid");
      expect((error as { params?: { reason?: string } }).params?.reason).toBe(
        reason
      );
    }
  });

  it("keeps the first 100,000 characters of a long script in history", async () => {
    const { historyText, HISTORY_TEXT_LIMIT } = await import(
      "@/server/services/db-client-queries"
    );
    expect(historyText("select 1")).toEqual({
      text: "select 1",
      truncated: false,
    });
    const long = historyText("x".repeat(HISTORY_TEXT_LIMIT + 5));
    expect(long.text.length).toBe(HISTORY_TEXT_LIMIT);
    expect(long.truncated).toBe(true);
  });

  const CODES: [string, string[]][] = [
    ["dbClientSavedQueryInvalid", ["{reason, select", "{max}"]],
    ["dbClientSavedQueryReadOnly", []],
    ["dbClientSavedQueryLimit", ["{max}"]],
    ["dbClientRequestTooLarge", ["{max}"]],
  ];
  for (const locale of locales) {
    it(`${locale} words the new codes`, () => {
      const m = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as Record<string, Record<string, string>>;
      for (const [code, tokens] of CODES) {
        const text = m.actionErrors?.[code];
        expect(typeof text, code).toBe("string");
        expect(text, code).not.toMatch(/<[a-z]+>/i);
        for (const token of tokens) expect(text, token).toContain(token);
        new IntlMessageFormat(String(text), locale);
      }
    });
  }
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

describe.skipIf(!enabled)(
  "history and saved queries on a real Postgres",
  () => {
    let svc: typeof import("@/server/services/db-client-queries");
    let sql: typeof import("postgres").default extends (
      ...a: never[]
    ) => infer R
      ? R
      : never;

    beforeAll(async () => {
      const url = scratchUrl as string;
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
      const postgres = (await import("postgres")).default;
      sql = postgres(url, {
        max: 1,
        onnotice: () => {},
        connection: { TimeZone: "UTC" },
      });
      await sql`insert into projects (id, name, key) values
      (${PROJECT}, 'Kestrel Membership', 'KMEM'),
      (${OTHER_PROJECT}, 'Kestrel Portal', 'KPOR')`;
      await sql`insert into environments (id, project_id, name, slug) values
      (${ENV}, ${PROJECT}, 'QA 1', 'qa-1'),
      (${OTHER_ENV}, ${OTHER_PROJECT}, 'Dev 1', 'dev-1')`;
      await sql`insert into users (id, name, email, role) values
      (${AUTHOR}, 'Andi', 'eng@example.com', 'engineer'),
      (${TESTER}, 'Widya', 'qa@example.com', 'qa'),
      (${VIEWER}, 'Olla', 'obs@example.com', 'observer'),
      (${ADMIN}, 'Ari', 'admin@example.com', 'admin'),
      (${OUTSIDER}, 'Bayu', 'other@example.com', 'engineer')`;
      svc = await import("@/server/services/db-client-queries");
    });

    afterAll(async () => {
      await sql?.end();
      if (previousUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousUrl;
      psql("postgres", [
        "-c",
        `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`,
      ]);
    });

    const run = (
      over: Partial<Parameters<typeof svc.recordDbClientHistory>[0]>
    ) =>
      svc.recordDbClientHistory({
        runId: "r",
        userId: AUTHOR,
        projectId: PROJECT,
        environmentId: ENV,
        database: "acme_qa",
        script: "select 1",
        kinds: ["read"],
        durationMs: 4,
        outcome: "ok",
        errorCode: null,
        rowsAffected: null,
        ...over,
      });

    it("records runs newest first, private to their author, paged", async () => {
      await run({ script: "select 'first'" });
      await run({
        script: "update t set a = 1 where id = 2",
        kinds: ["write"],
        outcome: "error",
        errorCode: "dbClientPermissionDenied",
        rowsAffected: null,
      });
      await run({ userId: TESTER, script: "select 'tester'" });
      await run({ database: "acme_qa_2", script: "select 'other db'" });

      const mine = await svc.listHistoryFor(author, ENV, "acme_qa");
      expect(mine.entries.map((e) => e.text)).toEqual([
        "update t set a = 1 where id = 2",
        "select 'first'",
      ]);
      expect(mine.entries[0]).toMatchObject({
        kinds: ["write"],
        outcome: "error",
        errorCode: "dbClientPermissionDenied",
        durationMs: 4,
        textTruncated: false,
      });
      expect(mine.nextBefore).toBeNull();

      const theirs = await svc.listHistoryFor(tester, ENV, "acme_qa");
      expect(theirs.entries.map((e) => e.text)).toEqual(["select 'tester'"]);

      // Paging by the last entry's id.
      const first = mine.entries[0]?.id as string;
      const older = await svc.listHistoryFor(author, ENV, "acme_qa", first);
      expect(older.entries.map((e) => e.text)).toEqual(["select 'first'"]);
    });

    it("reads a legacy outcome spelling as canceled and stores canceled", async () => {
      // A row written by a build before the American spelling (the check
      // constraint still accepts it).
      await sql`insert into db_client_history
        (user_id, environment_id, database, text, kinds, duration_ms, outcome)
        values (${AUTHOR}, ${ENV}, 'acme_legacy', 'select 1', ${["read"]}, 3, 'cancelled')`;
      await run({
        database: "acme_legacy",
        script: "select 2",
        outcome: "canceled",
      });
      const { entries } = await svc.listHistoryFor(author, ENV, "acme_legacy");
      expect(entries.map((e) => e.outcome)).toEqual(["canceled", "canceled"]);
    });

    it("refuses history without database:query (403) or the project (404)", async () => {
      expect(await refusal(svc.listHistoryFor(viewer, ENV, "acme_qa"))).toEqual(
        {
          status: 403,
          code: undefined,
        }
      );
      expect(
        (await refusal(svc.listHistoryFor(outsider, ENV, "acme_qa"))).status
      ).toBe(404);
    });

    it("keeps 500 runs per user per database and 90 days", async () => {
      await sql`delete from db_client_history`;
      await sql`insert into db_client_history
      (user_id, environment_id, database, text, kinds, duration_ms, outcome, created_at)
      select ${AUTHOR}, ${ENV}, 'acme_qa', 'select ' || g, '{read}', 1, 'ok',
        now() - make_interval(mins => 600 - g)
      from generate_series(1, ${svc.HISTORY_MAX_RUNS + 2}) g`;
      // Another user's and another database's runs, and one past 90 days.
      await sql`insert into db_client_history
      (user_id, environment_id, database, text, kinds, duration_ms, outcome, created_at)
      values
      (${TESTER}, ${ENV}, 'acme_qa', 'tester', '{read}', 1, 'ok', now()),
      (${AUTHOR}, ${ENV}, 'acme_qa_2', 'other db', '{read}', 1, 'ok', now()),
      (${TESTER}, ${ENV}, 'acme_qa', 'ancient', '{read}', 1, 'ok',
        now() - interval '91 days')`;

      await run({ script: "select 'newest'" });

      const [kept] = await sql<{ n: number }[]>`select count(*)::int as n
      from db_client_history where user_id = ${AUTHOR} and database = 'acme_qa'`;
      expect(kept?.n).toBe(svc.HISTORY_MAX_RUNS);
      const oldest = await sql<
        { text: string }[]
      >`select text from db_client_history
      where user_id = ${AUTHOR} and database = 'acme_qa'
      order by created_at asc limit 1`;
      // The three oldest of the 502 went with the newest run.
      expect(oldest[0]?.text).toBe("select 4");
      const others = await sql<
        { text: string }[]
      >`select text from db_client_history
      where not (user_id = ${AUTHOR} and database = 'acme_qa') order by text`;
      expect(others.map((r) => r.text)).toEqual(["other db", "tester"]);

      const page = await svc.listHistoryFor(author, ENV, "acme_qa");
      expect(page.entries).toHaveLength(svc.HISTORY_PAGE);
      expect(page.entries[0]?.text).toBe("select 'newest'");
      expect(page.nextBefore).toBe(page.entries.at(-1)?.id);
    });

    it("prunes at most a bounded batch of expired runs per write", async () => {
      await sql`delete from db_client_history`;
      await sql`insert into db_client_history
      (user_id, environment_id, database, text, kinds, duration_ms, outcome, created_at)
      select ${TESTER}, ${ENV}, 'acme_qa', 'old ' || g, '{read}', 1, 'ok',
        now() - interval '100 days'
      from generate_series(1, ${svc.HISTORY_PRUNE_BATCH * 3}) g`;
      const expired = async () =>
        (
          await sql<{ n: number }[]>`select count(*)::int as n
          from db_client_history where created_at < now() - interval '90 days'`
        )[0]?.n;
      await run({ script: "select 'one'" });
      expect(await expired()).toBe(svc.HISTORY_PRUNE_BATCH * 2);
      await run({ script: "select 'two'" });
      await run({ script: "select 'three'" });
      expect(await expired()).toBe(0);
    });

    it("never lists a run past 90 days, even before it is pruned", async () => {
      await sql`delete from db_client_history`;
      await sql`insert into db_client_history
      (user_id, environment_id, database, text, kinds, duration_ms, outcome, created_at)
      values (${AUTHOR}, ${ENV}, 'acme_qa', 'ancient', '{read}', 1, 'ok',
        now() - interval '91 days')`;
      expect(
        (await svc.listHistoryFor(author, ENV, "acme_qa")).entries
      ).toEqual([]);
    });

    it("shows shared queries to the project's database:query holders only", async () => {
      const own = await svc.createSavedQueryFor(author, {
        environmentId: ENV,
        database: "acme_qa",
        name: "Mine",
        text: "select 'mine'",
        shared: false,
      });
      const shared = await svc.createSavedQueryFor(author, {
        environmentId: ENV,
        database: null,
        name: "Open orders",
        text: "select * from orders",
        shared: true,
      });
      await svc.createSavedQueryFor(outsider, {
        environmentId: OTHER_ENV,
        database: null,
        name: "Other project",
        text: "select 2",
        shared: true,
      });

      const forAuthor = await svc.listSavedQueriesFor(author, ENV);
      expect(forAuthor.map((q) => q.name).sort()).toEqual([
        "Mine",
        "Open orders",
      ]);
      expect(forAuthor.find((q) => q.id === own.id)).toMatchObject({
        mine: true,
        canEdit: true,
        canDelete: true,
        authorName: "Andi",
        environmentId: ENV,
        database: "acme_qa",
      });

      const forTester = await svc.listSavedQueriesFor(tester, ENV);
      expect(forTester.map((q) => q.name)).toEqual(["Open orders"]);
      expect(forTester[0]).toMatchObject({
        mine: false,
        canEdit: false,
        canDelete: false,
        authorName: "Andi",
      });

      expect(await refusal(svc.listSavedQueriesFor(viewer, ENV))).toMatchObject(
        {
          status: 403,
        }
      );
      expect(
        (await refusal(svc.listSavedQueriesFor(outsider, ENV))).status
      ).toBe(404);

      // Only the author edits; a shared one is read-only to the others, a
      // private one doesn't exist for them.
      expect(
        await refusal(svc.updateSavedQueryFor(tester, shared.id, { name: "X" }))
      ).toEqual({ status: 403, code: "dbClientSavedQueryReadOnly" });
      expect(
        (await refusal(svc.updateSavedQueryFor(tester, own.id, { name: "X" })))
          .status
      ).toBe(404);
      expect(await refusal(svc.deleteSavedQueryFor(tester, shared.id))).toEqual(
        { status: 403, code: "dbClientSavedQueryReadOnly" }
      );
      expect(
        await refusal(svc.updateSavedQueryFor(admin, shared.id, { text: "x" }))
      ).toEqual({ status: 403, code: "dbClientSavedQueryReadOnly" });
      // No existence oracle: someone who sees the project but lacks
      // database:query gets the same 404 for a private query as for none,
      // and the plain 403 for a shared one.
      expect(
        (await refusal(svc.updateSavedQueryFor(viewer, own.id, { name: "X" })))
          .status
      ).toBe(404);
      expect(
        (await refusal(svc.deleteSavedQueryFor(viewer, own.id))).status
      ).toBe(404);
      expect(
        await refusal(svc.updateSavedQueryFor(viewer, shared.id, { name: "X" }))
      ).toEqual({ status: 403, code: undefined });

      await svc.updateSavedQueryFor(author, shared.id, {
        name: "Open orders (v2)",
        shared: false,
      });
      expect(
        (await svc.listSavedQueriesFor(tester, ENV)).map((q) => q.name)
      ).toEqual([]);
      await svc.updateSavedQueryFor(author, shared.id, { shared: true });

      // An org admin may delete a shared query (someone who left), not a
      // private one.
      await svc.deleteSavedQueryFor(admin, shared.id);
      expect(
        (await svc.listSavedQueriesFor(author, ENV)).map((q) => q.name)
      ).toEqual(["Mine"]);
      expect(
        (await refusal(svc.deleteSavedQueryFor(admin, own.id))).status
      ).toBe(404);
      await svc.deleteSavedQueryFor(author, own.id);
      expect(await svc.listSavedQueriesFor(author, ENV)).toEqual([]);
    });

    it("caps the saved queries per user and project", async () => {
      await sql`delete from db_client_saved_queries`;
      await sql`insert into db_client_saved_queries
      (user_id, project_id, environment_id, name, text)
      select ${AUTHOR}, ${PROJECT}, ${ENV}, 'q' || g, 'select 1'
      from generate_series(1, ${svc.SAVED_QUERIES_PER_USER}) g`;
      expect(
        await refusal(
          svc.createSavedQueryFor(author, {
            environmentId: ENV,
            database: null,
            name: "One more",
            text: "select 1",
            shared: false,
          })
        )
      ).toEqual({ status: 409, code: "dbClientSavedQueryLimit" });
    });

    it("holds the cap under parallel creates", async () => {
      await sql`delete from db_client_saved_queries`;
      await sql`insert into db_client_saved_queries
      (user_id, project_id, environment_id, name, text)
      select ${AUTHOR}, ${PROJECT}, ${ENV}, 'q' || g, 'select 1'
      from generate_series(1, ${svc.SAVED_QUERIES_PER_USER - 2}) g`;
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, (_, i) =>
          svc.createSavedQueryFor(author, {
            environmentId: ENV,
            database: null,
            name: `Parallel ${i}`,
            text: "select 1",
            shared: false,
          })
        )
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
      for (const r of results.filter((r) => r.status === "rejected")) {
        expect(codeOf((r as PromiseRejectedResult).reason)).toBe(
          "dbClientSavedQueryLimit"
        );
      }
      const [held] = await sql<{ n: number }[]>`select count(*)::int as n
      from db_client_saved_queries where user_id = ${AUTHOR}`;
      expect(held?.n).toBe(svc.SAVED_QUERIES_PER_USER);
    });

    it("keeps a saved query when its environment goes", async () => {
      await sql`delete from db_client_saved_queries`;
      const q = await svc.createSavedQueryFor(outsider, {
        environmentId: OTHER_ENV,
        database: "acme_dev",
        name: "Survives",
        text: "select 1",
        shared: true,
      });
      await sql`delete from environments where id = ${OTHER_ENV}`;
      const [row] = await sql<
        { environment_id: string | null }[]
      >`select environment_id from db_client_saved_queries where id = ${q.id}`;
      expect(row?.environment_id).toBeNull();
    });
  }
);
