import { describe, expect, it } from "vitest";
import {
  clearStopped,
  deriveStatus,
  markStopped,
  nextHealth,
  withLatest,
  withServiceChecks,
} from "@/lib/health/status";
import type {
  EnvironmentHealth,
  HealthCheck,
  HealthResult,
  HealthStatus,
} from "@/lib/health/types";

// How an environment's health is judged from probe results: which checks make
// it down, and how many sweeps it takes before a change is believed and told.

const urlUp: HealthCheck = { kind: "url", ok: true };
const urlDown: HealthCheck = { kind: "url", ok: false, code: "timeout" };
const service = (state: "running" | "stopped" | "not-found" | "unknown") =>
  ({ kind: "service", role: "app", state }) satisfies HealthCheck;

const CHECKS: Record<"up" | "down" | "unknown", HealthCheck[]> = {
  up: [urlUp, service("running")],
  down: [urlDown],
  unknown: [service("unknown")],
};

const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();

type Step = "up" | "down" | "unknown" | "stopped";

/** Feeds steps in order like `run` in disk-notify.test.ts; `stopped` sets the Menara stop marker. */
function sweep(steps: Step[]) {
  let health: EnvironmentHealth | null = null;
  const out: string[] = [];
  steps.forEach((step, i) => {
    const result: HealthResult = {
      checkedAt: at(i),
      checks: step === "stopped" ? CHECKS.down : CHECKS[step],
    };
    const stored: EnvironmentHealth | null =
      step === "stopped" && health
        ? {
            ...health,
            stoppedOnPurpose: { role: "app", byUserId: null, at: at(i) },
          }
        : health;
    const next = nextHealth(stored, result, new Date(at(i)));
    health = next.health;
    if (next.notify) out.push(next.notify);
  });
  return { health: health as unknown as EnvironmentHealth, out };
}

describe("deriveStatus", () => {
  it.each<[string, HealthCheck[], HealthStatus]>([
    ["a failed url", [urlDown], "down"],
    ["a stopped service", [urlUp, service("stopped")], "down"],
    ["a missing service", [service("not-found")], "down"],
    ["only unknown services", [service("unknown")], "unknown"],
    ["no checks at all", [], "unknown"],
    [
      "a failed url next to an unknown service",
      [urlDown, service("unknown")],
      "down",
    ],
    [
      "a good url next to an unknown service",
      [urlUp, service("unknown")],
      "unknown",
    ],
    ["everything ok", [urlUp, service("running")], "up"],
  ])("%s", (_name, checks, expected) => {
    expect(deriveStatus(checks, false)).toBe(expected);
  });

  it("is stopped whenever the Menara stopped it on purpose", () => {
    for (const checks of [[urlUp], [urlDown], [service("unknown")], []]) {
      expect(deriveStatus(checks, true)).toBe("stopped");
    }
  });
});

describe("nextHealth", () => {
  it("does not believe a first down yet, then confirms and tells on the second", () => {
    const first = sweep(["down"]);
    expect(first.health).toMatchObject({
      status: "unknown",
      pending: { status: "down", count: 1 },
    });
    expect(first.health.notifiedStatus).toBeUndefined();
    expect(first.out).toEqual([]);

    const second = sweep(["down", "down"]);
    expect(second.health).toMatchObject({
      status: "down",
      notifiedStatus: "down",
    });
    expect(second.health.pending).toBeUndefined();
    expect(second.out).toEqual(["down"]);
  });

  it("takes a first up as a silent baseline", () => {
    const { health, out } = sweep(["up", "up"]);
    expect(health).toMatchObject({ status: "up", notifiedStatus: "up" });
    expect(out).toEqual([]);
  });

  it("ignores a single blip", () => {
    const { health, out } = sweep(["up", "up", "down", "up", "up"]);
    expect(out).toEqual([]);
    expect(health.status).toBe("up");
    expect(health.pending).toBeUndefined();
  });

  it("restarts the count when the candidate changes", () => {
    const { health } = sweep(["up", "up", "down", "unknown"]);
    expect(health.status).toBe("up");
    expect(health.pending).toEqual({ status: "unknown", count: 1 });
  });

  it("tells down once and recovered once, unknown in between never tells", () => {
    expect(
      sweep(["up", "up", "down", "down", "unknown", "unknown", "up", "up"]).out
    ).toEqual(["down", "recovered"]);
  });

  it("stays quiet while down holds", () => {
    expect(sweep(["down", "down", "down", "down"]).out).toEqual(["down"]);
  });

  it("confirms stopped at once and never tells it", () => {
    const { health, out } = sweep(["down", "down", "stopped", "stopped"]);
    expect(out).toEqual(["down"]);
    expect(health.status).toBe("stopped");
    expect(health.pending).toBeUndefined();
    expect(health.notifiedStatus).toBe("down");
    expect(health.stoppedOnPurpose).toMatchObject({ role: "app" });
  });

  it("tells recovered when it comes back up after a stop that followed down", () => {
    const stopped = sweep(["down", "down", "stopped"]).health;
    const { stoppedOnPurpose: _marker, ...cleared } = stopped;
    const result = (i: number): HealthResult => ({
      checkedAt: at(i),
      checks: CHECKS.up,
    });
    const first = nextHealth(cleared, result(10), new Date(at(10)));
    expect(first.notify).toBeNull();
    const second = nextHealth(first.health, result(11), new Date(at(11)));
    expect(second.notify).toBe("recovered");
  });

  it("moves since only when the confirmed status changes", () => {
    expect(sweep(["up"]).health.since).toBe(at(0));
    // Confirmed on the second sweep, then held.
    const held = sweep(["up", "up", "up", "up"]).health;
    expect(held.since).toBe(at(1));
    expect(held.checkedAt).toBe(at(3));
    // A pending change does not move it.
    expect(sweep(["up", "up", "down"]).health.since).toBe(at(1));
    expect(sweep(["up", "up", "down", "down"]).health.since).toBe(at(3));
  });

  it("always reflects the last result", () => {
    const { health } = sweep(["up", "up", "down"]);
    expect(health.latest).toEqual({ checkedAt: at(2), checks: CHECKS.down });
    expect(health.checkedAt).toBe(at(2));
  });
});

