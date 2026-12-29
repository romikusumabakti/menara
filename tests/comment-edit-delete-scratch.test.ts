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

// Editing and deleting one's own comment (server/services/issues.ts
// updateCommentFor / deleteCommentFor, the detail's canEdit) and the sync
// guards for it (lib/jira/sync.ts syncComments) against a real Postgres:
// author-only rights, push-off refusal for Jira-linked comments, the Jira
// call before the local write (a refusal or a timeout changes nothing),
// mentions notified only when new, tombstone vs hard delete, and a sync that
// neither revives a tombstone nor undoes a Menara edit. The Jira client and
// object storage are stubs. Same setup as comment-reactions-scratch.test.ts.
//
//   COMMENTS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/comment-edit-delete-scratch.test.ts
const enabled = process.env.COMMENTS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "comment_edit_delete_scratch";

type JiraCall = {
  method: "update" | "delete";
  issueId: string;
  commentId: string;
  body?: unknown;
  options?: { timeoutMs?: number };
};
const jira = vi.hoisted(() => ({
  calls: [] as JiraCall[],
  fail: null as null | (() => Error),
  // Runs on each Jira call, before it answers (a push job racing the write).
  onCall: null as null | (() => Promise<void>),
  deletedObjects: [] as string[],
}));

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
vi.mock("@/lib/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage")>()),
  deleteStoredObjects: async (keys: readonly string[]) => {
    jira.deletedObjects.push(...keys);
  },
}));
vi.mock("@/lib/instance-branding", () => ({
  getBranding: async () => ({ name: "Acme Cloud" }),
}));
vi.mock("@/lib/jira/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/jira/client")>();
  return {
    ...actual,
    JiraClient: class {
      readonly baseUrl = "https://acme.example.com";
      readonly flavor = "cloud";
      async updateComment(
        issueId: string,
        commentId: string,
        body: unknown,
        options?: { timeoutMs?: number }
      ) {
        jira.calls.push({
          method: "update",
          issueId,
          commentId,
          body,
          options,
        });
        await jira.onCall?.();
        if (jira.fail) throw jira.fail();
      }
      async deleteComment(
        issueId: string,
        commentId: string,
        options?: { timeoutMs?: number }
      ) {
        jira.calls.push({ method: "delete", issueId, commentId, options });
        await jira.onCall?.();
        if (jira.fail) throw jira.fail();
      }
    },
  };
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
  `00000000-0000-7000-8000-00000000f3${String(n).padStart(2, "0")}`;
const ADA = u(1);
const BO = u(2);
const CY = u(3);
const REMOTE_ISSUE = "9001";

const paragraph = (value: string) => ({
  type: "paragraph",
  content: [{ type: "text", text: value }],
});
const adf = (...content: unknown[]) => ({ type: "doc", version: 1, content });

