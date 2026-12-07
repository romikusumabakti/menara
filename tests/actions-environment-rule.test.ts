import { describe, expect, it } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { agentEnvironmentDecision } from "@/lib/actions/environment-rule";
import { agentEnvironmentReadOnly } from "@/lib/actions/errors";
import type { ActionRisk, EnvironmentKind } from "@/lib/actions/types";
import { ORG_ROLES, type OrgRole } from "@/lib/permissions";
import { CodedHTTPException } from "@/server/errors";

// The agent environment rule (spec Goal 5): non-read work is open on
// dev/qa/sandbox, on demo behind an approval, and on release/prod/unset only
// for org admin/infra (elevated, behind an approval).

function scope(orgRole: OrgRole): AccessScope {
  return {
    userId: "0197f3a0-1b2c-7def-8000-0000000000u1",
    orgRole,
    projectRoles: {},
    seesAllProjects: false,
  };
}

const OPEN = { allowed: true, elevated: false, demo: false } as const;
const REFUSED = { allowed: false, code: "agentEnvironmentReadOnly" } as const;
const WRITES: ActionRisk[] = ["write", "destructive"];

describe("agentEnvironmentDecision", () => {
  it.each(ORG_ROLES)("reads anywhere as %s", (role) => {
    for (const kind of [
      "dev",
      "qa",
      "sandbox",
      "demo",
      "release",
      "prod",
      null,
    ] as const) {
      expect(agentEnvironmentDecision(scope(role), { kind }, "read")).toEqual(
        OPEN
      );
    }
  });

  it.each(
    WRITES.flatMap((risk) =>
      (["dev", "qa", "sandbox"] as const).map((kind) => [kind, risk] as const)
    )
  )("allows %s for %s", (kind, risk) => {
    expect(agentEnvironmentDecision(scope("engineer"), { kind }, risk)).toEqual(
      OPEN
    );
  });

  it.each(WRITES)("allows demo behind an approval for %s", (risk) => {
    for (const role of ["engineer", "qa", "admin"] as const) {
      expect(
        agentEnvironmentDecision(scope(role), { kind: "demo" }, risk)
      ).toEqual({ allowed: true, elevated: false, demo: true });
    }
  });

  const closed: (EnvironmentKind | null)[] = ["release", "prod", null];

  it.each(closed)("refuses %s to non-admin roles", (kind) => {
    for (const role of ORG_ROLES.filter(
      (r) => r !== "admin" && r !== "infra"
    )) {
      for (const risk of WRITES) {
        expect(agentEnvironmentDecision(scope(role), { kind }, risk)).toEqual(
          REFUSED
        );
      }
    }
  });

  it.each(closed)("elevates admin and infra on %s", (kind) => {
    for (const role of ["admin", "infra"] as const) {
      for (const risk of WRITES) {
        expect(agentEnvironmentDecision(scope(role), { kind }, risk)).toEqual({
          allowed: true,
          elevated: true,
          demo: false,
        });
      }
    }
  });
});

describe("agentEnvironmentReadOnly", () => {
  it("is a coded 409 naming the kind, unset for none", () => {
    const error = agentEnvironmentReadOnly("prod");
    expect(error).toBeInstanceOf(CodedHTTPException);
    expect(error.status).toBe(409);
    expect(error.code).toBe("agentEnvironmentReadOnly");
    expect(error.params).toEqual({ kind: "prod" });
    expect(agentEnvironmentReadOnly(null).params).toEqual({ kind: "unset" });
  });
});
