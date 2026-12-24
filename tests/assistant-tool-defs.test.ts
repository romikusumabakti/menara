import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSource } from "@/lib/assistant/sources";
import { createSpreadsheetCalls } from "@/lib/assistant/tools/spreadsheets";
import { createUploadReading } from "@/lib/assistant/upload-reader";
import type {
  VersionInput,
  VersionLabel,
  VersionResult,
} from "@/lib/assistant/versions";
import type { AssistantViewer } from "@/lib/assistant/viewer";

const calls = vi.hoisted(() => [] as { fn: string; args: unknown[] }[]);
const record =
  (fn: string) =>
  async (...args: unknown[]) => {
    calls.push({ fn, args });
    return { ok: true, data: null, meta: {} };
  };

vi.mock("@/lib/assistant/tools/code", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/tools/code")>()),
  listFiles: vi.fn(record("listFiles")),
  searchCode: vi.fn(record("searchCode")),
  readFile: vi.fn(async () => {
    throw new Error("disk exploded at /var/lib/menara/secret");
  }),
}));
vi.mock("@/lib/assistant/tools/context", () => ({
  visibleIssueByKey: vi.fn(record("visibleIssueByKey")),
  listIssueAttachments: vi.fn(record("listIssueAttachments")),
  readAttachmentTool: vi.fn(record("readAttachmentTool")),
  searchKnowledgeTool: vi.fn(record("searchKnowledgeTool")),
  readKnowledgeTool: vi.fn(record("readKnowledgeTool")),
}));

const { assistantActions, buildTools: buildAllTools } = await import(
  "@/lib/assistant/action-tools"
);
/**
 * The Assistant's own tools (its reads, sent with their model-facing
 * schemas): the registry's other actions and find_actions are covered by
 * tests/assistant-action-tools.test.ts.
 */
const buildTools = (...args: Parameters<typeof buildAllTools>) => {
  const [context] = args;
  const own = new Set(
    assistantActions(context.viewer.scope, context.mode)
      .filter((action) => action.strictReady)
      .map((action) => action.name)
  );
  return Object.fromEntries(
    Object.entries(buildAllTools(...args)).filter(([name]) => own.has(name))
  ) as ReturnType<typeof buildAllTools>;
};

const {
  auditText,
  capabilityGaps,
  countSchemaParams,
  executeTool,
  toolModelOutput,
  TOOL_NAMES,
} = await import("@/lib/assistant/tool-defs");
const { createDataTurn, DATA_TOOL_NAMES } = await import(
  "@/lib/assistant/tools/data"
);
const { unknownProjectError } = await import(
  "@/lib/assistant/tools/data-shared"
);
const { asSchema } = await import("ai");
const { PROVIDERS, strictBudgetFor } = await import(
  "@/lib/assistant/providers"
);
/** The strict-schema budgets of the provider that sets them. */
const STRICT_BUDGET =
  PROVIDERS.map(strictBudgetFor).find((budget) => budget !== null) ?? null;
const dataFor = (v: AssistantViewer) =>
  createDataTurn(v, { projects: async () => [], cores: {} });

const viewer: AssistantViewer = {
  userId: "u",
  orgRole: "qa",
  projectIds: [],
  canManageKnowledge: false,
  scope: {
    userId: "u",
    orgRole: "qa",
    projectRoles: {},
    seesAllProjects: false,
  },
};
const ticked = [{ issueKey: "KST-1", attachmentId: "900" }];
const UAT_SNAPS = [
  { componentKey: "backend", dir: "/cache/uat", commitSha: "def456" },
];
const UAT_LABEL: VersionLabel = {
  environment: "uat",
  components: [
    { component: "backend", commit: "def456", state: "deployed" },
    { component: "frontend", commit: null, state: "missing" },
  ],
};
const versions = {
  snapshots: vi.fn(
    async (_v: VersionInput): Promise<VersionResult<typeof UAT_SNAPS>> => ({
      ok: true,
      value: UAT_SNAPS,
      label: UAT_LABEL,
    })
  ),
  sources: vi.fn(
    async (_v: VersionInput): Promise<VersionResult<AssistantSource[]>> => ({
      ok: true,
      value: [],
      label: UAT_LABEL,
    })
  ),
};
const versionsFor = vi.fn((key: string) =>
  key === "KST" ? versions : ({ error: "unknown_project" } as const)
);
const ctx = {
  mode: "pinned" as const,
  snaps: [],
  sources: [],
  versions,
  viewer,
  attachments: ticked,
  data: dataFor(viewer),
  uploads: [],
  nativeFiles: true,
  reading: createUploadReading(),
  made: new Set<string>(),
  making: createSpreadsheetCalls(),
  // Every Assistant turn belongs to a conversation (its tools need it).
  conversationId: "conversation-1",
};
const viewerAs = (orgRole: AssistantViewer["orgRole"]): AssistantViewer => ({
  ...viewer,
  orgRole,
  scope: { ...viewer.scope, orgRole },
});
const admin = viewerAs("admin");

