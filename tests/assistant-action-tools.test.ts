import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { PIPELINE_TOOLS_SEARCH } from "@/lib/assistant/system-prompt";
import { createSpreadsheetCalls } from "@/lib/assistant/tools/spreadsheets";
import { createUploadReading } from "@/lib/assistant/upload-reader";
import type { AssistantViewer } from "@/lib/assistant/viewer";
import { canProject, effectiveProjectRole, ORG_ROLES } from "@/lib/permissions";

// The Assistant's tools from the action registry (lib/assistant/
// action-tools): the always-on set, find_actions (only what the person may
// do), the per-conversation write quota, the approval check before a call,
// and the chat-only actions staying the Assistant's. The registry's real
// actions are loaded; two test actions stand in for a write and an
// irreversible one. No database: the cores never run against one here.

vi.mock("@/lib/db", () => ({
  db: {
    // better-auth's startup seeding (imported with the registry): dropped.
    insert: () => ({
      values: () => ({
        onConflictDoNothing: async () => {},
        onConflictDoUpdate: async () => {},
        returning: async () => [],
      }),
    }),
    select: () => ({
      from: () => {
        const query = {
          where: () => query,
          limit: () => query,
          // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve([]).then(resolve),
        };
        return query;
      },
    }),
  },
  pgClient: vi.fn(),
}));

const approvals = vi.hoisted(() => ({
  peek: "none" as "approved" | "pending" | "denied" | "expired" | "none",
}));
vi.mock("@/lib/approvals/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/approvals/store")>()),
  peekApproval: vi.fn(async () => approvals.peek),
}));

const { defineAction } = await import("@/lib/actions/define");
const { registerActions } = await import("@/lib/actions/registry");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { setRateLimitConnectionForTests } = await import("@/lib/rate-limit");
const {
  ALWAYS_ON_ACTIONS,
  ASSISTANT_WRITE_LIMIT,
  assistantActions,
  buildAssistantTools,
  callAssistantAction,
  FIND_ACTIONS,
  findActions,
  MAX_FOUND_ACTIONS,
} = await import("@/lib/assistant/action-tools");
const {
  cacheControlFor,
  isDeferredTool,
  PROVIDERS,
  strictBudgetFor,
  toolReferencePart,
} = await import("@/lib/assistant/providers");
const { listedActions } = await import("@/lib/mcp/tool-access");
const { createDataTurn, DATA_TOOL_NAMES } = await import(
  "@/lib/assistant/tools/data"
);

const writeRuns = vi.fn(async () => ({ written: true }));
const dropRuns = vi.fn(async () => ({ dropped: true }));

// A write any role with the knowledge page may do, and an irreversible one
// only an admin may (org `instance: manage`).
registerActions([
  defineAction({
    id: "widget.touch",
    area: "knowledge",
    titleKey: "actions.widget.touch",
    description: "Touch a widget so its timestamp moves.",
    input: z.strictObject({ name: z.string() }),
    permission: { org: { knowledge: ["read"] } },
    strong: false,
    environment: "none",
    risk: "write",
    summary: () => ({ titleKey: "actions.widget.touch", params: {} }),
    run: writeRuns,
  }),
  defineAction({
    id: "widget.poke",
    area: "knowledge",
    titleKey: "actions.widget.poke",
    description: "Look at a widget, or poke it so it moves.",
    input: z.strictObject({ name: z.string(), look: z.boolean() }),
    permission: { org: { knowledge: ["read"] } },
    strong: false,
    environment: "none",
    risk: (input: { look: boolean }) => (input.look ? "read" : "write"),
    summary: () => ({ titleKey: "actions.widget.poke", params: {} }),
    run: writeRuns,
  }),
  // A read that reports no metadata of its own.
  defineAction({
    id: "widget.peek",
    area: "knowledge",
    titleKey: "actions.widget.peek",
    description: "Peek at the widgets of an environment or a project.",
    input: z.strictObject({
      environment: z.string().optional(),
      project: z.string().optional(),
    }),
    permission: { org: { knowledge: ["read"] } },
    strong: false,
    environment: "none",
    risk: "read",
    summary: () => ({ titleKey: "actions.widget.peek", params: {} }),
    run: async () => ({ widgets: 0 }),
  }),
  defineAction({
    id: "widget.shred",
    area: "databases",
    titleKey: "actions.widget.shred",
    description: "Shred a widget for good; nothing of it remains.",
    input: z.strictObject({ name: z.string() }),
    permission: { org: { instance: ["manage"] } },
    strong: false,
    environment: "none",
    risk: "destructive",
    summary: () => ({ titleKey: "actions.widget.shred", params: {} }),
    run: dropRuns,
  }),
]);

