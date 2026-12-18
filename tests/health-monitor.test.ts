import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SweepEnvironment } from "@/lib/health/repository";
import type { EnvironmentHealth, HealthResult } from "@/lib/health/types";

// The health sweep: environments with a run in progress are left alone, one
// environment's failure never stops the others, at most 8 are probed at once,
// and a held lock skips the whole sweep.

const ssh = vi.hoisted(() => ({ openSsh: vi.fn() }));
vi.mock("@/lib/ssh", () => ssh);
const creds = vi.hoisted(() => ({ loadServerCredentials: vi.fn() }));
vi.mock("@/lib/environments", () => creds);
vi.mock("@/lib/db", () => ({ db: {} }));
const repo = vi.hoisted(() => ({
  listSweepEnvironments: vi.fn(),
  updateEnvironmentHealth: vi.fn(),
  clearEnvironmentHealth: vi.fn(),
}));
vi.mock("@/lib/health/repository", () => repo);

const { checkAllEnvironmentsHealth, probeEnvironment } = await import(
  "@/lib/health/monitor"
);

const NOW = new Date("2026-12-18T10:00:00.000Z");
const env = (
  id: string,
  over: Partial<SweepEnvironment> = {}
): SweepEnvironment => ({
  id,
  url: "https://acme.example.com",
  services: [],
  hasStartedRun: false,
  ...over,
});
const service = (role: string, serverId = "s-1") => ({
  role,
  serverId,
  serviceType: "docker" as const,
  serviceName: `acme-${role}`,
});
const okUrl = async () => ({ kind: "url" as const, ok: true });

describe("probeEnvironment", () => {
  it("makes one check per service of any role, plus the URL", async () => {
    const probeServices = vi.fn(async (services: unknown[]) =>
      services.map(() => "running" as const)
    );
    const result = await probeEnvironment(
      env("e-1", {
        services: [service("backend"), service("worker"), service("cache")],
      }),
      { probeUrl: okUrl, probeServices, now: () => NOW }
    );
    expect(result).toEqual({
      checkedAt: NOW.toISOString(),
      checks: [
        { kind: "url", ok: true },
        { kind: "service", role: "backend", state: "running" },
        { kind: "service", role: "worker", state: "running" },
        { kind: "service", role: "cache", state: "running" },
      ],
    });
  });

  it("dates the result when the probes began", async () => {
    let clock = NOW.getTime();
    const result = await probeEnvironment(env("e-1"), {
      probeUrl: async () => {
        clock += 30_000;
        return { kind: "url", ok: true };
      },
      probeServices: async () => [],
      now: () => new Date(clock),
    });
    expect(result.checkedAt).toBe(NOW.toISOString());
  });

  it("skips the URL check when the URL is not http(s)", async () => {
    const probe = vi.fn(okUrl);
    const result = await probeEnvironment(
      env("e-1", { url: "ftp://acme.example.com", services: [service("db")] }),
      {
        probeUrl: probe,
        probeServices: async () => ["stopped"],
        now: () => NOW,
      }
    );
    expect(probe).not.toHaveBeenCalled();
    expect(result.checks).toEqual([
      { kind: "service", role: "db", state: "stopped" },
    ]);
  });
});

