import { execFileSync, spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { HTTPException } from "hono/http-exception";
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

// Comment replies (server/services/issues.ts addCommentFor with a parent)
// against a real Postgres: one level (a reply to a reply stores the root),
// the parent must be on the same issue, who is notified, the detail payload,
// and a deleted root leaving its replies as roots. createNotification is
// real; the queue and the notification bus are mocked (no Valkey). Same
// setup as notify-hooks-scratch.test.ts: the local menara-postgres
// container and a scratch database migrated with `menara migrate`, dropped
// afterwards.
//
//   COMMENTS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/issue-replies-scratch.test.ts
const enabled = process.env.COMMENTS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "issue_replies_scratch";

const queue = vi.hoisted(() => ({
  jobs: [] as { name: string; data: Record<string, unknown> }[],
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: async (name: string, data: Record<string, unknown>) => {
    queue.jobs.push({ name, data });
  },
}));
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

// What a refused call answers: the HTTP status and code it throws.
async function refusal(call: Promise<unknown>) {
  try {
    await call;
  } catch (error) {
    if (error instanceof HTTPException) {
      return {
        status: error.status,
        code: (error as { code?: string }).code,
      };
    }
    throw error;
  }
  throw new Error("expected a refusal");
}

const u = (n: number) =>
  `00000000-0000-7000-8000-00000000f1${String(n).padStart(2, "0")}`;
const REPORTER = u(1);
const ROOT_AUTHOR = u(2);
const PARTICIPANT = u(3);
const REPLIER = u(4);
const BYSTANDER = u(5);

describe.skipIf(!enabled)("comment replies on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let projectId = "";
  let nextNumber = 1;

  const seedIssue = async () =>
    one(
      await d
        .insert(schema.issues)
        .values({
          projectId,
          number: nextNumber++,
          title: "Checkout total",
          createdById: REPORTER,
        })
        .returning()
    );
  const seedComment = async (
    issueId: string,
    authorId: string,
    body: string,
    parentId: string | null = null
  ) =>
    one(
      await d
        .insert(schema.issueComments)
        .values({ issueId, authorId, body, parentId })
        .returning()
    );
  const commentsOf = async (issueId: string) =>
    d
      .select()
      .from(schema.issueComments)
      .where(eq(schema.issueComments.issueId, issueId))
      .orderBy(schema.issueComments.createdAt);
  const scope = async (id: string) =>
    (await import("@/lib/access-scope")).accessScopeForUser(id);
  const notified = async () =>
    (
      await d
        .select({
          userId: schema.notifications.userId,
          type: schema.notifications.type,
        })
        .from(schema.notifications)
    ).sort((a, b) => a.userId.localeCompare(b.userId));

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
      [REPORTER, "Reporter"],
      [ROOT_AUTHOR, "Ada"],
      [PARTICIPANT, "Participant"],
      [REPLIER, "Replier"],
      [BYSTANDER, "Bystander"],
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
    for (const userId of [
      REPORTER,
      ROOT_AUTHOR,
      PARTICIPANT,
      REPLIER,
      BYSTANDER,
    ]) {
      await d.insert(schema.projectMembers).values({ projectId, userId });
    }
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

  it("stores a reply under its root and queues its Jira push", async () => {
    const { addCommentFor } = await import("@/server/services/issues");
    const issue = await seedIssue();
    const root = await seedComment(issue.id, ROOT_AUTHOR, "Total is wrong");

    expect(
      await addCommentFor(
        await scope(REPLIER),
        issue.id,
        "Confirmed",
        undefined,
        root.id
      )
    ).toMatchObject({ success: true });

    const [, reply] = await commentsOf(issue.id);
    expect(reply).toMatchObject({ body: "Confirmed", parentId: root.id });
    expect(queue.jobs).toContainEqual({
      name: "jira/push.comment",
      data: { commentId: reply?.id },
    });
  });

  it("a reply to a reply is stored under the root", async () => {
    const { addCommentFor } = await import("@/server/services/issues");
    const issue = await seedIssue();
    const root = await seedComment(issue.id, ROOT_AUTHOR, "Total is wrong");
    const first = await seedComment(issue.id, PARTICIPANT, "Seen", root.id);

    await addCommentFor(
      await scope(REPLIER),
      issue.id,
      "Me too",
      undefined,
      first.id
    );

    const rows = await commentsOf(issue.id);
    expect(rows.at(-1)).toMatchObject({ body: "Me too", parentId: root.id });
  });

  it("refuses a parent on another issue, or a missing one, with 404", async () => {
    const { addCommentFor } = await import("@/server/services/issues");
    const issue = await seedIssue();
    const other = await seedIssue();
    const foreign = await seedComment(other.id, ROOT_AUTHOR, "Elsewhere");
    const replier = await scope(REPLIER);

    expect(
      await refusal(
        addCommentFor(replier, issue.id, "Hi", undefined, foreign.id)
      )
    ).toEqual({ status: 404, code: "commentNotFound" });
    expect(
      await refusal(
        addCommentFor(
          replier,
          issue.id,
          "Hi",
          undefined,
          "00000000-0000-7000-8000-0000000000ff"
        )
      )
    ).toEqual({ status: 404, code: "commentNotFound" });
    expect(await commentsOf(issue.id)).toHaveLength(0);
  });

  it("notifies the root author and thread participants once each, never the replier", async () => {
    const { addCommentFor } = await import("@/server/services/issues");
    const issue = await seedIssue();
    const root = await seedComment(issue.id, ROOT_AUTHOR, "Total is wrong");
    await seedComment(issue.id, PARTICIPANT, "Seen", root.id);
    await seedComment(issue.id, REPLIER, "Earlier, by the replier", root.id);

    // The reply mentions the root author too: still one notification.
    await addCommentFor(
      await scope(REPLIER),
      issue.id,
      `[@Ada](/people/${ROOT_AUTHOR}) fixed, please check`,
      undefined,
      root.id
    );

    expect(await notified()).toEqual([
      { userId: REPORTER, type: "issue_commented" },
      { userId: ROOT_AUTHOR, type: "issue_mention" },
      { userId: PARTICIPANT, type: "issue_commented" },
    ]);
  });

  it("returns parentId and reactions in the issue detail; a deleted root leaves its replies as roots", async () => {
    const { getIssueDetailFor } = await import("@/server/services/issues");
    const issue = await seedIssue();
    const root = await seedComment(issue.id, ROOT_AUTHOR, "Total is wrong");
    const reply = await seedComment(issue.id, REPLIER, "Confirmed", root.id);

    const detail = await getIssueDetailFor(
      await scope(REPLIER),
      "ACME",
      issue.number
    );
    expect(detail?.comments).toMatchObject([
      { id: root.id, parentId: null, reactions: [] },
      { id: reply.id, parentId: root.id, reactions: [] },
    ]);

    await d
      .delete(schema.issueComments)
      .where(eq(schema.issueComments.id, root.id));
    expect(await commentsOf(issue.id)).toMatchObject([
      { id: reply.id, parentId: null },
    ]);
  });
});
