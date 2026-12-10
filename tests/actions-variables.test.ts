import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { SUMMARY_SECRET_CHANGED } from "@/lib/actions/types";
import type { ProjectRole } from "@/lib/permissions";

// Environment variables and variable templates for agents (batch 12b Task
// 3), write-only: the actions run the scope-taking cores the variables
// routes call (`…For(scope, …, via?)`), against an in-memory repository.
// No answer carries a variable's value (plain ones included) and the
// listing takes no reveal switch; a set's value and an import's text are
// write-only inputs (masked in the Assistant's audit and parts, "changed"
// on the approval). Environment calls follow the agent environment rule;
// the import and the escrow clearing (the UI's strong sign-in) wait for a
// strong approval each call, the templates (org integration:manage, strong)
// read under a strong-read grant and write on a strong approval, which the
// cores read back from the store (never assumed). Deletes are irreversible.

process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
const SECRET = "s3cr3t-db-password";
const PLAIN = "https://acme.example.com";
const where = { project: "ACME", environment: "qa" };

type Kind = "plain" | "secret" | "generated";
type Row = {
  id: string;
  environmentId: string;
  name: string;
  kind: Kind;
  value: string;
  escrow: boolean;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};
type Template = {
  id: string;
  componentKey: string;
  name: string;
  kind: Kind;
  required: boolean;
  defaultValue: string | null;
  generatedLength: number | null;
  escrow: boolean;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const state = vi.hoisted(() => ({
  kind: "dev" as string | null,
  activity: [] as Record<string, unknown>[],
  vars: new Map<string, Row>(),
  templates: [] as Template[],
  services: ["acme-backend"] as string[],
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
// The environment row answers every select (its project and kind); a
// transaction runs its callback on the same handle.
vi.mock("@/lib/db", () => {
  const rows = () => [
    { id: ENV_ID, projectId: PROJECT_ID, kind: state.kind, slug: "qa" },
  ];
  const query = () => {
    const q: Record<string, unknown> = {};
    for (const m of ["from", "where", "limit", "orderBy", "innerJoin"]) {
      q[m] = () => q;
    }
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(rows()).then(resolve);
    return q;
  };
  const handle: Record<string, unknown> = {
    select: () => query(),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
  };
  return { db: handle, pgClient: vi.fn() };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => null
  ),
  verifiedStrongReadGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async () => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(
    async (): Promise<{ status: string; id?: string }> => ({ status: "none" })
  ),
  peekApproval: vi.fn(async () => "none"),
  activeStrongReadGrant: vi.fn(
    async (): Promise<{
      id: string;
      proof: { id: string; actionId: string; inputHash: string };
    } | null> => null
  ),
  recentlyDeniedStrongReadGrant: vi.fn(async () => null),
  requestStrongReadGrant: vi.fn(async () => ({
    id: "grant-1",
    url: "https://ops.example.com/approvals/grant-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
  })),
}));
vi.mock("@/lib/approvals/store", () => approvals);

// The project and environment names an agent's input resolves.
vi.mock("@/lib/assistant/viewer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/viewer")>()),
  loadProjectEntries: vi.fn(async () => [
    {
      id: PROJECT_ID,
      key: "ACME",
      name: "Acme",
      group: null,
      description: null,
    },
  ]),
}));
vi.mock("@/lib/environment-slug", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environment-slug")>()),
  resolveEnvironmentBySlug: vi.fn(async (projectId: string, slug: string) =>
    projectId === PROJECT_ID && slug === "qa"
      ? {
          environment: { id: ENV_ID, projectId: PROJECT_ID, slug: "qa" },
          canonicalSlug: "qa",
          viaAlias: false,
        }
      : null
  ),
}));