const scopeAs = (orgRole: AccessScope["orgRole"]): AccessScope => ({
  userId: "01900000-0000-7000-8000-0000000000a1",
  orgRole,
  projectRoles: {},
  seesAllProjects: false,
});
const viewerAs = (orgRole: AccessScope["orgRole"]): AssistantViewer => ({
  userId: "01900000-0000-7000-8000-0000000000a1",
  orgRole,
  projectIds: [],
  canManageKnowledge: false,
  scope: scopeAs(orgRole),
});
const ctxFor = (
  orgRole: AccessScope["orgRole"],
  conversationId = "01900000-0000-7000-8000-00000000c001"
) => {
  const viewer = viewerAs(orgRole);
  return {
    mode: "auto" as const,
    viewer,
    attachments: [],
    data: createDataTurn(viewer, { projects: async () => [], cores: {} }),
    uploads: [],
    nativeFiles: true,
    reading: createUploadReading(),
    made: new Set<string>(),
    making: createSpreadsheetCalls(),
    conversationId,
    snapshotsFor: async () => ({ error: "unknown_project" as const }),
    sourcesFor: async () => ({ error: "unknown_project" as const }),
    versionsFor: () => ({ error: "unknown_project" }) as const,
    listProjects: async () => [],
  };
};
const noRecord = async () => {};

/** Fixed-window counts per key, as Valkey's INCRBY would keep them. */
const counts = new Map<string, number>();
beforeEach(() => {
  counts.clear();
  writeRuns.mockClear();
  dropRuns.mockClear();
  approvals.peek = "none";
  setRateLimitConnectionForTests({
    multi() {
      let key = "";
      let by = 0;
      const chain = {
        incrby(k: string, n: number) {
          key = k;
          by = n;
          return chain;
        },
        expire() {
          return chain;
        },
        async exec() {
          const next = (counts.get(key) ?? 0) + by;
          counts.set(key, next);
          return [
            [null, next],
            [null, 1],
          ] as [Error | null, unknown][];
        },
      };
      return chain;
    },
  });
});

const actionNamed = (orgRole: AccessScope["orgRole"], name: string) => {
  const action = assistantActions(scopeAs(orgRole), "auto").find(
    (a) => a.name === name
  );
  if (!action) throw new Error(`no action ${name} for ${orgRole}`);
  return action;
};

describe("the always-on set", () => {
  it("has at most 33 tools: today's reads, the common writes, get_run and find_actions", () => {
    expect(ALWAYS_ON_ACTIONS.length).toBeLessThanOrEqual(33);
    expect(new Set(ALWAYS_ON_ACTIONS).size).toBe(ALWAYS_ON_ACTIONS.length);
    for (const name of [
      "create_issue",
      "update_issue",
      "add_issue_comment",
      "deploy",
      "rollback",
      "get_run",
      "find_actions",
      "create_spreadsheet",
      ...DATA_TOOL_NAMES,
    ]) {
      expect(ALWAYS_ON_ACTIONS, name).toContain(name);
    }
    expect(ALWAYS_ON_ACTIONS.at(-1)).toBe(FIND_ACTIONS);
  });

  it("names only registered actions an admin with a project is offered", () => {
    const offered = assistantActions(
      {
        ...scopeAs("admin"),
        projectRoles: { "01900000-0000-7000-8000-000000000001": "engineer" },
      },
      "auto"
    ).map((a) => a.name);
    for (const name of ALWAYS_ON_ACTIONS) {
      if (name !== FIND_ACTIONS) expect(offered, name).toContain(name);
    }
  });

  it("starts a turn with the always-on tools the person is offered, find_actions last", () => {
    const built = buildAssistantTools(ctxFor("qa"), noRecord);
    expect(built.alwaysOn.at(-1)).toBe(FIND_ACTIONS);
    expect(built.alwaysOn).not.toContain("widget.touch");
    expect(built.alwaysOn).not.toContain("touch_widget");
    // Every other offered action is a tool too, inactive until found.
    expect(Object.keys(built.tools)).toContain("touch_widget");
    expect(built.alwaysOn.every((name) => name in built.tools)).toBe(true);
  });

  it("offers the pinned variants under the same names in a pinned question only", () => {
    const pinned = assistantActions(scopeAs("qa"), "pinned");
    const auto = assistantActions(scopeAs("qa"), "auto");
    const pinnedFiles = pinned.find((a) => a.name === "list_files");
    const autoFiles = auto.find((a) => a.name === "list_files");
    expect(pinnedFiles?.def.id).toBe("pinnedFiles.list");
    expect(autoFiles?.def.id).toBe("files.list");
    expect(pinned.map((a) => a.name)).not.toContain("list_projects");
    expect(new Set(pinned.map((a) => a.name)).size).toBe(pinned.length);
    expect(new Set(auto.map((a) => a.name)).size).toBe(auto.length);
  });
});

