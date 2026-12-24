import { type ModelMessage, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AssistantRuntime } from "@/lib/assistant/client";
import type { ProviderOptions } from "@/lib/assistant/providers";
import type { PendingTurn } from "@/lib/assistant/turn-approvals";
import type { TurnContext } from "@/lib/assistant/turn-store";
import type { OrgRole } from "@/lib/permissions";

// The Assistant's approval round-trip through runTurn (lib/assistant/
// run-turn) with the real agent runner and registry: a call that needs the
// person's approval ends the turn awaiting it, with the approval card's part
// and a pending approval; the continuation then runs the approved call once
// (consuming its approval), or sends the model a denied result (denied or
// expired) without running it. find_actions activates what it finds from
// the next step. The approval store is an in-memory stand-in (its Postgres
// behavior: tests/approvals-scratch.test.ts); the turn store is mocked as in
// tests/assistant-run-turn.test.ts.

// The pending turn's write-only inputs are encrypted under this key.
process.env.SECRETS_KEY = Buffer.alloc(32, 7).toString("base64");

const CONVERSATION_ID = "0198a000-0000-7000-8000-0000000000c1";
const MESSAGE_ID = "0198a000-0000-7000-8000-000000000002";
const USER_ID = "0198a000-0000-7000-8000-0000000000aa";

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

// Usage rows are not this suite's concern.
vi.mock("@/lib/assistant/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/usage")>()),
  recordUsage: vi.fn(async () => {}),
}));

type Outcome = {
  status: string;
  content: string;
  parts?: unknown[];
  errorCode?: string;
  pendingTurn?: PendingTurn;
};

const state = vi.hoisted(() => ({
  turn: null as TurnContext | null,
  status: "queued",
  finished: [] as Outcome[],
  toolCalls: [] as Array<{
    tool: string;
    input: Record<string, unknown>;
    resultMeta: Record<string, unknown>;
  }>,
}));

vi.mock("@/lib/assistant/turn-store", () => ({
  loadTurn: vi.fn(async () => state.turn),
  claimMessage: vi.fn(async () => {
    if (state.status !== "queued") return false;
    state.status = "streaming";
    return true;
  }),
  saveParts: vi.fn(async () => state.status === "streaming"),
  saveSources: vi.fn(async () => state.status === "streaming"),
  saveEndedParts: vi.fn(async () => {}),
  releaseStream: vi.fn(async () => {}),
  finishMessage: vi.fn(async (_id: string, outcome: Outcome) => {
    state.finished.push(structuredClone(outcome));
    if (state.status === "streaming") state.status = outcome.status;
  }),
  recordToolCall: vi.fn(
    async (
      _id: string,
      tool: string,
      input: Record<string, unknown>,
      resultMeta: Record<string, unknown>
    ) => {
      state.toolCalls.push({ tool, input, resultMeta });
      return state.status === "streaming";
    }
  ),
}));

vi.mock("@/lib/assistant/title", () => ({
  generateConversationTitle: vi.fn(async () => "generated"),
}));

const continuations = vi.hoisted(() => ({ queued: [] as string[] }));
vi.mock("@/lib/assistant/approval-turns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/approval-turns")>()),
  settleDecidedApprovals: vi.fn(async (id: string) => {
    continuations.queued.push(id);
  }),
}));

/** The approval rows: the store's rules on one binding, in memory. */
type Row = {
  id: string;
  key: string;
  status: "pending" | "approved" | "denied" | "expired" | "consumed";
  expiresAt: number;
};
const store = vi.hoisted(() => ({ rows: [] as Row[] }));
const TTL_MS = 10 * 60 * 1000;
const keyOf = (b: {
  userId: string;
  channel: string;
  bindingKey: string;
  actionId: string;
  inputHash: string;
}) => [b.userId, b.channel, b.bindingKey, b.actionId, b.inputHash].join("|");
/** Open rows past their lifetime are expired, as the sweep marks them. */
const sweep = () => {
  for (const row of store.rows) {
    if (
      (row.status === "pending" || row.status === "approved") &&
      row.expiresAt <= Date.now()
    ) {
      row.status = "expired";
    }
  }
};
const latest = (key: string) => store.rows.findLast((r) => r.key === key);

