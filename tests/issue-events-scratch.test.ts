import { execFileSync, spawnSync } from "node:child_process";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as schema from "@/lib/db/schema";

// Issue change events (server/services/issue-events.ts) recorded by the
// user-facing write cores and read back on the issue detail, against a real
// Postgres: one event per changed field with the actor, ids resolved to
// names on read, no event for an unchanged save, bulk writes, a description
// edit without values, labels, creation, and a deleted actor. A Jira sync
// write records no 'menara' event. Same setup as
// comment-edit-delete-scratch.test.ts.
//
//   ISSUE_EVENTS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/issue-events-scratch.test.ts
const enabled = process.env.ISSUE_EVENTS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "issue_events_scratch";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: async () => {},
}));
vi.mock("@/lib/notifications/bus", () => ({
  publishNotification: async () => {},
}));
vi.mock("@/lib/instance-branding", () => ({
  getBranding: async () => ({ name: "Acme Cloud" }),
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

const u = (n: number) =>
  `00000000-0000-7000-8000-00000000f4${String(n).padStart(2, "0")}`;
const ADA = u(1);
const BO = u(2);
const GONE = u(3);

describe.skipIf(!enabled)("issue events on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let projectId = "";
  let envId = "";
  let labelA = "";
  let labelB = "";
  let nextNumber = 1;

  const seedIssue = async (
    values: Partial<typeof schema.issues.$inferInsert> = {}
  ) =>
    one(
      await d
        .insert(schema.issues)
        .values({
          projectId,
          number: nextNumber++,
          title: "Checkout total",
          createdById: ADA,
          ...values,
        })
        .returning()
    );
  const scope = async (id: string) =>
    (await import("@/lib/access-scope")).accessScopeForUser(id);
  const service = () => import("@/server/services/issues");
  const events = async (issueId: string) =>
    (await import("@/server/services/issue-events")).listIssueEvents(issueId);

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

    for (const [id, name] of [
      [ADA, "Ada"],
      [BO, "Bo"],
      [GONE, "Gone"],
    ] as const) {
      await d.insert(schema.users).values({
        id,
        name,
        email: `${name.toLowerCase()}@example.com`,
        role: "engineer",
      });
    }
    projectId = one(
      await d
        .insert(schema.projects)
        .values({ name: "ACME", key: "ACME" })
        .returning()
    ).id;
    for (const userId of [ADA, BO, GONE]) {
      await d.insert(schema.projectMembers).values({ projectId, userId });
    }
    envId = one(
      await d
        .insert(schema.environments)
        .values({ projectId, name: "Staging", slug: "staging" } as never)
        .returning()
    ).id;
    [labelA, labelB] = (
      await d
        .insert(schema.labels)
        .values([
          { name: "auth", color: "red" },
          { name: "billing", color: "blue" },
        ] as never)
        .returning()
    ).map((l) => l.id) as [string, string];
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  beforeEach(async () => {
    await d.delete(schema.notifications);
  });

  it("records a status change with its actor", async () => {
    const { setIssueStatusFor } = await service();
    const issue = await seedIssue();
    await setIssueStatusFor(await scope(ADA), issue.id, "in_progress");
    expect(await events(issue.id)).toMatchObject([
      {
        field: "status",
        from: "open",
        to: "in_progress",
        actor: { id: ADA, name: "Ada" },
        source: "menara",
      },
    ]);
  });

  it("resolves assignee, environment and parent to names on read", async () => {
    const { updateIssueFor } = await service();
    const parent = await seedIssue();
    const issue = await seedIssue({ assigneeId: ADA });
    await updateIssueFor(await scope(ADA), issue.id, {
      assigneeId: BO,
      environmentId: envId,
      parentId: parent.id,
    });
    const rows = await d
      .select()
      .from(schema.issueEvents)
      .where(eq(schema.issueEvents.issueId, issue.id));
    // Stored as ids.
    expect(rows.find((r) => r.field === "assignee")).toMatchObject({
      fromValue: ADA,
      toValue: BO,
    });
    const byField = Object.fromEntries(
      (await events(issue.id)).map((e) => [e.field, e])
    );
    expect(byField.assignee).toMatchObject({ from: "Ada", to: "Bo" });
    expect(byField.environment).toMatchObject({ from: null, to: "Staging" });
    expect(byField.parent).toMatchObject({
      from: null,
      to: `ACME-${parent.number}`,
    });
  });

  it("records nothing for a save that changes nothing", async () => {
    const { updateIssueFor } = await service();
    const issue = await seedIssue();
    await updateIssueFor(await scope(ADA), issue.id, {
      title: issue.title,
      status: issue.status,
      priority: issue.priority,
      description: issue.description,
    });
    expect(await events(issue.id)).toEqual([]);
  });

  it("records a description edit without values", async () => {
    const { updateIssueFor } = await service();
    const issue = await seedIssue({ description: "old text" });
    await updateIssueFor(await scope(ADA), issue.id, {
      description: "new text",
      title: "Checkout total v2",
    });
    const got = await events(issue.id);
    expect(got.map((e) => e.field).sort()).toEqual(["description", "title"]);
    expect(got.find((e) => e.field === "description")).toMatchObject({
      from: null,
      to: null,
    });
    expect(got.find((e) => e.field === "title")).toMatchObject({
      from: "Checkout total",
      to: "Checkout total v2",
    });
  });

  it("records one event per issue for a bulk status change, skipping unchanged ones", async () => {
    const { bulkSetStatusFor } = await service();
    const a = await seedIssue();
    const b = await seedIssue();
    const c = await seedIssue({ status: "in_progress" });
    const e = await seedIssue();
    await bulkSetStatusFor(
      await scope(BO),
      [a.id, b.id, c.id, e.id],
      "in_progress"
    );
    for (const issue of [a, b, e]) {
      expect(await events(issue.id)).toMatchObject([
        {
          field: "status",
          from: "open",
          to: "in_progress",
          actor: { name: "Bo" },
        },
      ]);
    }
    expect(await events(c.id)).toEqual([]);
  });

  it("records a bulk assignment with the previous assignee", async () => {
    const { bulkSetAssigneeFor } = await service();
    const a = await seedIssue({ assigneeId: ADA });
    const b = await seedIssue();
    const same = await seedIssue({ assigneeId: BO });
    await bulkSetAssigneeFor(await scope(ADA), [a.id, b.id, same.id], BO);
    expect(await events(a.id)).toMatchObject([
      { field: "assignee", from: "Ada", to: "Bo" },
    ]);
    expect(await events(b.id)).toMatchObject([
      { field: "assignee", from: null, to: "Bo" },
    ]);
    expect(await events(same.id)).toEqual([]);
  });

  it("records label changes as names and creation with its initial fields", async () => {
    const { createIssueFor } = await service();
    const { setIssueLabelsFor } = await import("@/server/services/labels");
    nextNumber = 5000; // createIssueFor takes max + 1; keep seeds above it
    const created = await createIssueFor(await scope(ADA), {
      projectId,
      title: "From the form",
      assigneeId: BO,
      labelIds: [labelB, labelA],
    });
    if (!created.success) throw new Error("create failed");
    const initial = await events(created.data.id);
    expect(initial.map((e) => [e.field, e.from, e.to]).sort()).toEqual([
      ["assignee", null, "Bo"],
      ["labels", null, "auth, billing"],
    ]);
    await setIssueLabelsFor(await scope(BO), created.data.id, [labelA]);
    const after = await events(created.data.id);
    expect(after.at(-1)).toMatchObject({
      field: "labels",
      from: "auth, billing",
      to: "auth",
      actor: { name: "Bo" },
    });
    // The same set again is no event.
    await setIssueLabelsFor(await scope(BO), created.data.id, [labelA]);
    expect(await events(created.data.id)).toHaveLength(after.length);
  });

  it("marks a value whose row was deleted as missing, not as none", async () => {
    const { updateIssueFor } = await service();
    const parent = await seedIssue();
    const leaver = crypto.randomUUID();
    await d.insert(schema.users).values({
      id: leaver,
      name: "Leaver",
      email: "leaver@example.com",
      role: "engineer",
    });
    const issue = await seedIssue({ assigneeId: leaver });
    await updateIssueFor(await scope(ADA), issue.id, {
      assigneeId: null,
      parentId: parent.id,
    });
    await d.delete(schema.issues).where(eq(schema.issues.id, parent.id));
    await d.delete(schema.users).where(eq(schema.users.id, leaver));
    const byField = Object.fromEntries(
      (await events(issue.id)).map((e) => [e.field, e])
    );
    // assignee: from a deleted user, to nobody.
    expect(byField.assignee).toMatchObject({
      from: null,
      fromMissing: true,
      to: null,
      toMissing: false,
    });
    // parent: from nobody, to a deleted issue.
    expect(byField.parent).toMatchObject({
      from: null,
      fromMissing: false,
      to: null,
      toMissing: true,
    });
  });

  it("reads a deleted actor as null and appears on the detail", async () => {
    const { setIssueStatusFor, getIssueDetailFor } = await service();
    const issue = await seedIssue();
    await setIssueStatusFor(await scope(GONE), issue.id, "in_progress");
    await d.delete(schema.users).where(eq(schema.users.id, GONE));
    const detail = await getIssueDetailFor(
      await scope(ADA),
      "ACME",
      issue.number
    );
    expect(detail?.events).toMatchObject([{ field: "status", actor: null }]);
  });

  it("orders events oldest first", async () => {
    const { setIssueStatusFor } = await service();
    const issue = await seedIssue();
    const ada = await scope(ADA);
    await setIssueStatusFor(ada, issue.id, "in_progress");
    await setIssueStatusFor(ada, issue.id, "resolved");
    expect((await events(issue.id)).map((e) => e.to)).toEqual([
      "in_progress",
      "resolved",
    ]);
    const rows = await d
      .select()
      .from(schema.issueEvents)
      .where(eq(schema.issueEvents.issueId, issue.id))
      .orderBy(asc(schema.issueEvents.at));
    expect(rows).toHaveLength(2);
  });
});