describe.skipIf(!enabled)("comment edit and delete on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let projectId = "";
  let connectionId = "";
  let nextNumber = 1;
  let remoteUpdated = Date.parse("2026-03-01T10:00:00.000Z");

  // A linked issue gets its own remote id (the column is unique).
  const seedIssue = async (linked = false) => {
    const number = nextNumber++;
    const jiraIssueId = linked ? `${8000 + number}` : null;
    return one(
      await d
        .insert(schema.issues)
        .values({
          projectId,
          number,
          title: "Checkout total",
          createdById: ADA,
          jiraIssueId,
          jiraKey: linked ? `BETA-${100 + number}` : null,
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        })
        .returning()
    );
  };
  const seedComment = async (
    issueId: string,
    values: Partial<typeof schema.issueComments.$inferInsert> = {}
  ) =>
    one(
      await d
        .insert(schema.issueComments)
        .values({ issueId, authorId: ADA, body: "Total is wrong", ...values })
        .returning()
    );
  const commentRow = async (id: string) =>
    (
      await d
        .select()
        .from(schema.issueComments)
        .where(eq(schema.issueComments.id, id))
    )[0];
  const setLink = async (pushEnabled: boolean) => {
    await d
      .update(schema.jiraProjectLinks)
      .set({ pushEnabled })
      .where(eq(schema.jiraProjectLinks.projectId, projectId));
  };
  const scope = async (id: string) =>
    (await import("@/lib/access-scope")).accessScopeForUser(id);
  const service = () => import("@/server/services/issues");
  const detailComments = async (viewer: string, issueNumber: number) => {
    const { getIssueDetailFor } = await service();
    const detail = await getIssueDetailFor(
      await scope(viewer),
      "ACME",
      issueNumber
    );
    return detail?.comments ?? [];
  };
  const jiraError = async (status: number, body = "") => {
    const { JiraError } = await import("@/lib/jira/client");
    return new JiraError(status, body);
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

    for (const [id, name, role, account] of [
      [ADA, "Ada", "engineer", "acc-ada"],
      [BO, "Bo", "engineer", "acc-bo"],
      [CY, "Cy", "engineer", null],
    ] as const) {
      await d.insert(schema.users).values({
        id,
        name,
        email: `${name.toLowerCase()}@example.com`,
        role,
        jiraAccountId: account,
      });
    }
    projectId = one(
      await d
        .insert(schema.projects)
        .values({ name: "ACME", key: "ACME" })
        .returning()
    ).id;
    for (const userId of [ADA, BO, CY]) {
      await d.insert(schema.projectMembers).values({ projectId, userId });
    }
    // A plaintext token decrypts to itself (lib/secrets legacy path).
    connectionId = one(
      await d
        .insert(schema.jiraConnections)
        .values({
          name: "ACME Jira",
          baseUrl: "https://acme.example.com",
          flavor: "cloud",
          email: "bot@example.com",
          apiToken: "token",
          webhookSecret: "secret",
        })
        .returning()
    ).id;
    await d.insert(schema.jiraProjectLinks).values({
      projectId,
      connectionId,
      jiraProjectKey: "BETA",
      enabled: true,
      pushEnabled: true,
    });
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  beforeEach(async () => {
    jira.calls = [];
    jira.fail = null;
    jira.onCall = null;
    jira.deletedObjects = [];
    await d.delete(schema.notifications);
    await setLink(true);
  });

  describe("rights", () => {
    it("refuses someone else's comment, coded commentNotAuthor", async () => {
      const { updateCommentFor, deleteCommentFor } = await service();
      const issue = await seedIssue();
      const comment = await seedComment(issue.id);
      const bo = await scope(BO);
      expect(
        await refusal(updateCommentFor(bo, comment.id, "changed"))
      ).toEqual({ status: 403, code: "commentNotAuthor" });
      expect(await refusal(deleteCommentFor(bo, comment.id))).toEqual({
        status: 403,
        code: "commentNotAuthor",
      });
      expect((await commentRow(comment.id))?.body).toBe("Total is wrong");
      const [shown] = await detailComments(BO, issue.number);
      expect(shown?.canEdit).toBe(false);
    });

    it("refuses a Jira comment while push is off, but not a Menara-only one", async () => {
      const { updateCommentFor, deleteCommentFor } = await service();
      await setLink(false);
      const issue = await seedIssue(true);
      const synced = await seedComment(issue.id, {
        jiraCommentId: "19001",
        origin: "jira",
      });
      const local = await seedComment(issue.id, { body: "Local only" });
      const ada = await scope(ADA);
      expect(await refusal(updateCommentFor(ada, synced.id, "x"))).toEqual({
        status: 409,
        code: "commentPushDisabled",
      });
      expect(await refusal(deleteCommentFor(ada, synced.id))).toEqual({
        status: 409,
        code: "commentPushDisabled",
      });
      const shown = await detailComments(ADA, issue.number);
      expect(shown.map((c) => [c.id, c.canEdit])).toEqual([
        [synced.id, false],
        [local.id, true],
      ]);

      const edited = await updateCommentFor(ada, local.id, "Local, fixed");
      expect(edited.id).toBe(local.id);
      expect((await commentRow(local.id))?.body).toBe("Local, fixed");
      expect(jira.calls).toEqual([]);
    });

    it("refuses a deleted comment, coded commentDeleted", async () => {
      const { updateCommentFor, deleteCommentFor } = await service();
      const issue = await seedIssue();
      const root = await seedComment(issue.id, {
        body: "",
        deletedAt: new Date(),
      });
      await seedComment(issue.id, { parentId: root.id, authorId: BO });
      const ada = await scope(ADA);
      expect(await refusal(updateCommentFor(ada, root.id, "back"))).toEqual({
        status: 409,
        code: "commentDeleted",
      });
      expect(await refusal(deleteCommentFor(ada, root.id))).toEqual({
        status: 409,
        code: "commentDeleted",
      });
      const [shown] = await detailComments(ADA, issue.number);
      expect(shown).toMatchObject({ id: root.id, body: "", canEdit: false });
      expect(shown?.deletedAt).not.toBeNull();
    });
  });

  describe("edit", () => {
    it("changes nothing when Jira refuses (403) or times out", async () => {
      const { updateCommentFor } = await service();
      const issue = await seedIssue(true);
      const comment = await seedComment(issue.id, { jiraCommentId: "19002" });
      const ada = await scope(ADA);

      const forbidden = await jiraError(403, "no edit-all permission");
      jira.fail = () => forbidden;
      expect(await refusal(updateCommentFor(ada, comment.id, "new"))).toEqual({
        status: 409,
        code: "jiraCommentRefused",
      });
      const timeout = await jiraError(0, "The operation timed out.");
      jira.fail = () => timeout;
      expect(await refusal(updateCommentFor(ada, comment.id, "new"))).toEqual({
        status: 502,
        code: "jiraUnavailable",
      });
      expect(await commentRow(comment.id)).toMatchObject({
        body: "Total is wrong",
        editedAt: null,
      });
      expect(jira.calls).toHaveLength(2);
    });

    it("pushes, then replaces the body and sets edited_at, without bumping the issue", async () => {
      const { updateCommentFor } = await service();
      const issue = await seedIssue(true);
      const comment = await seedComment(issue.id, { jiraCommentId: "19003" });
      const result = await updateCommentFor(
        await scope(ADA),
        comment.id,
        "  Total is right now  "
      );
      const row = await commentRow(comment.id);
      expect(row?.body).toBe("Total is right now");
      expect(row?.editedAt).toBeInstanceOf(Date);
      expect(result).toEqual({
        id: comment.id,
        editedAt: row?.editedAt?.toISOString(),
      });
      expect(jira.calls).toEqual([
        expect.objectContaining({
          method: "update",
          issueId: issue.jiraIssueId,
          commentId: "19003",
          options: { timeoutMs: 10_000 },
        }),
      ]);
      // A Menara-written comment carries the attribution line in Jira.
      expect(JSON.stringify(jira.calls[0]?.body)).toContain(
        "Written by Ada via Acme Cloud"
      );
      const [after] = await d
        .select({ updatedAt: schema.issues.updatedAt })
        .from(schema.issues)
        .where(eq(schema.issues.id, issue.id));
      expect(after?.updatedAt.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    });

    it("notifies only the people the edit newly mentions", async () => {
      const { updateCommentFor } = await service();
      const issue = await seedIssue();
      const comment = await seedComment(issue.id, {
        body: `Ping [@Cy](/people/${CY})`,
      });
      await updateCommentFor(
        await scope(ADA),
        comment.id,
        `Ping [@Cy](/people/${CY}) and [@Bo](/people/${BO})`
      );
      const sent = await d
        .select({
          userId: schema.notifications.userId,
          type: schema.notifications.type,
        })
        .from(schema.notifications);
      expect(sent).toEqual([{ userId: BO, type: "issue_mention" }]);
    });
  });

  describe("a push job racing the write", () => {
    // pushComment stores a Jira id after our read: each Jira call here moves
    // the row to the next id in `ids`, as a racing push would.
    const raceJiraId = (commentId: string, ids: string[]) => {
      jira.onCall = async () => {
        const next = ids.shift();
        if (!next) return;
        await d
          .update(schema.issueComments)
          .set({ jiraCommentId: next })
          .where(eq(schema.issueComments.id, commentId));
      };
    };

    it("redoes an edit against the Jira id the comment got meanwhile", async () => {
      const { updateCommentFor } = await service();
      const issue = await seedIssue(true);
      const comment = await seedComment(issue.id, { jiraCommentId: "19400" });
      raceJiraId(comment.id, ["19401"]);
      await updateCommentFor(await scope(ADA), comment.id, "Fixed");
      expect(jira.calls.map((c) => [c.method, c.commentId])).toEqual([
        ["update", "19400"],
        ["update", "19401"],
      ]);
      expect(await commentRow(comment.id)).toMatchObject({
        body: "Fixed",
        jiraCommentId: "19401",
      });
    });

    it("refuses an edit that keeps racing, coded commentChanged, unchanged", async () => {
      const { updateCommentFor } = await service();
      const issue = await seedIssue(true);
      const comment = await seedComment(issue.id, { jiraCommentId: "19410" });
      raceJiraId(comment.id, ["19411", "19412"]);
      expect(
        await refusal(updateCommentFor(await scope(ADA), comment.id, "Fixed"))
      ).toEqual({ status: 409, code: "commentChanged" });
      expect(await commentRow(comment.id)).toMatchObject({
        body: "Total is wrong",
        editedAt: null,
      });
    });

    it("redoes a delete against the Jira id the comment got meanwhile", async () => {
      const { deleteCommentFor } = await service();
      const issue = await seedIssue(true);
      const comment = await seedComment(issue.id, { jiraCommentId: "19420" });
      raceJiraId(comment.id, ["19421"]);
      expect(await deleteCommentFor(await scope(ADA), comment.id)).toEqual({
        id: comment.id,
        mode: "deleted",
      });
      expect(jira.calls.map((c) => [c.method, c.commentId])).toEqual([
        ["delete", "19420"],
        ["delete", "19421"],
      ]);
      expect(await commentRow(comment.id)).toBeUndefined();
    });

    it("refuses a delete that keeps racing, coded commentChanged, kept", async () => {
      const { deleteCommentFor } = await service();
      const issue = await seedIssue(true);
      const root = await seedComment(issue.id, { jiraCommentId: "19430" });
      await seedComment(issue.id, { parentId: root.id, authorId: BO });
      await d.insert(schema.issueCommentReactions).values({
        commentId: root.id,
        userId: BO,
        emoji: "👍",
      });
      raceJiraId(root.id, ["19431", "19432"]);
      expect(
        await refusal(deleteCommentFor(await scope(ADA), root.id))
      ).toEqual({ status: 409, code: "commentChanged" });
      expect(await commentRow(root.id)).toMatchObject({
        body: "Total is wrong",
        deletedAt: null,
      });
      expect(
        await d
          .select()
          .from(schema.issueCommentReactions)
          .where(eq(schema.issueCommentReactions.commentId, root.id))
      ).toHaveLength(1);
    });
  });

  describe("delete", () => {
    it("leaves a tombstone of a root with replies, without reactions or files", async () => {
      const { deleteCommentFor } = await service();
      const issue = await seedIssue(true);
      const root = await seedComment(issue.id, { jiraCommentId: "19004" });
      const reply = await seedComment(issue.id, {
        parentId: root.id,
        authorId: BO,
        body: "Confirmed",
      });
      await d.insert(schema.issueCommentReactions).values({
        commentId: root.id,
        userId: BO,
        emoji: "👍",
      });
      await d.insert(schema.issueAttachments).values({
        issueId: issue.id,
        commentId: root.id,
        storageKey: "issues/acme/shot.png",
        filename: "shot.png",
        mime: "image/png",
        sizeBytes: 10,
      });

      expect(await deleteCommentFor(await scope(ADA), root.id)).toEqual({
        id: root.id,
        mode: "tombstone",
      });
      expect(await commentRow(root.id)).toMatchObject({
        body: "",
        jiraCommentId: "19004",
      });
      expect((await commentRow(root.id))?.deletedAt).toBeInstanceOf(Date);
      expect((await commentRow(reply.id))?.parentId).toBe(root.id);
      expect(
        await d
          .select()
          .from(schema.issueCommentReactions)
          .where(eq(schema.issueCommentReactions.commentId, root.id))
      ).toEqual([]);
      expect(
        await d
          .select()
          .from(schema.issueAttachments)
          .where(eq(schema.issueAttachments.commentId, root.id))
      ).toEqual([]);
      expect(jira.deletedObjects).toEqual(["issues/acme/shot.png"]);
      expect(jira.calls).toEqual([
        {
          method: "delete",
          issueId: issue.jiraIssueId,
          commentId: "19004",
          options: { timeoutMs: 10_000 },
        },
      ]);
    });

    it("hard-deletes a leaf and calls Jira once", async () => {
      const { deleteCommentFor } = await service();
      const issue = await seedIssue(true);
      const root = await seedComment(issue.id, { authorId: BO });
      const reply = await seedComment(issue.id, {
        parentId: root.id,
        jiraCommentId: "19005",
      });
      expect(await deleteCommentFor(await scope(ADA), reply.id)).toEqual({
        id: reply.id,
        mode: "deleted",
      });
      expect(await commentRow(reply.id)).toBeUndefined();
      expect(jira.calls.map((c) => [c.method, c.commentId])).toEqual([
        ["delete", "19005"],
      ]);
    });

    it("keeps the comment when Jira refuses the delete", async () => {
      const { deleteCommentFor } = await service();
      const issue = await seedIssue(true);
      const comment = await seedComment(issue.id, { jiraCommentId: "19006" });
      const forbidden = await jiraError(403);
      jira.fail = () => forbidden;
      expect(
        await refusal(deleteCommentFor(await scope(ADA), comment.id))
      ).toEqual({
        status: 409,
        code: "jiraCommentRefused",
      });
      expect(await commentRow(comment.id)).toMatchObject({
        body: "Total is wrong",
        deletedAt: null,
      });
    });

    it("deletes a Menara-only comment locally, and its queued push skips it", async () => {
      const { deleteCommentFor } = await service();
      const { pushComment } = await import("@/lib/jira/push");
      const issue = await seedIssue(true);
      const root = await seedComment(issue.id, { pushState: "pending" });
      await seedComment(issue.id, { parentId: root.id, authorId: BO });
      expect(await deleteCommentFor(await scope(ADA), root.id)).toEqual({
        id: root.id,
        mode: "tombstone",
      });
      expect(jira.calls).toEqual([]);
      expect(await pushComment(root.id)).toEqual({
        pushed: false,
        reason: "not-linked",
      });
    });

    it("refuses new reactions and replies on a tombstone, coded commentDeleted", async () => {
      const {
        addCommentFor,
        addCommentReactionFor,
        removeCommentReactionFor,
        deleteCommentFor,
      } = await service();
      const issue = await seedIssue();
      const root = await seedComment(issue.id);
      const reply = await seedComment(issue.id, {
        parentId: root.id,
        authorId: BO,
        body: "Confirmed",
      });
      await deleteCommentFor(await scope(ADA), root.id);
      const bo = await scope(BO);
      expect(await refusal(addCommentReactionFor(bo, root.id, "👍"))).toEqual({
        status: 409,
        code: "commentDeleted",
      });
      expect(
        await refusal(addCommentFor(bo, issue.id, "Me too", undefined, root.id))
      ).toEqual({ status: 409, code: "commentDeleted" });
      // Taking a reaction back is still a harmless no-op.
      expect(await removeCommentReactionFor(bo, root.id, "👍")).toEqual({
        success: true,
        reactions: [],
      });
      // The live replies under it still take reactions.
      expect(
        (await addCommentReactionFor(bo, reply.id, "👍")).reactions
      ).toHaveLength(1);
      expect(
        await d
          .select()
          .from(schema.issueComments)
          .where(eq(schema.issueComments.issueId, issue.id))
      ).toHaveLength(2);
    });
  });

  describe("sync", () => {
    let sync: typeof import("@/lib/jira/sync");
    let remoteComments: {
      id: string;
      body: unknown;
      author?: { accountId: string; displayName: string };
      created: string;
      updated?: string;
    }[] = [];

    const remote = () => {
      remoteUpdated += 60_000;
      return {
        id: REMOTE_ISSUE,
        key: "BETA-7",
        fields: {
          summary: "Checkout total",
          description: null,
          updated: new Date(remoteUpdated).toISOString(),
          attachment: [],
        },
      } as never;
    };
    const ctx = () =>
      ({
        projectId,
        full: false,
        client: {
          baseUrl: "https://acme.example.com",
          getChangelog: async () => ({ values: [], isLast: true }),
          getComments: async () => ({
            comments: remoteComments,
            complete: true,
            total: remoteComments.length,
          }),
        },
        link: { mappingOverrides: null },
        usersByAccount: new Map([["acc-ada", { id: ADA, name: "Ada" }]]),
        usersByEmail: new Map(),
        labelIds: new Map(),
        pendingParents: new Map(),
      }) as never;

    beforeAll(async () => {
      sync = await import("@/lib/jira/sync");
    });
    beforeEach(async () => {
      remoteComments = [];
      await d
        .delete(schema.issues)
        .where(eq(schema.issues.jiraIssueId, REMOTE_ISSUE));
    });

    const created = "2026-03-01T10:00:00.000Z";
    const jiraComment = (id: string, text: string, updated = created) => ({
      id,
      body: adf(paragraph(text)),
      author: { accountId: "acc-ada", displayName: "Ada" },
      created,
      updated,
    });

    it("leaves a tombstone alone whether Jira still lists it or not", async () => {
      remoteComments = [jiraComment("19101", "Root from Jira")];
      await sync.applyRemoteIssue(ctx(), remote());
      const [issue] = await d
        .select()
        .from(schema.issues)
        .where(eq(schema.issues.jiraIssueId, REMOTE_ISSUE));
      if (!issue) throw new Error("issue not synced");
      const [root] = await d
        .select()
        .from(schema.issueComments)
        .where(eq(schema.issueComments.jiraCommentId, "19101"));
      if (!root) throw new Error("comment not synced");
      const reply = await seedComment(issue.id, {
        parentId: root.id,
        authorId: BO,
      });
      const { deleteCommentFor } = await service();
      await deleteCommentFor(await scope(ADA), root.id);
      const tombstone = await commentRow(root.id);

      // Jira still lists it (a stale listing).
      await sync.applyRemoteIssue(ctx(), remote());
      expect(await commentRow(root.id)).toEqual(tombstone);
      expect(
        (
          await d
            .select()
            .from(schema.issueComments)
            .where(eq(schema.issueComments.jiraCommentId, "19101"))
        ).length
      ).toBe(1);

      // Jira no longer lists it: not pruned.
      remoteComments = [];
      await sync.applyRemoteIssue(ctx(), remote());
      expect(await commentRow(root.id)).toEqual(tombstone);
      expect((await commentRow(reply.id))?.parentId).toBe(root.id);
    });

    it("keeps a Menara edit of a Jira comment against an older remote body", async () => {
      remoteComments = [jiraComment("19102", "Old text")];
      await sync.applyRemoteIssue(ctx(), remote());
      const [comment] = await d
        .select()
        .from(schema.issueComments)
        .where(eq(schema.issueComments.jiraCommentId, "19102"));
      if (!comment) throw new Error("comment not synced");
      expect(comment).toMatchObject({ origin: "jira", authorId: ADA });
      const { updateCommentFor } = await service();
      await updateCommentFor(await scope(ADA), comment.id, "New text");
      // A Jira-written comment is pushed as is: no attribution line.
      expect(JSON.stringify(jira.calls[0]?.body)).not.toContain("Written by");

      await sync.applyRemoteIssue(ctx(), remote());
      expect((await commentRow(comment.id))?.body).toBe("New text");
    });

    it("takes edited_at from Jira's updated for a Jira-written comment", async () => {
      remoteComments = [
        jiraComment("19103", "Edited in Jira", "2026-03-02T08:00:00.000Z"),
        jiraComment("19104", "Never edited"),
      ];
      await sync.applyRemoteIssue(ctx(), remote());
      const rows = await d
        .select({
          jiraCommentId: schema.issueComments.jiraCommentId,
          editedAt: schema.issueComments.editedAt,
        })
        .from(schema.issueComments)
        .where(eq(schema.issueComments.origin, "jira"));
      const byId = new Map(rows.map((r) => [r.jiraCommentId, r.editedAt]));
      expect(byId.get("19103")?.toISOString()).toBe("2026-03-02T08:00:00.000Z");
      expect(byId.get("19104")).toBeNull();
    });
  });
});