describe("withLatest", () => {
  const result: HealthResult = { checkedAt: at(9), checks: CHECKS.down };

  it("keeps a never-swept environment null", () => {
    expect(withLatest(null, result)).toBeNull();
  });

  it("changes only latest and checkedAt", () => {
    const stored = sweep(["up", "up", "down"]).health;
    expect(withLatest(stored, result)).toEqual({
      ...stored,
      latest: result,
      checkedAt: at(9),
    });
  });
});

describe("intentional stops", () => {
  const NOW = new Date(at(30));
  const latest: HealthResult = { checkedAt: at(0), checks: CHECKS.up };
  const stored = (
    extra: Partial<EnvironmentHealth> = {}
  ): EnvironmentHealth => ({
    status: "up",
    since: at(0),
    checkedAt: at(0),
    latest,
    notifiedStatus: "up",
    ...extra,
  });

  it("marks a stop at once, never tells, and keeps what admins heard", () => {
    const { health, notify } = markStopped(
      stored({ pending: { status: "down", count: 1 } }),
      "backend",
      "user-1",
      NOW
    );
    expect(notify).toBeNull();
    expect(health).toMatchObject({
      status: "stopped",
      since: NOW.toISOString(),
      notifiedStatus: "up",
      stoppedOnPurpose: {
        role: "backend",
        byUserId: "user-1",
        at: NOW.toISOString(),
      },
    });
    expect(health.pending).toBeUndefined();
  });

  it("marks a stop on an environment never swept", () => {
    const { health } = markStopped(null, "backend", null, NOW);
    expect(health).toEqual({
      status: "stopped",
      since: NOW.toISOString(),
      checkedAt: NOW.toISOString(),
      latest: { checkedAt: NOW.toISOString(), checks: [] },
      stoppedOnPurpose: {
        role: "backend",
        byUserId: null,
        at: NOW.toISOString(),
      },
    });
  });

  it("keeps the marker when another role is started", () => {
    const marked = markStopped(stored(), "backend", null, NOW).health;
    expect(clearStopped(marked, "frontend").health).toBe(marked);
  });

  it("clears the marker for the same role, or for a deploy (no role)", () => {
    const marked = markStopped(stored(), "backend", null, NOW).health;
    for (const role of ["backend", undefined]) {
      const { health, notify } = clearStopped(marked, role);
      expect(notify).toBeNull();
      expect(health).toMatchObject({ status: "unknown", notifiedStatus: "up" });
      expect(health?.stoppedOnPurpose).toBeUndefined();
      expect(health?.pending).toBeUndefined();
    }
  });

  it("leaves a null or unmarked health as it is", () => {
    expect(clearStopped(null, "backend")).toEqual({
      health: null,
      notify: null,
    });
    const plain = stored();
    expect(clearStopped(plain).health).toBe(plain);
  });

  it("tells a down confirmed after the marker cleared, as usual", () => {
    let health = clearStopped(
      markStopped(stored(), "backend", null, NOW).health
    ).health as EnvironmentHealth;
    const notices: string[] = [];
    for (let i = 31; i <= 32; i++) {
      const next = nextHealth(
        health,
        { checkedAt: at(i), checks: CHECKS.down },
        new Date(at(i))
      );
      health = next.health;
      if (next.notify) notices.push(next.notify);
    }
    expect(health.status).toBe("down");
    expect(notices).toEqual(["down"]);
  });
});

describe("withServiceChecks", () => {
  const fresh: Extract<HealthCheck, { kind: "service" }>[] = [
    { kind: "service", role: "db", state: "stopped" },
    { kind: "service", role: "backend", state: "running" },
  ];
  const latest: HealthResult = {
    checkedAt: at(0),
    checks: [
      urlDown,
      { kind: "service", role: "db", state: "running" },
      { kind: "service", role: "worker", state: "running" },
    ],
  };

  it("keeps the stored URL check and other roles, replacing the probed services", () => {
    expect(withServiceChecks(latest, fresh, at(5))).toEqual({
      checkedAt: at(5),
      checks: [
        urlDown,
        { kind: "service", role: "db", state: "stopped" },
        { kind: "service", role: "worker", state: "running" },
        { kind: "service", role: "backend", state: "running" },
      ],
    });
  });
});
