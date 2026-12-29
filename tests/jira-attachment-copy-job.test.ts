import type { Job } from "bullmq";
import { getTableName, type Table } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The attachment copy as a job: queued after a sweep or a webhook sync, and
// run by the worker. `db` is a small stand-in that answers the link, the
// missing-files and the copy's own queries from `state`.

const state = vi.hoisted(() => ({
  linkEnabled: true,
  files: [] as {
    id: string;
    jiraAttachmentId: string;
    mime: string;
    storageKey: string | null;
  }[],
  queries: [] as string[],
  checkError: null as Error | null,
  enqueue: vi.fn(),
  pullProject: vi.fn(),
  syncIssueById: vi.fn(),
  download: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const missing = () => state.files.filter((f) => f.storageKey === null);
  return {
    db: {
      select: () => ({
        from: (table: Table) => {
          state.queries.push(getTableName(table));
          const check = async <T>(rows: T[]) => {
            if (state.checkError) throw state.checkError;
            return rows;
          };
          return {
            where: () => ({
              limit: () => check([{ enabled: state.linkEnabled }]),
            }),
            innerJoin: () => ({
              where: () => ({
                limit: () => check(missing().slice(0, 1)),
                orderBy: () => ({ limit: async () => missing() }),
              }),
            }),
          };
        },
      }),
      update: () => ({
        set: ({ storageKey }: { storageKey: string }) => ({
          where: () => ({
            returning: async () => {
              const file = missing()[0];
              if (!file) return [];
              file.storageKey = storageKey;
              return [{ id: file.id }];
            },
          }),
        }),
      }),
    },
  };
});
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: state.enqueue,
}));
vi.mock("@/lib/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage")>()),
  putObject: vi.fn(async () => {}),
}));
vi.mock("@/lib/jira/sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/sync")>()),
  pullProject: state.pullProject,
  syncIssueById: state.syncIssueById,
  resolveLink: vi.fn(async () => ({
    link: { enabled: true },
    credentials: {},
  })),
}));
vi.mock("@/lib/jira/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/client")>()),
  JiraClient: class {
    downloadAttachment = state.download;
  },
}));
vi.mock("@/lib/jira/changelog-backfill", () => ({
  backfillChangelog: vi.fn(),
  enqueueChangelogBackfill: vi.fn(),
  shouldStartChangelogBackfill: vi.fn(async () => false),
}));

const { processJob } = await import("@/lib/jobs/processor");
const { parseJobPayload } = await import("@/lib/jobs/payloads");
const { JiraError } = await import("@/lib/jira/client");

const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789ab";
const CONNECTION = "0197f3a0-1b2c-7def-8000-0123456789ac";
const job = (name: string, data: unknown) => ({ name, data }) as unknown as Job;
const sweep = () =>
  processJob(job("jira/sync.project", { projectId: PROJECT }));
const webhook = () =>
  processJob(
    job("jira/issue.changed", {
      connectionId: CONNECTION,
      jiraIssueId: "10100",
    })
  );
const file = (id: string, storageKey: string | null = null) => ({
  id,
  jiraAttachmentId: id,
  mime: "image/png",
  storageKey,
});
const QUEUED = [
  "jira/attachments.copy",
  { projectId: PROJECT },
  {
    attempts: 3,
    backoffMs: 30_000,
    jobId: `jira-attachments-copy-${PROJECT}`,
  },
];
const SWEPT = { scanned: 1, applied: 1, skipped: 0, failed: 0 };

beforeEach(() => {
  vi.restoreAllMocks();
  state.linkEnabled = true;
  state.files = [file("10001"), file("10002")];
  state.queries = [];
  state.checkError = null;
  state.enqueue.mockReset();
  state.pullProject.mockReset().mockResolvedValue(SWEPT);
  state.syncIssueById
    .mockReset()
    .mockResolvedValue({ result: "applied", projectId: PROJECT });
  state.download.mockReset().mockResolvedValue({ bytes: new Uint8Array([1]) });
});

describe("queueing the attachment copy", () => {
  it("queues one copy after a sweep when files are missing", async () => {
    expect(await sweep()).toEqual(SWEPT);
    expect(state.enqueue.mock.calls).toEqual([QUEUED]);
  });

  it("queues nothing when every file is copied, or when the link is off", async () => {
    state.files = [file("10001", "issues/done")];
    await sweep();
    state.files = [file("10002")];
    state.linkEnabled = false;
    await sweep();
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it("queues a copy after a webhook sync that applied an issue, not after a skipped or unlinked one", async () => {
    for (const outcome of [
      { result: "skipped", projectId: PROJECT },
      { result: "unlinked", projectId: null },
    ]) {
      state.syncIssueById.mockResolvedValueOnce(outcome);
      expect(await webhook()).toBe(outcome.result);
    }
    expect(state.queries).toEqual([]);
    expect(state.enqueue).not.toHaveBeenCalled();

    expect(await webhook()).toBe("applied");
    expect(state.enqueue.mock.calls).toEqual([QUEUED]);
  });

  it("does not fail the sweep or the webhook sync when the check or the queue fails", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    state.checkError = new Error("database down");
    expect(await sweep()).toEqual(SWEPT);
    expect(await webhook()).toBe("applied");
    expect(state.enqueue).not.toHaveBeenCalled();

    state.checkError = null;
    state.enqueue.mockRejectedValue(new Error("queue down"));
    expect(await sweep()).toEqual(SWEPT);
    expect(await webhook()).toBe("applied");
    expect(logged).toHaveBeenCalledTimes(4);
  });
});

describe("jira/attachments.copy", () => {
  it("returns the outcome of a copy with skipped files as a success", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    state.download.mockRejectedValueOnce(new JiraError(404, "gone"));
    expect(
      await processJob(job("jira/attachments.copy", { projectId: PROJECT }))
    ).toEqual({ copied: 1, skipped: 1 });
  });

  it("rejects a payload without a uuid projectId", () => {
    for (const data of [{}, { projectId: "acme" }]) {
      expect(() => parseJobPayload("jira/attachments.copy", data)).toThrow(
        /jira\/attachments\.copy/
      );
    }
  });
});
