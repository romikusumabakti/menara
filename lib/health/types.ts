import type { ServiceState } from "@/lib/services";

/** Why a URL probe failed, as a stable code; wording lives in the i18n catalog. */
export type UrlErrorCode =
  "dnsFailed" | "refused" | "unreachable" | "timeout" | "tls" | "httpError";

/** One probe of an environment: its public URL, or one of its services. */
export type HealthCheck =
  | { kind: "url"; ok: boolean; code?: UrlErrorCode; httpStatus?: number }
  | { kind: "service"; role: string; state: ServiceState };

/**
 * `stopped` means someone stopped it from the Menara on purpose; `unknown`
 * means nothing is down but at least one check could not run (or nothing is
 * confirmed yet); `up` means every check passed.
 */
export type HealthStatus = "up" | "down" | "unknown" | "stopped";

/** The raw outcome of one sweep over one environment. */
export type HealthResult = { checkedAt: string; checks: HealthCheck[] };

export type EnvironmentHealth = {
  /** The confirmed status. `unknown` until the first confirmation. */
  status: HealthStatus;
  /** When `status` last changed. */
  since: string;
  checkedAt: string;
  latest: HealthResult;
  /** A different status seen on recent sweeps, not yet confirmed. */
  pending?: { status: HealthStatus; count: number };
  /** The last status admins were told about; never `unknown` or `stopped`. */
  notifiedStatus?: "up" | "down";
  /**
   * One entry per role stopped from the Menara, cleared by a Menara start of
   * that role or a deploy; the environment is `stopped` while any is left.
   * Read it through `stopMarkers`: values stored before the list (one object)
   * still count as one entry.
   */
  stoppedOnPurpose?: StopMarker[] | StopMarker;
};

/** A service role stopped on purpose from the Menara: by whom, and when. */
export type StopMarker = { role: string; byUserId: string | null; at: string };