vi.mock("@/lib/variables/repository", () => {
  let seq = 0;
  const id = () => `0197f3a0-1b2c-7def-8000-${String(++seq).padStart(12, "0")}`;
  const write = (input: Omit<Row, "id" | "createdAt" | "updatedAt">) => {
    const existing = state.vars.get(input.name);
    state.vars.set(input.name, {
      id: existing?.id ?? id(),
      createdAt: existing?.createdAt ?? new Date(),
      updatedAt: new Date(),
      ...input,
    });
    return existing !== undefined;
  };
  return {
    getEnvironmentContext: vi.fn(async (environmentId: string) =>
      environmentId === ENV_ID
        ? {
            id: ENV_ID,
            name: "ACME QA",
            slug: "qa",
            createdSlug: "qa",
            url: "https://qa.acme.example.com",
            envFileManaged: false,
          }
        : undefined
    ),
    listTagVariableNames: vi.fn(async () => ["IMAGE_TAG"]),
    hasSharedDeployDir: vi.fn(async () => false),
    listVariables: vi.fn(async () =>
      [...state.vars.values()]
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .map((row) => ({ ...row, updatedByName: "Ada Acme" }))
    ),
    getVariable: vi.fn(async (_env: string, name: string) =>
      state.vars.get(name)
    ),
    userNameOf: vi.fn(async () => "Ada Acme"),
    saveVariable: vi.fn(
      async (input: Omit<Row, "id" | "createdAt" | "updatedAt">) => {
        write(input);
        return true;
      }
    ),
    replaceGeneratedValue: vi.fn(
      async (input: { name: string; value: string; updatedBy: string }) => {
        const existing = state.vars.get(input.name);
        if (!existing || existing.escrow || existing.kind !== "generated") {
          return false;
        }
        state.vars.set(input.name, { ...existing, value: input.value });
        return true;
      }
    ),
    deleteVariable: vi.fn(async (_env: string, name: string) => {
      const existing = state.vars.get(name);
      if (!existing || existing.escrow) return false;
      state.vars.delete(name);
      return true;
    }),
    importVariables: vi.fn(
      async (
        _tx: unknown,
        rows: Omit<Row, "id" | "createdAt" | "updatedAt">[]
      ) => rows.map((row) => ({ name: row.name, overwritten: write(row) }))
    ),
    insertVariablesIfMissing: vi.fn(
      async (rows: Omit<Row, "id" | "createdAt" | "updatedAt">[]) => {
        const added: string[] = [];
        for (const row of rows) {
          if (state.vars.has(row.name)) continue;
          write(row);
          added.push(row.name);
        }
        return added;
      }
    ),
    setEnvFileManaged: vi.fn(async () => {}),
    listEnvironmentServiceKeys: vi.fn(async () => [...state.services]),
    serviceKeyExists: vi.fn(async (key: string) => key === "acme-backend"),
    listServiceTemplates: vi.fn(async (keys: string[]) =>
      state.templates.filter((t) => keys.includes(t.componentKey))
    ),
    saveTemplate: vi.fn(
      async (
        componentKey: string,
        input: Omit<Template, "id" | "componentKey" | "createdAt" | "updatedAt">
      ) => {
        const row: Template = {
          id: id(),
          componentKey,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...input,
        };
        state.templates = [
          ...state.templates.filter(
            (t) => !(t.componentKey === componentKey && t.name === input.name)
          ),
          row,
        ];
        return row;
      }
    ),
    deleteTemplate: vi.fn(async (componentKey: string, name: string) => {
      const before = state.templates.length;
      state.templates = state.templates.filter(
        (t) => !(t.componentKey === componentKey && t.name === name)
      );
      return state.templates.length < before;
    }),
  };
});

const { encryptSecret, decryptSecret } = await import("@/lib/secrets");
const variables = await import("@/server/services/variables");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { maskWriteOnly, WRITE_ONLY_MASK } = await import(
  "@/lib/assistant/write-only"
);

