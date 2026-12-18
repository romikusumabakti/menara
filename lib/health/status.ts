import type {
  EnvironmentHealth,
  HealthCheck,
  HealthResult,
  HealthStatus,
  StopMarker,
} from "@/lib/health/types";

/** Consecutive sweeps a different status must hold before it is believed. */
const CONFIRM_AFTER = 2;

/**
 * The status one sweep suggests, by precedence stopped > down > unknown > up:
 * a deliberate Menara stop wins; any failed check means `down`, even next to
 * one that could not run; otherwise a check that could not run (or no check
 * at all) means `unknown`; only when every check passed is it `up`.
 */
export function deriveStatus(
  checks: HealthCheck[],
  stoppedOnPurpose: boolean
): HealthStatus {
  if (stoppedOnPurpose) return "stopped";
  let allPassed = checks.length > 0;
  for (const check of checks) {
    if (check.kind === "url") {
      if (!check.ok) return "down";
    } else if (check.state === "stopped" || check.state === "not-found") {
      return "down";
    } else if (check.state !== "running") {
      allPassed = false;
    }
  }
  return allPassed ? "up" : "unknown";
}

type Notify = "down" | "recovered" | null;

/** The roles stopped on purpose; a single stored object counts as one. */
export function stopMarkers(
  health: EnvironmentHealth | null | undefined
): StopMarker[] {
  const markers = health?.stoppedOnPurpose;
  if (!markers) return [];
  return Array.isArray(markers) ? markers : [markers];
}

/** The most recent stop on purpose, or null when nothing is stopped. */
export function latestStop(
  health: EnvironmentHealth | null | undefined
): StopMarker | null {
  return stopMarkers(health).reduce<StopMarker | null>(
    (latest, marker) => (latest && latest.at >= marker.at ? latest : marker),
    null
  );
}

/**
 * What to tell admins, from the last status they were told about
 * (`diskTransition` semantics, but with no silent baseline: a first `down`
 * is news). `unknown` and `stopped` never notify and never replace it.
 */
function notification(
  notified: "up" | "down" | undefined,
  status: HealthStatus
): { notifiedStatus: "up" | "down" | undefined; notify: Notify } {
  if (status === "down") {
    return {
      notifiedStatus: "down",
      notify: notified === "down" ? null : "down",
    };
  }
  if (status === "up") {
    return {
      notifiedStatus: "up",
      notify: notified === "down" ? "recovered" : null,
    };
  }
  return { notifiedStatus: notified, notify: null };
}

/**
 * Folds one sweep result into the stored health (the sweep path). A single
 * probe can blip, so a status that differs from the confirmed one is only
 * believed after `CONFIRM_AFTER` sweeps in a row. `stopped` comes from a
 * Menara action, not a probe, so it is confirmed at once. A role stopped on
 * purpose that the sweep finds running again (started outside the Menara)
 * loses its marker; markers set after the probe began are kept, since the
 * probe may have seen the role before the stop.
 */
export function nextHealth(
  stored: EnvironmentHealth | null,
  result: HealthResult,
  now: Date
): { health: EnvironmentHealth; notify: Notify } {
  const base = withoutRunningMarkers(stored, result, now);
  const markers = stopMarkers(base);
  const candidate = deriveStatus(result.checks, markers.length > 0);
  const confirmed = base?.status ?? "unknown";
  const previousPending = base?.pending;

  let status = confirmed;
  let since = base?.since ?? result.checkedAt;
  let pending: EnvironmentHealth["pending"];

  if (candidate !== confirmed) {
    const count =
      previousPending?.status === candidate ? previousPending.count + 1 : 1;
    if (candidate === "stopped" || count >= CONFIRM_AFTER) {
      status = candidate;
      since = now.toISOString();
    } else {
      pending = { status: candidate, count };
    }
  }

  const { notifiedStatus, notify } =
    status === confirmed
      ? { notifiedStatus: base?.notifiedStatus, notify: null }
      : notification(base?.notifiedStatus, status);

  const health: EnvironmentHealth = {
    status,
    since,
    checkedAt: result.checkedAt,
    latest: result,
    ...(pending && { pending }),
    ...(notifiedStatus && { notifiedStatus }),
    ...(markers.length > 0 && { stoppedOnPurpose: markers }),
  };
  return { health, notify };
}