const KST_SNAPS = [
  { componentKey: "backend", dir: "/cache/kst", commitSha: "abc123" },
];
const snapshotsFor = vi.fn(async (key: string) =>
  key === "KST" ? KST_SNAPS : ({ error: "unknown_project" } as const)
);
const listProjects = vi.fn(async () => [
  {
    key: "KST",
    name: "Kestrel",
    url: "http://localhost:3000/KST",
    group: "Acme",
    description: "Membership",
    hasSources: true,
    components: ["backend"],
  },
]);
const autoCtx = {
  mode: "auto" as const,
  viewer,
  attachments: ticked,
  data: dataFor(viewer),
  uploads: [],
  nativeFiles: true,
  reading: createUploadReading(),
  made: new Set<string>(),
  making: createSpreadsheetCalls(),
  conversationId: "conversation-1",
  snapshotsFor,
  sourcesFor: async () => [],
  versionsFor,
  listProjects,
};
const adminCtx = { ...ctx, viewer: admin, data: dataFor(admin) };
const adminAutoCtx = { ...autoCtx, viewer: admin, data: dataFor(admin) };
const STAGE2_TOOLS = [
  "list_files",
  "search_code",
  "read_file",
  "get_issue",
  "read_attachment",
  "search_knowledge",
  "read_knowledge",
];
const ALWAYS_DATA_TOOLS = [
  "list_environments",
  "get_environment_status",
  "get_service_logs",
  "list_deploys",
  "get_deploy",
  "list_builds",
  "list_issues",
  "list_people",
  "get_overview",
];
/** Only the named tools of a wire map. */
const pick = (wire: Record<string, unknown>, names: string[]) =>
  Object.fromEntries(names.map((name) => [name, wire[name]]));
const CODE_TOOLS = ["list_files", "search_code", "read_file"] as const;
/** The commit tools, after the Stage 2 tools in both modes. */
const HISTORY_TOOLS = ["list_commits", "get_commit"];
/** Found with find_actions, so built after the always-on tools. */
const FOUND_TOOLS = ["compare_code"];
const DRAFT_TOOLS = ["propose_brd_draft", "propose_jira_draft"];

type JsonSchema = {
  type?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: unknown;
  description?: string;
};

const noRecord = async () => {};
const execOptions = { toolCallId: "call-1", messages: [] };

/** Runs a built tool's execute as the SDK would. */
const run = (
  tools: ReturnType<typeof buildTools>,
  name: string,
  input: Record<string, unknown>
) => {
  const execute = tools[name]?.execute as unknown as
    | ((
        input: Record<string, unknown>,
        options: typeof execOptions
      ) => Promise<unknown>)
    | undefined;
  if (!execute) throw new Error(`no tool ${name}`);
  return execute(input, execOptions);
};

/** Every tool's description and JSON input schema, as sent to the model. */
const wireOf = async (tools: ReturnType<typeof buildTools>) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(tools).map(async ([name, t]) => [
        name,
        {
          description: t.description,
          schema: await asSchema(t.inputSchema).jsonSchema,
        },
      ])
    )
  );