function scopeOf(role: ProjectRole | null, orgRole = "engineer"): AccessScope {
  return {
    userId: USER_ID,
    orgRole: orgRole as AccessScope["orgRole"],
    projectRoles: role ? { [PROJECT_ID]: role } : {},
    seesAllProjects: orgRole === "admin",
  };
}
const engineer = scopeOf("engineer");
const admin = scopeOf("engineer", "admin");
const caller = (scope: AccessScope) => ({
  scope,
  via: VIA,
  bindingKey: "client-1",
});

function action(id: string) {
  const def = getAction(id);
  if (!def) throw new Error(`missing action ${id}`);
  return def;
}

function stored(name: string, kind: Kind, value: string, escrow = false) {
  state.vars.set(name, {
    id: `id-${name}`,
    environmentId: ENV_ID,
    name,
    kind,
    value: kind === "plain" ? value : encryptSecret(value),
    escrow,
    updatedBy: USER_ID,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
  });
}

function template(extra: Partial<Template>): Template {
  return {
    id: `t-${extra.name}`,
    componentKey: "acme-backend",
    name: "APP_URL",
    kind: "plain",
    required: false,
    defaultValue: null,
    generatedLength: null,
    escrow: false,
    description: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...extra,
  };
}

/** A consumed approval the store reads back (strong or not). */
function approved(strong: boolean) {
  approvals.consumeApproval.mockResolvedValue({
    status: "consumed",
    id: "approval-7",
  });
  consumed.consumedApproval.mockResolvedValue({ strong });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.kind = "dev";
  state.activity = [];
  state.vars = new Map();
  state.templates = [];
  state.services = ["acme-backend"];
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  approvals.activeStrongReadGrant.mockResolvedValue(null);
  consumed.consumedApproval.mockResolvedValue(null);
  consumed.verifiedStrongReadGrant.mockResolvedValue(false);
});

const IDS = [
  "variables.list",
  "variables.set",
  "variables.regenerate",
  "variables.applyTemplate",
  "variables.import",
  "variables.setEnvFileManaged",
  "variables.delete",
  "variableTemplates.list",
  "variableTemplates.put",
  "variableTemplates.delete",
];

describe("the variable actions' definitions", () => {
  it("binds the environment ones to the agent rule, the templates to none", () => {
    for (const id of IDS) {
      expect(action(id).environment, id).toBe(
        id.startsWith("variables.") ? "agentRule" : "none"
      );
      expect(action(id).area, id).toBe("variables");
    }
  });

  it("needs variables:write for the writes' scope, read for the reads", () => {
    for (const id of IDS) {
      const def = action(id);
      expect(actionScope(def), id).toBe(
        def.risk === "read" ? "read" : "variables:write"
      );
    }
  });

  it("declares the value and the .env text write-only", () => {
    expect(action("variables.set").writeOnlyInputs).toEqual(["value"]);
    expect(action("variables.import").writeOnlyInputs).toEqual(["text"]);
  });

  it("classifies per the approval rule on a qa environment", () => {
    const dev = { kind: "dev" as const };
    const reasons = (id: string, input: unknown = {}) =>
      needsApproval(action(id), input, dev, engineer).reasons;
    expect(reasons("variables.list")).toEqual([]);
    expect(reasons("variables.set", { kind: "secret" })).toEqual([]);
    expect(reasons("variables.regenerate")).toEqual([]);
    expect(reasons("variables.applyTemplate")).toEqual([]);
    expect(reasons("variables.setEnvFileManaged")).toEqual([]);
    expect(reasons("variables.import")).toEqual(["strong"]);
    expect(reasons("variables.delete")).toEqual(["irreversible"]);
    // Clearing an escrow flag is the UI's strong org right.
    expect(
      reasons("variables.set", {
        kind: "secret",
        escrow: false,
        confirmEscrowRemoval: true,
      })
    ).toEqual(["strong"]);
    expect(
      needsApproval(action("variableTemplates.put"), {}, null, admin).reasons
    ).toEqual(["strong"]);
    expect(
      needsApproval(action("variableTemplates.delete"), {}, null, admin).reasons
    ).toEqual(["irreversible", "strong"]);
    // A strong read: no one-shot approval, a grant (the runner's path).
    expect(action("variableTemplates.list").strong).toBe(true);
    expect(action("variableTemplates.list").risk).toBe("read");
  });

  it("shows the value only as changed on the approval", () => {
    const def = action("variables.set");
    const summary = def.summary(
      def.input.parse({
        ...where,
        name: "DB_PASSWORD",
        kind: "secret",
        value: SECRET,
      })
    );
    expect(summary.params).toEqual({
      ...where,
      name: "DB_PASSWORD",
      kind: "secret",
      value: SUMMARY_SECRET_CHANGED,
    });
    expect(summary.target).toBe("ACME/qa");
    const importDef = action("variables.import");
    const importSummary = importDef.summary(
      importDef.input.parse({
        ...where,
        text: `DB_PASSWORD=${SECRET}\n`,
        rows: [{ name: "DB_PASSWORD", kind: "secret" }],
      })
    );
    expect(importSummary.params).toMatchObject({
      text: SUMMARY_SECRET_CHANGED,
      variables: "DB_PASSWORD (secret)",
    });
    expect(JSON.stringify([summary, importSummary])).not.toContain(SECRET);
  });

  it("masks the value and the text in the Assistant's audit and parts", () => {
    expect(
      maskWriteOnly("set_variable", {
        ...where,
        name: "DB_PASSWORD",
        kind: "secret",
        value: SECRET,
      })
    ).toMatchObject({ value: WRITE_ONLY_MASK });
    const masked = maskWriteOnly("import_variables", {
      ...where,
      text: `DB_PASSWORD=${SECRET}`,
      rows: [{ name: "DB_PASSWORD", kind: "secret" }],
    });
    expect(masked).toMatchObject({ text: WRITE_ONLY_MASK });
    expect(JSON.stringify(masked)).not.toContain(SECRET);
  });
});