/** `stored` without the markers of roles the sweep found running. */
function withoutRunningMarkers(
  stored: EnvironmentHealth | null,
  result: HealthResult,
  now: Date
): EnvironmentHealth | null {
  const markers = stopMarkers(stored);
  const running = new Set(
    result.checks.flatMap((check) =>
      check.kind === "service" && check.state === "running" ? [check.role] : []
    )
  );
  const kept = markers.filter(
    (marker) => !(running.has(marker.role) && marker.at < result.checkedAt)
  );
  if (!stored || kept.length === markers.length) return stored;
  if (kept.length === 0) return clearStopped(stored, now).health;
  return { ...stored, stoppedOnPurpose: kept };
}

/**
 * Shows a fresher result without judging it (the dashboard path): only
 * `latest` and `checkedAt` move, so a page load can never confirm a status
 * or notify. An environment never swept stays null.
 */
export function withLatest(
  stored: EnvironmentHealth | null,
  result: HealthResult
): EnvironmentHealth | null {
  if (!stored) return null;
  return { ...stored, latest: result, checkedAt: result.checkedAt };
}

/**
 * Records that a service was stopped on purpose from Menara, one marker per
 * role (a repeated stop of a role replaces its marker). The status is
 * `stopped` at once (no probe confirms it) and nobody is told; the last status
 * admins heard about is kept for when the markers clear.
 */
export function markStopped(
  stored: EnvironmentHealth | null,
  role: string,
  byUserId: string | null,
  now: Date
): { health: EnvironmentHealth; notify: null } {
  const at = now.toISOString();
  const { pending: _pending, ...rest } = stored ?? {
    latest: { checkedAt: at, checks: [] },
    checkedAt: at,
  };
  return {
    health: {
      ...rest,
      status: "stopped",
      since: stored?.status === "stopped" ? stored.since : at,
      stoppedOnPurpose: [
        ...stopMarkers(stored).filter((marker) => marker.role !== role),
        { role, byUserId, at },
      ],
    },
    notify: null,
  };
}

/**
 * Clears stop markers: a `start`/`restart` clears its `role`'s, a deploy (no
 * `role`) clears them all. While another role is still stopped on purpose the
 * environment stays `stopped`; once none is left the confirmed status goes
 * back to `unknown` (since `now`), so the next sweeps confirm the real one and
 * notify as usual. Anything else (no marker for that role) is left as stored.
 */
export function clearStopped(
  stored: EnvironmentHealth | null,
  now: Date,
  role?: string
): { health: EnvironmentHealth | null; notify: null } {
  const markers = stopMarkers(stored);
  const kept =
    role === undefined ? [] : markers.filter((marker) => marker.role !== role);
  if (!stored || kept.length === markers.length) {
    return { health: stored, notify: null };
  }
  if (kept.length > 0) {
    return { health: { ...stored, stoppedOnPurpose: kept }, notify: null };
  }
  const { stoppedOnPurpose: _markers, pending: _pending, ...rest } = stored;
  return {
    health: { ...rest, status: "unknown", since: now.toISOString() },
    notify: null,
  };
}

/**
 * A dashboard probe's service states folded into the stored `latest`: the URL
 * check and the services the dashboard does not probe (worker, cache,
 * gateway) stay as the sweep saw them; the probed roles take the fresh state.
 */
export function withServiceChecks(
  latest: HealthResult,
  fresh: Extract<HealthCheck, { kind: "service" }>[],
  checkedAt: string
): HealthResult {
  const freshByRole = new Map(fresh.map((check) => [check.role, check]));
  const kept = latest.checks.map((check) =>
    check.kind === "service" ? (freshByRole.get(check.role) ?? check) : check
  );
  const stored = new Set(
    latest.checks.flatMap((check) =>
      check.kind === "service" ? [check.role] : []
    )
  );
  return {
    checkedAt,
    checks: [...kept, ...fresh.filter((check) => !stored.has(check.role))],
  };
}
