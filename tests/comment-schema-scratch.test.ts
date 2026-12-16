import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "@/lib/db/schema";

// Comment replies, origin and reactions schema against a real Postgres: reply
// parent set null on delete, reaction uniqueness (Menara users and external
// Jira accounts), the author check, the origin default and its backfill. Same
// setup as issue-writes-scratch.test.ts: the local menara-postgres container
// and a scratch database migrated with `menara migrate`, dropped afterwards.
//
//   COMMENTS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/comment-schema-scratch.test.ts
const enabled = process.env.COMMENTS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "comment_schema_scratch";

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

// The backfill statement of the migration that adds issue_comments.origin.
function backfillSql() {
  const folder = readdirSync("drizzle").find((n) =>
    n.endsWith("_comment_threads_reactions")
  );
  if (!folder) throw new Error("migration folder not found");
  const sql = readFileSync(`drizzle/${folder}/migration.sql`, "utf8");
  const statement = sql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .find((s) => /^update\s+"?issue_comments"?/i.test(s));
  if (!statement) throw new Error("backfill statement not found");
  return statement;
}

const ADMIN = "00000000-0000-7000-8000-00000000e001";

describe.skipIf(!enabled)("comment schema on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let issueId = "";

  const comment = async (
    values: Partial<typeof schema.issueComments.$inferInsert> = {}
  ) =>
    one(
      await d
        .insert(schema.issueComments)
        .values({ issueId, authorId: ADMIN, body: "hello", ...values })
        .returning()
    );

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
    const project = one(
      await d
        .insert(schema.projects)
        .values({ name: "ACME", key: "ACME" })
        .returning()
    );
    issueId = one(
      await d
        .insert(schema.issues)
        .values({
          projectId: project.id,
          number: 1,
          title: "Issue",
          createdById: ADMIN,
        })
        .returning()
    ).id;
  });

  afterAll(async () => {
    await client?.end();
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("nulls a reply's parent when the root is deleted", async () => {
    const root = await comment();
    const reply = await comment({ parentId: root.id });
    await d
      .delete(schema.issueComments)
      .where(eq(schema.issueComments.id, root.id));
    const row = one(
      await d
        .select()
        .from(schema.issueComments)
        .where(eq(schema.issueComments.id, reply.id))
    );
    expect(row.parentId).toBeNull();
  });

  it("defaults origin to menara and rejects unknown origins", async () => {
    expect((await comment()).origin).toBe("menara");
    await expect(comment({ origin: "other" as "menara" })).rejects.toThrow();
  });

  it("allows one reaction per (comment, user, emoji)", async () => {
    const target = await comment();
    await d
      .insert(schema.issueCommentReactions)
      .values({ commentId: target.id, userId: ADMIN, emoji: "👍" });
    await expect(
      d
        .insert(schema.issueCommentReactions)
        .values({ commentId: target.id, userId: ADMIN, emoji: "👍" })
    ).rejects.toThrow();
    await d
      .insert(schema.issueCommentReactions)
      .values({ commentId: target.id, userId: ADMIN, emoji: "🎉" });
  });

  it("allows external reactions by Jira account, once per emoji", async () => {
    const target = await comment();
    const values = {
      commentId: target.id,
      jiraAccountId: "acct-1",
      displayName: "Jane Example",
      emoji: "👍",
    };
    await d.insert(schema.issueCommentReactions).values(values);
    await expect(
      d.insert(schema.issueCommentReactions).values(values)
    ).rejects.toThrow();
  });

  it("rejects a reaction with neither user nor Jira account", async () => {
    const target = await comment();
    await expect(
      d
        .insert(schema.issueCommentReactions)
        .values({ commentId: target.id, emoji: "👍" })
    ).rejects.toThrow();
  });

  it("deletes reactions with their comment", async () => {
    const target = await comment();
    await d
      .insert(schema.issueCommentReactions)
      .values({ commentId: target.id, userId: ADMIN, emoji: "👀" });
    await d
      .delete(schema.issueComments)
      .where(eq(schema.issueComments.id, target.id));
    expect(
      await d
        .select()
        .from(schema.issueCommentReactions)
        .where(eq(schema.issueCommentReactions.commentId, target.id))
    ).toHaveLength(0);
  });

  it("adds a nullable jira_account_checked_at to users", async () => {
    const user = one(
      await d.select().from(schema.users).where(eq(schema.users.id, ADMIN))
    );
    expect(user.jiraAccountCheckedAt).toBeNull();
  });

  it("backfills origin jira on rows with a Jira comment id only", async () => {
    const remote = await comment({ jiraCommentId: "20001" });
    const local = await comment();
    // Simulate rows that predate the column.
    await client`update issue_comments set origin = 'menara'`;
    await client.unsafe(backfillSql());
    const rows = await d.select().from(schema.issueComments);
    expect(rows.find((r) => r.id === remote.id)?.origin).toBe("jira");
    expect(rows.find((r) => r.id === local.id)?.origin).toBe("menara");
  });
});