describe("listing variables never answers a value", () => {
  it.each([
    ["no extra input", {}],
    ["an injected reveal", { reveal: true }],
    ["an injected reveal string", { reveal: "1" }],
  ])("answers names, kinds and flags only with %s", async (_label, extra) => {
    stored("APP_URL", "plain", PLAIN);
    stored("DB_PASSWORD", "secret", SECRET);
    stored("SESSION_KEY", "generated", "generated-0123456789abcdef");
    const spy = vi.spyOn(variables, "listVariablesFor");
    const result = await runAgentAction(caller(engineer), "variables.list", {
      ...where,
      ...extra,
    });
    expect(result.status).toBe("ok");
    const output = (result as { output: { variables: object[] } }).output;
    expect(output.variables.map((v) => Object.keys(v).sort())).toEqual(
      Array(3).fill(["escrow", "kind", "name", "updatedAt", "updatedByName"])
    );
    expect(output.variables.map((v) => (v as { name: string }).name)).toEqual([
      "APP_URL",
      "DB_PASSWORD",
      "SESSION_KEY",
    ]);
    expect(JSON.stringify(output)).not.toMatch(
      new RegExp(`${SECRET}|${PLAIN}|"value"`)
    );
    // The core is asked without a reveal.
    expect(spy).toHaveBeenCalledWith(engineer, ENV_ID);
    expect(state.activity).toEqual([]);
    spy.mockRestore();
  });

  it("keeps the reveal to a strong session: an agent's scope never reveals", async () => {
    stored("DB_PASSWORD", "secret", SECRET);
    await expect(
      variables.listVariablesFor(engineer, ENV_ID, { reveal: true })
    ).rejects.toMatchObject({ status: 403, code: "strong_sign_in_required" });
    expect(state.activity).toEqual([]);
  });

  it("lists on production too (a read)", async () => {
    state.kind = "prod";
    const result = await runAgentAction(
      caller(engineer),
      "variables.list",
      where
    );
    expect(result.status).toBe("ok");
  });
});

