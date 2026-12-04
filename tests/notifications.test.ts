import { beforeEach, describe, expect, it, vi } from "vitest";

const PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a1";

const inserted: unknown[] = [];
const state = vi.hoisted(() => ({
  insertFails: false,
  visible: new Set<string>(),
  orgRoles: new Map<string, string>(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: (row: Record<string, unknown>) => ({
        returning: async () => {
          if (state.insertFails) throw new Error("insert failed");
          inserted.push(row);
          return [{ ...row, id: `n${inserted.length}` }];
        },
      }),
    }),
  },
}));

// The recipient re-check: who can see the project, who holds which job role.
vi.mock("@/lib/access-scope", () => ({
  canSeeProject: vi.fn(async (userId: string, projectId: string) =>
    state.visible.has(`${userId}:${projectId}`)
  ),
  holdsOrgRole: vi.fn(async (userId: string, roles: readonly string[]) =>
    roles.includes(state.orgRoles.get(userId) ?? "")
  ),
}));

const publishNotification = vi.fn(async (_message: unknown) => {});
vi.mock("@/lib/notifications/bus", () => ({ publishNotification }));
const enqueue = vi.fn(async (..._args: unknown[]) => {});
vi.mock("@/lib/queue", () => ({
  enqueue,
  NOTIFICATION_PUSH_ATTEMPTS: 5,
  NOTIFICATION_PUSH_BACKOFF_MS: 30_000,
}));

const {
  createNotification,
  notifyIssueAssigned,
  notifyIssueMention,
  notifyJiraPushFailed,
  notifyRunFailed,
  pushOncePerRecipient,
} = await import("@/lib/notifications");

beforeEach(() => {
  inserted.length = 0;
  state.insertFails = false;
  state.visible = new Set([`user-1:${PROJECT}`, `u1:${PROJECT}`]);
  state.orgRoles = new Map([["admin-1", "admin"]]);
  publishNotification.mockReset();
  publishNotification.mockImplementation(async () => {});
  enqueue.mockReset();
  enqueue.mockImplementation(async () => {});
});

