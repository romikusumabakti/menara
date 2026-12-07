import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { needsApproval } from "@/lib/actions/approval-rule";
import { defineAction } from "@/lib/actions/define";
import type {
  ActionDefinition,
  ApprovalReason,
  EnvironmentKind,
} from "@/lib/actions/types";
import type { OrgRole } from "@/lib/permissions";
import { CodedHTTPException } from "@/server/errors";

// The approval rule (spec Goal 1, Romi 2026-12-07: irreversible only): an
// agent call asks the person only for (a) irreversible loss, (b) a stop,
// (d) strong actions, (e) non-read work on release/prod/unset (elevation)
// or demo, (f) destructive DB client statements and elevated non-read ones.

function scope(orgRole: OrgRole): AccessScope {
  return {
    userId: "0197f3a0-1b2c-7def-8000-0000000000u1",
    orgRole,
    projectRoles: {},
    seesAllProjects: orgRole === "admin" || orgRole === "infra",
  };
}

type Def = ActionDefinition<z.ZodType, unknown>;

function def(overrides: Partial<Def>): Def {
  return defineAction({
    id: "test.action",
    area: "deploys",
    titleKey: "actions.test",
    description: "Test action.",
    input: z.object({}).passthrough(),
    permission: { project: { project: ["read"] } },
    strong: false,
    environment: "agentRule",
    risk: "write",
    summary: () => ({ titleKey: "actions.test", params: {} }),
    run: async () => null,
    ...overrides,
  });
}

const deleteIssue = def({
  area: "issues",
  environment: "none",
  risk: "destructive",
});
const createIssue = def({ area: "issues", environment: "none", risk: "write" });
const listIssues = def({ area: "issues", environment: "none", risk: "read" });
const deploy = def({});
const readLogs = def({ area: "services", risk: "read" });
const dropDatabase = def({ area: "databases", risk: "destructive" });
const controlService = def({
  area: "services",
  risk: "write",
  interrupts: (input: unknown) =>
    (input as { action: string }).action === "stop",
});
const strongWrite = def({ area: "servers", strong: true });
const strongRead = def({ area: "servers", strong: true, risk: "read" });
const strongByInput = def({
  area: "people",
  environment: "none",
  strong: (input: unknown) => (input as { role?: string }).role === "admin",
});
const dbQuery = def({
  area: "dbClient",
  environment: "dbClient",
  risk: (input: unknown) =>
    (input as { risk: "read" | "write" | "destructive" }).risk,
});

const env = (kind: EnvironmentKind | null) => ({ kind });

type Case = [
  name: string,
  action: Def,
  input: unknown,
  environment: {
    kind: EnvironmentKind | null;
    dbLogin?: "full" | "data" | "read";
  } | null,
  role: OrgRole,
  reasons: ApprovalReason[],
];