describe("setting, regenerating and deleting variables", () => {
  it("sets a secret on qa directly, answers no value and records the via", async () => {
    const result = await runAgentAction(caller(engineer), "variables.set", {
      ...where,
      name: "DB_PASSWORD",
      kind: "secret",
      value: SECRET,
    });
    expect(result).toEqual({
      status: "ok",
      output: {
        name: "DB_PASSWORD",
        kind: "secret",
        escrow: false,
        updatedByName: "Ada Acme",
        updatedAt: expect.any(Date),
      },
    });
    expect(decryptSecret(state.vars.get("DB_PASSWORD")?.value ?? "")).toBe(
      SECRET
    );
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action: "variable.created",
        data: expect.objectContaining({
          name: "DB_PASSWORD",
          viaChannel: "mcp",
          viaClient: "ACME Agent",
        }),
      }),
    ]);
    expect(JSON.stringify(state.activity)).not.toContain(SECRET);
  });

  it("answers no value for a plain variable either", async () => {
    const result = await runAgentAction(caller(engineer), "variables.set", {
      ...where,
      name: "APP_URL",
      kind: "plain",
      value: PLAIN,
    });
    expect(result.status).toBe("ok");
    expect(JSON.stringify(result)).not.toContain(PLAIN);
  });

  it("waits for an approval on demo", async () => {
    state.kind = "demo";
    const result = await runAgentAction(caller(engineer), "variables.set", {
      ...where,
      name: "DB_PASSWORD",
      kind: "secret",
      value: SECRET,
    });
    expect(result).toMatchObject({
      status: "approvalRequired",
      approvalId: "approval-1",
    });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["demo"], environmentId: ENV_ID })
    );
    expect(state.vars.has("DB_PASSWORD")).toBe(false);
  });

  it("refuses an engineer on production with agentEnvironmentReadOnly", async () => {
    state.kind = "prod";
    const result = await runAgentAction(caller(engineer), "variables.set", {
      ...where,
      name: "DB_PASSWORD",
      kind: "secret",
      value: SECRET,
    });
    expect(result).toMatchObject({
      status: "refused",
      code: "agentEnvironmentReadOnly",
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.vars.has("DB_PASSWORD")).toBe(false);
  });

  it("lets an admin set on production after an approval (elevated)", async () => {
    state.kind = "prod";
    const input = { ...where, name: "APP_URL", kind: "plain", value: PLAIN };
    expect(
      await runAgentAction(caller(admin), "variables.set", input)
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["elevated"] })
    );
    approved(false);
    expect(
      await runAgentAction(caller(admin), "variables.set", input)
    ).toMatchObject({ status: "ok" });
    expect(state.activity[0]).toMatchObject({
      data: expect.objectContaining({ approvalId: "approval-7" }),
    });
  });

  it("regenerates without answering the new value", async () => {
    stored("SESSION_KEY", "generated", "old-generated-value-0123456789");
    const before = state.vars.get("SESSION_KEY")?.value;
    const result = await runAgentAction(
      caller(engineer),
      "variables.regenerate",
      { ...where, name: "SESSION_KEY" }
    );
    expect(result).toEqual({
      status: "ok",
      output: {
        name: "SESSION_KEY",
        kind: "generated",
        escrow: false,
        updatedByName: "Ada Acme",
        updatedAt: expect.any(Date),
      },
    });
    const after = state.vars.get("SESSION_KEY")?.value ?? "";
    expect(after).not.toBe(before);
    expect(JSON.stringify(result)).not.toContain(decryptSecret(after));
    expect(state.activity[0]).toMatchObject({
      action: "variable.regenerated",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });

  it("deletes only after an approval", async () => {
    stored("APP_URL", "plain", PLAIN);
    const input = { ...where, name: "APP_URL" };
    expect(
      await runAgentAction(caller(engineer), "variables.delete", input)
    ).toMatchObject({ status: "approvalRequired" });
    expect(state.vars.has("APP_URL")).toBe(true);
    approved(false);
    expect(
      await runAgentAction(caller(engineer), "variables.delete", input)
    ).toEqual({ status: "ok", output: { deleted: true, name: "APP_URL" } });
    expect(state.vars.has("APP_URL")).toBe(false);
    expect(state.activity[0]).toMatchObject({
      action: "variable.deleted",
      data: expect.objectContaining({ approvalId: "approval-7" }),
    });
  });

  it("refuses a role without variable:write before any approval", async () => {
    const qa = scopeOf("qa", "qa");
    const result = await runAgentAction(caller(qa), "variables.delete", {
      ...where,
      name: "APP_URL",
    });
    expect(result).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });
});