describe("createNotification", () => {
  const base = {
    userId: "user-1",
    type: "issue_assigned" as const,
    data: { key: "ACME", number: 1, title: "Report empty" },
    href: "/ACME/issues/1",
  };

  it("stores one row, publishes it and enqueues its push once", async () => {
    const row = await createNotification({
      ...base,
      audience: { projectId: PROJECT },
    });
    expect(row).toMatchObject({ id: "n1", userId: "user-1" });
    expect(inserted).toEqual([
      {
        userId: "user-1",
        type: "issue_assigned",
        data: base.data,
        href: base.href,
      },
    ]);
    expect(publishNotification).toHaveBeenCalledTimes(1);
    expect(publishNotification).toHaveBeenCalledWith({
      userId: "user-1",
      id: "n1",
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      "notifications/push",
      { notificationId: "n1" },
      expect.objectContaining({ jobId: "n1" })
    );
  });

  it("drops a recipient who can no longer see the project", async () => {
    const row = await createNotification({
      ...base,
      userId: "outsider",
      audience: { projectId: PROJECT },
    });
    expect(row).toBeNull();
    expect(inserted).toEqual([]);
    expect(publishNotification).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("checks org-wide kinds against the job role", async () => {
    const disk = {
      type: "server_disk_low" as const,
      data: { server: "web-1" },
      href: "/servers",
      audience: { orgRoles: ["admin", "infra"] as const },
    };
    expect(
      await createNotification({ ...disk, userId: "admin-1" })
    ).not.toBeNull();
    expect(await createNotification({ ...disk, userId: "user-1" })).toBeNull();
    expect(inserted).toHaveLength(1);
  });

  it("keeps the row when publishing or enqueueing fails", async () => {
    publishNotification.mockRejectedValue(new Error("valkey down"));
    enqueue.mockRejectedValue(new Error("valkey down"));
    const row = await createNotification({
      ...base,
      audience: { projectId: PROJECT },
    });
    expect(row).toMatchObject({ id: "n1" });
  });

  it("does not hold the caller when Valkey never answers", async () => {
    vi.useFakeTimers();
    try {
      publishNotification.mockImplementation(() => new Promise(() => {}));
      enqueue.mockImplementation(() => new Promise(() => {}));
      const pending = createNotification({
        ...base,
        audience: { projectId: PROJECT },
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await pending).toMatchObject({ id: "n1" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stores and publishes but leaves the push to the caller with push: false", async () => {
    const row = await createNotification({
      ...base,
      audience: { projectId: PROJECT },
      push: false,
    });
    expect(row).toMatchObject({ id: "n1" });
    expect(publishNotification).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("never throws when the insert fails", async () => {
    state.insertFails = true;
    expect(
      await createNotification({ ...base, audience: { projectId: PROJECT } })
    ).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("notifyJiraPushFailed", () => {
  beforeEach(() => {
    inserted.length = 0;
  });

  it("tells the editor which issue and field did not reach Jira", async () => {
    await notifyJiraPushFailed({
      userId: "user-1",
      projectId: PROJECT,
      projectKey: "BMEM",
      number: 45,
      fields: "status",
      reason: "no_transition",
    });
    expect(inserted).toEqual([
      {
        userId: "user-1",
        type: "jira_push_failed",
        data: {
          key: "BMEM",
          number: 45,
          fields: "status",
          reason: "no_transition",
        },
        href: "/BMEM/issues/45",
      },
    ]);
  });

  it("does nothing when the edit has no known author", async () => {
    await notifyJiraPushFailed({
      userId: undefined,
      projectId: PROJECT,
      projectKey: "BMEM",
      number: 45,
      fields: "status",
      reason: "conflict",
    });
    expect(inserted).toEqual([]);
  });
});

describe("issue notifications show the key people see", () => {
  beforeEach(() => {
    inserted.length = 0;
  });

  it("stores the Jira key of a mirrored issue and links the Menara URL", async () => {
    await notifyIssueAssigned({
      assigneeId: "user-1",
      actorId: "user-2",
      projectId: PROJECT,
      projectKey: "ACME",
      number: 12,
      jiraKey: "BETA-7",
      title: "Report empty",
    });
    expect(inserted).toEqual([
      {
        userId: "user-1",
        type: "issue_assigned",
        data: { key: "BETA", number: 7, title: "Report empty" },
        href: "/ACME/issues/12",
      },
    ]);
  });

  it("keeps the Menara key of an issue that mirrors nothing", async () => {
    await notifyIssueMention({
      userId: "user-1",
      actorId: "user-2",
      projectId: PROJECT,
      projectKey: "ACME",
      number: 12,
      jiraKey: null,
      title: "Report empty",
    });
    expect(inserted).toEqual([
      {
        userId: "user-1",
        type: "issue_mention",
        data: { key: "ACME", number: 12, title: "Report empty" },
        href: "/ACME/issues/12",
      },
    ]);
  });

  it("stores the Jira key in a push failure", async () => {
    await notifyJiraPushFailed({
      userId: "user-1",
      projectId: PROJECT,
      projectKey: "ACME",
      number: 12,
      jiraKey: "BETA-7",
      fields: "status",
      reason: "conflict",
    });
    expect(inserted).toMatchObject([
      { data: { key: "BETA", number: 7 }, href: "/ACME/issues/12" },
    ]);
  });
});

describe("notifyRunFailed", () => {
  beforeEach(() => {
    inserted.length = 0;
  });

  const base = {
    userId: "u1",
    projectId: PROJECT,
    projectKey: "ACME",
    envSlug: "staging",
    environmentName: "ACME · Staging",
    description: "Deploy web v1 (manual)",
  };

  it("stores the run kind on run_failed", async () => {
    await notifyRunFailed({ ...base, kind: "deploy" });
    expect(inserted).toEqual([
      {
        userId: "u1",
        type: "run_failed",
        data: {
          environment: "ACME · Staging",
          description: "Deploy web v1 (manual)",
          kind: "deploy",
        },
        href: "/ACME/staging/history",
      },
    ]);
  });

  it("stores no kind for a run without one", async () => {
    await notifyRunFailed({ ...base, kind: null });
    expect(inserted).toHaveLength(1);
    expect((inserted[0] as { data: object }).data).not.toHaveProperty("kind");
  });
});

describe("pushOncePerRecipient", () => {
  const row = (id: string, userId: string) =>
    ({ id, userId }) as unknown as NonNullable<
      Awaited<ReturnType<typeof createNotification>>
    >;

  it("pushes a lone row itself and one summary for a recipient with several", async () => {
    await pushOncePerRecipient(
      [row("a1", "u1"), row("b1", "u2"), row("b2", "u2"), row("b3", "u2")],
      { type: "issue_status_changed", href: "/issues?status=resolved" }
    );
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(
      "notifications/push",
      { notificationId: "a1" },
      expect.objectContaining({ jobId: "a1" })
    );
    expect(enqueue).toHaveBeenCalledWith(
      "notifications/push.summary",
      {
        userId: "u2",
        type: "issue_status_changed",
        count: 3,
        href: "/issues?status=resolved",
      },
      expect.objectContaining({ jobId: "summary-b1" })
    );
  });

  it("enqueues nothing without rows and never throws", async () => {
    await pushOncePerRecipient([], { type: "issue_assigned", href: "/issues" });
    expect(enqueue).not.toHaveBeenCalled();
    enqueue.mockRejectedValue(new Error("valkey down"));
    await expect(
      pushOncePerRecipient([row("a1", "u1"), row("a2", "u1")], {
        type: "issue_assigned",
        href: "/issues?mine=1",
      })
    ).resolves.toBeUndefined();
  });
});
