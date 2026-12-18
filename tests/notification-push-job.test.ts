import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationPrefs, NotificationType } from "@/lib/db/schema";

// The push job for one inbox row: every call to a push service is the mocked
// sendWebPush below, never a real endpoint.

type Sub = { id: string; endpoint: string; p256dh: string; auth: string };

const state = vi.hoisted(() => ({
  target: null as null | {
    notification: {
      id: string;
      userId: string;
      type: NotificationType;
      data: Record<string, string | number>;
      href: string | null;
    };
    locale: string | null;
    prefs: NotificationPrefs | null;
    subscriptions: Sub[];
  },
  statuses: new Map<string, number | Error | (number | Error)[]>(),
  calls: [] as { endpoint: string; payload: string; opts: unknown }[],
  success: [] as string[],
  failure: [] as string[],
  deleted: [] as string[],
  loadedWith: [] as unknown[],
}));

vi.mock("@/lib/notifications/push-store", () => ({
  loadPushTarget: async (id: string, subscriptionIds?: string[]) => {
    state.loadedWith.push({ id, subscriptionIds });
    if (!state.target || state.target.notification.id !== id) return null;
    return {
      ...state.target,
      subscriptions: subscriptionIds
        ? state.target.subscriptions.filter((s) =>
            subscriptionIds.includes(s.id)
          )
        : state.target.subscriptions,
    };
  },
  loadUserPushTarget: async (userId: string, subscriptionIds?: string[]) => {
    state.loadedWith.push({ userId, subscriptionIds });
    if (!state.target || state.target.notification.userId !== userId)
      return null;
    const { locale, prefs } = state.target;
    return {
      locale,
      prefs,
      subscriptions: subscriptionIds
        ? state.target.subscriptions.filter((s) =>
            subscriptionIds.includes(s.id)
          )
        : state.target.subscriptions,
    };
  },
  recordPushSuccess: async (id: string) => {
    state.success.push(id);
  },
  recordPushFailure: async (id: string) => {
    state.failure.push(id);
  },
  deletePushSubscription: async (id: string) => {
    state.deleted.push(id);
  },
}));

vi.mock("@/lib/push/vapid", () => ({
  getVapidKeys: async () => ({
    publicKey: "pub",
    privateKey: "priv",
    subject: "https://menara.example.com",
  }),
}));

vi.mock("@/lib/notifications/render", () => ({
  renderPush: async (n: { data: Record<string, string | number> }) => ({
    title: `Title ${String(n.data.title ?? "")}`,
    body: String(n.data.body ?? ""),
  }),
  renderSummaryPush: async (type: string, count: number, locale: string) => ({
    title: `${count} × ${type} (${locale})`,
    body: "",
  }),
  pushLocale: (l: string | null) => l ?? "en",
}));

vi.mock("@/lib/push/send", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/push/send")>("@/lib/push/send");
  return {
    ...actual,
    sendWebPush: async (sub: Sub, payload: string, opts: unknown) => {
      state.calls.push({ endpoint: sub.endpoint, payload, opts });
      let answer = state.statuses.get(sub.endpoint) ?? 201;
      if (Array.isArray(answer)) answer = answer.shift() ?? 201;
      if (answer instanceof Error) throw answer;
      return { status: answer };
    },
  };
});

const { PushEndpointInvalidError, PushPayloadTooLargeError } = await import(
  "@/lib/push/send"
);
const {
  handleNotificationPush,
  handleSummaryPush,
  NOTIFICATION_PUSH_ATTEMPTS,
} = await import("@/lib/notifications/push-job");

const sub = (n: number): Sub => ({
  id: `s${n}`,
  endpoint: `https://fcm.googleapis.com/fcm/send/${n}`,
  p256dh: "k",
  auth: "a",
});

function job(attemptsMade = 0) {
  const job = {
    attemptsMade,
    opts: { attempts: NOTIFICATION_PUSH_ATTEMPTS },
    data: { notificationId: "n1" } as Record<string, unknown>,
    updateData: vi.fn(async (data: Record<string, unknown>) => {
      job.data = data;
    }),
  };
  return job;
}

beforeEach(() => {
  state.target = {
    notification: {
      id: "n1",
      userId: "u1",
      type: "issue_assigned",
      data: { title: "Report empty" },
      href: "/ACME/issues/12",
    },
    locale: "en",
    prefs: null,
    subscriptions: [sub(1), sub(2), sub(3)],
  };
  state.statuses = new Map();
  state.calls = [];
  state.success = [];
  state.failure = [];
  state.deleted = [];
  state.loadedWith = [];
});

