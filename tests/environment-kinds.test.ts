import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import type { ActionRisk, EnvironmentKind } from "@/lib/actions/types";
import type { OrgRole } from "@/lib/permissions";

// Environment kinds dev, release, prod and demo (spec D): qa and sandbox are
// gone (their rows became dev), and what every remaining kind permits is
// unchanged. Unset (null) stays guarded.

vi.mock("@/lib/db", () => ({ db: {}, pgClient: vi.fn() }));

const { environmentKindEnum } = await import("@/lib/db/schema");
const { environmentInputSchema, environmentUpdateSchema } = await import(
  "@/lib/validation"
);
const { environmentSetupInputSchema } = await import("@/lib/setup/schema");
const { agentEnvironmentDecision } = await import(
  "@/lib/actions/environment-rule"
);
const { agentEnvironmentReadOnly } = await import("@/lib/actions/errors");
const { AGENT_ENVIRONMENT_RULE } = await import("@/lib/mcp/tool-kit");
const { dbClientAccess, isDisposableKind } = await import(
  "@/lib/db-client/access"
);
const { KIND_ORDER, compareEnvironments } = await import("@/lib/nav-path");
await import("@/lib/actions");
const { actionByToolName } = await import("@/lib/actions/registry");

const KINDS = ["dev", "release", "prod", "demo"] as const;
const LEGACY = ["qa", "sandbox"] as const;
const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789f1";

function scope(orgRole: OrgRole): AccessScope {
  return {
    userId: "0197f3a0-1b2c-7def-8000-0000000000a1",
    orgRole,
    projectRoles: { [PROJECT]: "engineer" },
    seesAllProjects: false,
  };
}

const kindSchemaOf = (tool: string) => {
  const action = actionByToolName(tool);
  if (!action) throw new Error(`no action answers to ${tool}`);
  const shape = (action.input as z.ZodObject).shape as Record<
    string,
    z.ZodType
  >;
  const kind = shape.kind;
  if (!kind) throw new Error(`${tool} takes no kind`);
  return kind;
};

const TOOLS = [
  "create_environment",
  "update_environment",
  "preview_environment_setup",
  "create_environment_setup",
];

describe("environment kinds", () => {
  it("are exactly dev, release, prod and demo", () => {
    expect(environmentKindEnum.enumValues).toEqual([...KINDS]);
  });

  it("rejects legacy kinds", () => {
    for (const kind of LEGACY) {
      for (const schema of [
        environmentInputSchema.shape.kind,
        environmentUpdateSchema.shape.kind,
        environmentSetupInputSchema.shape.kind,
      ]) {
        const parsed = schema.safeParse(kind);
        expect(parsed.success, kind).toBe(false);
        expect(parsed.error?.issues[0]?.code).toBe("invalid_value");
      }
      for (const tool of TOOLS) {
        const parsed = kindSchemaOf(tool).safeParse(kind);
        expect(parsed.success, `${tool} ${kind}`).toBe(false);
        expect(parsed.error?.issues[0]?.code).toBe("invalid_value");
      }
    }
    for (const kind of [...KINDS, null]) {
      expect(environmentInputSchema.shape.kind.safeParse(kind).success).toBe(
        true
      );
      expect(
        environmentSetupInputSchema.shape.kind.safeParse(kind).success
      ).toBe(true);
    }
  });

  it("advertises the four kinds in the agent tool schemas", () => {
    for (const tool of TOOLS) {
      const json = JSON.stringify(
        z.toJSONSchema(kindSchemaOf(tool), {
          io: "input",
          unrepresentable: "any",
        })
      );
      expect(json, tool).toContain(`"enum":["dev","release","prod","demo"]`);
    }
  });

  it("names only dev as open in the agent-facing text", () => {
    for (const text of [
      AGENT_ENVIRONMENT_RULE,
      agentEnvironmentReadOnly("prod").message,
      actionByToolName("create_environment")?.description ?? "",
      actionByToolName("create_new_environment")?.description ?? "",
      readFileSync("docs/agents.md", "utf8"),
      readFileSync("docs/mcp.md", "utf8"),
    ]) {
      expect(text).not.toMatch(/\bsandbox\b/i);
      expect(text).not.toMatch(/dev`?, `?qa\b|dev\/qa/i);
    }
  });

  it("agent rule", () => {
    const writes: ActionRisk[] = ["write", "destructive"];
    for (const risk of writes) {
      expect(
        agentEnvironmentDecision(scope("engineer"), { kind: "dev" }, risk)
      ).toEqual({ allowed: true, elevated: false, demo: false });
      expect(
        agentEnvironmentDecision(scope("engineer"), { kind: "demo" }, risk)
      ).toEqual({ allowed: true, elevated: false, demo: true });
      for (const kind of ["release", "prod", null] as const) {
        expect(
          agentEnvironmentDecision(scope("engineer"), { kind }, risk)
        ).toEqual({ allowed: false, code: "agentEnvironmentReadOnly" });
        expect(
          agentEnvironmentDecision(scope("admin"), { kind }, risk)
        ).toEqual({ allowed: true, elevated: true, demo: false });
      }
    }
  });

  it("db client level", () => {
    const engineer = scope("engineer");
    for (const kind of ["dev", "demo"] as const) {
      expect(isDisposableKind(kind)).toBe(true);
      expect(dbClientAccess(engineer, { projectId: PROJECT, kind })).toBe(
        "full"
      );
    }
    for (const kind of ["release", "prod", null] as const) {
      expect(isDisposableKind(kind)).toBe(false);
      expect(dbClientAccess(engineer, { projectId: PROJECT, kind })).toBe(
        "read"
      );
    }
  });

  it("KIND_ORDER sorts dev < release < prod < unset", () => {
    expect(KIND_ORDER).toEqual({ dev: 0, release: 1, prod: 2 });
    const envs: { kind: EnvironmentKind | null; name: string }[] = [
      { kind: null, name: "A unset" },
      { kind: "prod", name: "B prod" },
      { kind: "release", name: "C release" },
      { kind: "dev", name: "D dev" },
    ];
    expect([...envs].sort(compareEnvironments).map((e) => e.kind)).toEqual([
      "dev",
      "release",
      "prod",
      null,
    ]);
  });

  it("labels only the four kinds in every locale", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const m = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
      expect(Object.keys(m.environmentKinds).sort(), locale).toEqual(
        [...KINDS].sort()
      );
    }
  });
});
