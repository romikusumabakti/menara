import type { HealthCheck, UrlErrorCode } from "@/lib/health/types";

type UrlCheck = Extract<HealthCheck, { kind: "url" }>;

const PROBE_TIMEOUT_MS = 10_000;

/** Parses a stored environment URL; only absolute http(s) URLs are probed. */
export function normalizeProbeUrl(raw: string | null): URL | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "FailedToResolve"]);
const UNREACHABLE_CODES = new Set(["EHOSTUNREACH", "ENETUNREACH"]);

/**
 * Bun surfaces `ENOTFOUND` (DNS), `ECONNREFUSED`, `EPROTO` (TLS handshake) and
 * a `TimeoutError` (code 23) for the failures we care about.
 */
function classify(err: unknown): UrlErrorCode {
  const name = (err as { name?: unknown } | null)?.name;
  const code = String((err as { code?: unknown } | null)?.code ?? "");
  if (name === "TimeoutError") return "timeout";
  if (DNS_CODES.has(code)) return "dnsFailed";
  if (code === "ECONNREFUSED") return "refused";
  if (UNREACHABLE_CODES.has(code)) return "unreachable";
  if (code === "EPROTO" || code.startsWith("ERR_TLS_") || code.includes("CERT"))
    return "tls";
  return "unreachable";
}

/**
 * One GET that never follows redirects, never reads the body and does not
 * validate the certificate. Any HTTP status below 500 counts as reachable.
 * Never throws: every failure becomes a code.
 */
export async function probeUrl(
  url: URL,
  fetchImpl: typeof fetch = fetch
): Promise<UrlCheck> {
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      tls: { rejectUnauthorized: false },
    } as RequestInit);
    await res.body?.cancel().catch(() => {});
    if (res.status >= 500) {
      return {
        kind: "url",
        ok: false,
        code: "httpError",
        httpStatus: res.status,
      };
    }
    return { kind: "url", ok: true, httpStatus: res.status };
  } catch (err) {
    return { kind: "url", ok: false, code: classify(err) };
  }
}
