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

// Files in comments against a real Postgres
// (server/services/comment-attachments.ts, the comment writes in
// server/services/issues.ts, lib/jira/push.ts pushComment, lib/jira/sync.ts
// syncAttachments): drafts attached on post and refused when not the
// author's, the 24 h sweep, the per-comment push state (pending, failed with
// a code, cleared on success and by Retry), each file uploaded to Jira once,
// files dropped by an edit or a delete removed from Jira, and a sync that
// does not mirror Menara's own uploads back. Jira, object storage and the
// queue are stubs.
//
//   COMMENTS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/comment-attachments-scratch.test.ts
const enabled = process.env.COMMENTS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "comment_attachments_scratch";

const stub = vi.hoisted(() => ({
  calls: [] as { method: string; args: unknown[] }[],
  nextAttachmentId: 20_000,
  nextCommentId: 30_000,
  failUpload: null as null | (() => Error),
  failAdd: null as null | (() => Error),
  failUpdate: null as null | (() => Error),
  enqueued: [] as { name: string; data: unknown; jobId?: string }[],
  failEnqueue: false,
  // Comments a push job is still queued or running for (pendingJobData).
  liveJobs: [] as string[],
  stored: [] as string[],
  deletedObjects: [] as string[],
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: async (name: string, data: unknown, opts?: { jobId?: string }) => {
    if (stub.failEnqueue) throw new Error("queue down");
    stub.enqueued.push({ name, data, jobId: opts?.jobId });
  },
  pendingJobData: async () => stub.liveJobs.map((commentId) => ({ commentId })),
}));
vi.mock("@/lib/notifications/bus", () => ({
  publishNotification: async () => {},
}));
vi.mock("@/lib/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage")>()),
  putObject: async (key: string) => {
    stub.stored.push(key);
  },
  deleteStoredObjects: async (keys: readonly string[]) => {
    stub.deletedObjects.push(...keys);
  },
  getObjectBytes: async () => new Uint8Array([1, 2, 3]),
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
      async uploadAttachment(...args: unknown[]) {
        stub.calls.push({ method: "upload", args });
        if (stub.failUpload) throw stub.failUpload();
        return { id: String(stub.nextAttachmentId++) };
      }
      async deleteAttachment(...args: unknown[]) {
        stub.calls.push({ method: "deleteAttachment", args });
      }
      async getMediaId() {
        return null;
      }
      async addComment(...args: unknown[]) {
        stub.calls.push({ method: "add", args });
        if (stub.failAdd) throw stub.failAdd();
        return { id: String(stub.nextCommentId++) };
      }
      async updateComment(...args: unknown[]) {
        stub.calls.push({ method: "update", args });
        if (stub.failUpdate) throw stub.failUpdate();
      }
      async deleteComment(...args: unknown[]) {
        stub.calls.push({ method: "delete", args });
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
  `00000000-0000-7000-8000-00000000f4${String(n).padStart(2, "0")}`;
const ADA = u(1);
const BO = u(2);

const calls = (method: string) => stub.calls.filter((c) => c.method === method);

describe.skipIf(!enabled)("comment attachments on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let projectId = "";
  let nextNumber = 1;

  const seedIssue = async (linked = true) => {
    const number = nextNumber++;
    return one(
      await d
        .insert(schema.issues)
        .values({
          projectId,
          number,
          title: "Checkout total",
          createdById: ADA,
          jiraIssueId: linked ? `${8000 + number}` : null,
          jiraKey: linked ? `BETA-${100 + number}` : null,
        })
        .returning()
    );
  };
  const scope = async (id: string) =>
    (await import("@/lib/access-scope")).accessScopeForUser(id);
  const service = () => import("@/server/services/issues");
  const files = () => import("@/server/services/comment-attachments");
  const upload = async (userId: string, issueId: string, name: string) => {
    const { uploadDraftAttachmentFor } = await files();
    return uploadDraftAttachmentFor(
      await scope(userId),
      issueId,
      new File([new Uint8Array([1, 2, 3])], name, {
        type: name.endsWith(".png") ? "image/png" : "text/plain",
      })
    );
  };
  const attachment = async (id: string) =>
    (
      await d
        .select()
        .from(schema.issueAttachments)
        .where(eq(schema.issueAttachments.id, id))
    )[0];
  const commentRow = async (id: string) =>
    (
      await d
        .select()
        .from(schema.issueComments)
        .where(eq(schema.issueComments.id, id))
    )[0];
  /** Post a comment with files the way the page does; answers its id. */
  const post = async (
    issueId: string,
    body: string,
    attachmentIds: string[] = []
  ) => {
    const { addCommentFor } = await service();
    const result = await addCommentFor(
      await scope(ADA),
      issueId,
      body,
      undefined,
      undefined,
      attachmentIds
    );
    if (!result.id) throw new Error(`comment not added: ${result.message}`);
    return result.id;
  };
  /** Move a comment's push_state_at `minutes` into the past. */
  const agePushState = async (id: string, minutes: number) => {
    await d
      .update(schema.issueComments)
      .set({ pushStateAt: new Date(Date.now() - minutes * 60_000) })
      .where(eq(schema.issueComments.id, id));
  };
  const jiraError = async (status: number) => {
    const { JiraError } = await import("@/lib/jira/client");
    return new JiraError(status, "");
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

    for (const [id, name] of [
      [ADA, "Ada"],
      [BO, "Bo"],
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
    for (const userId of [ADA, BO]) {
      await d.insert(schema.projectMembers).values({ projectId, userId });
    }
    // A plaintext token decrypts to itself (lib/secrets legacy path).
    const connectionId = one(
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

  beforeEach(() => {
    stub.calls = [];
    stub.failUpload = null;
    stub.failAdd = null;
    stub.failUpdate = null;
    stub.enqueued = [];
    stub.failEnqueue = false;
    stub.liveJobs = [];
    stub.stored = [];
    stub.deletedObjects = [];
  });

  describe("drafts", () => {
    it("attaches a draft on post: state attached, comment_id set, listed with its comment", async () => {
      const issue = await seedIssue(false);
      const file = await upload(ADA, issue.id, "shot.png");
      expect(await attachment(file.id)).toMatchObject({
        state: "draft",
        commentId: null,
        uploadedById: ADA,
      });
      const { listIssueAttachmentsFor } = await import(
        "@/server/services/issue-attachments"
      );
      // A draft is not posted yet: the issue does not list it.
      expect(await listIssueAttachmentsFor(await scope(ADA), issue.id)).toEqual(
        []
      );
      const commentId = await post(issue.id, `Look ![shot.png](${file.href})`, [
        file.id,
      ]);
      expect(await attachment(file.id)).toMatchObject({
        state: "attached",
        commentId,
      });
      expect(
        await listIssueAttachmentsFor(await scope(ADA), issue.id)
      ).toMatchObject([{ id: file.id, commentId, source: "menara" }]);
      // Not linked to Jira: nothing is waiting on a push.
      expect((await commentRow(commentId))?.pushState).toBeNull();
    });

    it("refuses someone else's draft, coded commentAttachmentInvalid, and posts nothing", async () => {
      const { addCommentFor } = await service();
      const issue = await seedIssue(false);
      const bos = await upload(BO, issue.id, "notes.txt");
      expect(
        await refusal(
          addCommentFor(
            await scope(ADA),
            issue.id,
            `Mine [📎 notes.txt](${bos.href})`,
            undefined,
            undefined,
            [bos.id]
          )
        )
      ).toEqual({ status: 400, code: "commentAttachmentInvalid" });
      expect(
        await d
          .select()
          .from(schema.issueComments)
          .where(eq(schema.issueComments.issueId, issue.id))
      ).toEqual([]);
      expect(await attachment(bos.id)).toMatchObject({ state: "draft" });
    });

    it("sweeps drafts older than 24 h with their objects, and keeps younger and posted ones", async () => {
      const { deleteStaleDrafts } = await files();
      const issue = await seedIssue(false);
      const old = await upload(ADA, issue.id, "old.txt");
      const young = await upload(ADA, issue.id, "young.txt");
      const posted = await upload(ADA, issue.id, "posted.txt");
      await post(issue.id, `[📎 posted.txt](${posted.href})`, [posted.id]);
      const now = new Date();
      for (const [id, hours] of [
        [old.id, 25],
        [young.id, 23],
        [posted.id, 48],
      ] as const) {
        await d
          .update(schema.issueAttachments)
          .set({ createdAt: new Date(now.getTime() - hours * 3_600_000) })
          .where(eq(schema.issueAttachments.id, id));
      }
      const oldKey = (await attachment(old.id))?.storageKey;
      expect(await deleteStaleDrafts(now)).toBe(1);
      expect(await attachment(old.id)).toBeUndefined();
      expect(stub.deletedObjects).toEqual([oldKey]);
      expect(await attachment(young.id)).toBeDefined();
      expect(await attachment(posted.id)).toBeDefined();
    });
  });

  describe("push to Jira", () => {
    it("marks a new comment pending and queues one push job per comment", async () => {
      const issue = await seedIssue();
      const id = await post(issue.id, "Total is wrong");
      expect((await commentRow(id))?.pushState).toBe("pending");
      expect(stub.enqueued).toEqual([
        {
          name: "jira/push.comment",
          data: { commentId: id },
          jobId: `jira-push-comment-${id}`,
        },
      ]);
    });

    it("marks it failed when the queue is down, so Retry is offered", async () => {
      const issue = await seedIssue();
      stub.failEnqueue = true;
      const id = await post(issue.id, "Total is wrong");
      expect(await commentRow(id)).toMatchObject({
        pushState: "failed",
        pushError: "jiraUnavailable",
      });
    });

    it("uploads each file once, links it, and a retry after a failed post does not upload again", async () => {
      const { pushComment } = await import("@/lib/jira/push");
      const issue = await seedIssue();
      const file = await upload(ADA, issue.id, "shot.png");
      const id = await post(issue.id, `Look ![shot.png](${file.href})`, [
        file.id,
      ]);
      stub.failAdd = await jiraError(503).then((e) => () => e);
      expect(await pushComment(id)).toEqual({
        pushed: false,
        reason: "failed",
      });
      expect(calls("upload")).toHaveLength(1);
      const jiraAttachmentId = (await attachment(file.id))?.jiraAttachmentId;
      expect(jiraAttachmentId).toMatch(/^\d+$/);
      expect(await commentRow(id)).toMatchObject({
        pushState: "failed",
        pushError: "jiraUnavailable",
        jiraCommentId: null,
      });

      const { retryCommentPushFor } = await service();
      expect(await retryCommentPushFor(await scope(BO), id)).toEqual({
        id,
        pushState: "pending",
      });
      expect((await commentRow(id))?.pushState).toBe("pending");
      stub.failAdd = null;
      expect(await pushComment(id)).toEqual({ pushed: true, fields: [] });
      expect(calls("upload")).toHaveLength(1);
      expect(await commentRow(id)).toMatchObject({
        pushState: null,
        pushError: null,
      });
      const posted = JSON.stringify(calls("add").at(-1)?.args[1]);
      expect(posted).toContain(
        `/rest/api/3/attachment/content/${jiraAttachmentId}`
      );
    });

    it("a transient failure with tries left throws and leaves the comment pending", async () => {
      const { pushComment } = await import("@/lib/jira/push");
      const issue = await seedIssue();
      const id = await post(issue.id, "Total is wrong");
      stub.failAdd = await jiraError(503).then((e) => () => e);
      await expect(
        pushComment(id, undefined, { final: false })
      ).rejects.toMatchObject({ status: 503 });
      expect((await commentRow(id))?.pushState).toBe("pending");
    });

    it("an upload Jira refuses fails the push, coded jiraAttachmentUploadFailed, and posts no comment", async () => {
      const { pushComment } = await import("@/lib/jira/push");
      const issue = await seedIssue();
      const file = await upload(ADA, issue.id, "trace.txt");
      const id = await post(issue.id, `[📎 trace.txt](${file.href})`, [
        file.id,
      ]);
      stub.failUpload = await jiraError(413).then((e) => () => e);
      expect(await pushComment(id, undefined, { final: false })).toEqual({
        pushed: false,
        reason: "failed",
      });
      expect(await commentRow(id)).toMatchObject({
        pushState: "failed",
        pushError: "jiraAttachmentUploadFailed",
        jiraCommentId: null,
      });
      expect(calls("add")).toEqual([]);
    });

    it("Retry refuses a comment whose push did not fail, coded commentPushNotFailed", async () => {
      const { retryCommentPushFor } = await service();
      const issue = await seedIssue();
      const id = await post(issue.id, "Total is wrong");
      expect(await refusal(retryCommentPushFor(await scope(ADA), id))).toEqual({
        status: 409,
        code: "commentPushNotFailed",
      });
    });

    it("a failed catch-up write is retried as a PUT of the current body", async () => {
      const { pushComment } = await import("@/lib/jira/push");
      const issue = await seedIssue();
      const id = await post(issue.id, "Edited in flight");
      await d
        .update(schema.issueComments)
        .set({
          jiraCommentId: "39001",
          pushState: "failed",
          pushError: "jiraUnavailable",
        })
        .where(eq(schema.issueComments.id, id));
      expect(await pushComment(id)).toEqual({ pushed: true, fields: [] });
      expect(calls("add")).toEqual([]);
      expect(calls("update")).toHaveLength(1);
      expect(JSON.stringify(calls("update")[0]?.args[2])).toContain(
        "Edited in flight"
      );
      expect((await commentRow(id))?.pushState).toBeNull();
    });
  });

  describe("stuck and failed pushes", () => {
    it("stamps push_state_at with each state and clears it once pushed", async () => {
      const { pushComment } = await import("@/lib/jira/push");
      const issue = await seedIssue();
      const before = Date.now();
      const id = await post(issue.id, "Total is wrong");
      const pending = await commentRow(id);
      expect(pending?.pushState).toBe("pending");
      expect(pending?.pushStateAt?.getTime()).toBeGreaterThanOrEqual(
        before - 1000
      );
      expect(await pushComment(id)).toEqual({ pushed: true, fields: [] });
      expect(await commentRow(id)).toMatchObject({
        pushState: null,
        pushStateAt: null,
      });
    });

    it("an upload failing transiently fails the push at once: the job never uploads the file again", async () => {
      const { pushComment } = await import("@/lib/jira/push");
      const issue = await seedIssue();
      const file = await upload(ADA, issue.id, "trace.txt");
      const id = await post(issue.id, `[📎 trace.txt](${file.href})`, [
        file.id,
      ]);
      for (const status of [503, 0]) {
        stub.failUpload = await jiraError(status).then((e) => () => e);
        expect(await pushComment(id, undefined, { final: false })).toEqual({
          pushed: false,
          reason: "failed",
        });
        expect(await commentRow(id)).toMatchObject({
          pushState: "failed",
          pushError: "jiraAttachmentUploadFailed",
        });
      }
      expect(calls("add")).toEqual([]);
    });

    it("Retry after a failure queues a job of its own, not swallowed by the last try's job id", async () => {
      const { retryCommentPushFor } = await service();
      const issue = await seedIssue();
      const id = await post(issue.id, "Total is wrong");
      await d
        .update(schema.issueComments)
        .set({ pushState: "failed", pushError: "jiraUnavailable" })
        .where(eq(schema.issueComments.id, id));
      stub.enqueued = [];
      await retryCommentPushFor(await scope(BO), id);
      const jobId = stub.enqueued[0]?.jobId ?? "";
      expect(jobId.startsWith(`jira-push-comment-${id}-retry-`)).toBe(true);
    });

    it("Retry takes a comment pending over 5 minutes whose job is gone", async () => {
      const { retryCommentPushFor } = await service();
      const issue = await seedIssue();
      const id = await post(issue.id, "Total is wrong");
      await agePushState(id, 6);
      stub.enqueued = [];
      expect(await retryCommentPushFor(await scope(BO), id)).toEqual({
        id,
        pushState: "pending",
      });
      expect(stub.enqueued).toHaveLength(1);
      // The clock restarts: an immediate second Retry is refused.
      const row = await commentRow(id);
      expect(Date.now() - (row?.pushStateAt?.getTime() ?? 0)).toBeLessThan(
        60_000
      );
      expect(await refusal(retryCommentPushFor(await scope(BO), id))).toEqual({
        status: 409,
        code: "commentPushNotFailed",
      });
    });

    it("Retry refuses a pending comment under 5 minutes old, or one whose job is still live", async () => {
      const { retryCommentPushFor } = await service();
      const issue = await seedIssue();
      const id = await post(issue.id, "Total is wrong");
      await agePushState(id, 4);
      expect(await refusal(retryCommentPushFor(await scope(BO), id))).toEqual({
        status: 409,
        code: "commentPushNotFailed",
      });
      await agePushState(id, 30);
      stub.liveJobs = [id];
      expect(await refusal(retryCommentPushFor(await scope(BO), id))).toEqual({
        status: 409,
        code: "commentPushNotFailed",
      });
      expect((await commentRow(id))?.pushState).toBe("pending");
    });

    it("the push sweep fails comments pending 15 minutes with no live job, and only those", async () => {
      const { failStuckCommentPushes } = await import("@/lib/jira/push");
      // Only this test's comments wait on a push.
      await d
        .update(schema.issueComments)
        .set({ pushState: null, pushError: null, pushStateAt: null });
      const issue = await seedIssue();
      const stuck = await post(issue.id, "Stuck");
      const running = await post(issue.id, "Still running");
      const recent = await post(issue.id, "Recent");
      await agePushState(stuck, 16);
      await agePushState(running, 16);
      await agePushState(recent, 10);
      stub.liveJobs = [running];
      expect(await failStuckCommentPushes()).toBe(1);
      expect(await commentRow(stuck)).toMatchObject({
        pushState: "failed",
        pushError: "jiraUnavailable",
      });
      expect((await commentRow(running))?.pushState).toBe("pending");
      expect((await commentRow(recent))?.pushState).toBe("pending");
    });
  });

  describe("edit and delete", () => {
    /** A comment already in Jira with one file uploaded there. */
    const pushedComment = async () => {
      const { pushComment } = await import("@/lib/jira/push");
      const issue = await seedIssue();
      const file = await upload(ADA, issue.id, "shot.png");
      const id = await post(issue.id, `Look ![shot.png](${file.href})`, [
        file.id,
      ]);
      await pushComment(id);
      const jiraAttachmentId = (await attachment(file.id))
        ?.jiraAttachmentId as string;
      stub.calls = [];
      return { issue, file, id, jiraAttachmentId };
    };

    it("an edit that adds a file uploads it first and stores its Jira id", async () => {
      const { updateCommentFor } = await service();
      const { issue, file, id } = await pushedComment();
      const added = await upload(ADA, issue.id, "trace.txt");
      await updateCommentFor(
        await scope(ADA),
        id,
        `Look ![shot.png](${file.href}) and [📎 trace.txt](${added.href})`,
        undefined,
        [added.id]
      );
      expect(calls("upload")).toHaveLength(1);
      const stored = await attachment(added.id);
      expect(stored).toMatchObject({ state: "attached", commentId: id });
      expect(stored?.jiraAttachmentId).toBeTruthy();
      expect(JSON.stringify(calls("update")[0]?.args[2])).toContain(
        `/rest/api/3/attachment/content/${stored?.jiraAttachmentId}`
      );
    });

    it("the page's edit that drops a file removes it here and in Jira", async () => {
      const { updateCommentFor } = await service();
      const { file, id, jiraAttachmentId } = await pushedComment();
      const storageKey = (await attachment(file.id))?.storageKey;
      await updateCommentFor(
        await scope(ADA),
        id,
        "No screenshot after all",
        undefined,
        [],
        { dropUnnamedFiles: true }
      );
      expect(await attachment(file.id)).toBeUndefined();
      expect(stub.deletedObjects).toEqual([storageKey]);
      expect(calls("deleteAttachment").map((c) => c.args[0])).toEqual([
        jiraAttachmentId,
      ]);
    });

    it("an agent's edit that no longer links a file keeps it, here and in Jira", async () => {
      const { updateCommentFor } = await service();
      const { file, id } = await pushedComment();
      await updateCommentFor(
        await scope(ADA),
        id,
        "Reworded without the link",
        undefined,
        [],
        { sawWholeBody: () => true }
      );
      expect((await commentRow(id))?.body).toBe("Reworded without the link");
      expect(await attachment(file.id)).toMatchObject({
        state: "attached",
        commentId: id,
      });
      expect(stub.deletedObjects).toEqual([]);
      expect(calls("deleteAttachment")).toEqual([]);
    });

    it("an agent's edit of a body it could not read whole is refused, coded commentBodyIncomplete", async () => {
      const { updateCommentFor } = await service();
      const { commentBodyShownWhole } = await import(
        "@/lib/assistant/tools/issues"
      );
      const issue = await seedIssue();
      const file = await upload(ADA, issue.id, "shot.png");
      const long = `${"Long notes. ".repeat(400)}![shot.png](${file.href})`;
      const id = await post(issue.id, long, [file.id]);
      expect(
        await refusal(
          updateCommentFor(await scope(ADA), id, "Long notes.", undefined, [], {
            sawWholeBody: commentBodyShownWhole,
          })
        )
      ).toEqual({ status: 409, code: "commentBodyIncomplete" });
      expect((await commentRow(id))?.body).toBe(long);
      expect(await attachment(file.id)).toMatchObject({ state: "attached" });
    });

    it("an edit Jira took clears the comment's failed push state", async () => {
      const { updateCommentFor } = await service();
      const { file, id } = await pushedComment();
      await d
        .update(schema.issueComments)
        .set({
          pushState: "failed",
          pushError: "jiraUnavailable",
          pushStateAt: new Date(),
        })
        .where(eq(schema.issueComments.id, id));
      await updateCommentFor(
        await scope(ADA),
        id,
        `Look again ![shot.png](${file.href})`
      );
      expect(calls("update")).toHaveLength(1);
      expect(await commentRow(id)).toMatchObject({
        body: `Look again ![shot.png](${file.href})`,
        pushState: null,
        pushError: null,
        pushStateAt: null,
      });
    });

    it("an upload Jira refuses during an edit changes nothing, coded jiraAttachmentUploadFailed", async () => {
      const { updateCommentFor } = await service();
      const { issue, file, id } = await pushedComment();
      const added = await upload(ADA, issue.id, "trace.txt");
      stub.failUpload = await jiraError(413).then((e) => () => e);
      expect(
        await refusal(
          updateCommentFor(
            await scope(ADA),
            id,
            `Look ![shot.png](${file.href}) [📎 trace.txt](${added.href})`,
            undefined,
            [added.id]
          )
        )
      ).toEqual({ status: 502, code: "jiraAttachmentUploadFailed" });
      expect(calls("update")).toEqual([]);
      expect(await attachment(added.id)).toMatchObject({ state: "draft" });
    });

    it("deleting a comment deletes its files in Jira and in storage", async () => {
      const { deleteCommentFor } = await service();
      const { file, id, jiraAttachmentId } = await pushedComment();
      const storageKey = (await attachment(file.id))?.storageKey;
      await deleteCommentFor(await scope(ADA), id);
      expect(calls("delete")).toHaveLength(1);
      expect(calls("deleteAttachment").map((c) => c.args[0])).toEqual([
        jiraAttachmentId,
      ]);
      expect(stub.deletedObjects).toEqual([storageKey]);
    });

    it("a comment's file is not deleted from the Attachments list, coded attachmentInComment", async () => {
      const { deleteIssueAttachmentFor } = await import(
        "@/server/services/issue-attachments"
      );
      const { file } = await pushedComment();
      expect(
        await refusal(deleteIssueAttachmentFor(await scope(ADA), file.id))
      ).toMatchObject({ status: 409, code: "attachmentInComment" });
    });
  });

  describe("sync", () => {
    it("does not mirror an attachment whose id is a local file's Jira id", async () => {
      const { syncAttachments } = await import("@/lib/jira/sync");
      const { issue, file, jiraAttachmentId } = await (async () => {
        const { pushComment } = await import("@/lib/jira/push");
        const issue = await seedIssue();
        const file = await upload(ADA, issue.id, "shot.png");
        const id = await post(issue.id, `![shot.png](${file.href})`, [file.id]);
        await pushComment(id);
        return {
          issue,
          file,
          jiraAttachmentId: (await attachment(file.id))
            ?.jiraAttachmentId as string,
        };
      })();
      await syncAttachments(issue.id, [
        { id: jiraAttachmentId, filename: "shot.png", mimeType: "image/png" },
        { id: "910777", filename: "from-jira.txt", mimeType: "text/plain" },
      ] as never);
      const mirrored = await d
        .select({ id: schema.issueJiraAttachments.jiraAttachmentId })
        .from(schema.issueJiraAttachments)
        .where(eq(schema.issueJiraAttachments.issueId, issue.id));
      expect(mirrored).toEqual([{ id: "910777" }]);
      const { listIssueAttachmentsFor } = await import(
        "@/server/services/issue-attachments"
      );
      const listed = await listIssueAttachmentsFor(await scope(ADA), issue.id);
      expect(listed.map((a) => a.filename).sort()).toEqual([
        "from-jira.txt",
        "shot.png",
      ]);
      expect(listed.find((a) => a.id === file.id)?.source).toBe("menara");
    });
  });
});