describe("an escrowed variable answers an agent the same whatever value", () => {
  const ESCROWED = "escrowed-0123456789abcdef";

  it.each([
    ["the stored value", ESCROWED],
    ["another value", "some-other-guess-0123456789"],
  ])("refuses a set with %s, before comparing it", async (_label, value) => {
    stored("DATA_KEY", "secret", ESCROWED, true);
    const before = state.vars.get("DATA_KEY");
    const result = await runAgentAction(caller(engineer), "variables.set", {
      ...where,
      name: "DATA_KEY",
      kind: "secret",
      value,
    });
    expect(result).toEqual({
      status: "refused",
      code: "variableEscrowedForAgents",
      params: { name: "DATA_KEY" },
      message: "This variable is escrowed: agents cannot change it",
    });
    expect(state.vars.get("DATA_KEY")).toEqual(before);
    expect(state.activity).toEqual([]);
  });

  it("keeps the UI's own answers for a session's call", async () => {
    stored("DATA_KEY", "secret", ESCROWED, true);
    await expect(
      variables.putVariableFor(engineer, ENV_ID, "DATA_KEY", {
        kind: "secret",
        value: ESCROWED,
      })
    ).resolves.toMatchObject({ name: "DATA_KEY", escrow: true });
    await expect(
      variables.putVariableFor(engineer, ENV_ID, "DATA_KEY", {
        kind: "secret",
        value: "another-value",
      })
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("clearing an escrow flag stands on a strong approval", () => {
  const clear = {
    ...where,
    name: "DATA_KEY",
    kind: "generated",
    escrow: false,
    confirmEscrowRemoval: true,
  };

  it("asks a strong approval, then clears with it", async () => {
    stored("DATA_KEY", "generated", "escrowed-0123456789abcdef", true);
    expect(
      await runAgentAction(caller(admin), "variables.set", clear)
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["strong"], strong: true })
    );
    approved(true);
    expect(
      await runAgentAction(caller(admin), "variables.set", clear)
    ).toMatchObject({ status: "ok", output: { escrow: false } });
    expect(state.activity[0]).toMatchObject({
      action: "variable.escrowRemoved",
    });
  });

  it("refuses the core on an approval decided without a strong sign-in", async () => {
    stored("DATA_KEY", "generated", "escrowed-0123456789abcdef", true);
    approved(false);
    expect(
      await runAgentAction(caller(admin), "variables.set", clear)
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(state.vars.get("DATA_KEY")?.escrow).toBe(true);
  });
});

describe("importing .env text", () => {
  const input = {
    ...where,
    text: `DB_PASSWORD=${SECRET}\nAPP_URL=${PLAIN}\n`,
    rows: [
      { name: "DB_PASSWORD", kind: "secret" },
      { name: "APP_URL", kind: "plain" },
    ],
  };

  it("waits for a strong approval each call, then answers counts only", async () => {
    stored("APP_URL", "plain", "https://old.example.com");
    expect(
      await runAgentAction(caller(engineer), "variables.import", input)
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["strong"], strong: true })
    );
    approved(true);
    const result = await runAgentAction(
      caller(engineer),
      "variables.import",
      input
    );
    expect(result).toEqual({
      status: "ok",
      output: { imported: 2, overwritten: 1 },
    });
    expect(decryptSecret(state.vars.get("DB_PASSWORD")?.value ?? "")).toBe(
      SECRET
    );
    expect(state.activity[0]).toMatchObject({
      action: "variables.imported",
      data: expect.objectContaining({
        source: "text",
        names: "APP_URL, DB_PASSWORD",
        approvalId: "approval-7",
      }),
    });
    expect(JSON.stringify(state.activity)).not.toMatch(
      new RegExp(`${SECRET}|${PLAIN}`)
    );
  });

  it("refuses the core without a strong approval behind it", async () => {
    approved(false);
    expect(
      await runAgentAction(caller(engineer), "variables.import", input)
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(state.vars.size).toBe(0);
  });

  it("names the refused row, never its value", async () => {
    stored("DB_PASSWORD", "secret", SECRET);
    approved(true);
    const result = await runAgentAction(caller(engineer), "variables.import", {
      ...where,
      text: `DB_PASSWORD=${SECRET}\n`,
      rows: [{ name: "DB_PASSWORD", kind: "secret" }],
    });
    expect(result).toMatchObject({
      status: "refused",
      code: "importRowSame",
      params: { name: "DB_PASSWORD" },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});

describe("filling from templates and the managed .env", () => {
  it("adds the missing template variables without answering a value", async () => {
    state.templates = [
      template({ name: "APP_URL", defaultValue: "{url}" }),
      template({ name: "SESSION_KEY", kind: "generated", generatedLength: 32 }),
    ];
    const result = await runAgentAction(
      caller(engineer),
      "variables.applyTemplate",
      where
    );
    expect(result).toEqual({
      status: "ok",
      output: { added: ["APP_URL", "SESSION_KEY"], missing: [], conflicts: [] },
    });
    expect(JSON.stringify(result)).not.toContain("qa.acme.example.com");
  });

  it("masks a secret option's default in a conflict", async () => {
    state.services = ["acme-backend", "acme-web"];
    state.templates = [
      template({ name: "API_TOKEN", defaultValue: "public-default" }),
      // A stored default on a secret template (defense in depth).
      template({
        componentKey: "acme-web",
        name: "API_TOKEN",
        kind: "secret",
        defaultValue: SECRET,
      }),
    ];
    const result = await runAgentAction(
      caller(engineer),
      "variables.applyTemplate",
      where
    );
    expect(result).toEqual({
      status: "ok",
      output: {
        added: [],
        missing: [],
        conflicts: [
          {
            name: "API_TOKEN",
            required: false,
            options: [
              {
                componentKeys: ["acme-backend"],
                kind: "plain",
                defaultValue: "public-default",
              },
              {
                componentKeys: ["acme-web"],
                kind: "secret",
                defaultValue: null,
              },
            ],
          },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(state.vars.size).toBe(0);
  });

  it("switches the managed .env with deploy:configure", async () => {
    const result = await runAgentAction(
      caller(engineer),
      "variables.setEnvFileManaged",
      { ...where, enabled: true }
    );
    expect(result).toEqual({ status: "ok", output: { envFileManaged: true } });
    expect(state.activity[0]).toMatchObject({
      action: "variables.envFileManagedOn",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });
});

describe("variable templates (org integration:manage, strong)", () => {
  const list = { component: "acme-backend" };

  it("asks a strong-read grant, then lists with secret defaults masked", async () => {
    state.templates = [
      template({
        name: "APP_URL",
        defaultValue: "https://{envSlug}.example.com",
      }),
      // A stored default on a secret template (defense in depth).
      template({ name: "API_TOKEN", kind: "secret", defaultValue: SECRET }),
    ];
    expect(
      await runAgentAction(caller(admin), "variableTemplates.list", list)
    ).toMatchObject({ status: "approvalRequired", approvalId: "grant-1" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();

    approvals.activeStrongReadGrant.mockResolvedValue({
      id: "grant-1",
      proof: { id: "grant-1", actionId: "grant.strongReads", inputHash: "g" },
    });
    consumed.verifiedStrongReadGrant.mockResolvedValue(true);
    const result = await runAgentAction(
      caller(admin),
      "variableTemplates.list",
      list
    );
    expect(result.status).toBe("ok");
    const { templates } = (
      result as { output: { templates: Record<string, unknown>[] } }
    ).output;
    expect(templates.find((t) => t.name === "API_TOKEN")?.defaultValue).toBe(
      null
    );
    expect(templates.find((t) => t.name === "APP_URL")?.defaultValue).toBe(
      "https://{envSlug}.example.com"
    );
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("refuses the read core on a grant the store does not confirm", async () => {
    approvals.activeStrongReadGrant.mockResolvedValue({
      id: "grant-1",
      proof: { id: "grant-1", actionId: "grant.strongReads", inputHash: "g" },
    });
    expect(
      await runAgentAction(caller(admin), "variableTemplates.list", list)
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
  });

  it("refuses an engineer (no integration:manage) before a grant", async () => {
    expect(
      await runAgentAction(caller(engineer), "variableTemplates.list", list)
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
  });

  it("saves a template on a strong approval, never on a grant", async () => {
    const input = {
      component: "acme-backend",
      name: "APP_URL",
      kind: "plain",
      defaultValue: "https://{envSlug}.example.com",
    };
    // An active grant does not stand for a write.
    approvals.activeStrongReadGrant.mockResolvedValue({
      id: "grant-1",
      proof: { id: "grant-1", actionId: "grant.strongReads", inputHash: "g" },
    });
    consumed.verifiedStrongReadGrant.mockResolvedValue(true);
    expect(
      await runAgentAction(caller(admin), "variableTemplates.put", input)
    ).toMatchObject({ status: "approvalRequired", approvalId: "approval-1" });
    approved(true);
    const result = await runAgentAction(
      caller(admin),
      "variableTemplates.put",
      input
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { name: "APP_URL", kind: "plain", required: false },
    });
    expect(state.activity[0]).toMatchObject({
      action: "variableTemplate.saved",
      data: expect.objectContaining({
        service: "acme-backend",
        name: "APP_URL",
        approvalId: "approval-7",
      }),
    });
  });

  it("refuses a secret template's default before any approval", async () => {
    for (const kind of ["secret", "generated"]) {
      const result = await runAgentAction(
        caller(admin),
        "variableTemplates.put",
        {
          component: "acme-backend",
          name: "API_TOKEN",
          kind,
          defaultValue: SECRET,
        }
      );
      expect(result).toMatchObject({
        status: "refused",
        code: "invalidInput",
        params: { issues: [{ path: "defaultValue" }] },
      });
      expect(JSON.stringify(result)).not.toContain(SECRET);
    }
    expect(approvals.consumeApproval).not.toHaveBeenCalled();
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.templates).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("deletes a template on a strong approval only", async () => {
    state.templates = [template({ name: "APP_URL" })];
    const input = { component: "acme-backend", name: "APP_URL" };
    approved(false);
    expect(
      await runAgentAction(caller(admin), "variableTemplates.delete", input)
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(state.templates).toHaveLength(1);
    approved(true);
    expect(
      await runAgentAction(caller(admin), "variableTemplates.delete", input)
    ).toEqual({
      status: "ok",
      output: { deleted: true, component: "acme-backend", name: "APP_URL" },
    });
    expect(state.templates).toEqual([]);
  });
});

describe("the variables refusal codes", () => {
  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the variables actions can emit in %s",
    async (locale) => {
      const { REFUSALS } = await import("@/lib/actions/areas/variables");
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { actionErrors?: Record<string, unknown> };
      for (const code of REFUSALS) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  );
});

describe("a variable issue's refusal", () => {
  it("names the variable in its params, for the localized words", async () => {
    const { variableIssueError } = await import("@/server/services/variables");
    expect(
      variableIssueError({ name: "API_KEY", code: "variableDuplicate" })
    ).toMatchObject({ code: "variableDuplicate", params: { name: "API_KEY" } });
  });
});
