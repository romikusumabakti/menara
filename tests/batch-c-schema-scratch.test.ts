import { execFileSync, spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "@/lib/db/schema";

// Batch C schema against a real Postgres: comment edit/delete/push state,
// comment attachments (draft state, cascade) and the issue_events table.
//
//   BATCH_C_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/batch-c-schema-scratch.test.ts
const enabled = process.env.BATCH_C_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "batch_c_schema_scratch";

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

describe.skipIf(!enabled)("batch C schema on Postgres", () => {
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

  const attachment = async (
    values: Partial<typeof schema.issueAttachments.$inferInsert> = {}
  ) =>
    one(
      await d
        .insert(schema.issueAttachments)
        .values({
          issueId,
          storageKey: `k-${crypto.randomUUID()}`,
          filename: "a.png",
          mime: "image/png",
          sizeBytes: 1,
          ...values,
        })
        .returning()
    );

  const event = (
    values: Partial<typeof schema.issueEvents.$inferInsert> = {}
  ) =>
    d
      .insert(schema.issueEvents)
      .values({
        issueId,
        field: "status",
        at: new Date(),
        source: "menara",
        ...values,
      })
      .returning();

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

  it("defaults the new comment columns to null", async () => {
    const row = await comment();
    expect(row.editedAt).toBeNull();
    expect(row.deletedAt).toBeNull();
    expect(row.pushState).toBeNull();
    expect(row.pushError).toBeNull();
  });

  it("rejects an unknown push_state", async () => {
    await expect(
      comment({ pushState: "other" as "pending" })
    ).rejects.toThrow();
    expect((await comment({ pushState: "failed" })).pushState).toBe("failed");
  });

  it("defaults attachments to attached with no comment", async () => {
    const row = await attachment();
    expect(row.state).toBe("attached");
    expect(row.commentId).toBeNull();
    expect(row.jiraAttachmentId).toBeNull();
    await expect(attachment({ state: "other" as "draft" })).rejects.toThrow();
  });

  it("deletes a comment's attachments with it", async () => {
    const target = await comment();
    const row = await attachment({ commentId: target.id, state: "draft" });
    await d
      .delete(schema.issueComments)
      .where(eq(schema.issueComments.id, target.id));
    expect(
      await d
        .select()
        .from(schema.issueAttachments)
        .where(eq(schema.issueAttachments.id, row.id))
    ).toHaveLength(0);
  });

  it("rejects an unknown event source", async () => {
    await expect(event({ source: "other" as "menara" })).rejects.toThrow();
  });

  it("rejects a duplicate (issue_id, jira_changelog_id, field)", async () => {
    await event({ jiraChangelogId: "9001", field: "status", source: "jira" });
    await expect(
      event({ jiraChangelogId: "9001", field: "status", source: "jira" })
    ).rejects.toThrow();
    await event({ jiraChangelogId: "9001", field: "title", source: "jira" });
  });

  it("keeps the same changelog id on two issues apart", async () => {
    // Changelog ids are per Jira site; two connections can repeat one.
    const project = one(await d.select().from(schema.projects));
    const other = one(
      await d
        .insert(schema.issues)
        .values({
          projectId: project.id,
          number: 3,
          title: "Other site",
          createdById: ADMIN,
        })
        .returning()
    );
    await event({ jiraChangelogId: "9100", field: "status", source: "jira" });
    await event({
      issueId: other.id,
      jiraChangelogId: "9100",
      field: "status",
      source: "jira",
    });
    expect(
      await d
        .select()
        .from(schema.issueEvents)
        .where(eq(schema.issueEvents.jiraChangelogId, "9100"))
    ).toHaveLength(2);
  });

  it("allows many events without a changelog id", async () => {
    await event();
    await event();
  });

  it("deletes events with their issue", async () => {
    const project = one(await d.select().from(schema.projects));
    const other = one(
      await d
        .insert(schema.issues)
        .values({
          projectId: project.id,
          number: 2,
          title: "Other",
          createdById: ADMIN,
        })
        .returning()
    );
    await event({ issueId: other.id });
    await d.delete(schema.issues).where(eq(schema.issues.id, other.id));
    expect(
      await d
        .select()
        .from(schema.issueEvents)
        .where(eq(schema.issueEvents.issueId, other.id))
    ).toHaveLength(0);
  });
});
