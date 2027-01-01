import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import {
  type ChatAnnouncement,
  createChatAnnouncer,
} from "@/lib/chat/announce";
import type { ChatEvent } from "@/lib/chat/types";

// The queue between a stored write and its live event: one worker, one read
// of who may see what per round. What each write announces is in
// chat-live.test.ts.

const scopeOf = (userId: string): AccessScope =>
  ({ userId, orgRole: "engineer", projectRoles: {} }) as AccessScope;

function setup(users: string[]) {
  const started: (() => void)[] = [];
  let people = users;
  const deps = {
    /** Each read waits for `finishRead`, and answers who was there then. */
    scopes: vi.fn(async () => {
      const found = new Map(people.map((id) => [id, scopeOf(id)]));
      await new Promise<void>((resolve) => started.push(resolve));
      return found;
    }),
    followers: vi.fn(
      async (_rootIds: string[]) => new Map([["r1", new Set(["ub"])]])
    ),
    publish: vi.fn(async (_userIds: string[], _event: ChatEvent) => {}),
    lost: vi.fn(),
  };
  return {
    ...deps,
    announce: createChatAnnouncer(deps),
    setPeople: (next: string[]) => {
      people = next;
    },
    finishRead: async () => {
      await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
      started.shift()?.();
    },
    order: () => deps.publish.mock.calls.map(([, event]) => event.messageId),
  };
}

const about = (id: string, rootId: string | null = null): ChatAnnouncement => ({
  conversation: { id: "c1", kind: "general", projectId: null, memberIds: [] },
  message: { id, rootId },
  change: "message",
  affects: { exceptAuthor: null },
});

describe("the announcer", () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => error.mockRestore());

  it("reads the scopes once for everything that waited, and keeps the order", async () => {
    const t = setup(["ua", "ub"]);
    t.announce(about("m0"));
    for (let i = 1; i <= 50; i++) t.announce(about(`m${i}`));
    expect(t.scopes).toHaveBeenCalledTimes(1);
    await t.finishRead();
    await t.finishRead();
    await vi.waitFor(() => expect(t.publish).toHaveBeenCalledTimes(51));
    expect(t.scopes).toHaveBeenCalledTimes(2);
    expect(t.followers).not.toHaveBeenCalled();
    expect(t.order()).toEqual(Array.from({ length: 51 }, (_, i) => `m${i}`));
  });

  it("never uses an audience read before the event was queued", async () => {
    const t = setup(["ua", "ub"]);
    t.announce(about("m1"));
    // Removed while the first round reads, and then the second message.
    t.setPeople(["ua"]);
    t.announce(about("m2"));
    await t.finishRead();
    await t.finishRead();
    await vi.waitFor(() => expect(t.publish).toHaveBeenCalledTimes(2));
    expect(t.publish.mock.calls.map(([userIds]) => userIds)).toEqual([
      ["ua", "ub"],
      ["ua"],
    ]);
  });

  it("reads the followers of a round's threads together", async () => {
    const t = setup(["ua", "ub"]);
    t.announce(about("m0"));
    t.announce(about("m1", "r1"));
    t.announce(about("m2", "r2"));
    t.announce({ ...about("m3", "r3"), affects: "nobody" });
    await t.finishRead();
    await t.finishRead();
    await vi.waitFor(() => expect(t.order()).toContain("m3"));
    expect(t.followers.mock.calls).toEqual([[["r1", "r2"]]]);
    const affected = t.publish.mock.calls.flatMap(([userIds, event]) =>
      event.affectsUnread ? [[event.messageId, userIds]] : []
    );
    expect(affected).toEqual([
      ["m0", ["ua", "ub"]],
      ["m1", ["ub"]],
    ]);
  });

  it("tells one person without reading any scope", async () => {
    const t = setup(["ua"]);
    const event: ChatEvent = {
      conversationId: "c1",
      rootId: null,
      messageId: null,
      change: "read",
      affectsUnread: true,
    };
    t.announce({ userId: "ua", event });
    await vi.waitFor(() =>
      expect(t.publish.mock.calls).toEqual([[["ua"], event]])
    );
    expect(t.scopes).not.toHaveBeenCalled();
  });

  it("loses only the events of a round that fails", async () => {
    const t = setup(["ua"]);
    t.scopes.mockRejectedValueOnce(new Error("no database"));
    t.announce(about("m1"));
    t.announce(about("m2"));
    await t.finishRead();
    await vi.waitFor(() => expect(t.order()).toEqual(["m2"]));
    expect(error).toHaveBeenCalledTimes(1);
    expect(t.lost).toHaveBeenCalledTimes(1);
  });

  it("goes on when publishing throws, rejects or hangs", async () => {
    const t = setup(["ua"]);
    t.publish
      .mockImplementationOnce(() => {
        throw new Error("no connection");
      })
      .mockRejectedValueOnce(new Error("valkey down"))
      .mockImplementationOnce(() => new Promise(() => {}));
    for (const id of ["m1", "m2", "m3", "m4"]) {
      t.announce(about(id));
      await t.finishRead();
      await vi.waitFor(() => expect(t.order()).toContain(id));
    }
  });

  it("keeps the ids of what waits, not the rows it was given", async () => {
    const t = setup(["ua"]);
    const row = { id: "m1", rootId: null, body: "a long text" };
    t.announce(about("m0"));
    t.announce({ ...about("m1"), message: row });
    // A queue that held the row would see this.
    row.id = "other";
    await t.finishRead();
    await t.finishRead();
    await vi.waitFor(() => expect(t.order()).toEqual(["m0", "m1"]));
  });

  it("holds no more than its limit, and says that events were lost", async () => {
    const t = setup(["ua"]);
    t.announce(about("first"));
    for (let i = 0; i < 1005; i++) t.announce(about(`m${i}`));
    expect(t.lost).toHaveBeenCalledTimes(5);
    await t.finishRead();
    await t.finishRead();
    await vi.waitFor(() => expect(t.publish).toHaveBeenCalledTimes(1001));
    expect(t.order().at(-1)).toBe("m999");
  });

  it("gives up on a round that hangs, and publishes nothing of it later", async () => {
    vi.useFakeTimers();
    try {
      const t = setup(["ua"]);
      t.announce(about("m1"));
      t.announce(about("m2"));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(t.scopes).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(t.scopes).toHaveBeenCalledTimes(2);
      expect(t.lost).toHaveBeenCalledTimes(1);
      // The database answers both at last.
      await t.finishRead();
      await t.finishRead();
      await vi.advanceTimersByTimeAsync(10);
      expect(t.order()).toEqual(["m2"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