describe("buildTools", () => {
  it("no tool description or error template names Menara", () => {
    for (const mode of [adminCtx, adminAutoCtx]) {
      for (const [name, tool] of Object.entries(buildTools(mode, noRecord))) {
        expect(tool.description, name).not.toMatch(/\bPanel\b/);
      }
    }
    expect(unknownProjectError("X", "auto")).not.toMatch(/Menara/);
    expect(unknownProjectError("X", "pinned")).not.toMatch(/Menara/);
  });

  it("offers list_issues and get_issue, not the old issue tools", () => {
    const names = Object.keys(buildTools(adminCtx, noRecord));
    expect(names).toContain("list_issues");
    expect(names).toContain("get_issue");
    expect(names.filter((name) => /menara/.test(name))).toEqual([]);
  });

  it("keeps the strict tools within the provider's three strict budgets for an admin", async () => {
    const budget = STRICT_BUDGET;
    for (const context of [adminCtx, adminAutoCtx]) {
      const tools = buildTools(context, noRecord, { strictBudget: budget });
      let strictCount = 0;
      let unions = 0;
      let optionals = 0;
      for (const [name, tool] of Object.entries(tools)) {
        if ((tool as { strict?: boolean }).strict !== true) continue;
        strictCount++;
        const counts = countSchemaParams(
          await asSchema(tool.inputSchema).jsonSchema
        );
        unions += counts.unions;
        optionals += counts.optionals;
        expect(name).not.toBe("list_issues");
      }
      expect(strictCount).toBeLessThanOrEqual(20);
      expect(unions).toBeLessThanOrEqual(16);
      expect(optionals).toBeLessThanOrEqual(24);
      // list_issues alone has more union parameters than the budget, so it
      // is always the non-strict one; the choice is deterministic.
      expect((tools.list_issues as { strict?: boolean }).strict).toBe(false);
      const again = buildTools(context, noRecord, { strictBudget: budget });
      expect(
        Object.entries(again).map(([n, t]) => [
          n,
          (t as { strict?: boolean }).strict,
        ])
      ).toEqual(
        Object.entries(tools).map(([n, t]) => [
          n,
          (t as { strict?: boolean }).strict,
        ])
      );
    }
  });

  it("counts union-typed and optional parameters of a JSON schema", () => {
    expect(
      countSchemaParams({
        type: "object",
        properties: {
          a: { type: "string" },
          b: { anyOf: [{ type: "string" }, { type: "null" }] },
          c: { type: ["number", "null"] },
          d: {
            type: "object",
            properties: {
              e: { anyOf: [{ type: "string" }, { type: "null" }] },
            },
            required: ["e"],
          },
        },
        required: ["a", "b", "d"],
      })
    ).toEqual({ unions: 3, optionals: 1 });
  });

  it("describes the product as Menara", () => {
    const tools = buildTools(adminCtx, noRecord);
    for (const name of [
      "list_environments",
      "list_people",
      "list_servers",
      "recent_activity",
      "search_knowledge",
    ]) {
      expect(tools[name]?.description, name).toContain("Menara");
    }
  });

  it("sends the Stage 2 tool set and schemas in a pinned context", async () => {
    // The Stage 2 tools come first and unchanged; Menara tools follow.
    const wire = await wireOf(buildTools(ctx, noRecord));
    expect(Object.keys(wire).slice(0, STAGE2_TOOLS.length)).toEqual(
      STAGE2_TOOLS
    );
    expect(pick(wire, STAGE2_TOOLS)).toMatchSnapshot();
  });

  it("offers Menara tools in both modes, gated ones by the page's org permission", () => {
    const dataToolNames = (c: Parameters<typeof buildTools>[0]) =>
      Object.keys(buildTools(c, noRecord)).filter((n) =>
        (DATA_TOOL_NAMES as string[]).includes(n)
      );
    for (const mode of [ctx, autoCtx]) {
      // qa, ba and pm: no Servers page, no Activity page.
      for (const role of ["qa", "ba", "pm"] as const) {
        const v = viewerAs(role);
        expect(
          dataToolNames({ ...mode, viewer: v, data: dataFor(v) }),
          role
        ).toEqual(ALWAYS_DATA_TOOLS);
      }
      // engineer: the Servers page (engineer grant), no Activity page.
      const engineer = viewerAs("engineer");
      expect(
        dataToolNames({ ...mode, viewer: engineer, data: dataFor(engineer) })
      ).toEqual([...ALWAYS_DATA_TOOLS, "list_servers", "get_server"]);
      for (const role of ["admin", "infra", "observer"] as const) {
        const v = viewerAs(role);
        expect(
          dataToolNames({ ...mode, viewer: v, data: dataFor(v) }),
          role
        ).toEqual([
          ...ALWAYS_DATA_TOOLS,
          "list_servers",
          "get_server",
          "recent_activity",
        ]);
      }
    }
  });

  it("ranks the history and draft tools after the older ones in the strict budget", () => {
    // The code tools' nullable environment and branch use six of the budget's
    // union parameters and read_upload's inputs three, so some data tools no
    // longer fit. No request is affected: the only provider with a budget is sent deferred tools, none
    // strict (defersTools).
    const nonStrict = (ctx: typeof adminCtx) =>
      Object.entries(buildTools(ctx, noRecord, { strictBudget: STRICT_BUDGET }))
        .filter(
          ([name, t]) =>
            !NEWER_TOOLS.includes(name) &&
            (t as { strict?: boolean }).strict !== true
        )
        .map(([name]) => name);
    const NEWER_TOOLS = [
      "list_commits",
      "get_commit",
      "compare_code",
      "propose_brd_draft",
      "propose_jira_draft",
      "create_spreadsheet",
    ];
    expect(nonStrict(adminCtx)).toEqual([
      "get_service_logs",
      "list_deploys",
      "list_builds",
      "list_issues",
      "list_people",
      "get_overview",
      "list_servers",
      "recent_activity",
    ]);
    const qa = viewerAs("qa");
    expect(nonStrict({ ...adminCtx, viewer: qa, data: dataFor(qa) })).toEqual([
      "get_service_logs",
      "list_deploys",
      "list_builds",
      "list_issues",
      "list_people",
      "get_overview",
    ]);
  });

  it("offers get_overview to every viewer, unstrict", () => {
    for (const role of ["qa", "engineer", "admin"] as const) {
      const v = viewerAs(role);
      const tools = buildTools(
        { ...autoCtx, viewer: v, data: dataFor(v) },
        noRecord,
        { strictBudget: STRICT_BUDGET }
      );
      expect(tools.get_overview, role).toBeDefined();
      expect((tools.get_overview as { strict?: boolean }).strict, role).toBe(
        false
      );
    }
  });

  it("refuses a gated Menara tool the viewer is not offered, without running it", async () => {
    for (const [name, input] of [
      ["list_servers", {}],
      ["get_server", { server: "web-1" }],
      ["recent_activity", { limit: null }],
    ] as const) {
      expect(await executeTool(name, input, ctx), name).toEqual({
        ok: false,
        error: `unknown tool: ${name}`,
        meta: {},
      });
    }
  });

  it("adds list_projects and a required project key to the code tools in automatic context", async () => {
    const pinned = await wireOf(buildTools(ctx, noRecord));
    const auto = await wireOf(buildTools(autoCtx, noRecord));
    expect(Object.keys(auto)).toEqual([
      "list_projects",
      ...Object.keys(pinned),
    ]);
    expect(Object.keys(pinned)).toEqual([
      ...STAGE2_TOOLS,
      ...HISTORY_TOOLS,
      ...DRAFT_TOOLS,
      "read_upload",
      "create_spreadsheet",
      ...ALWAYS_DATA_TOOLS,
      ...FOUND_TOOLS,
    ]);
    // Explicit: strict tools need the empty required list.
    expect(auto.list_projects?.schema).toEqual({
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    });
    for (const name of [...CODE_TOOLS, ...HISTORY_TOOLS, ...FOUND_TOOLS]) {
      const schema = auto[name]?.schema as JsonSchema;
      const base = pinned[name]?.schema as JsonSchema;
      expect(schema.properties?.project, name).toEqual({
        type: "string",
        description: expect.stringContaining("list_projects"),
      });
      expect(schema.required, name).toEqual([
        "project",
        ...(base.required ?? []),
      ]);
      expect(String(auto[name]?.description), name).toContain("project");
    }
    // Issue, knowledge and upload tools are the same in both modes.
    for (const name of [
      "get_issue",
      "read_attachment",
      "search_knowledge",
      "read_knowledge",
      "read_upload",
      "create_spreadsheet",
    ]) {
      expect(auto[name], name).toEqual(pinned[name]);
    }
  });

  it("defines the seven Stage 2 tools in order, then the commit and draft tools, the file tools and Menara tools", () => {
    expect(Object.keys(buildTools(ctx, noRecord))).toEqual([
      ...STAGE2_TOOLS,
      ...HISTORY_TOOLS,
      ...DRAFT_TOOLS,
      "read_upload",
      "create_spreadsheet",
      ...ALWAYS_DATA_TOOLS,
      ...FOUND_TOOLS,
    ]);
    expect(TOOL_NAMES).toEqual([
      ...STAGE2_TOOLS,
      ...HISTORY_TOOLS,
      ...FOUND_TOOLS,
      ...DRAFT_TOOLS,
    ]);
  });

  it("sends the draft tools and schemas, the same in both contexts", async () => {
    const pinned = await wireOf(buildTools(ctx, noRecord));
    const auto = await wireOf(buildTools(autoCtx, noRecord));
    for (const name of DRAFT_TOOLS)
      expect(auto[name], name).toEqual(pinned[name]);
    expect(pick(pinned, DRAFT_TOOLS)).toMatchSnapshot();
  });

  it("sends the commit tools and schemas in both contexts", async () => {
    const pinned = await wireOf(buildTools(ctx, noRecord));
    const auto = await wireOf(buildTools(autoCtx, noRecord));
    expect({
      pinned: pick(pinned, HISTORY_TOOLS),
      auto: pick(auto, HISTORY_TOOLS),
    }).toMatchSnapshot();
    for (const wire of [pinned, auto]) {
      expect(String(wire.list_commits?.description)).toContain(
        "blame is not available"
      );
      expect(String(wire.get_commit?.description)).toContain("withheld");
    }
  });

  it("sends compare_code and its schema in both contexts", async () => {
    const pinned = await wireOf(buildTools(ctx, noRecord));
    const auto = await wireOf(buildTools(autoCtx, noRecord));
    expect({
      pinned: pick(pinned, FOUND_TOOLS),
      auto: pick(auto, FOUND_TOOLS),
    }).toMatchSnapshot();
  });

  it("sends read_upload with its part inputs, all nullable but the file", async () => {
    const wire = await wireOf(buildTools(ctx, noRecord));
    expect(pick(wire, ["read_upload"])).toMatchSnapshot();
  });

  it("sends create_spreadsheet with its limits and closed objects throughout", async () => {
    const wire = await wireOf(buildTools(ctx, noRecord));
    expect(pick(wire, ["create_spreadsheet"])).toMatchSnapshot();
    const description = String(wire.create_spreadsheet?.description);
    expect(description).toContain(
      "At most 200 new rows and about 30,000 characters of new text per call; for more, call again and copy the file made so far."
    );
    expect(description).toContain("report these counts");
    expect(description).toContain(
      "To add more rows to a file you just made, call again with the same filename and copy it"
    );
    expect(description).toContain("another filename makes a second file");
  });

  it("states the 15 MiB PDF cap of read_attachment", () => {
    const tool = buildTools(ctx, noRecord).read_attachment;
    expect(tool?.description).toContain("PDF (≤15 MiB)");
  });

  it("describes the code tools for either source, branches or an environment", () => {
    const tools = buildTools(ctx, noRecord);
    for (const name of ["list_files", "search_code", "read_file"] as const) {
      const description = String(tools[name]?.description);
      expect(description, name).toContain("selected source snapshot");
      expect(description, name).not.toContain("the environment's");
    }
    expect(String(tools.list_files?.description)).toContain("project branches");
  });

  it("sends no numeric or length bounds in tool schemas (strict tools reject them)", async () => {
    const { asSchema } = await import("ai");
    const BOUNDS = [
      "minimum",
      "maximum",
      "exclusiveMinimum",
      "exclusiveMaximum",
      "multipleOf",
      "minLength",
      "maxLength",
    ];
    const found: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (!node || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (BOUNDS.includes(key)) found.push(`${path}.${key}`);
        walk(value, `${path}.${key}`);
      }
    };
    for (const context of [adminCtx, adminAutoCtx]) {
      for (const [name, tool] of Object.entries(
        buildTools(context, noRecord)
      )) {
        walk(
          await asSchema(tool.inputSchema).jsonSchema,
          `${context.mode}.${name}`
        );
      }
    }
    expect(found).toEqual([]);
  });

  it("is strict-ready: closed objects with every property required and described", async () => {
    const all = [
      ...Object.entries(buildTools(adminCtx, noRecord)),
      ...Object.entries(buildTools(adminAutoCtx, noRecord)),
    ];
    for (const [name, tool] of all) {
      // Strict whenever it takes input and the provider sets no cap.
      const takesInput =
        Object.keys(
          ((await asSchema(tool.inputSchema).jsonSchema) as JsonSchema)
            .properties ?? {}
        ).length > 0;
      expect((tool as { strict?: boolean }).strict, name).toBe(takesInput);
      expect(String(tool.description).length, name).toBeGreaterThan(20);
      const schema = (await asSchema(tool.inputSchema)
        .jsonSchema) as JsonSchema;
      expect(schema.type, name).toBe("object");
      expect(schema.additionalProperties, name).toBe(false);
      expect(schema.required, name).toEqual(
        Object.keys(schema.properties ?? {})
      );
      for (const [prop, def] of Object.entries(schema.properties ?? {})) {
        expect(def.description?.length, `${name}.${prop}`).toBeGreaterThan(5);
      }
    }
  });

  it("marks only the last always-on tool (find_actions) with the given provider options", () => {
    const cache = { acme: { cacheControl: { type: "ephemeral" } } };
    for (const context of [ctx, autoCtx, adminCtx]) {
      const tools = buildAllTools(context, noRecord, {
        lastToolProviderOptions: cache,
      });
      expect(tools.find_actions?.providerOptions).toEqual(cache);
      expect(
        Object.entries(tools).filter(([, t]) => t.providerOptions)
      ).toHaveLength(1);
    }
    expect(
      Object.values(buildAllTools(ctx, noRecord)).some((t) => t.providerOptions)
    ).toBe(false);
  });

  it("runs the call through executeTool and records it", async () => {
    calls.length = 0;
    const recorded: unknown[] = [];
    const tools = buildTools(ctx, async (call) => {
      recorded.push(call);
    });
    const input = { glob: "backend/**/*.java" };
    const result = await run(tools, "list_files", input);
    expect(result).toEqual({ ok: true, data: null, meta: {} });
    expect(calls).toEqual([
      { fn: "listFiles", args: [[], "backend/**/*.java"] },
    ]);
    expect(recorded).toEqual([{ tool: "list_files", input, resultMeta: {} }]);
  });

  it("uses an injected executor", async () => {
    const execute = vi.fn(async () => ({
      ok: true as const,
      data: { hit: 1 },
      meta: { paths: ["a"] },
    }));
    const recorded: unknown[] = [];
    const tools = buildTools(
      ctx,
      async (call) => {
        recorded.push(call);
      },
      { execute }
    );
    await run(tools, "get_issue", { key: "KST-1" });
    expect(execute).toHaveBeenCalledWith("get_issue", { key: "KST-1" }, ctx);
    expect(recorded).toEqual([
      {
        tool: "get_issue",
        input: { key: "KST-1" },
        resultMeta: { paths: ["a"] },
      },
    ]);
  });
});

