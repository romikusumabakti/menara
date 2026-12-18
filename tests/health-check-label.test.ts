import { describe, expect, it } from "vitest";
import { healthCheckLabel } from "@/components/health-check-label";
import en from "../messages/en.json";

describe("healthCheckLabel", () => {
  it("maps a failed URL check to its code", () => {
    expect(
      healthCheckLabel({ kind: "url", ok: false, code: "dnsFailed" })
    ).toEqual({ key: "health.check.dnsFailed" });
  });

  it("carries the HTTP status of a server error", () => {
    expect(
      healthCheckLabel({
        kind: "url",
        ok: false,
        code: "httpError",
        httpStatus: 503,
      })
    ).toEqual({ key: "health.check.httpError", values: { status: 503 } });
  });

  it("maps a service state, naming the role", () => {
    expect(
      healthCheckLabel({ kind: "service", role: "db", state: "not-found" })
    ).toEqual({ key: "health.check.not-found", values: { role: "db" } });
  });

  it("has a message for every key", () => {
    const check = en.health.check as Record<string, string>;
    for (const code of [
      "dnsFailed",
      "refused",
      "unreachable",
      "timeout",
      "tls",
      "httpError",
      "stopped",
      "not-found",
      "unknown",
    ]) {
      expect(check[code], code).toBeTypeOf("string");
    }
  });
});