describe("checkAllEnvironmentsHealth", () => {
  const update = vi.fn();
  const clear = vi.fn();
  const base = {
    probeUrl: okUrl,
    probeServices: async () => [] as never[],
    update,
    clear,
    now: () => NOW,
  };
  beforeEach(() => {
    update.mockReset();
    update.mockResolvedValue(null);
    clear.mockReset();
    clear.mockResolvedValue(undefined);
  });

  it("leaves environments with a run in progress alone", async () => {
    const probe = vi.fn(okUrl);
    await checkAllEnvironmentsHealth({
      ...base,
      probeUrl: probe,
      list: async () => [env("busy", { hasStartedRun: true }), env("idle")],
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(update.mock.calls.map((c) => c[0])).toEqual(["idle"]);
  });

  it("probes nothing for environments with nothing to probe, and clears their health", async () => {
    const probe = vi.fn(okUrl);
    await checkAllEnvironmentsHealth({
      ...base,
      probeUrl: probe,
      list: async () => [
        env("none", { url: null }),
        env("bad", { url: "not a url" }),
        env("svc", { url: null, services: [service("db")] }),
      ],
      probeServices: async () => ["running"],
    });
    expect(probe).not.toHaveBeenCalled();
    expect(update.mock.calls.map((c) => c[0])).toEqual(["svc"]);
    expect(clear.mock.calls.map((c) => c[0]).sort()).toEqual(["bad", "none"]);
  });

  it("keeps going when clearing one environment's health throws", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    clear.mockRejectedValueOnce(new Error("db blip"));
    await checkAllEnvironmentsHealth({
      ...base,
      list: async () => [env("none", { url: null }), env("a")],
    });
    expect(update.mock.calls.map((c) => c[0])).toEqual(["a"]);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it("probes at most 8 environments at once", async () => {
    let active = 0;
    let peak = 0;
    const probe = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return { kind: "url" as const, ok: true };
    };
    await checkAllEnvironmentsHealth({
      ...base,
      probeUrl: probe,
      list: async () => Array.from({ length: 30 }, (_, i) => env(`e-${i}`)),
    });
    expect(peak).toBe(8);
    expect(update).toHaveBeenCalledTimes(30);
  });

  it("keeps going when one environment's probe throws", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await checkAllEnvironmentsHealth({
      ...base,
      probeUrl: async (url) => {
        if (url.hostname === "boom.example.com") throw new Error("boom");
        return { kind: "url", ok: true };
      },
      list: async () => [
        env("a"),
        env("b", { url: "https://boom.example.com" }),
        env("c"),
      ],
    });
    expect(update.mock.calls.map((c) => c[0]).sort()).toEqual(["a", "c"]);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it("asks the repository to skip environments whose run started mid-probe", async () => {
    await checkAllEnvironmentsHealth({ ...base, list: async () => [env("a")] });
    expect(update).toHaveBeenCalledWith("a", expect.any(Function), {
      skipWhileRunning: true,
    });
  });

  it("folds the result into the stored health", async () => {
    let stored: EnvironmentHealth | null = null;
    update.mockImplementation(
      async (_id: string, fn: (s: EnvironmentHealth | null) => unknown) => {
        const { health } = fn(stored) as { health: EnvironmentHealth };
        stored = health;
        return health;
      }
    );
    await checkAllEnvironmentsHealth({ ...base, list: async () => [env("a")] });
    const result: HealthResult = {
      checkedAt: NOW.toISOString(),
      checks: [{ kind: "url", ok: true }],
    };
    expect(stored).toMatchObject({ status: "unknown", latest: result });
  });
});

describe("default service probe", () => {
  beforeEach(() => {
    ssh.openSsh.mockReset();
    creds.loadServerCredentials.mockReset();
  });

  it("uses one SSH session per server and parses each state", async () => {
    creds.loadServerCredentials.mockResolvedValue({ serverId: "s-1" });
    const execCommand = vi.fn(async (command: string) => ({
      code: 0,
      signal: null,
      stderr: "",
      stdout: command.includes("acme-backend") ? "running" : "exited",
    }));
    const dispose = vi.fn();
    ssh.openSsh.mockResolvedValue({ execCommand, dispose });
    const result = await probeEnvironment(
      env("e-1", {
        url: null,
        services: [service("backend"), service("worker")],
      }),
      { now: () => NOW }
    );
    expect(ssh.openSsh).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(result.checks).toEqual([
      { kind: "service", role: "backend", state: "running" },
      { kind: "service", role: "worker", state: "stopped" },
    ]);
  });

  it("marks services unknown when the server cannot be reached", async () => {
    creds.loadServerCredentials.mockResolvedValue({ serverId: "s-1" });
    ssh.openSsh.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.9"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await probeEnvironment(
      env("e-1", { url: null, services: [service("backend")] }),
      { now: () => NOW }
    );
    expect(result.checks).toEqual([
      { kind: "service", role: "backend", state: "unknown" },
    ]);
    errors.mockRestore();
  });

  it("marks services unknown when the server no longer exists", async () => {
    creds.loadServerCredentials.mockResolvedValue(null);
    const result = await probeEnvironment(
      env("e-1", { url: null, services: [service("backend")] }),
      { now: () => NOW }
    );
    expect(ssh.openSsh).not.toHaveBeenCalled();
    expect(result.checks[0]).toMatchObject({ state: "unknown" });
  });
});

describe("wedged sessions", () => {
  beforeEach(() => {
    ssh.openSsh.mockReset();
    creds.loadServerCredentials.mockReset();
    creds.loadServerCredentials.mockResolvedValue({ serverId: "s-1" });
  });
  afterEach(() => vi.useRealTimers());

  it("marks the rest of a server unknown after a failed command, sending no more", async () => {
    const execCommand = vi
      .fn()
      .mockResolvedValueOnce({ code: 0, stdout: "running", stderr: "" })
      .mockRejectedValueOnce(new Error("channel closed"));
    const dispose = vi.fn();
    ssh.openSsh.mockResolvedValue({ execCommand, dispose });
    const result = await probeEnvironment(
      env("e-1", {
        url: null,
        services: [service("db"), service("backend"), service("frontend")],
      }),
      { now: () => NOW }
    );
    expect(execCommand).toHaveBeenCalledTimes(2);
    expect(result.checks.map((c) => c.kind === "service" && c.state)).toEqual([
      "running",
      "unknown",
      "unknown",
    ]);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("gives up on a hanging command after the step timeout and still disposes", async () => {
    vi.useFakeTimers();
    const execCommand = vi.fn(() => new Promise(() => {}));
    const dispose = vi.fn();
    ssh.openSsh.mockResolvedValue({ execCommand, dispose });
    const pending = probeEnvironment(
      env("e-1", {
        url: null,
        services: [service("backend"), service("frontend")],
      }),
      { now: () => NOW }
    );
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await pending;
    expect(execCommand).toHaveBeenCalledTimes(1);
    expect(result.checks).toEqual([
      { kind: "service", role: "backend", state: "unknown" },
      { kind: "service", role: "frontend", state: "unknown" },
    ]);
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