describe("find_actions", () => {
  it("returns only actions the person may do, with their tool names and JSON schemas", async () => {
    const forQa = await findActions(
      assistantActions(scopeAs("qa"), "auto"),
      "shred widget"
    );
    expect(forQa.map((a) => a.tool)).not.toContain("shred_widget");
    const forAdmin = await findActions(
      assistantActions(scopeAs("admin"), "auto"),
      "shred widget"
    );
    expect(forAdmin[0]).toMatchObject({
      id: "widget.shred",
      tool: "shred_widget",
      description: "Shred a widget for good; nothing of it remains.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
      },
    });
  });

  it("narrows to an area and returns at most ten", async () => {
    const actions = assistantActions(scopeAs("admin"), "auto");
    const all = await findActions(actions, "list get read");
    expect(all.length).toBeLessThanOrEqual(MAX_FOUND_ACTIONS);
    const databases = await findActions(actions, "widget", "databases");
    expect(databases.map((a) => a.tool)).toEqual(["shred_widget"]);
    expect(await findActions(actions, "zzzz qqqq")).toEqual([]);
  });

  it("finds compare_code in both contexts, and it is not always on", async () => {
    expect(ALWAYS_ON_ACTIONS).not.toContain("compare_code");
    for (const [mode, id] of [
      ["auto", "code.compare"],
      ["pinned", "pinnedCode.compare"],
    ] as const) {
      for (const query of [
        "compare environments",
        "difference between two branches",
        // The search the system prompt suggests.
        "compare code",
      ]) {
        const found = await findActions(
          assistantActions(scopeAs("qa"), mode),
          query
        );
        expect(
          found.find((a) => a.tool === "compare_code")?.id,
          `${mode}: ${query}`
        ).toBe(id);
      }
    }
  });

  it("finds both pipeline tools with the search the On screen note suggests, for every role that views deploys", async () => {
    const viewing = ORG_ROLES.flatMap((orgRole) => {
      const role = effectiveProjectRole(orgRole, true);
      return role && canProject(role, { deploy: ["view"] })
        ? [{ orgRole, role }]
        : [];
    });
    expect(viewing.map((v) => v.orgRole)).toEqual(
      expect.arrayContaining(["engineer", "admin", "qa"])
    );
    for (const { orgRole, role } of viewing) {
      // On a project, so the writes that compete for the ten places are
      // offered too.
      const scope = { ...scopeAs(orgRole), projectRoles: { acme: role } };
      for (const mode of ["auto", "pinned"] as const) {
        const found = await findActions(
          assistantActions(scope, mode),
          PIPELINE_TOOLS_SEARCH
        );
        expect
          .soft(
            found.map((a) => a.tool),
            `${orgRole}, ${mode}`
          )
          .toEqual(
            expect.arrayContaining(["get_build_pipeline", "get_build_step_log"])
          );
      }
    }
  });

  it("tells the turn which tools it found", async () => {
    const found: string[] = [];
    const built = buildAssistantTools(ctxFor("admin"), noRecord, {
      onFound: (names) => found.push(...names),
    });
    const result = (await built.tools[FIND_ACTIONS]?.execute?.(
      { query: "shred widget", area: null },
      { toolCallId: "call-1", messages: [] } as never
    )) as { ok: boolean; data: { actions: Array<{ tool: string }> } };
    expect(result.ok).toBe(true);
    expect(result.data.actions[0]?.tool).toBe("shred_widget");
    expect(found).toContain("shred_widget");
  });
});

const modelOutput = async (
  built: ReturnType<typeof buildAssistantTools>,
  output: unknown
) =>
  built.tools[FIND_ACTIONS]?.toModelOutput?.({
    toolCallId: "call-1",
    input: {},
    output,
  });

