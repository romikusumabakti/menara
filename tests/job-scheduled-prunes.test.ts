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
}));
vi.mock("@/lib/assistant/upload-prune", () => ({
  pruneUnsentUploads: prunes.uploads,
  pruneTemporaryConversations: prunes.temporary,
}));
vi.mock("@/server/services/environment-archives", () => ({
  pruneEnvironmentArchives: prunes.archives,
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

  it("approvals/expire", async () => {
    await processJob(job("approvals/expire", {}));
    expect(prunes.approvals).toHaveBeenCalledOnce();
  });
});