// biome-ignore format: one case per line reads as a table
const cases: Case[] = [
  ["delete issue", deleteIssue, {}, null, "engineer", ["irreversible"]],
  ["create issue", createIssue, {}, null, "engineer", []],
  ["list issues", listIssues, {}, null, "engineer", []],
  ["deploy on dev", deploy, {}, env("dev"), "engineer", []],
  ["deploy on qa", deploy, {}, env("qa"), "engineer", []],
  ["deploy on sandbox", deploy, {}, env("sandbox"), "engineer", []],
  ["deploy on demo", deploy, {}, env("demo"), "engineer", ["demo"]],
  ["deploy on demo as admin", deploy, {}, env("demo"), "admin", ["demo"]],
  ["deploy on prod as admin", deploy, {}, env("prod"), "admin", ["elevated"]],
  ["deploy on release as infra", deploy, {}, env("release"), "infra", ["elevated"]],
  ["deploy on unset as admin", deploy, {}, env(null), "admin", ["elevated"]],
  ["read logs on prod", readLogs, {}, env("prod"), "engineer", []],
  ["read logs on demo", readLogs, {}, env("demo"), "engineer", []],
  ["read logs on unset", readLogs, {}, env(null), "qa", []],
  ["restart on dev", controlService, { action: "restart" }, env("dev"), "engineer", []],
  ["stop on dev", controlService, { action: "stop" }, env("dev"), "engineer", ["stop"]],
  ["stop on demo", controlService, { action: "stop" }, env("demo"), "engineer", ["stop", "demo"]],
  ["stop on prod as admin", controlService, { action: "stop" }, env("prod"), "admin", ["stop", "elevated"]],
  ["restart on demo", controlService, { action: "restart" }, env("demo"), "engineer", ["demo"]],
  ["strong write on dev", strongWrite, {}, env("dev"), "engineer", ["strong"]],
  ["strong write on prod as admin", strongWrite, {}, env("prod"), "admin", ["strong", "elevated"]],
  ["strong read", strongRead, {}, env("prod"), "admin", []],
  ["strong by input, strong", strongByInput, { role: "admin" }, null, "admin", ["strong"]],
  ["strong by input, weak", strongByInput, { role: "qa" }, null, "admin", []],
  ["drop database on dev", dropDatabase, {}, env("dev"), "engineer", ["irreversible"]],
  ["drop database on demo", dropDatabase, {}, env("demo"), "engineer", ["irreversible", "demo"]],
  ["drop database on prod as admin", dropDatabase, {}, env("prod"), "admin", ["irreversible", "elevated"]],
  ["db read on prod as admin", dbQuery, { risk: "read" }, env("prod"), "admin", []],
  ["db read on demo", dbQuery, { risk: "read" }, env("demo"), "engineer", []],
  ["db write on dev", dbQuery, { risk: "write" }, env("dev"), "engineer", []],
  ["db write on demo", dbQuery, { risk: "write" }, env("demo"), "qa", ["demo"]],
  ["db write on prod as admin", dbQuery, { risk: "write" }, env("prod"), "admin", ["elevated"]],
  ["db destructive on dev", dbQuery, { risk: "destructive" }, env("dev"), "engineer", ["statement"]],
  ["db destructive on prod as infra", dbQuery, { risk: "destructive" }, env("prod"), "infra", ["elevated", "statement"]],
  ["db destructive on demo", dbQuery, { risk: "destructive" }, env("demo"), "qa", ["demo", "statement"]],
  ["db write on unset as admin", dbQuery, { risk: "write" }, env(null), "admin", ["elevated"]],
  // The DB client's level rule, not the agent rule: release/prod/unset are
  // read-only for everyone but admin/infra, through the read-only login
  // (the engine refuses a write), so nothing asks and nothing is refused.
  ["db write on prod as engineer", dbQuery, { risk: "write" }, env("prod"), "engineer", []],
  ["db destructive on release as qa", dbQuery, { risk: "destructive" }, env("release"), "qa", []],
  ["db write on unset as engineer", dbQuery, { risk: "write" }, env(null), "engineer", []],
  // The call runs on the read-only login (Ruling 25): nothing to confirm.
  ["db destructive on prod as admin, full login off", dbQuery, { risk: "destructive" }, { kind: "prod", dbLogin: "read" }, "admin", []],
  ["db write on demo, shared binding (read login)", dbQuery, { risk: "write" }, { kind: "demo", dbLogin: "read" }, "qa", []],
  ["db destructive on demo, data login", dbQuery, { risk: "destructive" }, { kind: "demo", dbLogin: "data" }, "qa", ["demo", "statement"]],
  ["environment-free action ignores a kind", createIssue, {}, env("prod"), "engineer", []],
];

describe("needsApproval", () => {
  it.each(cases)("%s", (_name, action, input, environment, role, reasons) => {
    expect(needsApproval(action, input, environment, scope(role))).toEqual({
      needed: reasons.length > 0,
      reasons,
    });
  });

  it("asks for an environment action whose environment is unknown", () => {
    // agentRule/dbClient action called with no environment resolved: the
    // adapter could not find it, so it counts as unset (fail closed).
    expect(needsApproval(deploy, {}, null, scope("admin"))).toEqual({
      needed: true,
      reasons: ["elevated"],
    });
  });

  // A read-only environment is a refusal, never an approval the person could
  // grant themselves (spec Goal 5).
  it.each([
    ["deploy on prod as engineer", deploy, {}, env("prod"), "prod"],
    ["deploy on release as engineer", deploy, {}, env("release"), "release"],
    ["deploy on unset as engineer", deploy, {}, env(null), "unset"],
    ["unknown environment as engineer", deploy, {}, null, "unset"],
    [
      "stop on prod as engineer",
      controlService,
      { action: "stop" },
      env("prod"),
      "prod",
    ],
  ] as const)("refuses %s", (_name, action, input, environment, kind) => {
    let thrown: unknown;
    try {
      needsApproval(action, input, environment, scope("engineer"));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CodedHTTPException);
    expect((thrown as CodedHTTPException).code).toBe(
      "agentEnvironmentReadOnly"
    );
    expect((thrown as CodedHTTPException).params).toEqual({ kind });
  });

  it("still lets an engineer read a read-only environment", () => {
    expect(needsApproval(readLogs, {}, env("prod"), scope("engineer"))).toEqual(
      { needed: false, reasons: [] }
    );
  });
});