const searched = async (
  built: ReturnType<typeof buildAssistantTools>,
  query: string
) =>
  built.tools[FIND_ACTIONS]?.execute?.({ query, area: null }, {
    toolCallId: "call-1",
    messages: [],
  } as never);

/** A successful search as find_actions returns it, of these tools. */
const foundTools = (...names: string[]) => ({
  ok: true,
  data: { actions: names.map((tool) => ({ tool })) },
  meta: { tools: names },
});

const deferred = (built: ReturnType<typeof buildAssistantTools>) =>
  Object.keys(built.tools).filter((name) =>
    isDeferredTool(built.tools[name]?.providerOptions)
  );

const strictNames = (built: ReturnType<typeof buildAssistantTools>) =>
  Object.keys(built.tools).filter((name) => built.tools[name]?.strict);

describe("deferred tools", () => {
  const build = (
    options: Parameters<typeof buildAssistantTools>[2] = {},
    orgRole: AccessScope["orgRole"] = "admin"
  ) =>
    buildAssistantTools(ctxFor(orgRole), noRecord, {
      deferTools: true,
      ...options,
    });

  it("defers every tool outside the always-on set, after those in order", () => {
    const built = build();
    const names = Object.keys(built.tools);
    expect(names.slice(0, built.alwaysOn.length)).toEqual(built.alwaysOn);
    expect(deferred(built)).toEqual(names.slice(built.alwaysOn.length));
    expect(deferred(built)).toContain("touch_widget");
  });

  it("offers every tool at every step, whatever was found", () => {
    const built = build();
    const before = built.activeTools(new Set());
    expect(before).toEqual(Object.keys(built.tools));
    expect(before.slice(0, built.alwaysOn.length)).toEqual(built.alwaysOn);
    expect(built.activeTools(new Set(["touch_widget"]))).toEqual(before);
  });

  it("keeps the cache breakpoint on find_actions alone", () => {
    const cache = cacheControlFor(PROVIDERS[0]);
    const built = build({ lastToolProviderOptions: cache });
    expect(
      Object.keys(built.tools).filter(
        (name) => built.tools[name]?.providerOptions === cache
      )
    ).toEqual([FIND_ACTIONS]);
  });

  it("sends a loaded tool in its place, not deferred and never referenced", async () => {
    const built = build({ loadedTools: new Set(["touch_widget"]) });
    expect(deferred(built)).not.toContain("touch_widget");
    expect(deferred(built)).toContain("poke_widget");
    expect(Object.keys(built.tools)).toEqual(Object.keys(build().tools));
    expect(
      await modelOutput(built, foundTools("touch_widget", "poke_widget"))
    ).toEqual({ type: "content", value: [toolReferencePart("poke_widget")] });
  });

  it("answers a search with references to the deferred tools found", async () => {
    const built = build();
    const output = await searched(built, "touch");
    // The chat and the audit still get the whole result.
    expect(output).toMatchObject({
      data: { actions: [{ id: "widget.touch", tool: "touch_widget" }] },
    });
    expect(await modelOutput(built, output)).toEqual({
      type: "content",
      value: [toolReferencePart("touch_widget")],
    });
  });

  it("says so in text when nothing is found", async () => {
    const built = build();
    expect(
      await modelOutput(built, await searched(built, "zzzz qqqq"))
    ).toEqual({ type: "text", value: '{"actions":[]}' });
  });

  it("never references an always-on tool, and names them when only those match", async () => {
    const built = build();
    expect(
      await modelOutput(built, foundTools("get_run", "touch_widget"))
    ).toEqual({ type: "content", value: [toolReferencePart("touch_widget")] });
    expect(
      await modelOutput(built, foundTools("get_run", "get_issue"))
    ).toEqual({ type: "text", value: '{"actions":["get_run","get_issue"]}' });
  });

  it("answers a refused search as error text", async () => {
    const built = build();
    const output = await built.tools[FIND_ACTIONS]?.execute?.({}, {
      toolCallId: "call-1",
      messages: [],
    } as never);
    expect(await modelOutput(built, output)).toMatchObject({
      type: "error-text",
    });
  });

  it("marks no tool strict", () => {
    const strictBudget = strictBudgetFor(PROVIDERS[0]);
    expect(strictNames(build({ strictBudget }))).toEqual([]);
    expect(
      strictNames(build({ strictBudget, deferTools: false })).length
    ).toBeGreaterThan(0);
  });

  it("changes nothing without deferTools", async () => {
    const built = buildAssistantTools(ctxFor("admin"), noRecord);
    expect(deferred(built)).toEqual([]);
    expect(Object.keys(built.tools).at(-1)).toBe(FIND_ACTIONS);
    expect(built.activeTools(new Set())).toEqual(built.alwaysOn);
    expect(built.activeTools(new Set(["touch_widget", "gone"]))).toEqual([
      ...built.alwaysOn,
      "touch_widget",
    ]);
    const output = await searched(built, "touch");
    expect(await modelOutput(built, output)).toEqual({
      type: "text",
      value: JSON.stringify((output as { data: unknown }).data),
    });
  });
});

