import { execFileSync, spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";

// Activity rows of issue edits, bulk actions, deletes and attachments, written
// by the real services against a real Postgres (the local menara-postgres
// container, a scratch database migrated with `menara migrate`, dropped
// afterwards). The job queue and object storage are mocked.
//
//   ISSUE_ACTIVITY_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/issue-activity-scratch.test.ts
const enabled = process.env.ISSUE_ACTIVITY_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "issue_activity_scratch";

const session = vi.hoisted(() => ({ user: { id: "", role: "admin" } }));
const storage = vi.hoisted(() => ({ deleted: [] as string[] }));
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
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: async () => {},
}));
vi.mock("@/lib/storage", () => ({
  deleteObject: async (key: string) => {
    storage.deleted.push(key);
  },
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

const ADMIN = "00000000-0000-7000-8000-00000000e001";
const ALICE = "00000000-0000-7000-8000-00000000e002";

describe.skipIf(!enabled)("issue activity on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  const ids = { project: "", env: "", parent: "" };
  let next = 100;

  const rowsFor = async (entityId: string) =>
    d
      .select()
      .from(schema.activityLog)
      .where(eq(schema.activityLog.entityId, entityId));
  const allRows = async (action: string) =>
    d
      .select()
      .from(schema.activityLog)
      .where(eq(schema.activityLog.action, action));
  const seed = async (
    values: Partial<typeof schema.issues.$inferInsert> = {}
  ) => {
    const number = next++;
    return one(
      await d
        .insert(schema.issues)
        .values({
          projectId: ids.project,
          number,
          title: `Issue ${number}`,
          createdById: ADMIN,
          ...values,
        })
        .returning()
    );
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
    await d.insert(schema.users).values([
      { id: ADMIN, name: "Admin", email: "admin@example.com", role: "admin" },
      {
        id: ALICE,
        name: "Alice Example",
        email: "alice@example.com",
        role: "admin",
      },
    ]);
    ids.project = one(
      await d
        .insert(schema.projects)
        .values({ name: "ACME Shop", key: "ACME" })
        .returning()
    ).id;
    ids.env = one(
      await d
        .insert(schema.environments)
        .values({ projectId: ids.project, name: "ACME dev", slug: "dev" })
        .returning()
    ).id;
    ids.parent = (await seed({ title: "Checkout epic" })).id;
    session.user = { id: ADMIN, role: "admin" };
  });

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  describe("updateIssue", () => {
    it("records issue.updated with from -> to, names and the parent key", async () => {
      const { updateIssue } = await import("@/server/services/issues");
      const issue = await seed({ title: "Old title", priority: "low" });
      const res = await updateIssue(issue.id, {
        title: "New title",
        description: "secret-looking body text",
        priority: "high",
        type: "bug",
        assigneeId: ALICE,
        environmentId: ids.env,
        parentId: ids.parent,
      });
      expect(res.success).toBe(true);
      const rows = await rowsFor(issue.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorId: ADMIN,
        action: "issue.updated",
        entityType: "issue",
        data: {
          key: `ACME-${issue.number}`,
          changed:
            "title,description,priority,type,assignee,environment,parent",
          titleFrom: "Old title",
          titleTo: "New title",
          descriptionChanged: "true",
          priorityFrom: "low",
          priorityTo: "high",
          assigneeFrom: "",
          assigneeTo: "Alice Example",
          environmentFrom: "",
          environmentTo: "ACME dev",
          parentFrom: "",
          parentTo: "ACME-100",
        },
      });
      expect(JSON.stringify(rows[0]?.data)).not.toContain("secret-looking");
    });

    it("writes both rows when status changes with other fields, and only status_changed for a status-only edit", async () => {
      const { updateIssue } = await import("@/server/services/issues");
      const both = await seed();
      await updateIssue(both.id, { status: "in_progress", priority: "urgent" });
      expect((await rowsFor(both.id)).map((r) => r.action).sort()).toEqual([
        "issue.status_changed",
        "issue.updated",
      ]);
      const only = await seed();
      await updateIssue(only.id, { status: "closed" });
      expect((await rowsFor(only.id)).map((r) => r.action)).toEqual([
        "issue.status_changed",
      ]);
    });

    it("writes nothing for an edit that changes no field", async () => {
      const { updateIssue } = await import("@/server/services/issues");
      const issue = await seed({ title: "Same" });
      await updateIssue(issue.id, { title: "Same" });
      expect(await rowsFor(issue.id)).toEqual([]);
    });

    it("shows the Jira key of a mirrored issue and keeps viaClient", async () => {
      const { accessScopeForUser } = await import("@/lib/access-scope");
      const { updateIssueFor } = await import("@/server/services/issues");
      const issue = await seed({ jiraKey: "PUB-77", jiraIssueId: "90077" });
      await updateIssueFor(
        await accessScopeForUser(ADMIN),
        issue.id,
        { priority: "low", assigneeId: null },
        {
          channel: "mcp" as const,
          client: "Acme Agent",
          clientId: "https://example.com/agent",
        }
      );
      const [row] = await rowsFor(issue.id);
      expect(row?.data).toMatchObject({
        key: "PUB-77",
        viaClient: "Acme Agent",
        viaClientId: "https://example.com/agent",
      });
    });
  });

  describe("bulk actions", () => {
    it("bulkSetStatus records one row with the keys, count and status", async () => {
      const { bulkSetStatus } = await import("@/server/services/issues");
      const a = await seed();
      const b = await seed({ jiraKey: "PUB-5", jiraIssueId: "90005" });
      const before = (await allRows("issue.bulkStatusChanged")).length;
      expect(await bulkSetStatus([a.id, b.id], "in_progress")).toEqual({
        success: true,
      });
      const rows = await allRows("issue.bulkStatusChanged");
      expect(rows).toHaveLength(before + 1);
      expect(rows.at(-1)).toMatchObject({
        actorId: ADMIN,
        data: {
          keys: `ACME-${a.number}, PUB-5`,
          count: 2,
          status: "in_progress",
        },
      });
    });

    it("bulkSetAssignee records only the issues that changed, and an unassign", async () => {
      const { bulkSetAssignee } = await import("@/server/services/issues");
      const a = await seed({ assigneeId: ALICE });
      const b = await seed();
      await bulkSetAssignee([a.id, b.id], ALICE);
      let rows = await allRows("issue.bulkAssigned");
      expect(rows.at(-1)?.data).toEqual({
        keys: `ACME-${b.number}`,
        count: 1,
        assignee: "Alice Example",
        assigneeId: ALICE,
      });
      await bulkSetAssignee([a.id, b.id], null);
      rows = await allRows("issue.bulkAssigned");
      expect(rows.at(-1)?.data).toEqual({
        keys: `ACME-${a.number}, ACME-${b.number}`,
        count: 2,
        assignee: "",
      });
      // Nothing left to change: no row.
      const count = rows.length;
      await bulkSetAssignee([a.id, b.id], null);
      expect((await allRows("issue.bulkAssigned")).length).toBe(count);
    });

    it("bulk cores for a scope stamp the client on their one row", async () => {
      const { accessScopeForUser } = await import("@/lib/access-scope");
      const { bulkSetAssigneeFor, bulkSetStatusFor } = await import(
        "@/server/services/issues"
      );
      const scope = await accessScopeForUser(ADMIN);
      const via = {
        channel: "mcp" as const,
        client: "Test Agent",
        clientId: "https://example.com/agent",
      };
      const a = await seed();
      const b = await seed();
      const statusRows = (await allRows("issue.bulkStatusChanged")).length;
      expect(
        await bulkSetStatusFor(scope, [a.id, b.id], "in_progress", via)
      ).toEqual({
        success: true,
      });
      const status = await allRows("issue.bulkStatusChanged");
      expect(status).toHaveLength(statusRows + 1);
      expect(status.at(-1)).toMatchObject({
        actorId: ADMIN,
        data: {
          count: 2,
          status: "in_progress",
          viaClient: "Test Agent",
          viaClientId: "https://example.com/agent",
        },
      });
      const assignedRows = (await allRows("issue.bulkAssigned")).length;
      await bulkSetAssigneeFor(scope, [a.id, b.id], ALICE, via);
      const assigned = await allRows("issue.bulkAssigned");
      expect(assigned).toHaveLength(assignedRows + 1);
      expect(assigned.at(-1)?.data).toMatchObject({
        count: 2,
        assigneeId: ALICE,
        viaClient: "Test Agent",
        viaClientId: "https://example.com/agent",
      });
    });

    it("bulk cores refuse the whole set when one project lacks issue:write", async () => {
      const { ForbiddenError } = await import("@/lib/access-scope");
      const { bulkSetAssigneeFor, bulkSetStatusFor } = await import(
        "@/server/services/issues"
      );
      const other = one(
        await d
          .insert(schema.projects)
          .values({ name: "Other Shop", key: "OTHR" })
          .returning()
      ).id;
      const a = await seed({ status: "open", assigneeId: null });
      const b = await seed({
        projectId: other,
        status: "open",
        assigneeId: null,
      });
      // issue:write on the first project only; the second is read-only.
      const scope = {
        userId: ADMIN,
        orgRole: "admin" as const,
        seesAllProjects: false,
        projectRoles: {
          [ids.project]: "engineer" as const,
          [other]: "viewer" as const,
        },
      };
      const statusRows = (await allRows("issue.bulkStatusChanged")).length;
      const assignedRows = (await allRows("issue.bulkAssigned")).length;
      await expect(
        bulkSetStatusFor(scope, [a.id, b.id], "in_progress")
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        bulkSetAssigneeFor(scope, [a.id, b.id], ALICE)
      ).rejects.toBeInstanceOf(ForbiddenError);
      for (const id of [a.id, b.id]) {
        const row = one(
          await d.select().from(schema.issues).where(eq(schema.issues.id, id))
        );
        expect(row.status).toBe("open");
        expect(row.assigneeId).toBeNull();
      }
      expect((await allRows("issue.bulkStatusChanged")).length).toBe(
        statusRows
      );
      expect((await allRows("issue.bulkAssigned")).length).toBe(assignedRows);
    });

    it("bulkDeleteIssues records the keys and titles read before the delete", async () => {
      const { bulkDeleteIssues } = await import("@/server/services/issues");
      const a = await seed({ title: "Gone one" });
      const b = await seed({ title: "Gone two" });
      await bulkDeleteIssues([a.id, b.id]);
      const rows = await allRows("issue.bulkDeleted");
      expect(rows.at(-1)).toMatchObject({
        actorId: ADMIN,
        data: {
          keys: `ACME-${a.number}, ACME-${b.number}`,
          count: 2,
          titles: "Gone one, Gone two",
        },
      });
    });

    it("bulkDeleteIssues leaves the titles out above 20 issues", async () => {
      const { bulkDeleteIssues } = await import("@/server/services/issues");
      const many = await Promise.all(
        Array.from({ length: 21 }, () => seed({ title: "Bulk victim" }))
      );
      await bulkDeleteIssues(many.map((i) => i.id));
      const data = (await allRows("issue.bulkDeleted")).at(-1)?.data as Record<
        string,
        string | number
      >;
      expect(data.count).toBe(21);
      expect("titles" in data).toBe(false);
      expect(String(data.keys).length).toBeLessThanOrEqual(201);
    });
  });

  describe("deleteIssue", () => {
    it("records the key, title and project read before the delete", async () => {
      const { deleteIssue } = await import("@/server/services/issues");
      const issue = await seed({
        title: "Doomed",
        jiraKey: "PUB-9",
        jiraIssueId: "90009",
      });
      expect(await deleteIssue(issue.id)).toEqual({ success: true });
      const [row] = await rowsFor(issue.id);
      expect(row).toMatchObject({
        actorId: ADMIN,
        action: "issue.deleted",
        entityType: "issue",
        data: { key: "PUB-9", title: "Doomed", project: "ACME Shop" },
      });
    });
  });

  describe("attachments", () => {
    it("records an upload without the storage key or bytes", async () => {
      const { recordIssueAttachmentUploaded } = await import(
        "@/server/services/issue-attachments"
      );
      const issue = await seed();
      await recordIssueAttachmentUploaded({
        actorId: ADMIN,
        issueId: issue.id,
        attachmentId: "00000000-0000-7000-8000-00000000a001",
        filename: "trace.log",
        mime: "text/plain",
        sizeBytes: 2048,
      });
      const [row] = await rowsFor(issue.id);
      expect(row).toMatchObject({
        action: "issue.attachmentUploaded",
        data: {
          key: `ACME-${issue.number}`,
          filename: "trace.log",
          mime: "text/plain",
          sizeBytes: 2048,
          attachmentId: "00000000-0000-7000-8000-00000000a001",
        },
      });
    });

    it("records a delete and never the storage key", async () => {
      const { deleteIssueAttachment } = await import(
        "@/server/services/issue-attachments"
      );
      const issue = await seed();
      const att = one(
        await d
          .insert(schema.issueAttachments)
          .values({
            issueId: issue.id,
            storageKey: "issues/very-private-key",
            filename: "shot.png",
            mime: "image/png",
            sizeBytes: 10,
            uploadedById: ADMIN,
          })
          .returning()
      );
      expect(await deleteIssueAttachment(att.id)).toEqual({ success: true });
      expect(storage.deleted).toContain("issues/very-private-key");
      const [row] = await rowsFor(issue.id);
      expect(row).toMatchObject({
        action: "issue.attachmentDeleted",
        data: {
          key: `ACME-${issue.number}`,
          filename: "shot.png",
          attachmentId: att.id,
        },
      });
      expect(JSON.stringify(row)).not.toContain("very-private-key");
    });
  });
});
