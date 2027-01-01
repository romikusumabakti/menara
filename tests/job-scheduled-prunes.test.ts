import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The repeatable prunes are scheduled with `data: {}` and their payload
// schemas are strict: the legacy projectId → environmentId rewrite must not
// add a key to them (an `environmentId: undefined` key fails a strict schema).
const prunes = vi.hoisted(() => ({
  uploads: vi.fn(async () => {}),
  temporary: vi.fn(async () => {}),
  archives: vi.fn(async () => {}),
  approvals: vi.fn(async () => 0),
  commentDrafts: vi.fn(async (_now: Date) => 0),
  chatFiles: vi.fn(async () => 0),
  chatNotices: vi.fn(async () => 0),
}));
vi.mock("@/lib/assistant/upload-prune", () => ({
  pruneUnsentUploads: prunes.uploads,
  pruneTemporaryConversations: prunes.temporary,
}));
vi.mock("@/server/services/environment-archives", () => ({
  pruneEnvironmentArchives: prunes.archives,
}));
const push = vi.hoisted(() => ({
  pushComment: vi.fn(async (..._args: unknown[]) => ({ pushed: true })),
  failStuckCommentPushes: vi.fn(async (_now: Date) => 0),
}));
vi.mock("@/lib/jira/push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/push")>()),
  pushComment: push.pushComment,
  failStuckCommentPushes: push.failStuckCommentPushes,
}));
vi.mock("@/server/services/comment-attachments", () => ({
  deleteStaleDrafts: prunes.commentDrafts,
}));
vi.mock("@/lib/chat/files", () => ({ sweepChatFiles: prunes.chatFiles }));
vi.mock("@/lib/chat/notices", () => ({
  sweepChatNotices: prunes.chatNotices,
}));
vi.mock("@/lib/approvals/store", () => ({
  expireStaleApprovals: prunes.approvals,
}));

const { processJob } = await import("@/lib/jobs/processor");

const job = (name: string, data: unknown) => ({ name, data }) as unknown as Job;

describe("scheduled prunes run with the payload the scheduler stores", () => {
  beforeEach(() => {
    prunes.uploads.mockClear();
    prunes.temporary.mockClear();
    prunes.archives.mockClear();
    prunes.approvals.mockClear();
    prunes.commentDrafts.mockClear();
    prunes.chatFiles.mockClear();
  });

  it("assistant/uploads.prune", async () => {
    await processJob(job("assistant/uploads.prune", {}));
    expect(prunes.uploads).toHaveBeenCalledOnce();
  });

  it("assistant/temporary.prune", async () => {
    await processJob(job("assistant/temporary.prune", {}));
    expect(prunes.temporary).toHaveBeenCalledOnce();
  });

  it("environment/archives.prune", async () => {
    await processJob(job("environment/archives.prune", {}));
    expect(prunes.archives).toHaveBeenCalledOnce();
  });

  it("issues/comment-drafts.prune", async () => {
    await processJob(job("issues/comment-drafts.prune", {}));
    expect(prunes.commentDrafts).toHaveBeenCalledOnce();
    expect(prunes.commentDrafts.mock.calls[0]?.[0]).toBeInstanceOf(Date);
  });

  it("chat/files.sweep", async () => {
    await processJob(job("chat/files.sweep", {}));
    expect(prunes.chatFiles).toHaveBeenCalledOnce();
    expect(prunes.chatNotices).toHaveBeenCalledOnce();
  });

  it("issues/comment-push.sweep", async () => {
    push.failStuckCommentPushes.mockClear();
    await processJob(job("issues/comment-push.sweep", {}));
    expect(push.failStuckCommentPushes).toHaveBeenCalledOnce();
    expect(push.failStuckCommentPushes.mock.calls[0]?.[0]).toBeInstanceOf(Date);
  });

  it("approvals/expire", async () => {
    await processJob(job("approvals/expire", {}));
    expect(prunes.approvals).toHaveBeenCalledOnce();
  });
});

describe("jira/push.comment", () => {
  const COMMENT = "0197f3a0-1b2c-7def-8000-00000000c001";
  const pushJob = (attemptsMade: number, attempts?: number) =>
    ({
      name: "jira/push.comment",
      data: { commentId: COMMENT },
      attemptsMade,
      opts: attempts === undefined ? {} : { attempts },
    }) as unknown as Job;

  it("tells the push whether this is the job's last try", async () => {
    push.pushComment.mockClear();
    await processJob(pushJob(0, 3));
    await processJob(pushJob(2, 3));
    await processJob(pushJob(0));
    expect(push.pushComment.mock.calls.map((c) => c[2])).toEqual([
      { final: false },
      { final: true },
      { final: true },
    ]);
  });
});
