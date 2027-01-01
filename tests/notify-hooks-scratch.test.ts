import { execFileSync, spawnSync } from "node:child_process";
import { and, eq } from "drizzle-orm";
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
import type { ServerDisk } from "@/lib/disk/types";

// The events that write inbox rows, against a real Postgres: run results
// (incl. auto-deploys), comments, status changes (single and bulk), bulk
// assignment and disk transitions. createNotification and its access
// re-check are real; the queue and the bus are mocked (no Valkey). Same
// setup as issue-writes-scratch.test.ts: the local menara-postgres
// container, a scratch database migrated with `menara migrate` and dropped
// afterwards.
//
//   NOTIFY_HOOKS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/notify-hooks-scratch.test.ts
const enabled = process.env.NOTIFY_HOOKS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "notify_hooks_scratch";

const session = vi.hoisted(() => ({ user: { id: "", role: "admin" } }));
const queue = vi.hoisted(() => ({
  jobs: [] as { name: string; data: Record<string, unknown> }[],
}));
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
  enqueue: async (name: string, data: Record<string, unknown>) => {
    queue.jobs.push({ name, data });
  },
}));
// Fails the full-row selects (`db.select()` with no field list) while set.
const faults = vi.hoisted(() => ({ failFullRowSelect: false }));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  const db = new Proxy(actual.db, {
    get(target, prop) {
      if (prop === "select" && faults.failFullRowSelect) {
        return (fields?: never) =>
          fields === undefined
            ? {
                from: () => {
                  throw new Error("read failed");
                },
              }
            : target.select(fields);
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...actual, db };
});
vi.mock("@/lib/notifications/bus", () => ({
  publishNotification: async () => {},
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
  `00000000-0000-7000-8000-00000000e0${String(n).padStart(2, "0")}`;
const ADMIN = u(1);
const INFRA = u(2);
const REPORTER = u(3);
const ASSIGNEE = u(4);
const COMMENTER = u(5);
const OUTSIDER = u(6);
const OWNER = u(7);
const DEV = u(8);
const OBSERVER = u(9);

const GIB = 1024 ** 3;

describe.skipIf(!enabled)("notification hooks on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let projectId = "";
  let envId = "";
  let serverId = "";
  let nextNumber = 100;

  const as = (id: string, role: string) => {
    session.user = { id, role };
  };
  const seedIssue = async (
    values: Partial<typeof schema.issues.$inferInsert> = {}
  ) =>
    one(
      await d
        .insert(schema.issues)
        .values({
          projectId,
          number: nextNumber++,
          title: "Report empty",
          createdById: REPORTER,
          assigneeId: ASSIGNEE,
          ...values,
        })
        .returning()
    );
  const rows = async (type: schema.NotificationType) =>
    d
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.type, type));
  const recipients = async (type: schema.NotificationType) =>
    (await rows(type)).map((r) => r.userId).sort();
  const scope = async (id: string) =>
    (await import("@/lib/access-scope")).accessScopeForUser(id);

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

    for (const [id, name, role] of [
      [ADMIN, "Admin", "admin"],
      [INFRA, "Infra", "infra"],
      [REPORTER, "Reporter", "engineer"],
      [ASSIGNEE, "Assignee", "qa"],
      [COMMENTER, "Commenter", "ba"],
      [OUTSIDER, "Outsider", "engineer"],
      [OWNER, "Owner", "engineer"],
      [DEV, "Dev", "engineer"],
      [OBSERVER, "Observer", "observer"],
    ] as const) {
      await d.insert(schema.users).values({
        id,
        name,
        email: `${name.toLowerCase()}@example.com`,
        role,
      });
    }
    projectId = one(
      await d
        .insert(schema.projects)
        .values({ name: "ACME", key: "ACME" })
        .returning()
    ).id;
    for (const userId of [REPORTER, ASSIGNEE, COMMENTER, OWNER, DEV]) {
      await d.insert(schema.projectMembers).values({ projectId, userId });
    }
    envId = one(
      await d
        .insert(schema.environments)
        .values({ projectId, name: "Staging", slug: "staging", ownerId: OWNER })
        .returning()
    ).id;
    serverId = one(
      await d
        .insert(schema.servers)
        .values({
          name: "ACME 1",
          host: "192.0.2.10",
          username: "ops",
          auth: "key",
        })
        .returning()
    ).id;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  beforeEach(async () => {
    await d.delete(schema.notifications);
    queue.jobs = [];
  });

  describe("issue_commented", () => {
    it("goes to the reporter, assignee and earlier commenters, not the author, the mentioned or outsiders", async () => {
      const { addCommentFor } = await import("@/server/services/issues");
      const issue = await seedIssue();
      for (const authorId of [COMMENTER, OUTSIDER, ADMIN, REPORTER]) {
        await d
          .insert(schema.issueComments)
          .values({ issueId: issue.id, authorId, body: "Earlier" });
      }
      // A Jira-mirrored comment without a Menara author.
      await d
        .insert(schema.issueComments)
        .values({ issueId: issue.id, authorId: null, body: "From Jira" });

      const res = await addCommentFor(
        await scope(ADMIN),
        issue.id,
        "Fixed on staging, @Commenter please check"
      );

      expect(res.success).toBe(true);
      expect(await recipients("issue_mention")).toEqual([COMMENTER]);
      expect(await recipients("issue_commented")).toEqual(
        [REPORTER, ASSIGNEE].sort()
      );
      const [row] = await rows("issue_commented");
      expect(row?.data).toMatchObject({
        key: "ACME",
        number: issue.number,
        title: "Report empty",
      });
      expect(row?.href).toBe(`/ACME/issues/${issue.number}`);
      // Each row is pushed on its own.
      expect(
        queue.jobs.filter((j) => j.name === "notifications/push")
      ).toHaveLength(3);
    });

    it("skips the reporter when they write the comment", async () => {
      const { addCommentFor } = await import("@/server/services/issues");
      const issue = await seedIssue();
      await addCommentFor(await scope(REPORTER), issue.id, "Still broken");
      expect(await recipients("issue_commented")).toEqual([ASSIGNEE]);
    });
  });

  describe("issue_status_changed", () => {
    it("tells the reporter and assignee when the status moves, minus the actor", async () => {
      const { updateIssueFor } = await import("@/server/services/issues");
      const issue = await seedIssue();
      const res = await updateIssueFor(await scope(REPORTER), issue.id, {
        status: "resolved",
      });
      expect(res.success).toBe(true);
      expect(await recipients("issue_status_changed")).toEqual([ASSIGNEE]);
      const [row] = await rows("issue_status_changed");
      expect(row?.data).toMatchObject({
        key: "ACME",
        number: issue.number,
        title: "Report empty",
        status: "resolved",
      });
    });

    it("does not also tell a newly assigned user about the status change", async () => {
      const { updateIssueFor } = await import("@/server/services/issues");
      const issue = await seedIssue({ assigneeId: null });
      await updateIssueFor(await scope(ADMIN), issue.id, {
        status: "in_progress",
        assigneeId: COMMENTER,
      });
      expect(await recipients("issue_assigned")).toEqual([COMMENTER]);
      expect(await recipients("issue_status_changed")).toEqual([REPORTER]);
    });

    it("stays quiet when the issue could not be read before the edit", async () => {
      const { updateIssueFor } = await import("@/server/services/issues");
      const issue = await seedIssue();
      // Only the before-read selects every column (no field list).
      faults.failFullRowSelect = true;
      try {
        const res = await updateIssueFor(await scope(ADMIN), issue.id, {
          status: "resolved",
        });
        expect(res.success).toBe(true);
      } finally {
        faults.failFullRowSelect = false;
      }
      expect(
        (
          await d
            .select()
            .from(schema.issues)
            .where(eq(schema.issues.id, issue.id))
        )[0]?.status
      ).toBe("resolved");
      expect(await rows("issue_status_changed")).toEqual([]);
    });

    it("stays quiet for edits that keep the status", async () => {
      const { updateIssueFor } = await import("@/server/services/issues");
      const issue = await seedIssue({ status: "resolved" });
      await updateIssueFor(await scope(ADMIN), issue.id, { title: "Renamed" });
      await updateIssueFor(await scope(ADMIN), issue.id, {
        status: "resolved",
      });
      expect(await rows("issue_status_changed")).toEqual([]);
    });

    it("bulk: one row per changed issue per recipient and one push per recipient", async () => {
      const { bulkSetStatus } = await import("@/server/services/issues");
      const changed = [await seedIssue(), await seedIssue(), await seedIssue()];
      const unchanged = await seedIssue({ status: "resolved" });
      // The actor's own issue: the actor is never a recipient.
      const own = await seedIssue({ assigneeId: ADMIN });
      as(ADMIN, "admin");

      const res = await bulkSetStatus(
        [...changed, unchanged, own].map((i) => i.id),
        "resolved"
      );

      expect(res.success).toBe(true);
      const all = await rows("issue_status_changed");
      const of = (userId: string) =>
        all
          .filter((r) => r.userId === userId)
          .map((r) => r.data.number)
          .sort();
      expect(of(REPORTER)).toEqual(
        [...changed, own].map((i) => i.number).sort()
      );
      expect(of(ASSIGNEE)).toEqual(changed.map((i) => i.number).sort());
      expect(of(ADMIN)).toEqual([]);
      // No per-row push: one summary per recipient.
      expect(queue.jobs.filter((j) => j.name === "notifications/push")).toEqual(
        []
      );
      const summaries = queue.jobs.filter(
        (j) => j.name === "notifications/push.summary"
      );
      expect(
        summaries
          .map((j) => j.data)
          .sort((a, b) => String(a.userId).localeCompare(String(b.userId)))
      ).toEqual([
        {
          userId: REPORTER,
          type: "issue_status_changed",
          count: 4,
          href: "/issues?status=resolved",
        },
        {
          userId: ASSIGNEE,
          type: "issue_status_changed",
          count: 3,
          href: "/issues?status=resolved",
        },
      ]);
    });
  });

  describe("bulk assignment", () => {
    it("keeps one row per issue and pushes one summary", async () => {
      const { bulkSetAssignee } = await import("@/server/services/issues");
      const issues = [
        await seedIssue({ assigneeId: null }),
        await seedIssue({ assigneeId: null }),
        await seedIssue({ assigneeId: null }),
      ];
      as(ADMIN, "admin");
      const res = await bulkSetAssignee(
        issues.map((i) => i.id),
        COMMENTER
      );
      expect(res.success).toBe(true);
      expect(await recipients("issue_assigned")).toEqual([
        COMMENTER,
        COMMENTER,
        COMMENTER,
      ]);
      expect(queue.jobs.map((j) => [j.name, j.data])).toEqual([
        [
          "notifications/push.summary",
          {
            userId: COMMENTER,
            type: "issue_assigned",
            count: 3,
            href: "/issues?mine=1",
          },
        ],
      ]);
    });

    it("pushes a single assignment as the row itself", async () => {
      const { bulkSetAssignee } = await import("@/server/services/issues");
      const issue = await seedIssue({ assigneeId: null });
      as(ADMIN, "admin");
      await bulkSetAssignee([issue.id], COMMENTER);
      const [row] = await rows("issue_assigned");
      expect(queue.jobs).toEqual([
        { name: "notifications/push", data: { notificationId: row?.id } },
      ]);
    });
  });

  describe("run results", () => {
    const run = async (values: Partial<typeof schema.runs.$inferInsert>) =>
      one(
        await d
          .insert(schema.runs)
          .values({
            environmentId: envId,
            description: "Deploy web v1",
            runAt: new Date(),
            ...values,
          })
          .returning()
      ).id;

    it("run_succeeded goes to the starter, with the kind", async () => {
      const { completeRun } = await import("@/lib/run-progress");
      const id = await run({ userId: REPORTER, kind: "deploy" });
      await completeRun(id);
      expect(await recipients("run_succeeded")).toEqual([REPORTER]);
      const [row] = await rows("run_succeeded");
      expect(row?.data).toEqual({
        environment: "ACME · Staging",
        description: "Deploy web v1",
        kind: "deploy",
      });
      expect(row?.href).toBe(`/ACME/staging/history/${id}`);
    });

    it("covers every ops kind", async () => {
      const { completeRun } = await import("@/lib/run-progress");
      for (const kind of [
        "deploy",
        "backup",
        "restore",
        "mock_time",
        "release",
        "provision",
        "teardown",
      ] as const) {
        await completeRun(await run({ userId: REPORTER, kind }));
      }
      expect(await rows("run_succeeded")).toHaveLength(7);
    });

    it("never notifies for test runs or kind-less runs", async () => {
      const { completeRun, failRun } = await import("@/lib/run-progress");
      await completeRun(await run({ userId: REPORTER, kind: "test" }));
      await failRun(await run({ userId: REPORTER, kind: "test" }), "boom");
      await completeRun(await run({ userId: REPORTER, kind: null }));
      await failRun(await run({ userId: REPORTER, kind: null }), "boom");
      expect(await rows("run_succeeded")).toEqual([]);
      expect(await rows("run_failed")).toEqual([]);
    });

    it("run_failed still goes to the starter", async () => {
      const { failRun } = await import("@/lib/run-progress");
      await failRun(await run({ userId: DEV, kind: "backup" }), "boom");
      expect(await recipients("run_failed")).toEqual([DEV]);
    });

    it("a completion asked not to notify (a superseded deploy) writes nothing", async () => {
      const { completeRun } = await import("@/lib/run-progress");
      await completeRun(await run({ userId: REPORTER, kind: "deploy" }), {
        notify: false,
      });
      expect(await rows("run_succeeded")).toEqual([]);
    });

    it("an auto-deploy goes to the environment owner and the triggering user (email, any case)", async () => {
      const { completeRun, failRun } = await import("@/lib/run-progress");
      await completeRun(
        await run({ kind: "deploy", triggeredBy: "DEV@Example.COM" })
      );
      expect(await recipients("run_succeeded")).toEqual([OWNER, DEV].sort());
      await failRun(
        await run({ kind: "deploy", triggeredBy: "dev@example.com" }),
        "boom"
      );
      expect(await recipients("run_failed")).toEqual([OWNER, DEV].sort());
    });

    it("an auto-deploy skips a triggering user who can't see the project and never doubles the owner", async () => {
      const { completeRun } = await import("@/lib/run-progress");
      await completeRun(
        await run({ kind: "deploy", triggeredBy: "outsider@example.com" })
      );
      await completeRun(
        await run({ kind: "deploy", triggeredBy: "owner@example.com" })
      );
      // A forge login (no email) matches nobody.
      await completeRun(await run({ kind: "deploy", triggeredBy: "octocat" }));
      expect(await recipients("run_succeeded")).toEqual([OWNER, OWNER, OWNER]);
    });

    it("a backup without a starter (inside an auto-deploy) notifies nobody", async () => {
      const { completeRun } = await import("@/lib/run-progress");
      await completeRun(
        await run({ kind: "backup", triggeredBy: "dev@example.com" })
      );
      expect(await rows("run_succeeded")).toEqual([]);
    });
  });

  describe("disk transitions", () => {
    const disk = (status: ServerDisk["status"]): ServerDisk => ({
      checkedAt: new Date().toISOString(),
      status,
      mounts:
        status === "unknown"
          ? []
          : [
              {
                mount: "/",
                paths: ["/"],
                totalBytes: 100 * GIB,
                freeBytes:
                  status === "ok"
                    ? 50 * GIB
                    : status === "warning"
                      ? 4 * GIB
                      : GIB,
                checkedAt: new Date().toISOString(),
              },
            ],
    });
    const stored = async () =>
      one(
        await d
          .select({ disk: schema.servers.disk })
          .from(schema.servers)
          .where(eq(schema.servers.id, serverId))
      ).disk;

    it("flapping ok → unknown → ok → warning → unknown → warning sends one low to admin and infra", async () => {
      const { updateServerDisk } = await import(
        "@/lib/disk/monitor-repository"
      );
      await d
        .update(schema.servers)
        .set({ disk: null })
        .where(eq(schema.servers.id, serverId));
      for (const status of [
        "ok",
        "unknown",
        "ok",
        "warning",
        "unknown",
        "warning",
      ] as const) {
        await updateServerDisk(serverId, () => disk(status));
      }
      expect(await recipients("server_disk_low")).toEqual([ADMIN, INFRA]);
      const [row] = await rows("server_disk_low");
      expect(row?.data).toEqual({ server: "ACME 1", status: "warning" });
      expect(row?.href).toBe(`/servers/${serverId}`);
      expect((await stored())?.notifiedStatus).toBe("warning");
      expect(await rows("server_disk_recovered")).toEqual([]);

      await updateServerDisk(serverId, () => disk("ok"));
      expect(await recipients("server_disk_recovered")).toEqual([ADMIN, INFRA]);
      expect((await stored())?.notifiedStatus).toBe("ok");
    });

    it("takes a server's first known status as a silent baseline (rollout)", async () => {
      const { updateServerDisk } = await import(
        "@/lib/disk/monitor-repository"
      );
      // Stored before notifications existed: no notifiedStatus yet.
      await d
        .update(schema.servers)
        .set({ disk: disk("warning") })
        .where(eq(schema.servers.id, serverId));
      await updateServerDisk(serverId, () => disk("warning"));
      expect(await rows("server_disk_low")).toEqual([]);
      expect((await stored())?.notifiedStatus).toBe("warning");
      await updateServerDisk(serverId, () => disk("critical"));
      expect(await recipients("server_disk_low")).toEqual([ADMIN, INFRA]);
    });

    it("concurrent writers see one transition", async () => {
      const { updateServerDisk } = await import(
        "@/lib/disk/monitor-repository"
      );
      await d
        .update(schema.servers)
        .set({ disk: { ...disk("ok"), notifiedStatus: "ok" } })
        .where(eq(schema.servers.id, serverId));
      await Promise.all([
        updateServerDisk(serverId, () => disk("critical")),
        updateServerDisk(serverId, () => disk("critical")),
        updateServerDisk(serverId, () => disk("critical")),
      ]);
      expect(await recipients("server_disk_low")).toEqual([ADMIN, INFRA]);
    });

    it("drops a banned admin", async () => {
      const { updateServerDisk } = await import(
        "@/lib/disk/monitor-repository"
      );
      await d
        .update(schema.users)
        .set({ banned: true })
        .where(and(eq(schema.users.id, INFRA)));
      try {
        await d
          .update(schema.servers)
          .set({ disk: { ...disk("ok"), notifiedStatus: "ok" } })
          .where(eq(schema.servers.id, serverId));
        await updateServerDisk(serverId, () => disk("warning"));
        expect(await recipients("server_disk_low")).toEqual([ADMIN]);
      } finally {
        await d
          .update(schema.users)
          .set({ banned: false })
          .where(eq(schema.users.id, INFRA));
      }
    });
  });
});
