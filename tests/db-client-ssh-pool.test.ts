import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The shared SSH client per server: one connect for concurrent users, kept
// 60 s after the last release, reconnected when it died. openSsh (the only
// place sessions connect, with connectConfig's host key verifier) is mocked.

type FakeSession = {
  client: { id: number };
  connected: boolean;
  disposed: boolean;
  isConnected(): boolean;
  dispose(): void;
};

const state = vi.hoisted(() => ({
  sessions: [] as FakeSession[],
  targets: [] as unknown[],
  tuning: [] as unknown[],
  fail: false,
}));

vi.mock("@/lib/environments", () => ({
  loadServerCredentials: async (id: string) =>
    id === "missing"
      ? null
      : {
          serverId: id,
          host: "10.0.0.9",
          username: "ops",
          password: null,
          auth: "key",
        },
}));

vi.mock("@/lib/ssh-session", () => ({
  openSsh: async (target: unknown, tuning: unknown) => {
    state.targets.push(target);
    state.tuning.push(tuning);
    await Promise.resolve();
    if (state.fail) throw new Error("connect refused");
    const session: FakeSession = {
      client: { id: state.sessions.length + 1 },
      connected: true,
      disposed: false,
      isConnected() {
        return this.connected && !this.disposed;
      },
      dispose() {
        this.disposed = true;
      },
    };
    state.sessions.push(session);
    return session;
  },
}));

const { acquireSsh, SSH_IDLE_CLOSE_MS, resetSshPoolForTests } = await import(
  "@/lib/db-client/ssh-pool"
);

beforeEach(() => {
  vi.useFakeTimers();
  state.sessions.length = 0;
  state.targets.length = 0;
  state.tuning.length = 0;
  state.fail = false;
});

afterEach(() => {
  resetSshPoolForTests();
  vi.useRealTimers();
});

describe("acquireSsh", () => {
  it("shares one connection between concurrent acquirers of a server", async () => {
    const [a, b] = await Promise.all([acquireSsh("s1"), acquireSsh("s1")]);
    expect(state.sessions).toHaveLength(1);
    expect(a.client).toBe(b.client);
    expect(state.targets[0]).toMatchObject({
      serverId: "s1",
      host: "10.0.0.9",
    });
    expect(state.tuning[0]).toMatchObject({
      keepaliveInterval: expect.any(Number),
    });
  });

  it("keeps separate connections per server", async () => {
    const a = await acquireSsh("s1");
    const b = await acquireSsh("s2");
    expect(a.client).not.toBe(b.client);
    expect(state.sessions).toHaveLength(2);
  });

  it("closes the connection 60 s after the last release", async () => {
    expect(SSH_IDLE_CLOSE_MS).toBe(60_000);
    const a = await acquireSsh("s1");
    const b = await acquireSsh("s1");
    a.release();
    vi.advanceTimersByTime(SSH_IDLE_CLOSE_MS + 1);
    expect(state.sessions[0]?.disposed).toBe(false);
    b.release();
    vi.advanceTimersByTime(SSH_IDLE_CLOSE_MS - 1);
    expect(state.sessions[0]?.disposed).toBe(false);
    vi.advanceTimersByTime(2);
    expect(state.sessions[0]?.disposed).toBe(true);
  });

  it("counts a release only once per acquisition", async () => {
    const a = await acquireSsh("s1");
    const b = await acquireSsh("s1");
    a.release();
    a.release();
    vi.advanceTimersByTime(SSH_IDLE_CLOSE_MS + 1);
    expect(state.sessions[0]?.disposed).toBe(false);
    b.release();
  });

  it("reuses the connection when acquired again within the grace period", async () => {
    const a = await acquireSsh("s1");
    a.release();
    vi.advanceTimersByTime(SSH_IDLE_CLOSE_MS / 2);
    const b = await acquireSsh("s1");
    vi.advanceTimersByTime(SSH_IDLE_CLOSE_MS);
    expect(b.client).toBe(a.client);
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]?.disposed).toBe(false);
    b.release();
  });

  it("reconnects lazily when the shared connection died", async () => {
    const a = await acquireSsh("s1");
    const first = state.sessions[0] as FakeSession;
    first.connected = false;
    const b = await acquireSsh("s1");
    expect(state.sessions).toHaveLength(2);
    expect(b.client).not.toBe(a.client);
    expect(first.disposed).toBe(true);
    a.release();
    b.release();
  });

  it("does not keep a failed connect: the next acquire tries again", async () => {
    state.fail = true;
    await expect(acquireSsh("s1")).rejects.toThrow("connect refused");
    state.fail = false;
    const a = await acquireSsh("s1");
    expect(state.sessions).toHaveLength(1);
    a.release();
  });

  it("refuses an unknown server", async () => {
    await expect(acquireSsh("missing")).rejects.toThrow(/not found/);
  });
});