describe("the write quota", () => {
  it(`runs ${ASSISTANT_WRITE_LIMIT} approval-free writes a minute per conversation, then refuses coded`, async () => {
    // The quota's window is a clock minute: the clock stands still, so the
    // calls cannot cross into the next one.
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ctx = ctxFor("qa");
    const touch = actionNamed("qa", "touch_widget");
    for (let i = 0; i < ASSISTANT_WRITE_LIMIT; i++) {
      const result = await callAssistantAction(ctx, touch, { name: "a" });
      expect(result.ok, `write ${i + 1}`).toBe(true);
    }
    const limited = await callAssistantAction(ctx, touch, { name: "a" });
    expect(limited).toMatchObject({
      ok: false,
      code: "assistantWriteLimited",
      params: { retryAfterSeconds: expect.any(Number) },
    });
    expect(writeRuns).toHaveBeenCalledTimes(ASSISTANT_WRITE_LIMIT);

    // Another conversation of the same person has its own quota.
    const other = ctxFor("qa", "01900000-0000-7000-8000-00000000c002");
    expect((await callAssistantAction(other, touch, { name: "a" })).ok).toBe(
      true
    );
    // A continuation's approved call was counted when it was requested
    // (Ruling 21): the quota never refuses it after the person approved.
    expect(
      await callAssistantAction(
        ctx,
        touch,
        { name: "a" },
        { preApproved: "approval-1" }
      )
    ).toMatchObject({ ok: true });
  });

  it("names the input's environment or project as a call's sources subject", async () => {
    const ctx = ctxFor("qa");
    const peek = actionNamed("qa", "peek_widget");
    expect(
      await callAssistantAction(ctx, peek, { environment: "ACME/dev" })
    ).toMatchObject({ ok: true, meta: { environment: "ACME/dev" } });
    expect(
      await callAssistantAction(ctx, peek, { project: "ACME" })
    ).toMatchObject({ ok: true, meta: { project: "ACME" } });
    expect((await callAssistantAction(ctx, peek, {})).meta).toEqual({});
  });

  it("counts a per-input action only for an input that writes", async () => {
    const ctx = ctxFor("qa");
    const poke = actionNamed("qa", "poke_widget");
    for (let i = 0; i <= ASSISTANT_WRITE_LIMIT; i++) {
      expect(
        (await callAssistantAction(ctx, poke, { name: "a", look: true })).ok
      ).toBe(true);
    }
    expect([...counts.values()]).toEqual([]);
    await callAssistantAction(ctx, poke, { name: "a", look: false });
    expect([...counts.values()]).toEqual([1]);
  });

  it("never counts reads", async () => {
    const ctx = ctxFor("qa");
    const read = actionNamed("qa", "search_knowledge");
    for (let i = 0; i <= ASSISTANT_WRITE_LIMIT; i++) {
      await callAssistantAction(ctx, read, { query: "iuran" });
    }
    expect([...counts.keys()]).toEqual([]);
  });

  it("answers a refusal with its code and display params, the text for the model only", async () => {
    const ctx = ctxFor("qa");
    const touch = actionNamed("qa", "touch_widget");
    const result = await callAssistantAction(ctx, touch, { name: 5 });
    expect(result).toMatchObject({ ok: false, code: "invalidInput" });
    expect(result.ok === false && result.error).toMatch(/^invalidInput:/);
    expect(writeRuns).not.toHaveBeenCalled();
  });
});

