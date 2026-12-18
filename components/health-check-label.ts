import type { HealthCheck } from "@/lib/health/types";

/** A message key under `health.check.*` with the values it interpolates. */
export type HealthCheckLabel = {
  key: string;
  values?: Record<string, string | number>;
};

/**
 * The wording of one stored check, as an i18n key: stored results hold codes
 * only, so every surface (bell, push, tooltip) words them through the catalog.
 */
export function healthCheckLabel(check: HealthCheck): HealthCheckLabel {
  if (check.kind === "service") {
    return {
      key: `health.check.${check.state}`,
      values: { role: check.role },
    };
  }
  if (check.ok || !check.code) return { key: "health.check.ok" };
  if (check.code === "httpError" && check.httpStatus !== undefined) {
    return {
      key: "health.check.httpError",
      values: { status: check.httpStatus },
    };
  }
  return { key: `health.check.${check.code}` };
}

/**
 * The failing checks as one line ("URL: timed out · db: stopped"), for the
 * bell and the push body. `t` resolves a full catalog key.
 */
export function failingChecksText(
  failing: readonly HealthCheck[],
  t: (key: string, values?: Record<string, string | number>) => string
): string {
  return failing
    .map((check) => {
      const { key, values } = healthCheckLabel(check);
      const subject = check.kind === "url" ? "URL" : check.role;
      return `${subject}: ${t(key, values)}`;
    })
    .join(" · ");
}