describe("handleNotificationPush", () => {
  it("sends the localized row to every subscription and records success", async () => {
    await handleNotificationPush({ notificationId: "n1" }, job());
    expect(state.calls).toHaveLength(3);
    expect(JSON.parse(state.calls[0]?.payload ?? "")).toEqual({
      title: "Title Report empty",
      body: "",
      href: "/ACME/issues/12",
      tag: "issue_assigned:/ACME/issues/12",
    });
    expect(state.calls[0]?.opts).toMatchObject({
      ttl: 86_400,
      urgency: "normal",
      vapid: { subject: "https://menara.example.com" },
    });
    expect(state.success).toEqual(["s1", "s2", "s3"]);
    expect(state.failure).toEqual([]);
  });

  it("sends failures with high urgency", async () => {
    for (const type of [
      "run_failed",
      "jira_push_failed",
      "server_disk_low",
      "environment_down",
    ] as const) {
      state.calls = [];
      if (state.target) state.target.notification.type = type;
      await handleNotificationPush({ notificationId: "n1" }, job());
      expect(state.calls[0]?.opts).toMatchObject({ urgency: "high" });
    }
  });

  it("collapses pushes for the same kind and target under one topic", async () => {
    await handleNotificationPush({ notificationId: "n1" }, job());
    const opts = state.calls[0]?.opts as { topic?: string } | undefined;
    const topic = opts?.topic ?? "";
    expect(topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
  });

  it("deletes a subscription the push service no longer knows (404, 410)", async () => {
    state.statuses.set(sub(1).endpoint, 410);
    state.statuses.set(sub(2).endpoint, 404);
    await handleNotificationPush({ notificationId: "n1" }, job());
    expect(state.deleted).toEqual(["s1", "s2"]);
    expect(state.success).toEqual(["s3"]);
  });

  it("deletes a subscription whose endpoint is not a push service", async () => {
    state.statuses.set(sub(1).endpoint, new PushEndpointInvalidError());
    await handleNotificationPush({ notificationId: "n1" }, job());
    expect(state.deleted).toEqual(["s1"]);
    expect(state.success).toEqual(["s2", "s3"]);
  });

  it("retries 429 and 5xx through the job, only for those subscriptions", async () => {
    state.statuses.set(sub(1).endpoint, 429);
    state.statuses.set(sub(2).endpoint, 503);
    const j = job();
    await expect(
      handleNotificationPush({ notificationId: "n1" }, j)
    ).rejects.toThrow();
    expect(state.failure).toEqual(["s1", "s2"]);
    expect(state.success).toEqual(["s3"]);
    expect(state.deleted).toEqual([]);
    expect(j.updateData).toHaveBeenCalledWith({
      notificationId: "n1",
      subscriptionIds: ["s1", "s2"],
    });

    // The retry reaches only the two that failed.
    state.statuses = new Map();
    state.calls = [];
    await handleNotificationPush(
      { notificationId: "n1", subscriptionIds: ["s1", "s2"] },
      j
    );
    expect(state.calls.map((c) => c.endpoint)).toEqual([
      sub(1).endpoint,
      sub(2).endpoint,
    ]);
    expect(state.loadedWith.at(-1)).toEqual({
      id: "n1",
      subscriptionIds: ["s1", "s2"],
    });
  });

  it("retries a network failure like a 5xx", async () => {
    state.statuses.set(sub(2).endpoint, new Error("connect ECONNREFUSED"));
    await expect(
      handleNotificationPush({ notificationId: "n1" }, job())
    ).rejects.toThrow();
    expect(state.success).toEqual(["s1", "s3"]);
    expect(state.failure).toEqual(["s2"]);
  });

  it("stops retrying on the last attempt", async () => {
    state.statuses.set(sub(1).endpoint, 500);
    await handleNotificationPush(
      { notificationId: "n1" },
      job(NOTIFICATION_PUSH_ATTEMPTS - 1)
    );
    expect(state.failure).toEqual(["s1"]);
  });

  it("records other 4xx and 3xx as failures without retry or delete", async () => {
    state.statuses.set(sub(1).endpoint, 413);
    state.statuses.set(sub(2).endpoint, 301);
    const j = job();
    await handleNotificationPush({ notificationId: "n1" }, j);
    expect(state.failure).toEqual(["s1", "s2"]);
    expect(state.deleted).toEqual([]);
    expect(j.updateData).not.toHaveBeenCalled();
  });

  it("shortens an oversized message once, then gives up", async () => {
    if (state.target) {
      state.target.notification.data = {
        title: "x".repeat(3000),
        body: "y".repeat(3000),
      };
      state.target.subscriptions = [sub(1), sub(2)];
    }
    state.statuses.set(sub(1).endpoint, [new PushPayloadTooLargeError(5000)]);
    state.statuses.set(sub(2).endpoint, [
      new PushPayloadTooLargeError(5000),
      new PushPayloadTooLargeError(4500),
    ]);
    await handleNotificationPush({ notificationId: "n1" }, job());
    const [first, retry] = state.calls;
    expect(retry?.endpoint).toBe(first?.endpoint);
    expect((retry?.payload ?? "").length).toBeLessThan(
      (first?.payload ?? "").length
    );
    expect(state.success).toEqual(["s1"]);
    expect(state.failure).toEqual(["s2"]);
    expect(state.calls).toHaveLength(4);
  });

  it("sends nothing when the recipient turned push off for the kind", async () => {
    if (state.target) state.target.prefs = { issue_assigned: { push: false } };
    await handleNotificationPush({ notificationId: "n1" }, job());
    expect(state.calls).toEqual([]);
  });

  it("sends nothing for a kind that is off by default", async () => {
    if (state.target) state.target.notification.type = "run_succeeded";
    await handleNotificationPush({ notificationId: "n1" }, job());
    expect(state.calls).toEqual([]);
  });

  it("does nothing for a row that no longer exists", async () => {
    await handleNotificationPush({ notificationId: "gone" }, job());
    expect(state.calls).toEqual([]);
  });
});

describe("a retry list the payload schema accepts", () => {
  const uuid = (n: number) =>
    `0197f3a0-1b2c-7def-8000-${n.toString(16).padStart(12, "0")}`;

  it("stays within the schema's bound for a user with very many devices", async () => {
    const { parseJobPayload } = await import("@/lib/jobs/payloads");
    if (!state.target) throw new Error("no target");
    state.target.notification.id = uuid(0);
    state.target.subscriptions = Array.from({ length: 1_005 }, (_, i) => ({
      ...sub(i + 1),
      id: uuid(i + 1),
    }));
    for (const s of state.target.subscriptions) {
      state.statuses.set(s.endpoint, 503);
    }
    const j = job();
    await expect(
      handleNotificationPush({ notificationId: uuid(0) }, j)
    ).rejects.toThrow();
    const retry = j.updateData.mock.calls[0]?.[0];
    // The next attempt parses its own data: it must never be refused.
    expect(() => parseJobPayload("notifications/push", retry)).not.toThrow();
    expect(
      (retry as { subscriptionIds: string[] }).subscriptionIds.length
    ).toBeGreaterThan(100);
  });
});

describe("handleSummaryPush", () => {
  const summary = {
    userId: "u1",
    type: "issue_status_changed" as const,
    count: 7,
    href: "/issues?status=resolved",
  };

  it("sends one localized summary to every subscription", async () => {
    if (state.target)
      state.target.prefs = { issue_status_changed: { push: true } };
    await handleSummaryPush(summary, job());
    expect(state.calls).toHaveLength(3);
    expect(JSON.parse(state.calls[0]?.payload ?? "")).toEqual({
      title: "7 × issue_status_changed (en)",
      body: "",
      href: "/issues?status=resolved",
      tag: "issue_status_changed:/issues?status=resolved",
    });
    expect(state.calls[0]?.opts).toMatchObject({
      ttl: 86_400,
      urgency: "normal",
    });
    expect(state.success).toEqual(["s1", "s2", "s3"]);
  });

  it("respects the recipient's push choice for the kind (status changes default off)", async () => {
    expect(await handleSummaryPush(summary, job())).toEqual({
      sent: 0,
      skipped: "disabled",
    });
    if (state.target) state.target.prefs = { issue_assigned: { push: false } };
    await handleSummaryPush({ ...summary, type: "issue_assigned" }, job());
    expect(state.calls).toEqual([]);
  });

  it("retries only the subscriptions that got a 429 or 5xx", async () => {
    if (state.target) state.target.prefs = null;
    state.statuses.set(sub(2).endpoint, 503);
    const j = job();
    const assigned = { ...summary, type: "issue_assigned" as const };
    await expect(handleSummaryPush(assigned, j)).rejects.toThrow();
    expect(j.updateData).toHaveBeenCalledWith({
      ...assigned,
      subscriptionIds: ["s2"],
    });
  });

  it("skips a user who is gone", async () => {
    expect(
      await handleSummaryPush({ ...summary, userId: "nobody" }, job())
    ).toEqual({ sent: 0, skipped: "missing" });
  });
});
