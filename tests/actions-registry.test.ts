import { createHash, createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define";
import { canonicalInputHash } from "@/lib/actions/input-hash";
import { createActionRegistry, defaultToolName } from "@/lib/actions/registry";
import type { ActionDefinition } from "@/lib/actions/types";

// The action registry: one definition per capability, looked up by id or by
// any MCP tool name it answers to (its mcpName, the name derived from its id,
// and its aliases), plus the canonical input hash approvals bind to.

function action(
  overrides: Partial<ActionDefinition<z.ZodType, unknown>> = {}
): ActionDefinition<z.ZodType, unknown> {
  return defineAction({
    id: "issue.create",
    area: "issues",
    titleKey: "actions.issue.create",
    description: "Create an issue.",
    input: z.object({ title: z.string() }),
    permission: { project: { issue: ["write"] } },
    strong: false,
    environment: "none",
    risk: "write",
    projectOf: async () => ({ projectId: "project-1" }),
    summary: () => ({ titleKey: "actions.issue.create", params: {} }),
    run: async () => null,
    ...overrides,
  });
}

describe("defineAction", () => {
  it("returns the definition unchanged", () => {
    const def = action();
    expect(def.id).toBe("issue.create");
  });

  it.each([
    "issue",
    "issue.",
    ".create",
    "Issue.create",
    "issue.create.now",
    "issue_create",
    "issue.cre-ate",
    "1issue.create",
  ])("rejects the malformed id %s", (id) => {
    expect(() => action({ id: id as `${string}.${string}` })).toThrow(
      /action id/i
    );
  });

  it("accepts camelCase segments", () => {
    expect(action({ id: "dbClient.listObjects" }).id).toBe(
      "dbClient.listObjects"
    );
  });

  it("rejects a malformed mcpName or alias", () => {
    expect(() => action({ mcpName: "Create-Issue" })).toThrow(/tool name/i);
    expect(() => action({ aliases: ["create issue"] })).toThrow(/tool name/i);
  });

  it("requires a reason when channels are restricted", () => {
    expect(() => action({ channels: ["assistant"] })).toThrow(/channelReason/);
    expect(
      action({ channels: ["assistant"], channelReason: "Chat-only object" })
        .channels
    ).toEqual(["assistant"]);
  });
});

describe("defaultToolName", () => {
  it.each([
    ["database.drop", "drop_database"],
    ["issue.create", "create_issue"],
    ["dbClient.listObjects", "list_objects_db_client"],
  ] as const)("%s → %s", (id, name) => {
    expect(defaultToolName(id)).toBe(name);
  });
});

describe("action registry", () => {
  it("registers, gets and lists actions", () => {
    const registry = createActionRegistry();
    const a = action();
    const b = action({ id: "issue.delete", risk: "destructive" });
    registry.registerActions([a, b]);
    expect(registry.getAction("issue.create")).toBe(a);
    expect(registry.getAction("issue.missing")).toBeUndefined();
    expect(registry.listActions().map((d) => d.id)).toEqual([
      "issue.create",
      "issue.delete",
    ]);
  });

  it("rejects a duplicate id, also across calls", () => {
    const registry = createActionRegistry();
    registry.registerActions([action()]);
    expect(() => registry.registerActions([action()])).toThrow(
      /duplicate action id/i
    );
    const fresh = createActionRegistry();
    expect(() => fresh.registerActions([action(), action()])).toThrow(
      /duplicate action id/i
    );
  });

  it("rejects a tool name two actions would answer to", () => {
    const registry = createActionRegistry();
    registry.registerActions([action({ mcpName: "deploy" })]);
    expect(() =>
      registry.registerActions([
        action({ id: "deploy.run", aliases: ["deploy"] }),
      ])
    ).toThrow(/duplicate tool name/i);
    expect(() =>
      registry.registerActions([
        action({ id: "deploy.start", mcpName: "create_issue" }),
      ])
    ).toThrow(/duplicate tool name/i);
  });

  it("rejects a project action that names no target (Ruling 8)", () => {
    const registry = createActionRegistry();
    expect(() =>
      registry.registerActions([action({ projectOf: undefined })])
    ).toThrow(/projectOf/);
    // An org action needs none.
    registry.registerActions([
      action({
        id: "server.update",
        projectOf: undefined,
        permission: { org: { server: ["manage"] } },
      }),
    ]);
    expect(registry.getAction("server.update")).toBeDefined();
  });

  it("rejects an environment action without environmentOf", () => {
    const registry = createActionRegistry();
    for (const environment of ["agentRule", "dbClient"] as const) {
      expect(() => registry.registerActions([action({ environment })])).toThrow(
        /environmentOf/
      );
    }
    expect(registry.listActions()).toEqual([]);
  });

  it("registers nothing from a batch that fails", () => {
    const registry = createActionRegistry();
    expect(() =>
      registry.registerActions([
        action({ id: "issue.update" }),
        action({ id: "issue.update" }),
      ])
    ).toThrow();
    expect(registry.listActions()).toEqual([]);
  });

  it("holds actions with narrow input types next to each other", () => {
    // Compile-time too: a definition typed by its own schema assigns to the
    // registry's wide type (per-input members are bivariant).
    const narrow = defineAction({
      id: "service.control",
      area: "services",
      titleKey: "actions.service.control",
      description: "Restart or stop a service.",
      input: z.object({ action: z.enum(["restart", "stop"]) }),
      permission: { project: { project: ["read"] } },
      strong: false,
      environment: "agentRule",
      risk: "write",
      interrupts: (input) => input.action === "stop",
      environmentOf: async () => ({ id: "env-1", kind: "dev" }),
      summary: (input) => ({
        titleKey: "actions.service.control",
        params: { action: input.action },
      }),
      run: async (_scope, input) => input.action.length,
    });
    const registry = createActionRegistry();
    registry.registerActions([narrow, action()]);
    expect(registry.actionByToolName("control_service")).toBe(narrow);
  });

  it("allows an action whose mcpName equals its derived name", () => {
    const registry = createActionRegistry();
    registry.registerActions([action({ mcpName: "create_issue" })]);
    expect(registry.actionByToolName("create_issue")?.id).toBe("issue.create");
  });

  it("resolves tool names by mcpName, derived name and aliases", () => {
    const registry = createActionRegistry();
    const listObjects = action({
      id: "dbClient.listObjects",
      area: "dbClient",
      risk: "read",
      aliases: ["list_tables"],
    });
    const deploy = action({
      id: "deploy.create",
      area: "deploys",
      mcpName: "deploy",
    });
    registry.registerActions([listObjects, deploy]);
    expect(registry.actionByToolName("deploy")).toBe(deploy);
    expect(registry.actionByToolName("create_deploy")).toBe(deploy);
    expect(registry.actionByToolName("list_objects_db_client")).toBe(
      listObjects
    );
    expect(registry.actionByToolName("list_tables")).toBe(listObjects);
    expect(registry.actionByToolName("drop_everything")).toBeUndefined();
    // Not the id itself, and no inherited object keys.
    expect(registry.actionByToolName("deploy.create")).toBeUndefined();
    expect(registry.actionByToolName("toString")).toBeUndefined();
  });
});

describe("canonicalInputHash", () => {
  it("is an HMAC-SHA256 hex digest keyed from the secrets key, not a plain sha256", () => {
    const hash = canonicalInputHash("issue.create", { title: "A" });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const message = JSON.stringify(["issue.create", { title: "A" }]);
    // Without the secrets key, the stored hash cannot be recomputed.
    expect(hash).not.toBe(createHash("sha256").update(message).digest("hex"));
    const key = Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(String(process.env.SECRETS_KEY), "base64"),
        Buffer.alloc(0),
        "agent-approval-input-hash-v1",
        32
      )
    );
    expect(hash).toBe(createHmac("sha256", key).update(message).digest("hex"));
  });

  it("is stable across key order, also nested", () => {
    expect(
      canonicalInputHash("issue.create", {
        title: "A",
        labels: { b: 1, a: [2, 3] },
      })
    ).toBe(
      canonicalInputHash("issue.create", {
        labels: { a: [2, 3], b: 1 },
        title: "A",
      })
    );
  });

  it("drops undefined keys", () => {
    expect(
      canonicalInputHash("issue.create", { title: "A", body: undefined })
    ).toBe(canonicalInputHash("issue.create", { title: "A" }));
  });

  it("differs for a changed value, array order or action", () => {
    const base = canonicalInputHash("issue.create", { ids: [1, 2] });
    expect(canonicalInputHash("issue.create", { ids: [1, 3] })).not.toBe(base);
    expect(canonicalInputHash("issue.create", { ids: [2, 1] })).not.toBe(base);
    expect(canonicalInputHash("issue.update", { ids: [1, 2] })).not.toBe(base);
  });

  it("tells null apart from a missing key and a string from a number", () => {
    expect(canonicalInputHash("issue.create", { a: null })).not.toBe(
      canonicalInputHash("issue.create", {})
    );
    expect(canonicalInputHash("issue.create", { a: "1" })).not.toBe(
      canonicalInputHash("issue.create", { a: 1 })
    );
  });

  it("encodes dates as their ISO instant", () => {
    const at = new Date("2026-12-07T10:00:00.000Z");
    expect(canonicalInputHash("clock.set", { at })).toBe(
      canonicalInputHash("clock.set", { at: "2026-12-07T10:00:00.000Z" })
    );
  });

  it("keeps an own __proto__ key", () => {
    expect(
      canonicalInputHash(
        "issue.create",
        JSON.parse('{"__proto__":{"x":1},"a":1}')
      )
    ).not.toBe(canonicalInputHash("issue.create", { a: 1 }));
  });

  it("accepts objects without a prototype", () => {
    const bare = Object.assign(Object.create(null), { a: 1 });
    expect(canonicalInputHash("issue.create", bare)).toBe(
      canonicalInputHash("issue.create", { a: 1 })
    );
  });

  class Point {
    x = 1;
  }

  it.each([
    ["a Map", new Map([["a", 1]])],
    ["a Set", new Set([1])],
    ["a class instance", new Point()],
    ["a bigint", 1n],
    ["a nested bigint", { list: [{ n: 2n }] }],
    ["a function", { f: () => 1 }],
    ["a symbol", Symbol("s")],
  ])("refuses %s with a clear error", (_name, input) => {
    expect(() => canonicalInputHash("issue.create", input)).toThrow(
      /cannot hash/i
    );
  });
});