describe("toolModelOutput", () => {
  it("turns attachments into file and text parts and failures into error text", () => {
    expect(
      toolModelOutput("read_attachment", {
        ok: true,
        data: {
          kind: "document",
          mediaType: "application/pdf",
          base64: "UERG",
        },
        meta: {},
      })
    ).toEqual({
      type: "content",
      value: [
        {
          type: "file",
          data: { type: "data", data: "UERG" },
          mediaType: "application/pdf",
        },
      ],
    });
    expect(
      toolModelOutput("read_attachment", {
        ok: true,
        data: { kind: "image", mediaType: "image/png", base64: "iVBO" },
        meta: {},
      })
    ).toEqual({
      type: "content",
      value: [
        {
          type: "file",
          data: { type: "data", data: "iVBO" },
          mediaType: "image/png",
        },
      ],
    });
    expect(
      toolModelOutput("read_attachment", {
        ok: true,
        data: { kind: "text", text: "a,b" },
        meta: {},
      })
    ).toEqual({ type: "content", value: [{ type: "text", text: "a,b" }] });
    expect(
      toolModelOutput("get_issue", { ok: false, error: "not found", meta: {} })
    ).toEqual({ type: "error-text", value: "not found" });
  });

  it("sends other tools' data as JSON text even when it has a kind field", () => {
    const data = { kind: "text", text: "not an attachment" };
    expect(
      toolModelOutput("read_knowledge", { ok: true, data, meta: {} })
    ).toEqual({ type: "text", value: JSON.stringify(data) });
  });
});

