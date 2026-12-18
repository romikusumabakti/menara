import { describe, expect, it } from "vitest";
import {
  clearStopped,
  deriveStatus,
  latestStop,
  markStopped,
  nextHealth,
  stopMarkers,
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
            stoppedOnPurpose: [{ role: "app", byUserId: null, at: at(i) }],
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
    expect(health.stoppedOnPurpose).toMatchObject([{ role: "app" }]);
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
  const LATER = new Date(at(40));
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
  const marker = (role: string, when = NOW) => ({
    role,
    byUserId: null,
    at: when.toISOString(),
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
      stoppedOnPurpose: [
        { role: "backend", byUserId: "user-1", at: NOW.toISOString() },
      ],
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
      stoppedOnPurpose: [marker("backend")],
    });
  });

  it("keeps one marker per role: another role adds, the same role replaces", () => {
    const backend = markStopped(stored(), "backend", null, NOW).health;
    const both = markStopped(backend, "frontend", "user-2", LATER).health;
    expect(both.stoppedOnPurpose).toEqual([
      marker("backend"),
      { role: "frontend", byUserId: "user-2", at: LATER.toISOString() },
    ]);
    // Already stopped: the status did not change, so neither does since.
    expect(both.since).toBe(NOW.toISOString());
    const again = markStopped(both, "backend", "user-3", LATER).health;
    expect(again.stoppedOnPurpose).toEqual([
      { role: "frontend", byUserId: "user-2", at: LATER.toISOString() },
      { role: "backend", byUserId: "user-3", at: LATER.toISOString() },
    ]);
  });

  it("keeps the marker when another role is started", () => {
    const marked = markStopped(stored(), "backend", null, NOW).health;
    expect(clearStopped(marked, LATER, "frontend").health).toBe(marked);
  });

  it("stays stopped while another role is still stopped on purpose", () => {
    let health = markStopped(stored(), "backend", null, NOW).health;
    health = markStopped(health, "frontend", null, NOW).health;
    const { health: after, notify } = clearStopped(health, LATER, "frontend");
    expect(notify).toBeNull();
    expect(after).toMatchObject({
      status: "stopped",
      since: NOW.toISOString(),
      stoppedOnPurpose: [marker("backend")],
    });
    // A sweep that sees the frontend down still does not judge it.
    const next = nextHealth(
      after,
      { checkedAt: at(41), checks: CHECKS.down },
      new Date(at(41))
    );
    expect(next.health.status).toBe("stopped");
    expect(next.notify).toBeNull();
  });

  it("clears the last marker for its role, or every marker on a deploy (no role)", () => {
    const one = markStopped(stored(), "backend", null, NOW).health;
    const two = markStopped(one, "frontend", null, NOW).health;
    for (const [marked, role] of [
      [one, "backend"],
      [two, undefined],
    ] as const) {
      const { health, notify } = clearStopped(marked, LATER, role);
      expect(notify).toBeNull();
      expect(health).toMatchObject({
        status: "unknown",
        since: LATER.toISOString(),
        notifiedStatus: "up",
      });
      expect(health?.stoppedOnPurpose).toBeUndefined();
      expect(health?.pending).toBeUndefined();
    }
  });

  it("leaves a null or unmarked health as it is", () => {
    expect(clearStopped(null, LATER, "backend")).toEqual({
      health: null,
      notify: null,
    });
    const plain = stored();
    expect(clearStopped(plain, LATER).health).toBe(plain);
  });

  it("reads a marker stored as a single object as a one-element list", () => {
    const legacy = stored({
      status: "stopped",
      stoppedOnPurpose: marker("backend") as never,
    });
    expect(stopMarkers(legacy)).toEqual([marker("backend")]);
    expect(stopMarkers(stored())).toEqual([]);
    expect(stopMarkers(null)).toEqual([]);
    expect(
      markStopped(legacy, "frontend", null, LATER).health.stoppedOnPurpose
    ).toEqual([marker("backend"), marker("frontend", LATER)]);
    expect(clearStopped(legacy, LATER, "backend").health).toMatchObject({
      status: "unknown",
    });
    const swept = nextHealth(
      legacy,
      { checkedAt: at(41), checks: CHECKS.down },
      new Date(at(41))
    ).health;
    expect(swept.status).toBe("stopped");
    expect(swept.stoppedOnPurpose).toEqual([marker("backend")]);
  });

  it("names the most recent stop", () => {
    const health = markStopped(
      markStopped(stored(), "backend", "user-1", LATER).health,
      "frontend",
      "user-2",
      NOW
    ).health;
    expect(latestStop(health)).toEqual({
      role: "backend",
      byUserId: "user-1",
      at: LATER.toISOString(),
    });
    expect(latestStop(stored())).toBeNull();
  });

  it("tells a down confirmed after the marker cleared, as usual", () => {
    let health = clearStopped(
      markStopped(stored(), "backend", null, NOW).health,
      NOW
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

describe("a stopped role seen running", () => {
  const NOW = new Date(at(30));
  const running = (role: string) =>
    ({ kind: "service", role, state: "running" }) satisfies HealthCheck;
  const stoppedSvc = (role: string) =>
    ({ kind: "service", role, state: "stopped" }) satisfies HealthCheck;
  const base: EnvironmentHealth = {
    status: "down",
    since: at(0),
    checkedAt: at(0),
    latest: { checkedAt: at(0), checks: [urlDown] },
    notifiedStatus: "down",
  };

  it("drops that role's marker, then the real status is confirmed and told", () => {
    let health = markStopped(base, "backend", null, NOW).health;
    const notices: string[] = [];
    for (let i = 31; i <= 32; i++) {
      const next = nextHealth(
        health,
        { checkedAt: at(i), checks: [urlUp, running("backend")] },
        new Date(at(i))
      );
      health = next.health;
      if (next.notify) notices.push(next.notify);
      if (i === 31) {
        expect(health.stoppedOnPurpose).toBeUndefined();
        expect(health).toMatchObject({
          status: "unknown",
          since: at(31),
          pending: { status: "up", count: 1 },
        });
      }
    }
    expect(health.status).toBe("up");
    expect(notices).toEqual(["recovered"]);
  });

  it("keeps the markers of roles still stopped", () => {
    let health = markStopped(base, "backend", null, NOW).health;
    health = markStopped(health, "frontend", null, NOW).health;
    const next = nextHealth(
      health,
      {
        checkedAt: at(31),
        checks: [urlDown, running("backend"), stoppedSvc("frontend")],
      },
      new Date(at(31))
    );
    expect(next.health).toMatchObject({
      status: "stopped",
      since: NOW.toISOString(),
      stoppedOnPurpose: [{ role: "frontend" }],
    });
    expect(next.notify).toBeNull();
  });

  it("keeps a marker set after the probe began (it may have seen the role before the stop)", () => {
    const health = markStopped(base, "backend", null, NOW).health;
    const next = nextHealth(
      health,
      { checkedAt: at(29), checks: [urlUp, running("backend")] },
      new Date(at(31))
    );
    expect(next.health.status).toBe("stopped");
    expect(next.health.stoppedOnPurpose).toEqual([
      { role: "backend", byUserId: null, at: NOW.toISOString() },
    ]);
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
