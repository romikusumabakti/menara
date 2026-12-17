import { execFileSync, spawnSync } from "node:child_process";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as schema from "@/lib/db/schema";

// The Jira changelog import (lib/jira/changelog.ts) and its backfill
// (lib/jira/changelog-backfill.ts) against a real Postgres, with Jira stubbed
// at fetch: a sweep stores the changelog as 'jira' events, a re-read adds
// nothing, a Menara change pushed and pulled back leaves exactly one event,
// and the backfill resumes after the issue it last finished.
//
//   JIRA_CHANGELOG_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/jira-changelog-scratch.test.ts
const enabled = process.env.JIRA_CHANGELOG_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "jira_changelog_scratch";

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

const ADA = "00000000-0000-7000-8000-00000000c701";
const OWNER = "acc-bot";
const SITE = "https://acme.example.com";

type RawEntry = {
  id: string;
  author?: { accountId: string; displayName?: string };
  created: string;
  items: Record<string, string | null>[];
};

const statusItem = (to: string, toName: string) => ({
  field: "status",
  fieldId: "status",
  fieldtype: "jira",
  from: "1",
  fromString: "To Do",
  to,
  toString: toName,
});

describe.skipIf(!enabled)("Jira changelog import on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let projectId = "";
  let nextNumber = 1;
  // Remote issue id → its changelog; ids in `failing` answer 400 once, in
  // `throttled` 429 (Retry-After 0) until removed, in `garbled` a body that
  // does not parse.
  let changelogs = new Map<string, RawEntry[]>();
  let failing = new Set<string>();
  let throttled = new Set<string>();
  let garbled = new Set<string>();
  let requested: string[] = [];
  // How many `/myself` calls answer 400 before one succeeds.
  let myselfFailures = 0;
  let myselfCalls = 0;
  // What `/search/jql` returns (the sweep).
  let searchIssues: unknown[] = [];

  const seedIssue = async (jiraIssueId: string) =>
    one(
      await d
        .insert(schema.issues)
        .values({
          projectId,
          number: nextNumber++,
          title: "Checkout total",
          createdById: ADA,
          jiraIssueId,
          jiraKey: `ACME-${nextNumber}`,
        })
        .returning()
    );
  const jiraEvents = (issueId: string) =>
    d
      .select()
      .from(schema.issueEvents)
      .where(eq(schema.issueEvents.issueId, issueId))
      .orderBy(schema.issueEvents.at);

  const stubJira = () =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        const path = url.pathname.replace("/rest/api/3", "");
        if (path === "/myself") {
          myselfCalls++;
          if (myselfFailures > 0) {
            myselfFailures--;
            return new Response("bad", { status: 400 });
          }
          return Response.json({ accountId: OWNER });
        }
        if (path === "/search/jql")
          return Response.json({ issues: searchIssues, isLast: true });
        if (path === "/user/search") return Response.json([]);
        const m = /^\/issue\/(\d+)\/(changelog|comment)$/.exec(path);
        if (m?.[2] === "comment")
          return Response.json({ comments: [], total: 0 });
        if (m?.[2] === "changelog" && m[1]) {
          requested.push(m[1]);
          if (failing.delete(m[1])) return new Response("bad", { status: 400 });
          if (throttled.has(m[1])) {
            return new Response("slow down", {
              status: 429,
              headers: { "Retry-After": "0" },
            });
          }
          if (garbled.has(m[1])) return Response.json({ values: "nope" });
          const values = changelogs.get(m[1]) ?? [];
          return Response.json({
            startAt: 0,
            maxResults: 100,
            total: values.length,
            isLast: true,
            values,
          });
        }
        return new Response("not found", { status: 404 });
      })
    );

  const link = async () =>
    one(
      await d
        .select()
        .from(schema.jiraProjectLinks)
        .where(eq(schema.jiraProjectLinks.projectId, projectId))
    );
  const context = async () => {
    const sync = await import("@/lib/jira/sync");
    const { JiraClient } = await import("@/lib/jira/client");
    const resolved = await sync.resolveLink(projectId);
    if (!resolved) throw new Error("not linked");
    return sync.createContext(
      projectId,
      resolved.link,
      new JiraClient(resolved.credentials)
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

    await d.insert(schema.users).values({
      id: ADA,
      name: "Ada",
      email: "ada@example.com",
      role: "engineer",
      jiraAccountId: "acc-ada",
    });
    projectId = one(
      await d
        .insert(schema.projects)
        .values({ name: "ACME", key: "ACME" })
        .returning()
    ).id;
    const { encryptSecret } = await import("@/lib/secrets");
    const connection = one(
      await d
        .insert(schema.jiraConnections)
        .values({
          name: "ACME Jira",
          baseUrl: SITE,
          flavor: "cloud",
          email: "bot@example.com",
          apiToken: encryptSecret("not-a-real-token"),
          webhookSecret: "secret",
        })
        .returning()
    );
    await d.insert(schema.jiraProjectLinks).values({
      projectId,
      connectionId: connection.id,
      jiraProjectKey: "ACME",
      statusMap: [
        {
          id: "3",
          name: "In Progress",
          category: "indeterminate",
          status: "in_progress",
          isDefault: true,
        },
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  beforeEach(async () => {
    changelogs = new Map();
    failing = new Set();
    throttled = new Set();
    garbled = new Set();
    requested = [];
    myselfFailures = 0;
    myselfCalls = 0;
    searchIssues = [];
    stubJira();
    await d.delete(schema.issues);
    await d
      .update(schema.jiraProjectLinks)
      .set({ changelogBackfillCursor: null, changelogBackfilledAt: null });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("stores a swept issue's changelog once, however often it is re-read", async () => {
    const sync = await import("@/lib/jira/sync");
    const issue = await seedIssue("10001");
    changelogs.set("10001", [
      {
        id: "20001",
        author: { accountId: "acc-ada", displayName: "Ada" },
        created: "2026-03-01T10:00:00.000+0000",
        items: [statusItem("3", "In Progress")],
      },
    ]);
    const remote = (updated: string) =>
      ({
        id: "10001",
        key: "ACME-1",
        fields: { summary: "Checkout total", description: null, updated },
      }) as never;

    const ctx = await context();
    await sync.applyRemoteIssue(ctx, remote("2026-03-01T10:00:00.000+0000"));
    // A newer revision re-reads the changelog: the stored entry stays single,
    // the new one is added.
    changelogs.get("10001")?.push({
      id: "20002",
      author: { accountId: "acc-zed", displayName: "Zed Example" },
      created: "2026-03-01T11:00:00.000+0000",
      items: [
        {
          field: "summary",
          fieldId: "summary",
          fieldtype: "jira",
          fromString: "Checkout total",
          toString: "Checkout sum",
        },
      ],
    });
    await sync.applyRemoteIssue(ctx, remote("2026-03-01T11:00:00.000+0000"));
    await sync.applyRemoteIssue(
      { ...ctx, full: true },
      remote("2026-03-01T11:00:00.000+0000")
    );

    const rows = await jiraEvents(issue.id);
    expect(
      rows.map((r) => [
        r.field,
        r.fromValue,
        r.toValue,
        r.actorId,
        r.actorName,
        r.source,
      ])
    ).toEqual([
      ["status", "To Do", "In Progress", ADA, "Ada", "jira"],
      ["title", "Checkout total", "Checkout sum", null, "Zed Example", "jira"],
    ]);
  });

  it("leaves exactly one event after a Menara change is pushed and pulled back", async () => {
    const { recordIssueEvents } = await import(
      "@/server/services/issue-events"
    );
    const { importIssueChangelog } = await import("@/lib/jira/changelog");
    const { db } = await import("@/lib/db");
    const issue = await seedIssue("10002");
    await recordIssueEvents(
      db,
      issue.id,
      ADA,
      [{ field: "status", from: "open", to: "in_progress" }],
      "menara"
    );
    const [menara] = await jiraEvents(issue.id);
    const pushed = new Date((menara?.at ?? new Date()).getTime() + 30_000);
    changelogs.set("10002", [
      {
        id: "20010",
        author: { accountId: OWNER, displayName: "Acme Bot" },
        created: pushed.toISOString(),
        items: [statusItem("3", "In Progress")],
      },
    ]);

    await importIssueChangelog(await context(), issue.id, "10002");
    expect((await jiraEvents(issue.id)).map((r) => r.source)).toEqual([
      "menara",
    ]);

    // The same change by a person in Jira is news.
    changelogs.get("10002")?.push({
      id: "20011",
      author: { accountId: "acc-ada", displayName: "Ada" },
      created: pushed.toISOString(),
      items: [statusItem("3", "In Progress")],
    });
    await importIssueChangelog(await context(), issue.id, "10002");
    expect((await jiraEvents(issue.id)).map((r) => r.source)).toEqual([
      "menara",
      "jira",
    ]);
  });

  it("applies the issue and links its parent when the changelog fails", async () => {
    const sync = await import("@/lib/jira/sync");
    const parent = await seedIssue("10030");
    const child = await seedIssue("10031");
    failing.add("10031");
    searchIssues = [
      {
        id: "10031",
        key: "ACME-31",
        fields: {
          summary: "Child",
          description: null,
          updated: "2026-03-02T10:00:00.000+0000",
          parent: { id: "10030", key: "ACME-30" },
        },
      },
    ];

    const outcome = await sync.pullProject(projectId);
    expect(outcome).toMatchObject({ applied: 1, failed: 0 });
    expect(requested).toEqual(["10031"]);
    const [row] = await d
      .select()
      .from(schema.issues)
      .where(eq(schema.issues.id, child.id));
    expect(row?.parentId).toBe(parent.id);
    expect(row?.title).toBe("Child");
    expect((await link()).lastSyncStatus).toBe("ok");
  });

  it("asks for the token owner again after a failed read", async () => {
    const { recordIssueEvents } = await import(
      "@/server/services/issue-events"
    );
    const { importIssueChangelog } = await import("@/lib/jira/changelog");
    const { db } = await import("@/lib/db");
    const issue = await seedIssue("10040");
    await recordIssueEvents(
      db,
      issue.id,
      ADA,
      [{ field: "status", from: "open", to: "in_progress" }],
      "menara"
    );
    const [menara] = await jiraEvents(issue.id);
    changelogs.set("10040", [
      {
        id: "20040",
        author: { accountId: OWNER, displayName: "Acme Bot" },
        created: new Date(
          (menara?.at ?? new Date()).getTime() + 30_000
        ).toISOString(),
        items: [statusItem("3", "In Progress")],
      },
    ]);
    myselfFailures = 1;
    const ctx = await context();

    await expect(
      importIssueChangelog(ctx, issue.id, "10040")
    ).rejects.toThrow();
    await importIssueChangelog(ctx, issue.id, "10040");
    expect(myselfCalls).toBe(2);
    // The owner was read the second time, so the echo is skipped.
    expect((await jiraEvents(issue.id)).map((r) => r.source)).toEqual([
      "menara",
    ]);
  });

  it("backfills every mirrored issue and resumes after a transient failure", async () => {
    const { backfillChangelog } = await import("@/lib/jira/changelog-backfill");
    const issues = [
      await seedIssue("10011"),
      await seedIssue("10012"),
      await seedIssue("10013"),
    ];
    // A Menara-only issue is never asked about.
    await d.insert(schema.issues).values({
      projectId,
      number: nextNumber++,
      title: "Local only",
      createdById: ADA,
    });
    for (const [i, id] of ["10011", "10012", "10013"].entries()) {
      changelogs.set(id, [
        {
          id: `2010${i}`,
          author: { accountId: "acc-ada", displayName: "Ada" },
          created: "2026-03-01T10:00:00.000+0000",
          items: [statusItem("3", "In Progress")],
        },
      ]);
    }
    // Rate limited (the client's own three tries, then the job's retry).
    throttled.add("10012");

    await expect(
      backfillChangelog(projectId, { minIntervalMs: 0 })
    ).rejects.toThrow();
    expect(requested).toEqual(["10011", "10012", "10012", "10012"]);
    expect((await link()).changelogBackfillCursor).toBe(issues[0]?.id);
    expect((await link()).changelogBackfilledAt).toBeNull();

    throttled.clear();
    requested = [];
    const outcome = await backfillChangelog(projectId, { minIntervalMs: 0 });
    expect(requested).toEqual(["10012", "10013"]);
    expect(outcome).toMatchObject({ issues: 2, events: 2 });
    const after = await link();
    expect(after.changelogBackfillCursor).toBeNull();
    expect(after.changelogBackfilledAt).toBeInstanceOf(Date);
    const stored = await d
      .select()
      .from(schema.issueEvents)
      .where(and(eq(schema.issueEvents.source, "jira")));
    expect(stored).toHaveLength(3);
  });

  it("skips an issue Jira refuses or answers unreadably, logs it and finishes", async () => {
    const { backfillChangelog } = await import("@/lib/jira/changelog-backfill");
    await d
      .update(schema.jiraProjectLinks)
      .set({ changelogBackfillCursor: null, changelogBackfilledAt: null })
      .where(eq(schema.jiraProjectLinks.projectId, projectId));
    await d.delete(schema.issues).where(eq(schema.issues.projectId, projectId));
    const ids = ["10021", "10022", "10023"];
    for (const id of ids) await seedIssue(id);
    for (const [i, id] of ids.entries()) {
      changelogs.set(id, [
        {
          id: `2020${i}`,
          author: { accountId: "acc-ada", displayName: "Ada" },
          created: "2026-03-01T10:00:00.000+0000",
          items: [statusItem("3", "In Progress")],
        },
      ]);
    }
    failing.add("10021");
    garbled.add("10022");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const outcome = await backfillChangelog(projectId, { minIntervalMs: 0 });
    expect(requested).toEqual(ids);
    expect(outcome).toMatchObject({ issues: 3, events: 1 });
    const after = await link();
    expect(after.changelogBackfillCursor).toBeNull();
    expect(after.changelogBackfilledAt).toBeInstanceOf(Date);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("starts the backfill once, after a sweep, until it has finished", async () => {
    const { shouldStartChangelogBackfill } = await import(
      "@/lib/jira/changelog-backfill"
    );
    expect(await shouldStartChangelogBackfill(projectId)).toBe(true);
    await d
      .update(schema.jiraProjectLinks)
      .set({ changelogBackfilledAt: new Date() });
    expect(await shouldStartChangelogBackfill(projectId)).toBe(false);
  });
});