vi.mock("@/lib/approvals/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/approvals/store")>()),
  requestApproval: vi.fn(
    async (input: {
      scope: { userId: string };
      via: { channel: string; conversationId?: string };
      action: { id: string };
      inputHash: string;
    }) => {
      sweep();
      const key = keyOf({
        userId: input.scope.userId,
        channel: input.via.channel,
        bindingKey: input.via.conversationId ?? "",
        actionId: input.action.id,
        inputHash: input.inputHash,
      });
      const open = store.rows.find(
        (r) =>
          r.key === key && (r.status === "pending" || r.status === "approved")
      );
      const row = open ?? {
        id: `0198a000-0000-7000-8000-00000000f00${store.rows.length}`,
        key,
        status: "pending" as const,
        expiresAt: Date.now() + TTL_MS,
      };
      if (!open) store.rows.push(row);
      return {
        id: row.id,
        url: `https://menara.example/approvals/${row.id}`,
        expiresAt: new Date(row.expiresAt),
        reused: !!open,
      };
    }
  ),
  consumeApproval: vi.fn(async (binding: Parameters<typeof keyOf>[0]) => {
    sweep();
    const row = latest(keyOf(binding));
    if (!row) return { status: "none" };
    if (row.status === "approved") {
      row.status = "consumed";
      return { status: "consumed", id: row.id };
    }
    return row.status === "consumed"
      ? { status: "none" }
      : { status: row.status, id: row.id };
  }),
  peekApproval: vi.fn(async (binding: Parameters<typeof keyOf>[0]) => {
    sweep();
    const row = latest(keyOf(binding));
    return !row || row.status === "consumed" ? "none" : row.status;
  }),
}));

const { defineAction } = await import("@/lib/actions/define");
const { registerActions } = await import("@/lib/actions/registry");
const { runTurn } = await import("@/lib/assistant/run-turn");
const { DEFERRED_TOOL_OPTIONS, PROVIDERS, toolReferencePart } = await import(
  "@/lib/assistant/providers"
);
const { adaptFoundTools } = await import("@/lib/assistant/turn-approvals");
const { withDecision } = await import("@/lib/assistant/approval-turns");
const { ASSISTANT_WRITE_LIMIT } = await import("@/lib/assistant/action-tools");
const { setRateLimitConnectionForTests } = await import("@/lib/rate-limit");

/** Counts per quota (one minute window), as Valkey's INCRBY would keep them. */
const limits = { counts: new Map<string, number>() };
setRateLimitConnectionForTests({
  multi() {
    let key = "";
    let by = 0;
    const chain = {
      incrby(k: string, n: number) {
        // Per quota, whatever minute window the key names.
        key = k.replace(/:\d+$/, "");
        by = n;
        return chain;
      },
      expire() {
        return chain;
      },
      async exec() {
        const next = (limits.counts.get(key) ?? 0) + by;
        limits.counts.set(key, next);
        return [
          [null, next],
          [null, 1],
        ] as [Error | null, unknown][];
      },
    };
    return chain;
  },
});

const shredRuns = vi.fn(async (..._args: unknown[]) => ({ shredded: true }));
registerActions([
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
    run: shredRuns,
  }),
]);

const rotateRuns = vi.fn(async (..._args: unknown[]) => ({ rotated: true }));
registerActions([
  defineAction({
    id: "vaultKey.rotate",
    area: "databases",
    titleKey: "actions.vaultKey.rotate",
    description: "Rotate a vault key to a new password, for good.",
    input: z.strictObject({ name: z.string(), password: z.string() }),
    permission: { org: { instance: ["manage"] } },
    strong: false,
    environment: "none",
    risk: "destructive",
    writeOnlyInputs: ["password"],
    summary: () => ({ titleKey: "actions.vaultKey.rotate", params: {} }),
    run: rotateRuns,
  }),
]);

// --- scripted mock model -----------------------------------------------------

type LanguageModelV4CallOptions = MockLanguageModelV4["doStreamCalls"][number];
type LanguageModelV4StreamPart =
  Awaited<
    ReturnType<MockLanguageModelV4["doStream"]>
  >["stream"] extends ReadableStream<infer T>
    ? T
    : never;
type Step = {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; input: unknown }>;
};

