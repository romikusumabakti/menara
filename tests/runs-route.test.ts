import { beforeEach, describe, expect, it, vi } from "vitest";

// GET /api/runs/:id: one run for its page, with the actor History shows.
// Through the real lib/authz and server/app; the database is a fake that
// answers by table.

const P1 = "0197f3a0-1b2c-7def-8000-0000000000a1";
const P2 = "0197f3a0-1b2c-7def-8000-0000000000a2";
const ENV1 = "0197f3a0-1b2c-7def-8000-0000000000e1";
const ENV2 = "0197f3a0-1b2c-7def-8000-0000000000e2";
const RUN1 = "0197f3a0-1b2c-7def-8000-0000000000b1";
const RUN2 = "0197f3a0-1b2c-7def-8000-0000000000b2";
const UNKNOWN = "0197f3a0-1b2c-7def-8000-0000000000bf";
const USER = "0197f3a0-1b2c-7def-8000-0000000000c1";

const RUNS: Record<string, { environmentId: string; userId: string | null }> = {
  [RUN1]: { environmentId: ENV1, userId: USER },
  [RUN2]: { environmentId: ENV2, userId: null },
};
const ENV_PROJECT: Record<string, string> = { [ENV1]: P1, [ENV2]: P2 };

const state = vi.hoisted(() => ({
  memberProjectIds: [] as string[],
  // The run the last findFirst looked up; the snapshot read follows it.
  runId: "",
  // The environment the last projectIdOf lookup asked for.
  environmentId: "",
  // What the running-runs stream reads: the running list and the runs that
  // finished recently.
  running: [] as { id: string }[],
  finished: [] as { id: string }[],
}));

vi.mock("@/lib/db", async () => {
  const schema = await import("@/lib/db/schema");
  const answer = (rows: () => unknown[]) => {
    const q: Record<string, unknown> = {};
    const self = () => Object.assign(Promise.resolve(rows()), q);
    q.innerJoin = () => self();
    q.leftJoin = () => self();
    q.leftJoinLateral = () => self();
    q.where = () => self();
    q.limit = async () => rows().slice(0, 1);
    // Awaitable as the end of a chain, or followed by limit().
    q.orderBy = () => self();
    return self();
  };
  const runRow = (id: string) => {
    const run = RUNS[id];
    if (!run) return [];
    return [
      {
        run: {
          id,
          environmentId: run.environmentId,
          description: "Backup database app",
          status: "success",
          output: "dump started\ndone\n",
          errorMessage: null,
          errorCode: null,
          errorParams: null,
          triggeredBy: null,
          runAt: new Date("2026-12-04T01:00:00Z"),
          completedAt: new Date("2026-12-04T01:00:09Z"),
        },
        userId: run.userId,
        userName: run.userId ? "Ada Lovelace" : null,
        userImage: null,
        autoUserId: null,
        autoUserName: null,
        autoUserImage: null,
      },
    ];
  };
  const select = () => ({
    from: (table: unknown) => {
      if (table === schema.projects) {
        return answer(() => [{ id: P1 }, { id: P2 }]);
      }
      if (table === schema.projectMembers) {
        return answer(() =>
          state.memberProjectIds.map((projectId) => ({ projectId }))
        );
      }
      if (table === schema.environments) {
        return answer(() => {
          const projectId = ENV_PROJECT[state.environmentId];
          return projectId ? [{ projectId }] : [];
        });
      }
      if (table === schema.runs) return answer(() => runRow(state.runId));
      throw new Error("unexpected table");
    },
  });
  return {
    db: {
      select,
      query: {
        runs: {
          findMany: async ({ where }: { where: { status: unknown } }) =>
            where.status === "started" ? state.running : state.finished,
          findFirst: async ({ where }: { where: { id: string } }) => {
            state.runId = where.id;
            const run = RUNS[where.id];
            if (run) state.environmentId = run.environmentId;
            return run ? { environmentId: run.environmentId } : undefined;
          },
        },
      },
    },
    pgClient: vi.fn(),
  };
});
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => ({
  requireSession: async () => ({
    user: { id: "u1", role: "engineer" },
    session: { signInMethod: null },
  }),
  getServerSession: async () => ({
    user: { id: "u1", role: "engineer" },
    session: { signInMethod: null },
  }),
}));

const { app } = await import("@/server/app");

beforeEach(() => {
  state.memberProjectIds = [P1];
  state.runId = "";
  state.environmentId = "";
  state.running = [];
  state.finished = [];
});

describe("GET /api/runs/:id", () => {
  it("GET /api/runs/:id returns the run with its actor", async () => {
    const res = await app.request(`/api/runs/${RUN1}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: RUN1,
      environmentId: ENV1,
      description: "Backup database app",
      status: "success",
      output: "dump started\ndone\n",
      runAt: "2026-12-04T01:00:00.000Z",
      completedAt: "2026-12-04T01:00:09.000Z",
      triggeredBy: null,
      user: { id: USER, name: "Ada Lovelace", image: null },
      autoUser: null,
    });
  });

  it("a run in a project the caller can't read is 404", async () => {
    const res = await app.request(`/api/runs/${RUN2}`);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("Backup database");
  });

  it("a malformed id is 404", async () => {
    const res = await app.request("/api/runs/not-a-uuid");
    expect(res.status).toBe(404);
  });

  it("an unknown id is 404", async () => {
    const res = await app.request(`/api/runs/${UNKNOWN}`);
    expect(res.status).toBe(404);
  });

  it("does not shadow the running-runs stream", async () => {
    const res = await app.request("/api/runs/running/stream");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/event-stream/);
    await res.body?.cancel();
  });
});

describe("GET /api/runs/running/stream", () => {
  // Reads `data:` frames of `snapshot` events off the stream as they arrive.
  function frames(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const next = async (): Promise<unknown> => {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (!frame.includes("event: snapshot")) continue;
          const data = frame
            .split("\n")
            .find((line) => line.startsWith("data: "));
          return JSON.parse(data?.slice(6) ?? "null");
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buffer += decoder.decode(value, { stream: true });
      }
    };
    return { next, cancel: () => reader.cancel() };
  }

  it("sends a frame when a run finishes between polls and the running list stays the same", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      state.running = [{ id: RUN2 }];
      const res = await app.request("/api/runs/running/stream");
      if (!res.body) throw new Error("no body");
      const { next, cancel } = frames(res.body);
      expect(await next()).toEqual({
        running: [{ id: RUN2 }],
        recentlyFinished: [],
      });

      // RUN1 started and ended inside one 2 s poll window: it never entered
      // the running list, which reads the same as before.
      state.finished = [{ id: RUN1 }];
      await vi.advanceTimersByTimeAsync(2000);
      expect(await next()).toEqual({
        running: [{ id: RUN2 }],
        recentlyFinished: [RUN1],
      });
      await cancel();
    } finally {
      vi.useRealTimers();
    }
  });
});
