import { Queue, type Worker } from "bullmq";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { HubEvent } from "@/lib/notifications/hub";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// A chat message on its whole way to a push: the routes, a real Postgres, the
// real queue with its delay and its worker, and the bell's event over a real
// Valkey. Only the push service is faked (sendWebPush). Name a logical
// database of its own in REDIS_URL: the worker takes every job in it, and it
// must be empty.
//
//   CHAT_SCRATCH_DB=1 CHAT_SCRATCH_VALKEY=1 REDIS_URL=redis://127.0.0.1:16379/12 \
//     env -u SECRETS_KEY bun --bun vitest run tests/chat-push-queue-scratch.test.ts

const enabled = chatScratchEnabled && process.env.CHAT_SCRATCH_VALKEY === "1";

const sent = vi.hoisted(
  () => [] as { at: number; endpoint: string; body: string }[]
);
vi.mock("@/lib/push/send", async (original) => ({
  ...(await original<typeof import("@/lib/push/send")>()),
  sendWebPush: async ({ endpoint }: { endpoint: string }, payload: string) => {
    sent.push({ at: Date.now(), endpoint, body: JSON.parse(payload).body });
    return { status: 201 };
  },
}));
vi.mock("@/lib/push/vapid", () => ({
  getVapidKeys: async () => ({ publicKey: "p", privateKey: "k", subject: "s" }),
}));

describe.skipIf(!enabled)("a chat push through the queue", () => {
  let chat: ChatScratch;
  let worker: Worker | null;
  let queue: Queue;

  beforeAll(async () => {
    chat = await createChatScratch();
    const { createRedisConnection, NOTIFICATIONS_QUEUE } = await import(
      "@/lib/queue"
    );
    queue = new Queue(NOTIFICATIONS_QUEUE, {
      connection: createRedisConnection(),
    });
    expect(Object.values(await queue.getJobCounts())).not.toContainEqual(
      expect.toSatisfy((count: number) => count > 0)
    );
    const { startNotificationWorker } = await import(
      "@/lib/notifications/worker"
    );
    worker = startNotificationWorker();
  }, 120_000);
  afterAll(async () => {
    await worker?.close();
    await queue?.obliterate({ force: true });
    await queue?.close();
    await chat?.drop();
  });

  it("waits, is one for several messages, and is dropped once read", {
    timeout: 60_000,
  }, async () => {
    const [dana, eka, finn] = await Promise.all([
      chat.addUser(),
      chat.addUser(),
      chat.addUser(),
    ]);
    const endpoints = new Map<string, string>();
    for (const user of [eka, finn]) {
      await chat.signIn(user);
      endpoints.set(user, `https://fcm.googleapis.com/fcm/send/${user}`);
      await chat.sql`insert into push_subscriptions
        (user_id, session_id, endpoint, p256dh, auth)
        select ${user}, id, ${endpoints.get(user) as string}, 'k', 'a'
        from sessions where user_id = ${user} limit 1`;
    }
    const { notificationHub } = await import("@/lib/notifications/hub");
    const events: HubEvent["type"][] = [];
    const off = notificationHub.subscribe(finn, (event) =>
      events.push(event.type)
    );
    await Bun.sleep(300);

    const conversationId = await chat.addDirect([dana, eka, finn]);
    const say = async (body: string) =>
      (
        await chat.post(dana, "send-message", {
          conversationId,
          body,
          nonce: crypto.randomUUID(),
        })
      ).body;
    const startedAt = Date.now();
    await say("Secret 1");
    await say("Secret 2");
    const last = await say("Secret 3");
    await vi.waitFor(async () =>
      expect((await queue.getJobCounts()).delayed).toBe(6)
    );
    const jobs = await queue.getJobs(["delayed"]);
    expect(JSON.stringify(jobs.map((job) => job.asJSON()))).not.toContain(
      "Secret"
    );
    expect(events).toContain("notification");

    events.length = 0;
    await chat.post(finn, "mark-read", {
      conversationId,
      messageId: last.id,
    });
    await vi.waitFor(() => expect(events).toContain("notification"));

    await vi.waitFor(
      async () => {
        const { delayed, active, waiting } = await queue.getJobCounts();
        expect([delayed, active, waiting]).toEqual([0, 0, 0]);
      },
      { timeout: 20_000, interval: 200 }
    );
    expect(sent.map(({ endpoint, body }) => [endpoint, body])).toEqual([
      [endpoints.get(eka), "New message"],
    ]);
    expect((sent[0]?.at ?? 0) - startedAt).toBeGreaterThanOrEqual(10_000);

    // One after the push is another.
    await say("Secret 4");
    await vi.waitFor(() => expect(sent).toHaveLength(3), {
      timeout: 20_000,
      interval: 200,
    });
    // Of these jobs nothing is kept.
    await vi.waitFor(async () => expect(await queue.getJobs()).toHaveLength(0));
    off();
  });
});