describe("the approval check before a call", () => {
  const toolCall = (toolName: string, input: unknown) => ({
    toolCall: { toolName, input },
  });

  it("asks the person for an irreversible call, never for a read or an approval-free write", async () => {
    const built = buildAssistantTools(ctxFor("admin"), noRecord);
    expect(
      await built.toolApproval(toolCall("shred_widget", { name: "a" }))
    ).toBe("user-approval");
    expect(
      await built.toolApproval(toolCall("touch_widget", { name: "a" }))
    ).toBe("not-applicable");
    expect(
      await built.toolApproval(toolCall("search_knowledge", { query: "x" }))
    ).toBe("not-applicable");
    expect(dropRuns).not.toHaveBeenCalled();
  });

  it("lets the call run when its approval is approved, denied or expired (the runner answers)", async () => {
    const built = buildAssistantTools(ctxFor("admin"), noRecord);
    for (const peek of ["approved", "denied", "expired"] as const) {
      approvals.peek = peek;
      expect(
        await built.toolApproval(toolCall("shred_widget", { name: "a" })),
        peek
      ).toBe("not-applicable");
    }
    approvals.peek = "pending";
    expect(
      await built.toolApproval(toolCall("shred_widget", { name: "a" }))
    ).toBe("user-approval");
  });

  it("does not ask for a call the person may not make (the runner refuses it)", async () => {
    const built = buildAssistantTools(ctxFor("qa"), noRecord);
    expect(
      await built.toolApproval(toolCall("shred_widget", { name: "a" }))
    ).toBe("not-applicable");
  });
});

describe("a read through the runner", () => {
  it("runs with the turn's tool context and keeps its audit metadata", async () => {
    const ctx = {
      ...ctxFor("qa"),
      listProjects: async () => [
        {
          key: "ACME",
          name: "ACME App",
          url: "https://menara.example/ACME",
          group: null,
          description: null,
          hasSources: true,
          components: ["backend"],
        },
      ],
    };
    const recorded: unknown[] = [];
    const built = buildAssistantTools(ctx, async (call) => {
      recorded.push(call);
    });
    const result = (await built.tools.list_projects?.execute?.({}, {
      toolCallId: "call-1",
      messages: [],
    } as never)) as { ok: boolean; meta: unknown };
    expect(result).toMatchObject({ ok: true, meta: { projectKeys: ["ACME"] } });
    expect(recorded).toEqual([
      {
        tool: "list_projects",
        input: {},
        resultMeta: { projectKeys: ["ACME"] },
      },
    ]);
  });
});

describe("the activity row of an Assistant write", () => {
  it("names the Assistant and its conversation, and the approval it used", async () => {
    const { writeViaOf } = await import("@/lib/actions/areas/shared");
    const { viaActivityData } = await import("@/lib/activity-via");
    const via = writeViaOf({
      via: { channel: "assistant", conversationId: "conv-1" },
      approvalId: "approval-1",
    });
    expect(via).toEqual({
      channel: "assistant",
      client: "Assistant",
      conversationId: "conv-1",
      approvalId: "approval-1",
    });
    expect(viaActivityData(via)).toEqual({
      viaChannel: "assistant",
      viaClient: "Assistant",
      viaConversationId: "conv-1",
      approvalId: "approval-1",
    });
    // An MCP client keeps its name and id; a UI write records none.
    expect(
      viaActivityData(
        writeViaOf({
          via: { channel: "mcp", client: "ACME Agent", clientId: "client-1" },
        })
      )
    ).toEqual({
      viaChannel: "mcp",
      viaClient: "ACME Agent",
      viaClientId: "client-1",
    });
    expect(viaActivityData(writeViaOf({ via: { channel: "ui" } }))).toEqual({});
  });
});

describe("chat-only actions", () => {
  it("stay the Assistant's: offered in a chat, never listed over MCP or run there", async () => {
    const scope = scopeAs("qa");
    const chat = assistantActions(scope, "auto").map((a) => a.name);
    for (const name of [
      "read_attachment",
      "read_upload",
      "create_spreadsheet",
      "propose_brd_draft",
      "propose_jira_draft",
    ]) {
      expect(chat, name).toContain(name);
    }
    const mcp = listedActions({
      viewer: viewerAs("qa"),
      clientId: "client-1",
      clientName: "ACME Agent",
      scopes: new Set(),
      tokenScopes: new Set(),
    } as never).map((def) => def.id);
    expect(mcp).not.toContain("attachment.read");
    expect(mcp).not.toContain("spreadsheet.create");
    expect(mcp).not.toContain("pinnedFiles.list");
    const viaMcp = await runAgentAction(
      {
        scope,
        via: { channel: "mcp", client: "ACME Agent", clientId: "client-1" },
        bindingKey: "client-1",
      },
      "attachment.read",
      { issue_key: "KST-1", attachment_id: "1" }
    );
    expect(viaMcp).toMatchObject({ status: "refused", code: "actionNotFound" });
  });
});
