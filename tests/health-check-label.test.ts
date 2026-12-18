import { describe, expect, it } from "vitest";
import {
  failingChecksText,
  healthCheckLabel,
} from "@/components/health-check-label";
import { locales } from "@/i18n/locales";
import en from "../messages/en.json";

// The catalog value of a full key such as "health.check.subject.url".
function lookup(messages: unknown, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (node, part) => (node as Record<string, unknown> | undefined)?.[part],
      messages
    );
}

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
    const check = en.health.check as unknown as Record<string, string>;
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

describe("failingChecksText", () => {
  const t = (key: string, values?: Record<string, string | number>) =>
    `${key}${values?.status !== undefined ? `#${values.status}` : ""}`;

  it("names the subject from the catalog, never hardcoded", () => {
    expect(
      failingChecksText(
        [
          { kind: "url", ok: false, code: "timeout" },
          { kind: "service", role: "backend", state: "stopped" },
        ],
        t
      )
    ).toBe(
      "health.check.subject.url: health.check.timeout · health.check.subject.backend: health.check.stopped"
    );
  });
});

describe("health messages in every locale", () => {
  const keys = [
    "ok",
    "running",
    "dnsFailed",
    "refused",
    "unreachable",
    "timeout",
    "tls",
    "httpError",
    "stopped",
    "not-found",
    "unknown",
    ...["url", "db", "backend", "frontend", "worker", "cache", "gateway"].map(
      (role) => `subject.${role}`
    ),
  ].map((key) => `health.check.${key}`);
  const dotKeys = [
    "health.status.up",
    "health.status.down",
    "health.status.unknown",
    "health.status.stoppedBy",
    "health.status.stoppedOnPurpose",
    "health.checked",
    "home.deployFailed",
  ];
  const args = (text: string) =>
    [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  for (const locale of locales) {
    it(`${locale} has every key with en's placeholders`, async () => {
      const messages = (await import(`../messages/${locale}.json`)).default;
      for (const key of [...keys, ...dotKeys]) {
        const value = lookup(messages, key);
        expect(value, `${locale} ${key}`).toBeTypeOf("string");
        expect(args(value as string), `${locale} ${key}`).toEqual(
          args(lookup(en, key) as string)
        );
      }
    });
  }
});