describe("executeTool", () => {
  it("rejects an unknown tool", async () => {
    const result = await executeTool("bash", {}, ctx);
    expect(result).toEqual({
      ok: false,
      error: "unknown tool: bash",
      meta: {},
    });
    const proto = await executeTool("toString", {}, ctx);
    expect(proto.ok).toBe(false);
  });

  it("rejects invalid input without running the tool", async () => {
    calls.length = 0;
    const result = await executeTool("list_files", { glob: 1 }, ctx);
    expect(result.ok).toBe(false);
    const extra = await executeTool("get_issue", { key: "A-1", x: 1 }, ctx);
    expect(extra.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("maps snake_case and null inputs onto the tool functions", async () => {
    const { signal } = new AbortController();
    calls.length = 0;
    await executeTool(
      "search_code",
      { pattern: "iuran", regex: null, glob: "**/*.java", ignore_case: true },
      ctx
    );
    await executeTool(
      "read_attachment",
      { issue_key: "KST-1", attachment_id: "900" },
      { ...ctx, signal }
    );
    expect(calls).toEqual([
      {
        fn: "searchCode",
        args: [
          [],
          {
            pattern: "iuran",
            regex: undefined,
            glob: "**/*.java",
            ignoreCase: true,
          },
        ],
      },
      {
        fn: "readAttachmentTool",
        args: [
          viewer,
          ticked,
          { issueKey: "KST-1", attachmentId: "900" },
          signal,
        ],
      },
    ]);
  });

  it("turns an unexpected failure into a generic tool error", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await executeTool(
      "read_file",
      { path: "a/b", start_line: null, end_line: null },
      ctx
    );
    expect(result).toEqual({
      ok: false,
      error: "read_file failed unexpectedly",
      meta: {},
    });
    spy.mockRestore();
  });
});

describe("executeTool in automatic context", () => {
  beforeEach(() => {
    calls.length = 0;
    snapshotsFor.mockClear();
    listProjects.mockClear();
  });

  it("lists the visible projects", async () => {
    const result = await executeTool("list_projects", {}, autoCtx);
    expect(result).toEqual({
      ok: true,
      data: {
        projects: [
          {
            key: "KST",
            name: "Kestrel",
            url: "http://localhost:3000/KST",
            group: "Acme",
            description: "Membership",
            hasSources: true,
            components: ["backend"],
          },
        ],
      },
      meta: { projectKeys: ["KST"] },
    });
  });

  it("reads the chosen project's snapshots and records the project", async () => {
    const result = await executeTool(
      "list_files",
      { project: "KST", glob: "backend/**" },
      autoCtx
    );
    expect(snapshotsFor).toHaveBeenCalledExactlyOnceWith("KST");
    expect(calls).toEqual([
      { fn: "listFiles", args: [KST_SNAPS, "backend/**"] },
    ]);
    expect(result).toEqual({
      ok: true,
      data: null,
      meta: { project: "KST" },
    });
  });

  it("normalizes the project key before looking it up", async () => {
    const result = await executeTool(
      "list_files",
      { project: " kst ", glob: "backend/**" },
      autoCtx
    );
    expect(snapshotsFor).toHaveBeenCalledExactlyOnceWith("KST");
    expect(result.meta).toEqual({ project: "KST" });
  });

  it("refuses a project the user cannot see without reading anything", async () => {
    for (const [name, input] of [
      ["list_files", { project: "SECRET", glob: "**" }],
      [
        "search_code",
        {
          project: "SECRET",
          pattern: "x",
          regex: null,
          glob: null,
          ignore_case: null,
        },
      ],
      [
        "read_file",
        { project: "SECRET", path: "a/b", start_line: null, end_line: null },
      ],
    ] as const) {
      const result = await executeTool(name, input, autoCtx);
      expect(result, name).toEqual({
        ok: false,
        error: "Unknown project SECRET. Call list_projects.",
        meta: { project: "SECRET" },
      });
    }
    expect(calls).toEqual([]);
  });

  it("says a project without sources has no source code registered", async () => {
    const result = await executeTool(
      "search_code",
      { project: "ACME", pattern: "x" },
      { ...autoCtx, snapshotsFor: async () => [], sourcesFor: async () => [] }
    );
    expect(result).toEqual({
      ok: false,
      error:
        "Project ACME has no source code registered in Menara. An engineer can add it in the project's settings, under Sources.",
      meta: { project: "ACME" },
    });
    expect(calls).toEqual([]);
  });

  it("says when every snapshot of a project failed to download", async () => {
    const result = await executeTool(
      "search_code",
      { project: "ACME", pattern: "x" },
      {
        ...autoCtx,
        snapshotsFor: async () => [],
        sourcesFor: async () => [
          {
            componentKey: "backend",
            repoFullName: "acme/acme-membership",
            ciConnectionId: "conn-1",
            commitSha: null,
            ref: "main",
            deployed: false,
            deployedAt: null,
          },
        ],
      }
    );
    expect(result).toEqual({
      ok: false,
      error:
        "The source code of project ACME could not be downloaded. Try again later.",
      meta: { project: "ACME" },
    });
    expect(calls).toEqual([]);
  });

  it("requires the project argument on code tools", async () => {
    const result = await executeTool("list_files", { glob: "**" }, autoCtx);
    expect(result.ok).toBe(false);
    expect(snapshotsFor).not.toHaveBeenCalled();
  });
});

describe("executeTool in a pinned context", () => {
  it("offers no list_projects and refuses a project argument", async () => {
    calls.length = 0;
    expect(await executeTool("list_projects", {}, ctx)).toEqual({
      ok: false,
      error: "unknown tool: list_projects",
      meta: {},
    });
    const result = await executeTool(
      "list_files",
      { project: "KST", glob: "**" },
      ctx
    );
    expect(result.ok).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("reading another version", () => {
  beforeEach(() => {
    calls.length = 0;
    versions.snapshots.mockClear();
    versions.sources.mockClear();
    versionsFor.mockClear();
    snapshotsFor.mockClear();
  });

  it("offers environment and branch on the four version tools only", async () => {
    for (const context of [ctx, autoCtx]) {
      const wire: Record<string, { schema: unknown }> = await wireOf(
        buildTools(context, noRecord)
      );
      const withVersion = Object.entries(wire)
        .filter(([name, tool]) => {
          const { properties = {}, required = [] } = tool.schema as JsonSchema;
          const both = "environment" in properties && "branch" in properties;
          if (both && !DATA_TOOL_NAMES.includes(name as never)) {
            expect(required, name).toEqual(
              expect.arrayContaining(["environment", "branch"])
            );
            return true;
          }
          return false;
        })
        .map(([name]) => name);
      expect(withVersion, context.mode).toEqual([
        "list_files",
        "search_code",
        "read_file",
        "list_commits",
      ]);
    }
  });

  it("reads the question's own version when neither is given", async () => {
    for (const extra of [
      {},
      { environment: null, branch: null },
      { environment: " ", branch: "" },
    ]) {
      const own = await executeTool(
        "list_files",
        { glob: "**", ...extra },
        ctx
      );
      expect(own).toEqual({ ok: true, data: null, meta: {} });
      const auto = await executeTool(
        "list_files",
        { project: "KST", glob: "**", ...extra },
        autoCtx
      );
      expect(auto).toEqual({ ok: true, data: null, meta: { project: "KST" } });
    }
    expect(versions.snapshots).not.toHaveBeenCalled();
    expect(versionsFor).not.toHaveBeenCalled();
  });

  it("reads the named version and names it in the result and the audit", async () => {
    const input = { glob: "**", environment: "uat" };
    expect(await executeTool("list_files", input, ctx)).toEqual({
      ok: true,
      data: { version: UAT_LABEL },
      meta: { version: "uat" },
    });
    expect(
      await executeTool("list_files", { ...input, project: "kst" }, autoCtx)
    ).toEqual({
      ok: true,
      data: { version: UAT_LABEL },
      meta: { version: "uat", project: "KST" },
    });
    expect(versionsFor).toHaveBeenCalledExactlyOnceWith("KST");
    expect(snapshotsFor).not.toHaveBeenCalled();
    expect(calls.map((c) => c.args[0])).toEqual([UAT_SNAPS, UAT_SNAPS]);
  });

  it("refuses a version of a project the user cannot see like an unknown one", async () => {
    for (const [name, input] of [
      ["list_files", { glob: "**" }],
      ["list_commits", {}],
    ] as const) {
      expect(
        await executeTool(
          name,
          { ...input, project: "SECRET", environment: "uat" },
          autoCtx
        ),
        name
      ).toEqual({
        ok: false,
        error: "Unknown project SECRET. Call list_projects.",
        meta: { project: "SECRET", version: "uat" },
      });
    }
    expect(versions.snapshots).not.toHaveBeenCalled();
    expect(versions.sources).not.toHaveBeenCalled();
  });

  it("relays the version's own error", async () => {
    const refusal = { ok: false as const, error: "Invalid branch name." };
    versions.snapshots.mockResolvedValueOnce(refusal);
    versions.sources.mockResolvedValueOnce(refusal);
    for (const [name, input] of [
      ["search_code", { pattern: "x" }],
      ["list_commits", {}],
    ] as const) {
      expect(
        await executeTool(name, { ...input, branch: "../x" }, ctx),
        name
      ).toEqual({
        ok: false,
        error: "Invalid branch name.",
        meta: { version: "../x" },
      });
    }
    expect(calls).toEqual([]);
  });

  it("caps the version in the audit, read or refused", async () => {
    const branch = "b".repeat(5000);
    const label: VersionLabel = { branch, components: [] };
    versions.snapshots
      .mockResolvedValueOnce({ ok: false, error: "Invalid branch name." })
      .mockResolvedValueOnce({ ok: true, value: UAT_SNAPS, label });
    for (const ok of [false, true]) {
      const result = await executeTool(
        "list_files",
        { glob: "**", branch },
        ctx
      );
      expect(result).toMatchObject({
        ok,
        meta: { version: "b".repeat(255) },
      });
    }
  });

  it("never cuts an audited text inside a surrogate pair", () => {
    // jsonb refuses a lone surrogate.
    expect(auditText("ab😀c", 3)).toBe("ab");
    expect(auditText("ab😀c", 4)).toBe("ab😀");
    expect(auditText("ab😀", 9)).toBe("ab😀");
  });

  it("says when the component asked for is not in that version", async () => {
    const label: VersionLabel = {
      branch: "release",
      components: UAT_LABEL.components,
    };
    const onRelease = {
      ...ctx,
      versions: {
        snapshots: async () => ({ ok: true as const, value: UAT_SNAPS, label }),
        sources: async () => ({ ok: true as const, value: [], label }),
      },
    };
    for (const [name, input] of [
      ["read_file", { path: "frontend/src/app.ts" }],
      ["list_commits", { path: "frontend/src/app.ts" }],
      ["list_commits", { component: "frontend" }],
    ] as const) {
      const result = await executeTool(
        name,
        { ...input, branch: "release" },
        onRelease
      );
      expect(result, name).toEqual({
        ok: false,
        error:
          'Branch "release" of component "frontend" was not found, or its repository cannot be read with the connection\'s token.',
        meta: { version: "release" },
      });
    }
  });

  it("relays the limit when the question's own version is the fifth", async () => {
    const result = await executeTool(
      "list_files",
      { project: "KST", glob: "**" },
      {
        ...autoCtx,
        snapshotsFor: async () => ({
          error: "version_limit" as const,
          message: "Four already.",
        }),
      }
    );
    expect(result).toEqual({
      ok: false,
      error: "Four already.",
      meta: { project: "KST" },
    });
  });

  it("get_commit takes no version", async () => {
    const result = await executeTool(
      "get_commit",
      { sha: "abcdef1", environment: "uat" },
      ctx
    );
    expect(result.ok).toBe(false);
  });
});

describe("capabilityGaps", () => {
  it("names exactly the tool groups buildTools leaves out", () => {
    const roles = [
      "admin",
      "infra",
      "engineer",
      "qa",
      "ba",
      "pm",
      "staff",
      "observer",
    ] as const;
    for (const role of roles) {
      const v: AssistantViewer = {
        ...viewerAs(role),
        projectIds: role === "staff" ? [] : ["p"],
      };
      const tools = Object.keys(
        buildTools({ ...ctx, viewer: v, data: dataFor(v) }, async () => {})
      );
      // The DB client tools are found with find_actions: offered, not sent.
      const dbClient = assistantActions(v.scope, "auto").some(
        (action) => action.name === "query_database"
      );
      const expected = [
        ...(role === "staff" ? ["projects"] : []),
        ...(dbClient ? [] : ["database"]),
        ...(tools.includes("list_servers") ? [] : ["servers"]),
        ...(tools.includes("recent_activity") ? [] : ["activity"]),
      ];
      expect(capabilityGaps(v), role).toEqual(expected);
    }
    // QA queries databases (database:query) through the DB client.
    expect(capabilityGaps(viewerAs("qa"))).toEqual([
      "projects",
      "servers",
      "activity",
    ]);
    expect(capabilityGaps(viewerAs("observer"))).toContain("database");
    expect(capabilityGaps({ ...admin, projectIds: "all" })).toEqual([]);
  });
});
