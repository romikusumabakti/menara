import { beforeEach, describe, expect, it, vi } from "vitest";

const PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a1";
const PROJECT_2 = "0197f3a0-1b2c-7def-8000-0000000000a2";

const inserted: unknown[] = [];
const state = vi.hoisted(() => ({
  insertFails: false,
  insertCalls: 0,
  visible: new Set<string>(),
  orgRoles: new Map<string, string>(),
  openShares: new Set<string>(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: (value: Record<string, unknown> | Record<string, unknown>[]) => ({
        returning: async () => {
          state.insertCalls++;
          if (state.insertFails) throw new Error("insert failed");
          return (Array.isArray(value) ? value : [value]).map((row) => {
            inserted.push(row);
            return { ...row, id: `n${inserted.length}` };
          });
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

vi.mock("@/lib/assistant/share-access", () => ({
  canOpenShare: async (userId: string, shareId: string) =>
    state.openShares.has(`${userId}:${shareId}`),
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
  createBulkNotifications,
  createNotification,
  notifyIssueAssigned,
  notifyIssueMention,
  notifyJiraPushFailed,
  notifyIssueCommented,
  notifyIssueStatusChanged,
  notifyRunFailed,
  notifyEnvironmentHealth,
  notifyServerDisk,
  pushOncePerRecipient,
} = await import("@/lib/notifications");
const { canSeeProject } = await import("@/lib/access-scope");

beforeEach(() => {
  inserted.length = 0;
  state.insertFails = false;
  state.insertCalls = 0;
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

  it("tells only those who may open the shared chat", async () => {
    const shareId = "0197f3a0-1b2c-7def-8000-0000000000b1";
    state.openShares = new Set([`user-1:${shareId}`]);
    const shared = {
      type: "chat_shared" as const,
      data: { actor: "Rina", title: "Fees of ACME" },
      href: `/assistant/shared/${shareId}`,
      audience: { shareId },
    };
    // Sees the project and holds a job role, but may not open the chat.
    expect(await createNotification({ ...shared, userId: "u1" })).toBeNull();
    expect(
      await createNotification({ ...shared, userId: "admin-1" })
    ).toBeNull();
    expect(inserted).toEqual([]);
    expect(publishNotification).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();

    const row = await createNotification({ ...shared, userId: "user-1" });
    expect(row).toMatchObject({ type: "chat_shared", userId: "user-1" });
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

  it("never throws when the insert fails", async () => {
    state.insertFails = true;
    expect(
      await createNotification({ ...base, audience: { projectId: PROJECT } })
    ).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("fan-out to several recipients", () => {
  const issue = {
    projectId: PROJECT,
    projectKey: "ACME",
    number: 7,
    title: "Report empty",
  };

  // A Valkey outage costs one bounded wait for the whole fan-out, not one
  // per recipient: three recipients settle within a single 3 s wait.
  it.each([
    [
      "notifyIssueCommented",
      () => notifyIssueCommented({ ...issue, userIds: ["a", "b", "c"] }),
    ],
    [
      "notifyIssueStatusChanged",
      () =>
        notifyIssueStatusChanged({
          ...issue,
          userIds: ["a", "b", "c"],
          status: "Done",
        }),
    ],
    [
      "notifyServerDisk",
      () =>
        notifyServerDisk({
          kind: "low",
          serverId: "s1",
          serverName: "web-1",
          status: "critical",
          userIds: ["a", "b", "c"],
        }),
    ],
  ])("%s handles recipients side by side", async (_name, notify) => {
    state.visible = new Set([`a:${PROJECT}`, `b:${PROJECT}`, `c:${PROJECT}`]);
    state.orgRoles = new Map([
      ["a", "admin"],
      ["b", "infra"],
      ["c", "admin"],
    ]);
    vi.useFakeTimers();
    try {
      publishNotification.mockImplementation(() => new Promise(() => {}));
      enqueue.mockImplementation(() => new Promise(() => {}));
      let settled = false;
      const pending = notify().then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(settled).toBe(true);
      await pending;
      expect(state.insertCalls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("notifyEnvironmentHealth", () => {
  const notice = {
    environmentId: "e1",
    environmentName: "ACME · Dev",
    projectId: PROJECT,
    projectKey: "ACME",
    envSlug: "dev",
    ownerId: "owner-1",
  };
  const failing = [
    { kind: "url" as const, ok: false, code: "timeout" as const },
  ];

  beforeEach(() => {
    inserted.length = 0;
    state.visible = new Set([`owner-1:${PROJECT}`]);
  });

  it("tells the owner an environment is down, with the failing checks", async () => {
    await notifyEnvironmentHealth({ ...notice, kind: "down", failing });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      userId: "owner-1",
      type: "environment_down",
      href: "/ACME/dev",
      data: { environment: "ACME · Dev", failing },
    });
  });

  it("tells the owner it recovered", async () => {
    await notifyEnvironmentHealth({
      ...notice,
      kind: "recovered",
      failing: [],
    });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      userId: "owner-1",
      type: "environment_recovered",
      href: "/ACME/dev",
      data: { environment: "ACME · Dev" },
    });
  });

  it("sends nothing to an owner who can no longer see the project", async () => {
    state.visible = new Set();
    await notifyEnvironmentHealth({ ...notice, kind: "down", failing });
    expect(inserted).toEqual([]);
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
    runId: "0197f3a0-1b2c-7def-8000-0000000000c1",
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
        href: "/ACME/staging/history/0197f3a0-1b2c-7def-8000-0000000000c1",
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

describe("createBulkNotifications", () => {
  // 300 issues over two projects, each followed by two people.
  const inputs = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      ["u1", "u2"].map((userId) => ({
        userId,
        type: "issue_status_changed" as const,
        data: { key: "ACME", number: i + 1, title: "Report empty" },
        href: `/ACME/issues/${i + 1}`,
        projectId: i % 2 === 0 ? PROJECT : PROJECT_2,
      }))
    ).flat();
  const summary = {
    type: "issue_status_changed" as const,
    href: "/issues?status=resolved",
  };

  beforeEach(() => {
    state.visible = new Set([
      `u1:${PROJECT}`,
      `u1:${PROJECT_2}`,
      `u2:${PROJECT}`,
      `u2:${PROJECT_2}`,
    ]);
    vi.mocked(canSeeProject).mockClear();
  });

  it("checks access once per recipient and project, inserts in batches, publishes and pushes once per recipient", async () => {
    const rows = await createBulkNotifications(inputs(300), summary);
    expect(rows).toHaveLength(600);
    expect(vi.mocked(canSeeProject).mock.calls.length).toBeLessThanOrEqual(4);
    expect(state.insertCalls).toBeLessThanOrEqual(2);
    expect(publishNotification).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(
      "notifications/push.summary",
      { userId: "u1", ...summary, count: 300 },
      expect.anything()
    );
  });

  it("drops the rows of a project the recipient can no longer see", async () => {
    state.visible.delete(`u2:${PROJECT_2}`);
    const rows = await createBulkNotifications(inputs(4), summary);
    expect(rows.filter((r) => r.userId === "u2")).toHaveLength(2);
    expect(rows.filter((r) => r.userId === "u1")).toHaveLength(4);
  });

  it("does not hold the request when Valkey never answers", async () => {
    vi.useFakeTimers();
    try {
      publishNotification.mockImplementation(() => new Promise(() => {}));
      enqueue.mockImplementation(() => new Promise(() => {}));
      let done = false;
      const pending = createBulkNotifications(inputs(300), summary).then(
        (rows) => {
          done = true;
          return rows;
        }
      );
      await vi.advanceTimersByTimeAsync(6_000);
      expect(done).toBe(true);
      expect(await pending).toHaveLength(600);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes nothing for no inputs and never throws when the insert fails", async () => {
    expect(await createBulkNotifications([], summary)).toEqual([]);
    state.insertFails = true;
    expect(await createBulkNotifications(inputs(2), summary)).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