function mockModel(steps: Step[]) {
  const model = new MockLanguageModelV4({
    provider: "mock.provider",
    modelId: "configured-model",
    doStream: async () => {
      const step = steps.shift();
      if (!step) throw new Error("no scripted step left");
      const chunks: LanguageModelV4StreamPart[] = [];
      if (step.text) {
        chunks.push(
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: step.text },
          { type: "text-end", id: "t" }
        );
      }
      for (const call of step.toolCalls ?? []) {
        chunks.push({
          type: "tool-call",
          toolCallId: call.id,
          toolName: call.name,
          input: JSON.stringify(call.input),
        });
      }
      chunks.push({
        type: "finish",
        finishReason: {
          unified: step.toolCalls ? "tool-calls" : "stop",
          raw: undefined,
        },
        usage: {
          inputTokens: {
            total: 10,
            noCache: 10,
            cacheRead: 0,
            cacheWrite: 0,
          },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
      });
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  return { model, calls: model.doStreamCalls as LanguageModelV4CallOptions[] };
}

const toolNames = (call: LanguageModelV4CallOptions | undefined) =>
  ((call?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);

/** The tool messages a model call was sent. */
const toolResultsOf = (call: LanguageModelV4CallOptions | undefined) =>
  (call?.prompt ?? [])
    .filter((m) => m.role === "tool")
    .flatMap((m) => m.content as unknown as Array<Record<string, unknown>>);

function runtime(): AssistantRuntime {
  return {
    model: "unused-model-id",
    provider: PROVIDERS[0],
    modelId: "configured-model",
    effort: "medium",
    prices: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    dailyCapUsd: 100,
    orgContext: null,
  } as AssistantRuntime;
}

function deps(
  model: MockLanguageModelV4,
  provider: AssistantRuntime["provider"] = PROVIDERS[0],
  orgRole: OrgRole = "admin"
): Parameters<typeof runTurn>[1] {
  return {
    model,
    loadRuntime: async () => ({ ...runtime(), provider }),
    loadViewer: async () => ({
      userId: USER_ID,
      orgRole,
      projectIds: [],
      canManageKnowledge: true,
      scope: {
        userId: USER_ID,
        orgRole,
        projectRoles: {},
        seesAllProjects: false,
      },
    }),
    spentToday: async () => 0,
    loadProjects: async () => [],
    publishStream: (_id: string, stream: ReadableStream<unknown>) =>
      stream.pipeTo(new WritableStream()),
    generateTitle: async () => undefined,
  };
}

function turnWith(continuation: PendingTurn | null): TurnContext {
  return {
    messageId: MESSAGE_ID,
    status: "queued",
    content: "",
    conversationId: CONVERSATION_ID,
    userId: USER_ID,
    userName: "Ayu Lestari",
    preferredName: null,
    userTitle: null,
    timeZone: "UTC",
    context: { kind: "auto" },
    history: [
      {
        role: "user",
        content: "Shred the acme widget.",
        status: "done",
        context: { kind: "auto" },
        files: [],
      },
    ],
    attachmentIds: [],
    uploads: [],
    continuation,
    storedSources: [],
  };
}

const SHRED_CALL = {
  id: "call-shred",
  name: "shred_widget",
  input: { name: "acme" },
};

/** Runs the first turn: find_actions, then the call that needs approval. */
async function askToShred() {
  const { model, calls } = mockModel([
    {
      toolCalls: [
        {
          id: "call-find",
          name: "find_actions",
          input: { query: "shred widget", area: null },
        },
      ],
    },
    { toolCalls: [SHRED_CALL] },
  ]);
  state.turn = turnWith(null);
  state.status = "queued";
  await runTurn(MESSAGE_ID, deps(model));
  const outcome = state.finished.at(-1);
  if (outcome?.status !== "awaiting_approval" || !outcome.pendingTurn) {
    throw new Error(
      `expected a turn awaiting approval, got ${outcome?.status}`
    );
  }
  return { calls, outcome, pending: outcome.pendingTurn };
}

/** Runs the continuation of `pending` once the person decided. */
async function continueWith(
  pending: PendingTurn,
  reply = "Done.",
  provider?: AssistantRuntime["provider"],
  orgRole?: OrgRole
) {
  const { model, calls } = mockModel([{ text: reply }]);
  state.turn = turnWith(pending);
  state.status = "queued";
  state.toolCalls.length = 0;
  await runTurn(MESSAGE_ID, deps(model, provider, orgRole));
  return { calls, outcome: state.finished.at(-1) };
}

/** A pending turn as the previous release stored it: found tools by name. */
function asPreviousRelease(pending: PendingTurn): PendingTurn {
  const { deferredTools: _, ...stored } = pending;
  return {
    ...stored,
    messages: adaptFoundTools(stored.messages, {
      deferTools: false,
      offered: () => true,
    }),
  };
}

/** A tool as a model call was sent it. */
const sentTool = (call: LanguageModelV4CallOptions | undefined, name: string) =>
  (
    (call?.tools ?? []) as Array<{
      name: string;
      providerOptions?: ProviderOptions;
    }>
  ).find((t) => t.name === name);

beforeEach(() => {
  state.finished.length = 0;
  state.toolCalls.length = 0;
  store.rows.length = 0;
  continuations.queued.length = 0;
  limits.counts.clear();
  shredRuns.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a call that needs the person's approval", () => {
  it("is found with find_actions and callable from the next step", async () => {
    const { calls } = await askToShred();
    expect(toolNames(calls[0])).toContain("find_actions");
    // This provider is sent every tool from the start, this one deferred
    // until find_actions refers to it.
    expect(calls[0]?.tools).toContainEqual(
      expect.objectContaining({
        name: "shred_widget",
        providerOptions: DEFERRED_TOOL_OPTIONS,
      })
    );
    expect(calls[1]?.tools).toEqual(calls[0]?.tools);
    expect(JSON.stringify(toolResultsOf(calls[1]))).toContain(
      '{"type":"tool-reference","toolName":"shred_widget"}'
    );
  });

  it("ends the turn awaiting approval, with the card's part and a pending approval", async () => {
    const { outcome, pending } = await askToShred();
    expect(store.rows).toHaveLength(1);
    const [row] = store.rows;
    expect(row?.status).toBe("pending");
    expect(pending.approvals).toEqual([
      {
        approvalId: row?.id,
        toolCallId: "call-shred",
        toolName: "shred_widget",
        input: { name: "acme" },
      },
    ]);
    expect(pending.activeTools).toEqual(["shred_widget"]);
    expect(pending.deferredTools).toBe(true);
    // Every step after the question: find_actions' call and result, then
    // the call that waits.
    expect(pending.messages.map((m) => m.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
    ]);
    // The SDK's approval request, re-keyed to the approval's own id.
    const request = pending.messages
      .flatMap((m) =>
        Array.isArray(m.content) ? (m.content as Array<{ type: string }>) : []
      )
      .find((part) => part.type === "tool-approval-request");
    expect(request).toMatchObject({
      approvalId: row?.id,
      toolCallId: "call-shred",
    });
    expect(outcome.parts).toContainEqual(
      expect.objectContaining({
        type: "dynamic-tool",
        toolName: "shred_widget",
        state: "approval-requested",
        approval: { id: row?.id },
      })
    );
    expect(shredRuns).not.toHaveBeenCalled();
    expect(state.toolCalls).toContainEqual({
      tool: "shred_widget",
      input: { name: "acme" },
      resultMeta: { approval: "requested" },
    });
    // Once awaiting, the decisions made meanwhile are applied (none here).
    expect(continuations.queued).toEqual([MESSAGE_ID]);
  });

  it("runs the core once after an approval, consuming it, as the conversation", async () => {
    const { pending } = await askToShred();
    const [row] = store.rows;
    if (!row) throw new Error("expected an approval");
    row.status = "approved";
    const { calls, outcome } = await continueWith(
      withDecision(pending, row.id, "approved"),
      "The widget is shredded."
    );
    expect(shredRuns).toHaveBeenCalledTimes(1);
    expect(shredRuns.mock.calls[0]?.[2]).toMatchObject({
      via: { channel: "assistant", conversationId: CONVERSATION_ID },
      approvalId: row.id,
    });
    expect(row.status).toBe("consumed");
    // The model reads the call's result, and the found tool stays active.
    expect(toolResultsOf(calls[0])).toContainEqual(
      expect.objectContaining({
        type: "tool-result",
        toolCallId: "call-shred",
        output: { type: "text", value: '{"shredded":true}' },
      })
    );
    expect(toolNames(calls[0])).toContain("shred_widget");
    expect(outcome?.status).toBe("done");
    expect(outcome?.parts).toContainEqual(
      expect.objectContaining({
        toolCallId: "call-shred",
        state: "output-available",
        approval: expect.objectContaining({ id: row.id, approved: true }),
      })
    );

    // Run again (a redelivered continuation): the approval is spent.
    await continueWith(withDecision(pending, row.id, "approved"));
    expect(shredRuns).toHaveBeenCalledTimes(1);
  });

  it("asks again from a continuation, which keeps everything said after the question", async () => {
    const { pending } = await askToShred();
    const [first] = store.rows;
    if (!first) throw new Error("expected an approval");
    first.status = "approved";
    // The continuation runs the first call, then asks for a second one.
    const { model } = mockModel([
      {
        toolCalls: [
          { id: "call-shred-2", name: "shred_widget", input: { name: "beta" } },
        ],
      },
    ]);
    state.turn = turnWith(withDecision(pending, first.id, "approved"));
    state.status = "queued";
    await runTurn(MESSAGE_ID, deps(model));
    const again = state.finished.at(-1)?.pendingTurn;
    if (!again) throw new Error("expected the continuation to await again");
    expect(shredRuns).toHaveBeenCalledTimes(1);
    const second = store.rows[1];
    expect(again.approvals.map((a) => a.approvalId)).toEqual([second?.id]);
    expect(again.messages.map((m) => m.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      // The first decision, then the first call's result.
      "tool",
      "tool",
      "assistant",
    ]);

    // Approved too: the model reads both results.
    if (!second) throw new Error("expected a second approval");
    second.status = "approved";
    const { calls } = await continueWith(
      withDecision(again, second.id, "approved")
    );
    expect(shredRuns).toHaveBeenCalledTimes(2);
    expect(
      toolResultsOf(calls[0])
        .filter((part) => part.type === "tool-result")
        .map((part) => part.toolCallId)
    ).toEqual(["call-find", "call-shred", "call-shred-2"]);
  });

  /** The messages of a request, without the system ones. */
  const sent = (call: LanguageModelV4CallOptions | undefined) =>
    (call?.prompt ?? []).filter((m) => m.role !== "system");
  const kept = (content: string, withFile: boolean) => ({
    role: "assistant" as const,
    content,
    status: "done" as const,
    context: null,
    files: withFile
      ? [
          {
            id: "0198a000-0000-7000-8000-0000000000f1",
            filename: "cases.xlsx",
            mediaType: "application/x-test",
            size: 1,
          },
        ]
      : [],
  });

  it.each([
    ["text", "I will shred it.", false],
    ["a file", "", true],
    ["text and a file", "I will shred it.", true],
  ])(
    "replays what a retry kept (%s) through a second and a third approval, once",
    async (_label, text, withFile) => {
      const part = kept(text, withFile);
      const run = async (
        continuation: PendingTurn | null,
        later: TurnContext["history"],
        steps: Step[]
      ) => {
        const { model, calls } = mockModel(steps);
        const turn = turnWith(continuation);
        state.turn = { ...turn, history: [...turn.history, part, ...later] };
        state.status = "queued";
        await runTurn(MESSAGE_ID, deps(model));
        return { calls, pending: state.finished.at(-1)?.pendingTurn };
      };
      const shred = (n: number) => ({
        toolCalls: [
          { id: `call-${n}`, name: "shred_widget", input: { name: `w${n}` } },
        ],
      });
      const approve = (pending: PendingTurn | undefined, n: number) => {
        const row = store.rows[n];
        if (!pending || !row) throw new Error("expected an approval");
        row.status = "approved";
        // Through the database's JSON.
        return withDecision(
          JSON.parse(JSON.stringify(pending)),
          row.id,
          "approved"
        );
      };

      const retry = await run(
        null,
        [],
        [
          {
            toolCalls: [
              {
                id: "call-find",
                name: "find_actions",
                input: { query: "shred widget", area: null },
              },
            ],
          },
          shred(0),
        ]
      );
      const asked = sent(retry.calls[0]);
      expect(asked.at(-1)?.role).toBe("user");
      expect(asked).toHaveLength(text ? 3 : 2);

      // The rows of the answers in between are not replayed as well.
      const paused = kept("Asking.", false);
      const second = await run(approve(retry.pending, 0), [paused], [shred(1)]);
      const third = await run(
        approve(second.pending, 1),
        [paused, paused],
        [shred(2)]
      );
      const last = await run(
        approve(third.pending, 2),
        [paused, paused, paused],
        [{ text: "Done." }]
      );
      let before = sent(retry.calls[1]);
      expect(before.slice(0, asked.length)).toEqual(asked);
      for (const { calls } of [second, third, last]) {
        const request = sent(calls[0]);
        // All the model saw before, then its call and the tool's result.
        expect(request.slice(0, before.length)).toEqual(before);
        expect(
          request.slice(before.length).map((message) => message.role)
        ).toEqual(["assistant", "tool"]);
        before = request;
      }
      const all = JSON.stringify(before);
      expect(all.split("was discarded")).toHaveLength(2);
      expect(all.split("cases.xlsx")).toHaveLength(withFile ? 2 : 1);
      expect(all.split("I will shred it.")).toHaveLength(text ? 2 : 1);
      expect(
        toolResultsOf(last.calls[0])
          .filter((result) => result.type === "tool-result")
          .map((result) => result.toolCallId)
      ).toEqual(["call-find", "call-0", "call-1", "call-2"]);
      expect(shredRuns).toHaveBeenCalledTimes(3);
    }
  );

  it("stores nothing before the responses of an answer that kept nothing", async () => {
    const { pending } = await askToShred();
    expect(pending.messages[0]?.role).toBe("assistant");
    expect(JSON.stringify(pending)).not.toContain("discarded");
  });

  it("keeps a found tool loaded through every continuation of a turn that did not defer it", async () => {
    const { pending } = await askToShred();
    const [first] = store.rows;
    if (!first) throw new Error("expected an approval");
    first.status = "approved";
    const stored = asPreviousRelease(pending);
    const { model, calls } = mockModel([
      { toolCalls: [{ ...SHRED_CALL, id: "call-2", input: { name: "beta" } }] },
    ]);
    state.turn = turnWith(withDecision(stored, first.id, "approved"));
    state.status = "queued";
    await runTurn(MESSAGE_ID, deps(model));
    const again = state.finished.at(-1)?.pendingTurn;
    const second = store.rows[1];
    if (!again || !second) throw new Error("expected a second approval");
    expect(again.deferredTools).toBeUndefined();

    const next = await continueWith(withDecision(again, second.id, "denied"));
    for (const call of [calls[0], next.calls[0]]) {
      const shred = sentTool(call, "shred_widget");
      expect(shred).toBeDefined();
      expect(shred?.providerOptions).toBeUndefined();
    }
  });

  it("keeps a tool found by such a turn's continuation deferred in the next one", async () => {
    const { pending } = await askToShred();
    const [first] = store.rows;
    if (!first) throw new Error("expected an approval");
    first.status = "approved";
    const stored = asPreviousRelease(pending);
    const { model } = mockModel([
      {
        toolCalls: [
          {
            id: "call-find-2",
            name: "find_actions",
            input: { query: "rotate vault key", area: null },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call-rotate",
            name: "rotate_vault_key",
            input: { name: "acme", password: "new-password" },
          },
        ],
      },
    ]);
    state.turn = turnWith(withDecision(stored, first.id, "approved"));
    state.status = "queued";
    await runTurn(MESSAGE_ID, deps(model));
    const again = state.finished.at(-1)?.pendingTurn;
    const second = store.rows[1];
    if (!again || !second) throw new Error("expected a second approval");
    expect(again.activeTools).toContain("rotate_vault_key");

    const { calls } = await continueWith(
      withDecision(again, second.id, "denied")
    );
    // The new one's reference is replayed; the first was only ever named.
    expect(JSON.stringify(toolResultsOf(calls[0]))).toContain(
      JSON.stringify(toolReferencePart("rotate_vault_key"))
    );
    expect(sentTool(calls[0], "rotate_vault_key")?.providerOptions).toEqual(
      DEFERRED_TOOL_OPTIONS
    );
    const shred = sentTool(calls[0], "shred_widget");
    expect(shred).toBeDefined();
    expect(shred?.providerOptions).toBeUndefined();
  });

  it("replays a reference to a tool the person may no longer use as text", async () => {
    const { pending } = await askToShred();
    const [row] = store.rows;
    if (!row) throw new Error("expected an approval");
    const { calls, outcome } = await continueWith(
      withDecision(pending, row.id, "denied"),
      "Understood.",
      undefined,
      "qa"
    );
    expect(sentTool(calls[0], "shred_widget")).toBeUndefined();
    expect(toolResultsOf(calls[0])).toContainEqual(
      expect.objectContaining({
        toolCallId: "call-find",
        output: { type: "text", value: '{"actions":[]}' },
      })
    );
    expect(outcome?.status).toBe("done");
  });

  it("continues on a provider that does not defer tools", async () => {
    const { pending } = await askToShred();
    const [row] = store.rows;
    if (!row) throw new Error("expected an approval");
    row.status = "approved";
    const { calls } = await continueWith(
      withDecision(pending, row.id, "approved"),
      "Done.",
      "openai"
    );
    expect(toolNames(calls[0])).toContain("shred_widget");
    expect(toolResultsOf(calls[0])).toContainEqual(
      expect.objectContaining({
        toolCallId: "call-find",
        output: { type: "text", value: '{"actions":["shred_widget"]}' },
      })
    );
    expect(shredRuns).toHaveBeenCalledTimes(1);
  });

  it("counts the request toward the chat's write quota: over it, no approval is asked", async () => {
    limits.counts.set(
      `assistant:rl:write:${CONVERSATION_ID}`,
      ASSISTANT_WRITE_LIMIT
    );
    const { pending } = await askToShred();
    expect(store.rows).toEqual([]);
    expect(pending.approvals).toEqual([
      expect.objectContaining({
        toolCallId: "call-shred",
        decision: { approved: false, reason: "assistantWriteLimited" },
      }),
    ]);
    expect(shredRuns).not.toHaveBeenCalled();
  });

  it("runs an approved call even when the chat's write quota is full", async () => {
    const { pending } = await askToShred();
    const [row] = store.rows;
    if (!row) throw new Error("expected an approval");
    row.status = "approved";
    limits.counts.set(
      `assistant:rl:write:${CONVERSATION_ID}`,
      ASSISTANT_WRITE_LIMIT
    );
    await continueWith(withDecision(pending, row.id, "approved"));
    expect(shredRuns).toHaveBeenCalledTimes(1);
    expect(row.status).toBe("consumed");
  });

  it("sends the model a denied result after a denial, never running the core", async () => {
    const { pending } = await askToShred();
    const [row] = store.rows;
    if (!row) throw new Error("expected an approval");
    row.status = "denied";
    const { calls, outcome } = await continueWith(
      withDecision(pending, row.id, "denied"),
      "Understood, nothing was shredded."
    );
    expect(shredRuns).not.toHaveBeenCalled();
    expect(toolResultsOf(calls[0])).toContainEqual(
      expect.objectContaining({
        type: "tool-result",
        toolCallId: "call-shred",
        output: { type: "execution-denied", reason: "approvalDenied" },
      })
    );
    expect(outcome?.status).toBe("done");
    expect(outcome?.parts).toContainEqual(
      expect.objectContaining({
        toolCallId: "call-shred",
        state: "output-denied",
      })
    );
    expect(state.toolCalls).toContainEqual({
      tool: "shred_widget",
      input: { name: "acme" },
      resultMeta: { denied: "approvalDenied" },
    });
  });

  it("sends the model an expired result once the approval lapsed, never running the core", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T09:00:00.000Z"));
    const { pending } = await askToShred();
    const [row] = store.rows;
    if (!row) throw new Error("expected an approval");
    vi.setSystemTime(new Date("2026-12-07T09:10:01.000Z"));
    sweep();
    expect(row.status).toBe("expired");
    const { calls } = await continueWith(
      withDecision(pending, row.id, "expired")
    );
    expect(shredRuns).not.toHaveBeenCalled();
    expect(toolResultsOf(calls[0])).toContainEqual(
      expect.objectContaining({
        type: "tool-result",
        toolCallId: "call-shred",
        output: { type: "execution-denied", reason: "approvalExpired" },
      })
    );
  });

  it("keeps the first decision of an approval", () => {
    const turn: PendingTurn = {
      messages: [],
      approvals: [
        { approvalId: "a1", toolCallId: "c1", toolName: "t", input: {} },
      ],
      activeTools: [],
    };
    const denied = withDecision(turn, "a1", "denied");
    expect(
      withDecision(denied, "a1", "approved").approvals[0]?.decision
    ).toEqual({ approved: false, reason: "approvalDenied" });
  });
});

describe("adaptFoundTools", () => {
  const foundMessage = (
    output: Extract<
      Extract<ModelMessage, { role: "tool" }>["content"][number],
      { type: "tool-result" }
    >["output"]
  ): ModelMessage => ({
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "call-find",
        toolName: "find_actions",
        output,
      },
    ],
  });
  const references = (...names: string[]) =>
    foundMessage({
      type: "content",
      value: names.map(toolReferencePart),
    });
  const names = (...actions: string[]) =>
    foundMessage({ type: "text", value: JSON.stringify({ actions }) });
  const offered = (name: string) => name === "touch_widget";

  it("removes the references to tools no longer offered", () => {
    expect(
      adaptFoundTools([references("shred_widget", "touch_widget")], {
        deferTools: true,
        offered,
      })
    ).toEqual([references("touch_widget")]);
  });

  it("answers as a search without a hit when none is left", () => {
    expect(
      adaptFoundTools([references("shred_widget")], {
        deferTools: true,
        offered,
      })
    ).toEqual([names()]);
  });

  it("names the offered tools for a provider that does not defer them", () => {
    expect(
      adaptFoundTools([references("shred_widget", "touch_widget")], {
        deferTools: false,
        offered,
      })
    ).toEqual([names("touch_widget")]);
  });

  it.each([true, false])(
    "leaves every other message as stored (deferTools %s)",
    (deferTools) => {
      const messages: ModelMessage[] = [
        { role: "assistant", content: "Looking for shred_widget." },
        names("shred_widget"),
        foundMessage({
          type: "content",
          value: [{ type: "text", text: "shred_widget" }],
        }),
      ];
      const before = structuredClone(messages);
      expect(adaptFoundTools(messages, { deferTools, offered })).toEqual(
        before
      );
    }
  );
});

describe("write-only inputs (a password the agent sets)", () => {
  const PASSWORD = "hunter2-vault";
  const ROTATE_CALL = {
    id: "call-rotate",
    name: "rotate_vault_key",
    input: { name: "acme", password: PASSWORD },
  };

  async function askToRotate() {
    const { model } = mockModel([
      {
        toolCalls: [
          {
            id: "call-find",
            name: "find_actions",
            input: { query: "rotate vault key", area: null },
          },
        ],
      },
      { toolCalls: [ROTATE_CALL] },
    ]);
    state.turn = turnWith(null);
    state.status = "queued";
    await runTurn(MESSAGE_ID, deps(model));
    const outcome = state.finished.at(-1);
    if (!outcome?.pendingTurn) throw new Error("expected a pending turn");
    return { outcome, pending: outcome.pendingTurn };
  }

  beforeEach(() => rotateRuns.mockClear());

  it("never stores create_environment's database password in the audit or the parts", async () => {
    const { model } = mockModel([
      {
        toolCalls: [
          {
            id: "call-find",
            name: "find_actions",
            input: { query: "create environment", area: null },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call-create",
            name: "create_environment",
            input: {
              project: "ACME",
              name: "ACME QA 2",
              backendServerId: "0198a000-0000-7000-8000-0000000000e1",
              backendServiceType: "docker",
              backendServiceName: "acme-api",
              dbPassword: PASSWORD,
              backendMockTimeApiKey: PASSWORD,
            },
          },
        ],
      },
      { text: "Could not create it." },
    ]);
    state.turn = turnWith(null);
    state.status = "queued";
    await runTurn(MESSAGE_ID, deps(model));
    expect(state.toolCalls).toContainEqual(
      expect.objectContaining({
        tool: "create_environment",
        input: expect.objectContaining({
          name: "ACME QA 2",
          dbPassword: "[write-only]",
          backendMockTimeApiKey: "[write-only]",
        }),
      })
    );
    expect(JSON.stringify(state.toolCalls)).not.toContain(PASSWORD);
    expect(JSON.stringify(state.finished)).not.toContain(PASSWORD);
  });

  it("keeps it encrypted while the turn awaits approval, then runs the exact call", async () => {
    const { outcome, pending } = await askToRotate();
    expect(outcome.status).toBe("awaiting_approval");
    // Audit, parts and the stored pending turn: never the plaintext.
    expect(state.toolCalls).toContainEqual({
      tool: "rotate_vault_key",
      input: { name: "acme", password: "[write-only]" },
      resultMeta: { approval: "requested" },
    });
    expect(JSON.stringify(state.toolCalls)).not.toContain(PASSWORD);
    expect(JSON.stringify(outcome.parts)).not.toContain(PASSWORD);
    expect(JSON.stringify(pending)).not.toContain(PASSWORD);
    expect(pending.approvals[0]?.input).toEqual({
      name: "acme",
      password: expect.stringMatching(/^enc:v1:/),
    });

    const [row] = store.rows;
    if (!row) throw new Error("expected an approval");
    row.status = "approved";
    const { outcome: continued } = await continueWith(
      withDecision(pending, row.id, "approved")
    );
    // The approved call runs with the password the agent sent.
    expect(rotateRuns).toHaveBeenCalledTimes(1);
    expect(rotateRuns.mock.calls[0]?.[1]).toEqual({
      name: "acme",
      password: PASSWORD,
    });
    expect(row.status).toBe("consumed");
    expect(JSON.stringify(continued)).not.toContain(PASSWORD);
    expect(JSON.stringify(state.toolCalls)).not.toContain(PASSWORD);
  });
});
