import {
  APICallError,
  RetryError,
  StreamProviderError,
  simulateReadableStream,
  UnsupportedFunctionalityError,
} from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantRuntime } from "@/lib/assistant/client";
import { CHARS_PER_TOKEN } from "@/lib/assistant/pricing";
import {
  cacheControlFor,
  DEFERRED_TOOL_OPTIONS,
  isDeferredTool,
  outputTokenLimitFor,
  PROVIDERS,
  type Provider,
  type ProviderOptions,
  providerOptionsFor,
  suggestedModels,
  toolReferencePart,
} from "@/lib/assistant/providers";
import type { AssistantSource } from "@/lib/assistant/sources";
import type { ToolContext } from "@/lib/assistant/tool-defs";
import { instanceOrigin } from "@/lib/assistant/tools/links";
import type { PendingTurn } from "@/lib/assistant/turn-approvals";
import type { TurnContext } from "@/lib/assistant/turn-store";

type MessageRow = {
  status: string;
  content: string;
  errorCode: string | null;
  sources: unknown;
};

const state = vi.hoisted(() => ({
  turn: null as TurnContext | null,
  message: {
    status: "queued",
    content: "",
    errorCode: null,
    sources: null,
  } as {
    status: string;
    content: string;
    errorCode: string | null;
    sources: unknown;
  },
  contentWrites: [] as string[],
  /** Every saveParts call that found the row streaming, in order. */
  partsWrites: [] as Array<{ parts: unknown[]; content: string }>,
  /** The finishMessage outcomes, in order. */
  finished: [] as Array<{
    status: string;
    content: string;
    parts?: unknown[];
    errorCode?: string;
  }>,
  /** saveParts, finishMessage, claimMessage and releaseStream calls, in order. */
  events: [] as string[],
  /** The parts saveEndedParts wrote on a stopped (failed) row. */
  endedParts: null as unknown[] | null,
  toolCalls: [] as Array<{
    tool: string;
    input: Record<string, unknown>;
    resultMeta: Record<string, unknown>;
  }>,
  recordToolCallFails: false,
  /** The message (its chat) was deleted: every write finds no row. */
  gone: false,
  /** Writes of a non-empty source list that fail before one succeeds. */
  sourceWriteFailures: 0,
  usage: [] as Array<Record<string, unknown>>,
  finishes: 0,
  /** One counter for published chunks and finishMessage calls (ordering). */
  order: 0,
  /** The order of each finishMessage call. */
  finishOrder: [] as number[],
}));

vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: (row: Record<string, unknown>) => {
        state.usage.push(row);
        // Other inserts (better-auth's startup seeding, imported with the
        // action registry) are dropped.
        return {
          onConflictDoNothing: async () => {},
          onConflictDoUpdate: async () => {},
          returning: async () => [],
        };
      },
    }),
    // better-auth's startup seeding reads too: nothing is stored here.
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
}));

vi.mock("@/lib/assistant/turn-store", () => ({
  loadTurn: vi.fn(async () => state.turn),
  claimMessage: vi.fn(async () => {
    state.events.push("claim");
    if (state.message.status !== "queued") return false;
    state.message.status = "streaming";
    return true;
  }),
  saveParts: vi.fn(
    async (_id: string, value: { parts: unknown[]; content: string }) => {
      state.events.push("saveParts");
      if (state.gone || state.message.status !== "streaming") return false;
      state.contentWrites.push(value.content);
      state.partsWrites.push(structuredClone(value));
      state.message.content = value.content;
      return true;
    }
  ),
  releaseStream: vi.fn(async (_id: string) => {
    state.events.push("release");
  }),
  saveEndedParts: vi.fn(
    async (_id: string, value: { parts: unknown[]; content: string }) => {
      state.events.push("saveEndedParts");
      // Like the real WHERE status = 'failed'.
      if (state.gone || state.message.status !== "failed") return;
      state.endedParts = structuredClone(value.parts);
      state.message.content = value.content;
    }
  ),
  saveSources: vi.fn(async (_id: string, sources: unknown) => {
    if (state.gone || state.message.status !== "streaming") return false;
    if (
      Array.isArray(sources) &&
      sources.length > 0 &&
      state.sourceWriteFailures > 0
    ) {
      state.sourceWriteFailures -= 1;
      throw new Error("db blip");
    }
    state.message.sources = sources;
    return true;
  }),
  finishMessage: vi.fn(
    async (
      _id: string,
      outcome: {
        status: string;
        content: string;
        parts?: unknown[];
        errorCode?: string;
      }
    ) => {
      state.finishes += 1;
      state.finishOrder.push(state.order++);
      state.events.push("finish");
      state.finished.push(structuredClone(outcome));
      // Like the real WHERE status = 'streaming': first terminal write wins.
      if (state.gone) return;
      if (state.message.status !== "streaming") return;
      state.message.status = outcome.status;
      state.message.content = outcome.content;
      state.message.errorCode = outcome.errorCode ?? null;
    }
  ),
  recordToolCall: vi.fn(
    async (
      _id: string,
      tool: string,
      input: Record<string, unknown>,
      resultMeta: Record<string, unknown>
    ) => {
      if (state.recordToolCallFails) throw new Error("db down");
      if (state.gone || state.message.status !== "streaming") return false;
      state.toolCalls.push({ tool, input, resultMeta });
      return true;
    }
  ),
}));

// The auto title runs after a done answer; its own tests are
// tests/assistant-title.test.ts.
const title = vi.hoisted(() => ({
  generate: vi.fn(async (_conversationId: string) => "generated" as const),
}));
vi.mock("@/lib/assistant/title", () => ({
  generateConversationTitle: title.generate,
}));

const {
  runTurn,
  buildHistory,
  classifyError,
  isThinkingPrefixError,
  madeFilesNote,
  TurnError,
  MAX_ITERATIONS,
  STEP_LIMIT_NOTE,
  DAILY_CAP_NOTE,
} = await import("@/lib/assistant/run-turn");
const { buildSourceNote, buildSystemPrompt, buildVolatileSystemNote } =
  await import("@/lib/assistant/system-prompt");
const { SnapshotUnavailableError } = await import("@/lib/assistant/snapshot");
const { TOOL_FAILED_TEXT, TOOL_STOPPED_TEXT } = await import(
  "@/lib/assistant/turn-parts"
);
const { executeTool: realExecuteTool } = await import(
  "@/lib/assistant/tool-defs"
);

// --- scripted mock model -----------------------------------------------------

type LanguageModelV4CallOptions = MockLanguageModelV4["doStreamCalls"][number];
type LanguageModelV4StreamPart =
  Awaited<
    ReturnType<MockLanguageModelV4["doStream"]>
  >["stream"] extends ReadableStream<infer T>
    ? T
    : never;
type LanguageModelV4Usage = Extract<
  LanguageModelV4StreamPart,
  { type: "finish" }
>["usage"];

const USAGE: LanguageModelV4Usage = {
  inputTokens: {
    total: 8000,
    noCache: 1000,
    cacheRead: 5000,
    cacheWrite: 2000,
  },
  outputTokens: { total: 200, text: 200, reasoning: undefined },
};
const NO_USAGE: LanguageModelV4Usage = {
  inputTokens: {
    total: undefined,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

type ToolCall = { id: string; name: string; input: unknown };
type Step =
  | {
      text?: string[];
      reasoning?: string[];
      toolCalls?: ToolCall[];
      finish: "stop" | "tool-calls" | "length" | "content-filter";
      usage?: LanguageModelV4Usage;
    }
  /** The request itself fails (an HTTP error). */
  | { error: unknown }
  /** The stream fails after `text` (an SSE error event). */
  | { text?: string[]; streamError: unknown };

/** The tools whose schema requires environment and branch (null: own). */
const VERSION_TOOLS = new Set([
  "list_files",
  "search_code",
  "read_file",
  "list_commits",
]);
const OWN_VERSION = { environment: null, branch: null };

function chunksOf(step: Step): LanguageModelV4StreamPart[] {
  if ("error" in step) return [];
  const chunks: LanguageModelV4StreamPart[] = [
    { type: "response-metadata", modelId: "served-model-1" },
  ];
  if ("reasoning" in step && step.reasoning?.length) {
    chunks.push({ type: "reasoning-start", id: "r" });
    for (const delta of step.reasoning)
      chunks.push({ type: "reasoning-delta", id: "r", delta });
    chunks.push({ type: "reasoning-end", id: "r" });
  }
  if (step.text?.length) {
    chunks.push({ type: "text-start", id: "t" });
    for (const delta of step.text)
      chunks.push({ type: "text-delta", id: "t", delta });
    chunks.push({ type: "text-end", id: "t" });
  }
  if ("streamError" in step) {
    chunks.push({ type: "error", error: step.streamError });
    return chunks;
  }
  for (const call of step.toolCalls ?? []) {
    chunks.push({
      type: "tool-call",
      toolCallId: call.id,
      toolName: call.name,
      input: JSON.stringify(
        VERSION_TOOLS.has(call.name)
          ? { ...OWN_VERSION, ...(call.input as object) }
          : call.input
      ),
    });
  }
  chunks.push({
    type: "finish",
    finishReason: { unified: step.finish, raw: step.finish },
    usage: step.usage ?? USAGE,
  });
  return chunks;
}

function mockModel(steps: Step[]) {
  const model = new MockLanguageModelV4({
    provider: "mock.provider",
    modelId: "configured-model",
    doStream: async () => {
      const step = steps.shift();
      if (!step) throw new Error("no scripted step left");
      if ("error" in step) throw step.error;
      return { stream: simulateReadableStream({ chunks: chunksOf(step) }) };
    },
  });
  return { model, calls: model.doStreamCalls as LanguageModelV4CallOptions[] };
}

const toolStep = (i: number): Step => ({
  toolCalls: [{ id: `tu_${i}`, name: "list_files", input: { glob: "**/*" } }],
  finish: "tool-calls",
});

/** The prompt messages of a call, without the two system messages. */
const conversationOf = (call: LanguageModelV4CallOptions | undefined) =>
  (call?.prompt ?? []).filter((m) => m.role !== "system");

/**
 * The source note of a call: the first text part of its latest user message
 * (the question being answered).
 */
const sourceNoteOf = (call: LanguageModelV4CallOptions | undefined) => {
  const question = conversationOf(call)
    .filter((m) => m.role === "user")
    .at(-1);
  const [first] = Array.isArray(question?.content) ? question.content : [];
  return first && first.type === "text" ? first.text : "";
};

/** The tool definitions of a call, with their provider options. */
const toolsOf = (call: LanguageModelV4CallOptions | undefined) =>
  (call?.tools ?? []) as Array<{
    name: string;
    providerOptions?: ProviderOptions;
  }>;

const isDeferred = (t: ReturnType<typeof toolsOf>[number]) =>
  isDeferredTool(t.providerOptions);

// --- fixtures ----------------------------------------------------------------

const MESSAGE_ID = "0198a000-0000-7000-8000-000000000002";
const USER_ID = "0198a000-0000-7000-8000-0000000000aa";

const SOURCE: AssistantSource = {
  componentKey: "backend",
  repoFullName: "acme/acme-membership",
  ciConnectionId: "conn-1",
  commitSha: "abcdef1234567890",
  ref: "abcdef1234567890",
  deployed: true,
  deployedAt: "2026-11-15T03:00:00.000Z",
};

/** The same component under "Project branches": its branch head. */
const PROJECT_SOURCE: AssistantSource = {
  componentKey: "backend",
  repoFullName: "acme/acme-membership",
  ciConnectionId: "conn-1",
  commitSha: null,
  ref: "kestrel/development",
  deployed: false,
  deployedAt: null,
};

/** A question pinned to the project branches of the turn's project. */
const PROJECT_CONTEXT = {
  kind: "project",
  projectId: "project-1",
  projectName: "Kestrel Membership",
} as const;

/** Another project's component with the same key, in another repo. */
const OSP_SOURCE: AssistantSource = {
  ...PROJECT_SOURCE,
  repoFullName: "acme/osprey",
  ref: "osprey/development",
};

/** Every project; the viewer sees project-1 and project-2 only. */
const PROJECTS = [
  {
    id: "project-1",
    key: "KST",
    name: "Kestrel Membership",
    group: "Acme",
    description: "Membership",
    hasSources: true,
  },
  {
    id: "project-2",
    key: "OSP",
    name: "Osprey",
    group: null,
    description: null,
    hasSources: false,
  },
  {
    id: "project-secret",
    key: "SEC",
    name: "Secret Ledger",
    group: null,
    description: "Hidden",
    hasSources: true,
  },
];

const sourcesOfProject = async (projectId: string) =>
  projectId === "project-1"
    ? [PROJECT_SOURCE]
    : projectId === "project-2"
      ? [OSP_SOURCE]
      : [{ ...PROJECT_SOURCE, repoFullName: "acme/secret" }];

const snapshotOf = async (source: AssistantSource) => {
  const sha =
    source.repoFullName === "acme/osprey" ? "osp0000000001" : "kst0000000001";
  return { dir: `/nonexistent/${sha}`, commitSha: sha, withheld: 0 };
};

/** An automatic question. */
function autoTurn(): TurnContext {
  return {
    ...baseTurn(),
    context: { kind: "auto" },
    history: [
      {
        role: "user",
        content: "Bagaimana Iuran dihitung?",
        status: "done",
        context: { kind: "auto" },
        files: [],
      },
    ],
  };
}

/** A question pinned to an environment of the turn's project. */
function envContext(environmentName: string, environmentId = "env-x") {
  return {
    kind: "environment",
    environmentId,
    environmentName,
    projectId: "project-1",
    projectName: "Kestrel Membership",
  } as const;
}

function baseTurn(): TurnContext {
  return {
    messageId: MESSAGE_ID,
    status: "queued",
    content: "",
    conversationId: "conv-1",
    userId: USER_ID,
    userName: "Widya",
    preferredName: null,
    userTitle: null,
    timeZone: "Asia/Jakarta",
    context: envContext("Dev 1", "env-1"),
    history: [
      {
        role: "user",
        content: "Bagaimana Iuran dihitung?",
        status: "done",
        context: envContext("Dev 1", "env-1"),
        files: [],
      },
    ],
    attachmentIds: [],
    uploads: [],
    continuation: null,
    storedSources: [],
  };
}

// The provider whose requests carry prompt-cache breakpoints (the default
// runtime's), and its cache options.
const CACHING = PROVIDERS.find((p) => cacheControlFor(p)) as Provider;
const CACHE = cacheControlFor(CACHING) as ProviderOptions;

/** The request-level options: the provider's, plus its cache control. */
function requestOptions(
  provider: Provider,
  effort: "low" | "medium" | "high",
  opts?: Parameters<typeof providerOptionsFor>[2]
) {
  const options = providerOptionsFor(provider, effort, opts);
  for (const [name, extra] of Object.entries(cacheControlFor(provider) ?? {})) {
    options[name] = { ...options[name], ...extra };
  }
  return options;
}

// Prices set apart from any list price, so the test proves they are used.
const PRICES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

function runtime(overrides: Partial<AssistantRuntime> = {}): AssistantRuntime {
  return {
    // Replaced by the injected mock in every test.
    model: "unused-model-id",
    provider: CACHING,
    modelId: "configured-model",
    effort: "medium",
    prices: PRICES,
    dailyCapUsd: 1.5,
    orgContext: null,
    ...overrides,
  };
}

function deps(
  model: MockLanguageModelV4,
  overrides: Record<string, unknown> = {}
): Parameters<typeof runTurn>[1] {
  let clock = Date.parse("2026-11-16T05:00:00.000Z");
  return {
    model,
    // Each read advances 500 ms, so every delta passes the flush throttle.
    now: () => {
      clock += 500;
      return new Date(clock);
    },
    loadRuntime: async () => runtime(),
    loadViewer: async () => ({
      userId: USER_ID,
      orgRole: "qa",
      projectIds: ["project-1", "project-2"],
      canManageKnowledge: false,
      scope: {
        userId: USER_ID,
        orgRole: "qa",
        projectRoles: { "project-1": "qa", "project-2": "qa" },
        seesAllProjects: false,
      },
    }),
    spentToday: async () => 0,
    resolveSources: async () => [SOURCE],
    resolveProjectSources: async () => [PROJECT_SOURCE],
    loadProjects: async () => PROJECTS,
    loadEnvironments: async () => [],
    branchHead: async () => {
      throw new Error("no branch request expected");
    },
    ensureSnapshot: async () => ({
      dir: "/cache/acme__acme-membership/abcdef1234567890",
      commitSha: "abcdef1234567890",
      withheld: 0,
    }),
    executeTool: vi.fn(async () => ({
      ok: true as const,
      data: { matches: [{ path: "backend/src/Iuran.java", line: 42 }] },
      meta: { paths: ["backend/src/Iuran.java"] },
    })),
    // Drains the published stream: no Valkey in unit tests.
    publishStream: (_id: string, stream: ReadableStream<unknown>) =>
      stream.pipeTo(new WritableStream()),
    ...overrides,
  } as Parameters<typeof runTurn>[1];
}

type PublishedChunk = { type: string; messageMetadata?: unknown };

/**
 * A publishStream fake that reads the turn's chunk stream as it is written,
 * each chunk with its place on state.order; `closed` settles when it ends.
 */
function published() {
  const chunks: PublishedChunk[] = [];
  const ordered: Array<{ at: number; chunk: PublishedChunk }> = [];
  let ended = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const publishStream = async (
    _id: string,
    stream: ReadableStream<PublishedChunk>
  ) => {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      ordered.push({ at: state.order++, chunk: value });
    }
    ended = true;
    resolveClosed();
  };
  return {
    chunks,
    ordered,
    closed,
    get ended() {
      return ended;
    },
    publishStream,
  };
}

beforeEach(() => {
  state.turn = baseTurn();
  state.message = {
    status: "queued",
    content: "",
    errorCode: null,
    sources: null,
  } satisfies MessageRow;
  state.contentWrites = [];
  state.partsWrites = [];
  state.finished = [];
  state.events = [];
  state.endedParts = null;
  state.toolCalls = [];
  state.recordToolCallFails = false;
  state.gone = false;
  state.sourceWriteFailures = 0;
  state.usage = [];
  state.finishes = 0;
  state.order = 0;
  state.finishOrder = [];
  title.generate.mockClear();
});

// One response's cost at PRICES.
const ONE_RESPONSE_USD =
  (1000 * 3 + 200 * 15 + 5000 * 0.3 + 2000 * 3.75) / 1_000_000;

const spentSoFar = () =>
  state.usage.reduce((sum, row) => sum + Number(row.costUsd), 1.49);

describe("runTurn", () => {
  it("asks for the auto title once the answer is done, never after a failure", async () => {
    const { model } = mockModel([{ text: ["Jawaban."], finish: "stop" }]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(state.message.status).toBe("done");
    expect(title.generate).toHaveBeenCalledExactlyOnceWith("conv-1");

    title.generate.mockClear();
    state.message = {
      status: "queued",
      content: "",
      errorCode: null,
      sources: null,
    };
    const { model: failing } = mockModel([
      { error: new UnsupportedFunctionalityError({ functionality: "tools" }) },
    ]);
    await runTurn(MESSAGE_ID, deps(failing));
    expect(state.message.status).toBe("failed");
    expect(title.generate).not.toHaveBeenCalled();
  });

  it("keeps the answer done when the auto title throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    title.generate.mockRejectedValueOnce(new Error("db blip"));
    const { model } = mockModel([{ text: ["Jawaban."], finish: "stop" }]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(state.message.status).toBe("done");
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("runs a tool call and ends done with the final text", async () => {
    const { model, calls } = mockModel([
      {
        toolCalls: [
          {
            id: "tu_1",
            name: "search_code",
            input: {
              pattern: "hitungIuran",
              regex: null,
              glob: null,
              ignore_case: null,
            },
          },
        ],
        finish: "tool-calls",
      },
      {
        text: ["Iuran dihitung ", "di `backend/src/Iuran.java:42`."],
        finish: "stop",
      },
    ]);

    await runTurn(MESSAGE_ID, deps(model));

    expect(state.message.status).toBe("done");
    expect(state.message.content).toBe(
      "Iuran dihitung di `backend/src/Iuran.java:42`."
    );
    expect(state.message.errorCode).toBeNull();
    expect(state.contentWrites.length).toBeGreaterThan(0);

    expect(state.toolCalls).toEqual([
      {
        tool: "search_code",
        input: {
          ...OWN_VERSION,
          pattern: "hitungIuran",
          regex: null,
          glob: null,
          ignore_case: null,
        },
        resultMeta: { paths: ["backend/src/Iuran.java"] },
      },
    ]);

    expect(state.usage).toHaveLength(2);
    const total = state.usage.reduce((s, r) => s + Number(r.costUsd), 0);
    expect(total).toBeCloseTo(2 * ONE_RESPONSE_USD, 6);
    expect(state.usage[0]).toMatchObject({
      messageId: MESSAGE_ID,
      userId: USER_ID,
      model: "served-model-1",
      inputTokens: 1000,
      cacheReadTokens: 5000,
      cacheWriteTokens: 2000,
      outputTokens: 200,
      estimated: false,
      day: "2026-11-16",
    });

    // The second request carries the tool call and its JSON result.
    const second = conversationOf(calls[1]);
    expect(second.at(-2)).toMatchObject({
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "tu_1",
          toolName: "search_code",
        },
      ],
    });
    expect(second.at(-1)).toMatchObject({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "tu_1",
          output: {
            type: "text",
            value: JSON.stringify({
              matches: [{ path: "backend/src/Iuran.java", line: 42 }],
            }),
          },
        },
      ],
    });
    expect(state.message.sources).toEqual([SOURCE]);
  });

  it("persists ordered parts and content = the final step's text", async () => {
    const { model } = mockModel([
      {
        text: ["Saya cari dulu."],
        toolCalls: [
          { id: "tu_1", name: "list_files", input: { glob: "**/*Iuran*" } },
        ],
        finish: "tool-calls",
      },
      { text: ["Jawaban akhir."], finish: "stop" },
    ]);
    await runTurn(MESSAGE_ID, deps(model));

    expect(state.message.status).toBe("done");
    expect(state.finished).toHaveLength(1);
    const outcome = state.finished[0];
    expect(outcome?.content).toBe("Jawaban akhir.");
    expect(outcome?.parts).toEqual([
      { type: "step-start" },
      { type: "text", text: "Saya cari dulu.", state: "done" },
      {
        type: "dynamic-tool",
        toolName: "list_files",
        toolCallId: "tu_1",
        state: "output-available",
        input: { ...OWN_VERSION, glob: "**/*Iuran*" },
        output: { ok: true, meta: { paths: ["backend/src/Iuran.java"] } },
      },
      { type: "step-start" },
      { type: "text", text: "Jawaban akhir.", state: "done" },
    ]);
    // The tool's data never reaches the parts.
    expect(JSON.stringify(outcome?.parts)).not.toContain("line");
  });

  it("flushes parts at every finish-step and before finish", async () => {
    const { model } = mockModel([
      {
        text: ["Saya cari dulu."],
        toolCalls: [
          { id: "tu_1", name: "list_files", input: { glob: "**/*" } },
        ],
        finish: "tool-calls",
      },
      { text: ["Jawaban ", "akhir."], finish: "stop" },
    ]);
    // A frozen clock: the 400 ms throttle never passes on its own.
    const frozen = new Date("2026-11-16T05:00:00.000Z");
    await runTurn(MESSAGE_ID, deps(model, { now: () => frozen }));

    expect(state.message.status).toBe("done");
    // Saved at step 1's end, before step 2 started: its tool part is done.
    const stepOne = state.partsWrites.find(
      (w) =>
        w.parts.length === 3 &&
        (w.parts[2] as { state?: string }).state === "output-available"
    );
    expect(stepOne?.content).toBe("Saya cari dulu.");
    // Step 2's text is saved by the flush before finish, not by the throttle.
    expect(state.partsWrites.at(-1)?.content).toBe("Jawaban akhir.");
    expect(state.events.lastIndexOf("saveParts")).toBeLessThan(
      state.events.indexOf("finish")
    );
  });

  it("never saves an empty content after a tool step", async () => {
    const { model } = mockModel([
      {
        text: ["Saya cari dulu."],
        toolCalls: [
          { id: "tu_1", name: "list_files", input: { glob: "**/*" } },
        ],
        finish: "tool-calls",
      },
      { text: ["Jawaban akhir."], finish: "stop" },
    ]);
    await runTurn(MESSAGE_ID, deps(model));
    const seen = state.contentWrites.indexOf("Saya cari dulu.");
    expect(seen).toBeGreaterThanOrEqual(0);
    expect(state.contentWrites.slice(seen)).not.toContain("");
  });

  it("stopped mid-tool step keeps the last step text", async () => {
    const { model } = mockModel([
      {
        text: ["Saya cari dulu."],
        toolCalls: [
          { id: "tu_1", name: "list_files", input: { glob: "**/*" } },
        ],
        finish: "tool-calls",
      },
      { text: ["never sent"], finish: "stop" },
    ]);
    const executeTool = vi.fn(async () => {
      // The user presses Stop while the tool runs.
      state.message.status = "failed";
      state.message.errorCode = "assistant.stopped";
      return { ok: true as const, data: { files: [] }, meta: { paths: [] } };
    });
    await runTurn(MESSAGE_ID, deps(model, { executeTool }));
    expect(state.finishes).toBe(0);
    expect(state.message).toMatchObject({
      status: "failed",
      errorCode: "assistant.stopped",
      content: "Saya cari dulu.",
    });
  });

  it("a capped turn ends with finish metadata", async () => {
    const { model } = mockModel([
      toolStep(1),
      toolStep(2),
      { text: ["never sent"], finish: "stop" },
    ]);
    const spentToday = vi.fn(async () => spentSoFar());
    const sink = published();
    await runTurn(
      MESSAGE_ID,
      deps(model, { spentToday, publishStream: sink.publishStream })
    );
    await sink.closed;
    const chunks = sink.chunks;
    expect(state.message.errorCode).toBe("assistant.daily_cap_reached");
    expect(chunks[0]).toEqual({ type: "start", messageId: MESSAGE_ID });
    expect(chunks.at(-1)).toEqual({
      type: "finish",
      messageMetadata: {
        status: "failed",
        errorCode: "assistant.daily_cap_reached",
      },
    });
    expect(chunks.filter((c) => c.type === "finish")).toHaveLength(1);
    expect(chunks.some((c) => c.type === "error")).toBe(false);
  });

  it("ends a done turn with done finish metadata", async () => {
    const { model } = mockModel([{ text: ["Halo"], finish: "stop" }]);
    const sink = published();
    await runTurn(
      MESSAGE_ID,
      deps(model, { publishStream: sink.publishStream })
    );
    await sink.closed;
    const chunks = sink.chunks;
    expect(chunks.map((c) => c.type)).toEqual([
      "start",
      "start-step",
      "text-start",
      "text-delta",
      "text-end",
      "finish-step",
      "finish",
    ]);
    expect(chunks.at(-1)?.messageMetadata).toEqual({
      status: "done",
      errorCode: null,
    });
  });

  it("claims with the stream id and releases it on done, failed and stopped", async () => {
    const { claimMessage, releaseStream } = await import(
      "@/lib/assistant/turn-store"
    );
    const reset = () => {
      vi.mocked(releaseStream).mockClear();
      vi.mocked(claimMessage).mockClear();
      state.events = [];
      state.message = {
        status: "queued",
        content: "",
        errorCode: null,
        sources: null,
      };
    };

    reset();
    await runTurn(
      MESSAGE_ID,
      deps(mockModel([{ text: ["Ok"], finish: "stop" }]).model)
    );
    expect(state.message.status).toBe("done");
    expect(claimMessage).toHaveBeenCalledExactlyOnceWith(MESSAGE_ID);
    expect(releaseStream).toHaveBeenCalledExactlyOnceWith(MESSAGE_ID);
    expect(state.events.indexOf("release")).toBeGreaterThan(
      state.events.indexOf("finish")
    );

    reset();
    await runTurn(
      MESSAGE_ID,
      deps(mockModel([]).model, { spentToday: async () => 1.5 })
    );
    expect(state.message.status).toBe("failed");
    expect(releaseStream).toHaveBeenCalledExactlyOnceWith(MESSAGE_ID);

    reset();
    const executeTool = vi.fn(async () => {
      state.message.status = "failed";
      state.message.errorCode = "assistant.stopped";
      return { ok: true as const, data: { files: [] }, meta: { paths: [] } };
    });
    await runTurn(
      MESSAGE_ID,
      deps(
        mockModel([toolStep(1), { text: ["never sent"], finish: "stop" }])
          .model,
        { executeTool }
      )
    );
    expect(state.message.errorCode).toBe("assistant.stopped");
    expect(releaseStream).toHaveBeenCalledExactlyOnceWith(MESSAGE_ID);
  });

  it("ends open parts on a stopped answer and saves them on its row", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { saveParts } = await import("@/lib/assistant/turn-store");
    // The user presses Stop as the first text lands: that write finds the
    // answer no longer streaming, while its text part is still open.
    vi.mocked(saveParts).mockImplementationOnce(async () => {
      state.message.status = "failed";
      state.message.errorCode = "assistant.stopped";
      return false;
    });
    const sink = published();
    const { model } = mockModel([
      { text: ["Iuran ", "dihitung ", "per bulan"], finish: "stop" },
    ]);
    await runTurn(
      MESSAGE_ID,
      deps(model, { publishStream: sink.publishStream })
    );
    await sink.closed;
    const chunks = sink.chunks;
    expect(state.finishes).toBe(0);
    expect(state.endedParts).not.toBeNull();
    expect(JSON.stringify(state.endedParts)).not.toMatch(
      /"state":"(streaming|input-available|input-streaming)"/
    );
    expect(state.endedParts).toContainEqual(
      expect.objectContaining({ type: "text", state: "done" })
    );
    // Its content is the text of those parts, not the last throttled save.
    const endedText = (state.endedParts as Array<{ text?: string }>)
      .map((p) => p.text ?? "")
      .join("");
    expect(endedText).not.toBe("");
    expect(state.message.content).toBe(endedText);
    expect(chunks.at(-1)).toEqual({
      type: "finish",
      messageMetadata: { status: "failed", errorCode: "assistant.stopped" },
    });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("ends a tool still running when the answer is stopped", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { saveParts } = await import("@/lib/assistant/turn-store");
    // Stopped at the write the tool call triggers, while the tool runs.
    vi.mocked(saveParts).mockImplementation(async (_id, value) => {
      if (value.parts.some((p) => p.type === "dynamic-tool")) {
        state.message.status = "failed";
        state.message.errorCode = "assistant.stopped";
      }
      return state.message.status === "streaming";
    });
    const executeTool = vi.fn(
      () =>
        new Promise<never>(() => {
          // Never settles: the abort ends the turn first.
        })
    );
    const { model } = mockModel([
      toolStep(1),
      { text: ["never sent"], finish: "stop" },
    ]);
    try {
      await runTurn(MESSAGE_ID, deps(model, { executeTool }));
    } finally {
      vi.mocked(saveParts).mockReset();
      vi.mocked(saveParts).mockImplementation(async (_id, value) => {
        state.events.push("saveParts");
        if (state.gone || state.message.status !== "streaming") return false;
        state.contentWrites.push(value.content);
        state.partsWrites.push(structuredClone(value));
        state.message.content = value.content;
        return true;
      });
    }
    expect(state.finishes).toBe(0);
    expect(state.endedParts).toContainEqual(
      expect.objectContaining({
        type: "dynamic-tool",
        state: "output-error",
        errorText: TOOL_STOPPED_TEXT,
      })
    );
    error.mockRestore();
  });

  it("ends a failed turn with no part left open and no exception text", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const executeTool = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED https://db.internal.example:5432");
    });
    const sink = published();
    const { model } = mockModel([
      toolStep(1),
      { text: ["Gagal membaca."], streamError: new Error("socket hang up") },
    ]);
    await runTurn(
      MESSAGE_ID,
      deps(model, { executeTool, publishStream: sink.publishStream })
    );
    await sink.closed;
    const chunks = sink.chunks;
    expect(state.message.status).toBe("failed");
    const outcome = state.finished.at(-1);
    expect(outcome?.parts).toContainEqual(
      expect.objectContaining({
        type: "dynamic-tool",
        state: "output-error",
        errorText: TOOL_FAILED_TEXT,
      })
    );
    const persisted = JSON.stringify([outcome, state.partsWrites, chunks]);
    expect(persisted).not.toContain("db.internal");
    // Snapshots taken while streaming may hold open parts; the final one not.
    expect(JSON.stringify(outcome?.parts)).not.toMatch(
      /"state":"(streaming|input-available|input-streaming)"/
    );
    // The real error is logged on the server.
    expect(
      error.mock.calls.some((args) =>
        args.some(
          (a) => a instanceof Error && a.message.includes("db.internal")
        )
      )
    ).toBe(true);
    error.mockRestore();
  });

  it("estimates a step the provider reports no usage for", async () => {
    const { model } = mockModel([
      { text: ["Halo"], finish: "stop", usage: NO_USAGE },
    ]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(state.message.status).toBe("done");
    expect(state.usage).toHaveLength(1);
    expect(state.usage[0]).toMatchObject({
      estimated: true,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      // "Halo": 4 characters at 3 per token.
      outputTokens: 2,
    });
    // The prompt (system prompt included) is thousands of characters.
    expect(Number(state.usage[0]?.inputTokens)).toBeGreaterThan(500);
    expect(Number(state.usage[0]?.costUsd)).toBeGreaterThan(0);
  });

  it("derives uncached input from the total when the provider leaves it out", async () => {
    const { model } = mockModel([
      {
        text: ["Halo"],
        finish: "stop",
        usage: {
          inputTokens: {
            total: 8000,
            noCache: undefined,
            cacheRead: 5000,
            cacheWrite: undefined,
          },
          outputTokens: { total: 200, text: undefined, reasoning: undefined },
        },
      },
    ]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(state.usage[0]).toMatchObject({
      inputTokens: 3000,
      cacheReadTokens: 5000,
      cacheWriteTokens: 0,
      outputTokens: 200,
      estimated: false,
    });
  });

  it.each([
    ["a PDF", "application/pdf", "document", 100_000],
    ["an image", "image/png", "image", 1_600],
  ])(
    "bounds the estimate after %s attachment",
    async (_label, mediaType, kind, allowance) => {
      const { model } = mockModel([
        {
          toolCalls: [
            {
              id: "tu_1",
              name: "read_attachment",
              input: { issue_key: "KST-1", attachment_id: "900" },
            },
          ],
          finish: "tool-calls",
        },
        { text: ["Isi lampiran: ..."], finish: "stop", usage: NO_USAGE },
      ]);
      // 5 MB of base64: counted as characters it would be ~1.7M tokens.
      const executeTool = vi.fn(async () => ({
        ok: true as const,
        data: { kind, mediaType, base64: "A".repeat(5_000_000) },
        meta: {},
      }));
      await runTurn(MESSAGE_ID, deps(model, { executeTool }));
      expect(state.message.status).toBe("done");
      const estimate = state.usage[1];
      expect(estimate).toMatchObject({ estimated: true });
      const input = Number(estimate?.inputTokens);
      expect(input).toBeGreaterThanOrEqual(allowance);
      // The allowance plus the text prompt (system prompt, tools, history).
      expect(input).toBeLessThan(allowance + 20_000);
    }
  );

  it.each(PROVIDERS)("sends the token limit of %s", async (provider) => {
    const { model, calls } = mockModel([{ text: ["Halo"], finish: "stop" }]);
    await runTurn(
      MESSAGE_ID,
      deps(model, { loadRuntime: async () => runtime({ provider }) })
    );
    expect(calls[0]?.maxOutputTokens).toBe(outputTokenLimitFor(provider));
  });

  it("audits invalid tool calls without running them", async () => {
    const { model } = mockModel([
      {
        toolCalls: [
          { id: "tu_1", name: "bash", input: { cmd: "ls" } },
          { id: "tu_2", name: "list_files", input: { glob: 1 } },
        ],
        finish: "tool-calls",
      },
      { text: ["ok"], finish: "stop" },
    ]);
    const executeTool = vi.fn();
    await runTurn(MESSAGE_ID, deps(model, { executeTool }));
    expect(executeTool).not.toHaveBeenCalled();
    expect(state.toolCalls).toEqual([
      { tool: "bash", input: { cmd: "ls" }, resultMeta: { invalid: true } },
      {
        tool: "list_files",
        input: { ...OWN_VERSION, glob: 1 },
        resultMeta: { invalid: true },
      },
    ]);
    expect(state.message.status).toBe("done");
  });

  it("audits a draft tool call as a short summary, not the whole draft", async () => {
    const longSummary = "S".repeat(300);
    const { model } = mockModel([
      {
        toolCalls: [
          {
            id: "tu_1",
            name: "propose_jira_draft",
            input: {
              summary: longSummary,
              issueType: "Task",
              description: "D".repeat(500),
              acceptanceCriteria: ["Works"],
            },
          },
          {
            id: "tu_2",
            name: "propose_brd_draft",
            input: {
              // The cut falls inside the emoji.
              title: `${"T".repeat(119)}😀`,
              sections: [{ heading: "Roles", body: "B".repeat(500) }],
            },
          },
          // Invalid for its schema: still audited as a summary.
          {
            id: "tu_3",
            name: "propose_jira_draft",
            input: { summary: "Broken", description: "X".repeat(500) },
          },
        ],
        finish: "tool-calls",
      },
      { text: ["ok"], finish: "stop" },
    ]);
    const executeTool = vi.fn(async () => ({
      ok: true as const,
      data: { draftId: "d1", kind: "jira" },
      meta: { draftId: "d1" },
    }));
    await runTurn(MESSAGE_ID, deps(model, { executeTool }));
    const byId = state.toolCalls.map((c) => [c.tool, c.input]);
    expect(byId).toContainEqual([
      "propose_jira_draft",
      { kind: "jira", summary: "S".repeat(120) },
    ]);
    expect(byId).toContainEqual([
      "propose_brd_draft",
      { kind: "brd", title: "T".repeat(119) },
    ]);
    expect(byId).toContainEqual([
      "propose_jira_draft",
      { kind: "jira", summary: "Broken" },
    ]);
    expect(JSON.stringify(state.toolCalls)).not.toContain("DDDD");
    expect(JSON.stringify(state.toolCalls)).not.toContain("BBBB");
    expect(JSON.stringify(state.toolCalls)).not.toContain("XXXX");
  });

  it("audits a new workbook's filename, source file ids and row counts, no cell", async () => {
    const copy = {
      file_id: "file-1",
      sheet: "Login",
      from_row: 1,
      to_row: 300,
      columns: null,
    };
    const { model } = mockModel([
      {
        toolCalls: [
          {
            id: "tu_1",
            name: "create_spreadsheet",
            input: {
              filename: "../Q3 cases",
              sheets: [
                {
                  name: "Login",
                  header: ["Secret header"],
                  blocks: [
                    { copy, rows: null, highlight: true },
                    {
                      copy: null,
                      rows: [["Secret cell"], [1]],
                      highlight: true,
                    },
                  ],
                },
              ],
            },
          },
          // Invalid for its schema, and in a text jsonb refuses.
          {
            id: "tu_2",
            name: "create_spreadsheet",
            input: {
              filename: 7,
              sheets: [
                "Secret sheet",
                {
                  name: "Lo\u0000gin\ud800",
                  blocks: [
                    null,
                    { copy: { file_id: "file-2", from_row: "Secret row" } },
                    { rows: "Secret values" },
                  ],
                },
              ],
            },
          },
        ],
        finish: "tool-calls",
      },
      { text: ["ok"], finish: "stop" },
    ]);
    await runTurn(MESSAGE_ID, deps(model));
    const inputs = state.toolCalls.map((c) => c.input);
    expect(inputs).toHaveLength(2);
    expect(inputs).toContainEqual({
      filename: "Q3 cases.xlsx",
      sheets: [
        {
          name: "Login",
          copied: [{ file_id: "file-1", from_row: 1, to_row: 300 }],
          new: 2,
        },
      ],
    });
    expect(inputs).toContainEqual({
      filename: null,
      sheets: [
        { name: null, copied: [], new: 0 },
        {
          name: "Lo_gin_",
          copied: [{ file_id: "file-2", from_row: null, to_row: null }],
          new: 0,
        },
      ],
    });
    expect(JSON.stringify(state.toolCalls)).not.toContain("Secret");
    expect(JSON.stringify(state.partsWrites)).not.toContain("Secret");
  });

  it("gives the tools the answer they write and the signal that stops it", async () => {
    const { model } = mockModel([
      {
        toolCalls: [
          {
            id: "tu_1",
            name: "read_file",
            input: {
              path: "backend/src/Iuran.java",
              start_line: null,
              end_line: null,
            },
          },
          {
            id: "tu_2",
            name: "read_file",
            input: {
              path: "backend/src/Iuran.java",
              start_line: null,
              end_line: null,
            },
          },
        ],
        finish: "tool-calls",
      },
    ]);
    const contexts: ToolContext[] = [];
    const executeTool = vi.fn(
      async (_name: string, _input: unknown, ctx: ToolContext) => {
        contexts.push(ctx);
        // The chat is deleted while the tools run.
        state.gone = true;
        return { ok: true as const, data: {}, meta: {} };
      }
    );
    await runTurn(MESSAGE_ID, deps(model, { executeTool }));
    const [first, second] = contexts;
    expect(first).toMatchObject({ messageId: MESSAGE_ID });
    expect(first?.made.size).toBe(0);
    expect(second?.making).toBe(first?.making);
    expect(first?.signal?.aborted).toBe(true);
  });

  it.each([
    ["a continuation after an approval", true],
    ["a retry that kept a part", false],
  ])(
    "goes on with the files of the same answer in %s",
    async (_, continued) => {
      const part = (
        role: "user" | "assistant",
        ids: string[]
      ): TurnContext["history"][number] => ({
        role,
        content: "Text",
        status: "done",
        context: null,
        files: ids.map((id) => ({
          id,
          filename: "cases.xlsx",
          mediaType: "application/x-test",
          size: 1,
        })),
      });
      state.turn = {
        ...baseTurn(),
        history: [
          part("user", ["upload-1"]),
          part("assistant", ["made-1"]),
          part("user", ["upload-2"]),
          part("assistant", ["made-2", "made-3"]),
          part("assistant", ["made-4"]),
        ],
        continuation: continued
          ? {
              messages: [
                {
                  role: "assistant",
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "call-1",
                      toolName: "query_database",
                      input: {},
                    },
                    {
                      type: "tool-approval-request",
                      approvalId: "approval-1",
                      toolCallId: "call-1",
                    },
                  ],
                },
              ],
              approvals: [
                {
                  approvalId: "approval-1",
                  toolCallId: "call-1",
                  toolName: "query_database",
                  input: {},
                  decision: { approved: false, reason: "approvalDenied" },
                },
              ],
              activeTools: ["query_database"],
            }
          : null,
      };
      const { model } = mockModel([
        {
          toolCalls: [
            {
              id: "tu_1",
              name: "read_upload",
              input: {
                file_id: "made-2",
                sheet: null,
                start: null,
                columns: null,
              },
            },
          ],
          finish: "tool-calls",
        },
        { text: ["Ok"], finish: "stop" },
      ]);
      const contexts: ToolContext[] = [];
      const executeTool = vi.fn(
        async (_name: string, _input: unknown, ctx: ToolContext) => {
          contexts.push(ctx);
          const data = { kind: "text", text: "Menu" };
          return { ok: true as const, data, meta: {} };
        }
      );
      await runTurn(MESSAGE_ID, deps(model, { executeTool }));
      expect(Array.from(contexts[0]?.made ?? [])).toEqual([
        "made-2",
        "made-3",
        "made-4",
      ]);
      expect(contexts[0]?.making.succeeded).toBe(3);
    }
  );

  it("keeps the partial text and meters an estimate when the stream fails", async () => {
    const overloaded = new StreamProviderError({
      message: "Overloaded",
      type: "overloaded_error",
      statusCode: 529,
      isRetryable: true,
    });
    const { model } = mockModel([
      { text: ["Sebagian"], streamError: overloaded },
    ]);
    await runTurn(MESSAGE_ID, deps(model));

    expect(state.message.status).toBe("failed");
    expect(state.message.errorCode).toBe("assistant.unavailable");
    expect(state.message.content).toBe("Sebagian");
    expect(state.usage).toHaveLength(1);
    expect(state.usage[0]).toMatchObject({ estimated: true });
  });

  it("sends what a retry kept without a cache breakpoint of its own", async () => {
    const file = {
      id: "0197f3a0-1b2c-7def-8000-0000000b0001",
      filename: "cases.xlsx",
      mediaType: "application/x-test",
      size: 1,
    };
    const promptOf = async (kept: TurnContext["history"]) => {
      const { model, calls } = mockModel([{ text: ["Ok"], finish: "stop" }]);
      state.message = {
        status: "queued",
        content: "",
        errorCode: null,
        sources: null,
      };
      state.turn = {
        ...baseTurn(),
        history: [...baseTurn().history, ...kept],
      };
      await runTurn(MESSAGE_ID, deps(model));
      const [call] = calls;
      if (!call) throw new Error("no request");
      return call;
    };
    const plain = await promptOf([]);
    const noted = await promptOf([
      {
        role: "assistant",
        content: "Text",
        status: "done",
        context: null,
        files: [file],
      },
    ]);
    expect(noted.prompt.slice(0, -2)).toEqual(plain.prompt);
    expect(noted.prompt.at(-1)?.role).toBe("user");
    expect(noted.prompt.at(-1)?.providerOptions).toBeUndefined();
    // The growing conversation's breakpoint is the request's, as before.
    expect(noted.providerOptions).toEqual(plain.providerOptions);
    expect(noted.providerOptions).toEqual(requestOptions(CACHING, "medium"));
  });

  it("sends auto tool choice, the effort, the token limit and cache control", async () => {
    const { model, calls } = mockModel([{ text: ["Halo"], finish: "stop" }]);
    await runTurn(MESSAGE_ID, deps(model));

    const call = calls[0]!;
    expect(call.toolChoice).toEqual({ type: "auto" });
    expect(call.maxOutputTokens).toBe(outputTokenLimitFor(CACHING));
    expect(call.temperature).toBeUndefined();
    // The effort, and the cache control (the growing conversation is cached
    // too).
    expect(call.providerOptions).toEqual(requestOptions(CACHING, "medium"));
    // Cache breakpoints: the stable system message and the last tool.
    const [cached, volatile] = call.prompt;
    expect(cached).toMatchObject({ role: "system", providerOptions: CACHE });
    expect(String(cached?.content)).not.toContain("2026-11-16");
    expect(volatile?.role).toBe("system");
    expect(volatile?.providerOptions).toBeUndefined();
    expect(String(volatile?.content)).toContain("2026-11-16");
    // The question's source travels with the question, not in a system
    // message, so switching it keeps the cached history prefix.
    expect(String(volatile?.content)).not.toContain("Environment:");
    const tools = toolsOf(call);
    // The seven Stage 2 tools, the two commit tools, the two draft tools,
    // the two file tools, then the nine data tools every role gets; then the
    // always-on writes a QA may do, get_run and find_actions (the cache
    // breakpoint). Everything else is sent deferred, after these.
    const loaded = tools.filter((t) => !isDeferred(t));
    expect(tools.slice(0, loaded.length)).toEqual(loaded);
    expect(loaded.slice(22).map((t) => t.name)).toEqual([
      "create_issue",
      "update_issue",
      "add_issue_comment",
      "get_run",
      "find_actions",
    ]);
    expect(loaded.at(-1)?.providerOptions).toEqual(CACHE);
    expect(loaded.slice(0, -1).some((t) => t.providerOptions)).toBe(false);
    for (const deferredTool of tools.slice(loaded.length)) {
      expect(deferredTool.providerOptions).toEqual(DEFERRED_TOOL_OPTIONS);
    }
    expect(conversationOf(call)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: sourceNoteOf(call) },
          { type: "text", text: "Bagaimana Iuran dihitung?" },
        ],
      },
    ]);
    expect(sourceNoteOf(call)).toContain("Environment: Dev 1");
  });

  const searchThenAnswer = (): Step[] => [
    {
      toolCalls: [
        {
          id: "tu_find",
          name: "find_actions",
          input: { query: "query database", area: null },
        },
      ],
      finish: "tool-calls",
    },
    { text: ["Halo"], finish: "stop" },
  ];
  const systemOf = (call: LanguageModelV4CallOptions | undefined) =>
    call?.prompt.filter((m) => m.role === "system");

  it("sends a provider that defers tools the same tools and system messages after find_actions", async () => {
    const { model, calls } = mockModel(searchThenAnswer());
    await runTurn(MESSAGE_ID, deps(model));

    expect(calls).toHaveLength(2);
    expect(calls[1]?.tools).toEqual(calls[0]?.tools);
    expect(systemOf(calls[1])).toEqual(systemOf(calls[0]));
    // The first request's messages are the unchanged start of the second's.
    const first = conversationOf(calls[0]);
    expect(conversationOf(calls[1]).slice(0, first.length)).toEqual(first);
    expect(conversationOf(calls[1]).length).toBeGreaterThan(first.length);
    // What it found reaches the model as references to the deferred tools.
    expect(conversationOf(calls[1]).at(-1)).toMatchObject({
      role: "tool",
      content: [
        {
          toolName: "find_actions",
          output: {
            type: "content",
            value: expect.arrayContaining([
              toolReferencePart("query_database"),
            ]),
          },
        },
      ],
    });
    expect(state.message.status).toBe("done");
  });

  it("adds the found tools to the next request on the other providers", async () => {
    const { model, calls } = mockModel(searchThenAnswer());
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        loadRuntime: async () =>
          runtime({ provider: "openai" satisfies Provider }),
      })
    );

    const names = calls.map((call) => toolsOf(call).map((t) => t.name));
    expect(names[0]).not.toContain("query_database");
    expect(names[1]).toContain("query_database");
    expect(names[1]?.length).toBeGreaterThan(names[0]?.length ?? 0);
  });

  /** A pending turn whose call the person denied, query_database found. */
  const pendingTurn = (extra: Partial<PendingTurn> = {}): PendingTurn => ({
    messages: [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "tu_ask",
            toolName: "query_database",
            input: {},
          },
          {
            type: "tool-approval-request",
            approvalId: "approval-1",
            toolCallId: "tu_ask",
          },
        ],
      },
    ],
    approvals: [
      {
        approvalId: "approval-1",
        toolCallId: "tu_ask",
        toolName: "query_database",
        input: {},
        decision: { approved: false, reason: "approvalDenied" },
      },
    ],
    activeTools: ["query_database"],
    ...extra,
  });
  // Binds thinking to its prefix (tests/assistant-providers.test.ts).
  const BINDING_MODEL = suggestedModels(CACHING)[0]?.id;
  const bindingModel = {
    loadRuntime: async () => runtime({ modelId: BINDING_MODEL }),
  };
  /** The one request of the continuation of `pending`. */
  async function continuationCall(pending: PendingTurn) {
    state.turn = { ...baseTurn(), continuation: pending };
    const { model, calls } = mockModel([{ text: ["Halo"], finish: "stop" }]);
    await runTurn(MESSAGE_ID, deps(model, bindingModel));
    expect(state.message.status).toBe("done");
    return calls[0];
  }

  it("asks to drop thinking whose prefix changed on a continuation only", async () => {
    const { model, calls } = mockModel([{ text: ["Halo"], finish: "stop" }]);
    await runTurn(MESSAGE_ID, deps(model, bindingModel));
    const optionsWith = (continuation: boolean) =>
      requestOptions(CACHING, "medium", {
        modelId: BINDING_MODEL,
        continuation,
      });
    expect(optionsWith(true)).not.toEqual(optionsWith(false));
    expect(calls[0]?.providerOptions).toEqual(optionsWith(false));

    state.message.status = "queued";
    const call = await continuationCall(pendingTurn({ deferredTools: true }));
    expect(call?.providerOptions).toEqual(optionsWith(true));
  });

  it.each([
    ["loads the found tools of a turn that did not defer them", {}, false],
    ["keeps them deferred otherwise", { deferredTools: true as const }, true],
  ])("a continuation %s", async (_label, extra, expected) => {
    const call = await continuationCall(pendingTurn(extra));
    const tool = toolsOf(call).find((t) => t.name === "query_database");
    expect(tool).toBeDefined();
    expect(tool && isDeferred(tool)).toBe(expected);
  });

  const CHANGED_PREFIX =
    "messages.1.content.0: The block is bound to a different conversation. The `tools` list differs.";
  const refusal = (message: string) =>
    new APICallError({
      message,
      url: "https://api.example.invalid/v1",
      requestBodyValues: { messages: "private chat text" },
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message } }),
    });
  const inRetryError = (error: APICallError) =>
    new RetryError({
      message: `Failed after 2 attempts. Last error: ${error.message}`,
      reason: "maxRetriesExceeded",
      errors: [error],
    });

  it.each([
    [
      "a changed thinking prefix",
      refusal(CHANGED_PREFIX),
      `thinking prefix changed: AI_APICallError: ${CHANGED_PREFIX}`,
    ],
    [
      "a changed thinking prefix in a RetryError",
      inRetryError(refusal(CHANGED_PREFIX)),
      `thinking prefix changed: AI_RetryError: Failed after 2 attempts. Last error: ${CHANGED_PREFIX}`,
    ],
    ["another failure", refusal("bad input"), "AI_APICallError: bad input"],
    [
      "another failure in a RetryError",
      inRetryError(refusal("bad input")),
      "AI_RetryError: Failed after 2 attempts. Last error: bad input",
    ],
  ])(
    "logs %s by its message, never the request",
    async (_label, error, summary) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await runTurn(MESSAGE_ID, deps(mockModel([{ error }]).model));
        // One string: no error object, whose properties hold the request.
        expect(log.mock.calls).toEqual([
          [`[assistant] turn ${MESSAGE_ID} failed: ${summary}`],
        ]);
      } finally {
        log.mockRestore();
      }
      expect(state.message.errorCode).toBe("assistant.failed");
    }
  );

  it("sends no cache options for a provider without breakpoints", async () => {
    const { model, calls } = mockModel([{ text: ["Halo"], finish: "stop" }]);
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        loadRuntime: async () =>
          runtime({ provider: "openai" satisfies Provider, effort: "high" }),
      })
    );
    const call = calls[0]!;
    // Nothing of the turn is stored at OpenAI.
    expect(call.providerOptions).toEqual({
      openai: { reasoningEffort: "high", store: false },
    });
    for (const name of Object.keys(CACHE)) {
      expect(JSON.stringify(call)).not.toContain(`"${name}"`);
    }
    expect(call.prompt[0]?.providerOptions).toBeUndefined();
    expect(toolsOf(call).some((t) => t.providerOptions)).toBe(false);
    expect(state.message.status).toBe("done");
  });

  it("puts the configured organization context in the cached system message", async () => {
    const { model, calls } = mockModel([{ text: ["Halo"], finish: "stop" }]);
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        loadRuntime: async () =>
          runtime({ orgContext: "Example Org runs pension funds." }),
      })
    );
    const [cached, volatile] = calls[0]?.prompt ?? [];
    expect(String(cached?.content)).toContain(
      "Example Org runs pension funds."
    );
    expect(String(volatile?.content)).not.toContain("Example Org");
  });

  it("fails with credit_exhausted on a billing error without retrying", async () => {
    const billing = new APICallError({
      message: "Your credit balance is too low.",
      url: "https://api.example.invalid/v1/messages",
      requestBodyValues: {},
      statusCode: 400,
      responseBody:
        '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the API."}}',
      isRetryable: false,
    });
    const { model, calls } = mockModel([{ error: billing }]);

    await runTurn(MESSAGE_ID, deps(model));

    expect(state.message.status).toBe("failed");
    expect(state.message.errorCode).toBe("assistant.credit_exhausted");
    expect(calls).toHaveLength(1);
    expect(state.usage).toHaveLength(0);
  });

  it("fails with model_no_tools when the model cannot call tools", async () => {
    const { model } = mockModel([
      { error: new UnsupportedFunctionalityError({ functionality: "tools" }) },
    ]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(state.message.status).toBe("failed");
    expect(state.message.errorCode).toBe("assistant.model_no_tools");
  });

  it("sends the last allowed request with tool choice none and the step-limit note, and keeps its answer", async () => {
    const steps: Step[] = Array.from({ length: MAX_ITERATIONS - 1 }, (_, i) =>
      toolStep(i)
    );
    steps.push({ text: ["Temuan sejauh ini: ..."], finish: "stop" });
    const { model, calls } = mockModel(steps);

    await runTurn(MESSAGE_ID, deps(model));

    expect(calls).toHaveLength(MAX_ITERATIONS);
    expect(calls.slice(0, -1).map((c) => c.toolChoice)).toEqual(
      Array(MAX_ITERATIONS - 1).fill({ type: "auto" })
    );
    const last = calls.at(-1)!;
    expect(last.toolChoice).toEqual({ type: "none" });
    // Same tools, so the cached tools + system prefix still holds.
    expect(last.tools).toEqual(calls[0]?.tools);
    const lastMessages = conversationOf(last);
    expect(lastMessages.at(-2)?.role).toBe("tool");
    expect(lastMessages.at(-1)).toEqual({
      role: "user",
      content: [{ type: "text", text: STEP_LIMIT_NOTE }],
    });
    // Only the request after the last tool results carries the note.
    expect(conversationOf(calls.at(-2)).at(-1)?.role).toBe("tool");

    expect(state.toolCalls).toHaveLength(MAX_ITERATIONS - 1);
    expect(state.message.status).toBe("done");
    expect(state.message.content).toBe("Temuan sejauh ini: ...");
  });

  it("fails with daily_cap_reached before any request once the cap is spent", async () => {
    const { model, calls } = mockModel([]);
    await runTurn(MESSAGE_ID, deps(model, { spentToday: async () => 1.5 }));
    expect(calls).toHaveLength(0);
    expect(state.message.status).toBe("failed");
    expect(state.message.errorCode).toBe("assistant.daily_cap_reached");
  });

  it("re-checks the cap before each request and sends one final answer-only request once it is reached", async () => {
    const { model, calls } = mockModel([
      toolStep(1),
      { text: ["Jawaban dengan temuan yang ada"], finish: "stop" },
    ]);
    // Under the cap at the start; over it once the first response is metered.
    const spentToday = vi.fn(async () => spentSoFar());
    await runTurn(MESSAGE_ID, deps(model, { spentToday }));
    expect(calls).toHaveLength(2);
    expect(spentToday).toHaveBeenCalledTimes(2);
    expect(spentToday).toHaveBeenCalledWith(USER_ID, expect.any(Date));
    expect(calls[0]?.toolChoice).toEqual({ type: "auto" });
    expect(calls[1]?.toolChoice).toEqual({ type: "none" });
    expect(calls[1]?.tools).toEqual(calls[0]?.tools);
    const messages = conversationOf(calls[1]);
    expect(messages.at(-2)?.role).toBe("tool");
    expect(messages.at(-1)).toEqual({
      role: "user",
      content: [{ type: "text", text: DAILY_CAP_NOTE }],
    });
    expect(state.toolCalls).toHaveLength(1);
    // Both requests are metered.
    expect(state.usage).toHaveLength(2);
    expect(state.message.status).toBe("done");
    expect(state.message.content).toBe("Jawaban dengan temuan yang ada");
  });

  it("fails with daily_cap_reached when the final capped request still asks for tools, without running them", async () => {
    const { model, calls } = mockModel([
      toolStep(1),
      toolStep(2),
      { text: ["never sent"], finish: "stop" },
    ]);
    const spentToday = vi.fn(async () => spentSoFar());
    await runTurn(MESSAGE_ID, deps(model, { spentToday }));
    expect(calls).toHaveLength(2);
    expect(state.toolCalls).toHaveLength(1);
    expect(state.message.status).toBe("failed");
    expect(state.message.errorCode).toBe("assistant.daily_cap_reached");
  });

  it("stops after 25 requests and fails with too_many_steps", async () => {
    const steps = Array.from({ length: MAX_ITERATIONS + 1 }, (_, i) =>
      toolStep(i)
    );
    const { model, calls } = mockModel(steps);

    await runTurn(MESSAGE_ID, deps(model));

    expect(MAX_ITERATIONS).toBe(25);
    expect(calls).toHaveLength(MAX_ITERATIONS);
    // The last request's tool calls are not run.
    expect(state.toolCalls).toHaveLength(MAX_ITERATIONS - 1);
    expect(state.usage).toHaveLength(MAX_ITERATIONS);
    expect(state.message.status).toBe("failed");
    expect(state.message.errorCode).toBe("assistant.too_many_steps");
    expect(state.message.content).toBe("");
  });

  it("fails the turn when a tool call cannot be audited", async () => {
    state.recordToolCallFails = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model, calls } = mockModel([
      toolStep(1),
      { text: ["never sent"], finish: "stop" },
    ]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(calls).toHaveLength(1);
    expect(state.message.status).toBe("failed");
    expect(state.message.errorCode).toBe("assistant.failed");
    // The step that asked for the tool is still metered.
    expect(state.usage).toHaveLength(1);
    expect(state.usage[0]).toMatchObject({
      estimated: false,
      inputTokens: 1000,
    });
    // The original error is logged, never sent to the model.
    expect(
      error.mock.calls.some((args) =>
        args.some((a) => a instanceof Error && a.message === "db down")
      )
    ).toBe(true);
    error.mockRestore();
  });

  it("publishes text deltas before the turn ends", async () => {
    const sink = published();
    const { model } = mockModel([
      { text: ["Iuran ", "dihitung ", "per bulan"], finish: "stop" },
    ]);
    await runTurn(
      MESSAGE_ID,
      deps(model, { publishStream: sink.publishStream })
    );
    await sink.closed;
    const firstDelta = sink.ordered.find((c) => c.chunk.type === "text-delta");
    expect(firstDelta).toBeDefined();
    expect(state.finishOrder).toHaveLength(1);
    expect(firstDelta?.at).toBeLessThan(state.finishOrder[0] as number);
  });

  it("a failing publisher does not fail the turn", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model } = mockModel([
      { text: ["Iuran ", "dihitung ", "per bulan"], finish: "stop" },
    ]);
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        publishStream: () => Promise.reject(new Error("valkey down")),
      })
    );
    // Logged, never thrown.
    expect(
      error.mock.calls.some((args) =>
        args.some((a) => a instanceof Error && a.message === "valkey down")
      )
    ).toBe(true);
    expect(state.finished).toHaveLength(1);
    expect(state.finished[0]).toMatchObject({
      status: "done",
      content: "Iuran dihitung per bulan",
    });
    expect(state.finished[0]?.parts).toContainEqual(
      expect.objectContaining({
        type: "text",
        text: "Iuran dihitung per bulan",
      })
    );
    expect(state.message.status).toBe("done");
    error.mockRestore();
  });

  it("closes the published stream with finish when the chat is deleted mid-turn", async () => {
    const sink = published();
    const { model } = mockModel([
      toolStep(1),
      { text: ["never sent"], finish: "stop" },
    ]);
    const executeTool = vi.fn(async () => {
      // The user deletes the chat while the tool runs.
      state.gone = true;
      return { ok: true as const, data: { files: [] }, meta: { paths: [] } };
    });
    await runTurn(
      MESSAGE_ID,
      deps(model, { executeTool, publishStream: sink.publishStream })
    );
    await sink.closed;
    expect(sink.ended).toBe(true);
    expect(sink.chunks.at(-1)).toEqual({
      type: "finish",
      messageMetadata: { status: "failed", errorCode: "assistant.stopped" },
    });
    expect(sink.chunks.filter((c) => c.type === "finish")).toHaveLength(1);
  });

  it("stop ends the published stream", async () => {
    const sink = published();
    const { model } = mockModel([
      { text: ["Iuran ", "dihitung ", "per bulan"], finish: "stop" },
    ]);
    const { saveParts } = await import("@/lib/assistant/turn-store");
    // The user presses Stop while the text streams.
    vi.mocked(saveParts).mockImplementationOnce(async () => {
      state.message.status = "failed";
      state.message.errorCode = "assistant.stopped";
      return false;
    });
    await runTurn(
      MESSAGE_ID,
      deps(model, { publishStream: sink.publishStream })
    );
    await sink.closed;
    expect(sink.ended).toBe(true);
    expect(sink.chunks.some((c) => c.type === "text-delta")).toBe(true);
    expect(sink.chunks.at(-1)).toEqual({
      type: "finish",
      messageMetadata: { status: "failed", errorCode: "assistant.stopped" },
    });
  });

  it("stops quietly, without a request, when the chat was deleted before the turn started writing", async () => {
    state.gone = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model, calls } = mockModel([{ text: ["never"], finish: "stop" }]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(calls).toHaveLength(0);
    expect(state.finishes).toBe(0);
    expect(state.usage).toHaveLength(0);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("stops quietly when the chat is deleted while a tool runs: no more requests, writes or errors", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model, calls } = mockModel([
      toolStep(1),
      { text: ["never sent"], finish: "stop" },
    ]);
    const executeTool = vi.fn(async () => {
      // The user deletes the chat while the tool runs.
      state.gone = true;
      return { ok: true as const, data: { files: [] }, meta: { paths: [] } };
    });
    await runTurn(MESSAGE_ID, deps(model, { executeTool }));
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(state.toolCalls).toHaveLength(0);
    expect(state.finishes).toBe(0);
    // The request already made is still metered (cost history).
    expect(state.usage).toHaveLength(1);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("stops quietly when the chat is deleted while the answer streams", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model, calls } = mockModel([
      { text: ["Iuran ", "dihitung ", "per bulan"], finish: "stop" },
    ]);
    const { saveParts } = await import("@/lib/assistant/turn-store");
    vi.mocked(saveParts).mockImplementationOnce(async () => {
      state.gone = true;
      return false;
    });
    await runTurn(MESSAGE_ID, deps(model));
    expect(calls).toHaveLength(1);
    expect(state.finishes).toBe(0);
    expect(state.contentWrites).toEqual([]);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("stops at the next write while a tool runs when the answer is stopped", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model, calls } = mockModel([
      toolStep(1),
      { text: ["never sent"], finish: "stop" },
    ]);
    const executeTool = vi.fn(async () => {
      // The user presses Stop while the tool runs.
      state.message.status = "failed";
      state.message.errorCode = "assistant.stopped";
      return { ok: true as const, data: { files: [] }, meta: { paths: [] } };
    });
    await runTurn(MESSAGE_ID, deps(model, { executeTool }));
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(state.toolCalls).toHaveLength(0);
    expect(state.finishes).toBe(0);
    expect(state.usage).toHaveLength(1);
    expect(state.message).toMatchObject({
      status: "failed",
      errorCode: "assistant.stopped",
    });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("meters the in-flight request once when stopped while text streams", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model, calls } = mockModel([
      {
        text: ["Iuran ", "dihitung ", "per bulan"],
        finish: "stop",
        usage: NO_USAGE,
      },
    ]);
    const { saveParts } = await import("@/lib/assistant/turn-store");
    vi.mocked(saveParts).mockImplementationOnce(async () => {
      state.message.status = "failed";
      state.message.errorCode = "assistant.stopped";
      return false;
    });
    await runTurn(MESSAGE_ID, deps(model));
    expect(calls).toHaveLength(1);
    expect(state.finishes).toBe(0);
    expect(state.usage).toHaveLength(1);
    expect(state.usage[0]).toMatchObject({
      messageId: MESSAGE_ID,
      estimated: true,
    });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("marks a stopped answer's partial text in the next turn's history", async () => {
    const { model, calls } = mockModel([{ text: ["Ok"], finish: "stop" }]);
    const context = envContext("Dev 1", "env-1");
    state.turn = {
      ...baseTurn(),
      history: [
        {
          role: "user",
          content: "Q1",
          status: "done",
          context,
          files: [],
        },
        {
          role: "assistant",
          content: "Half an ans",
          status: "failed",
          errorCode: "assistant.stopped",
          context: null,
          files: [],
        },
        {
          role: "user",
          content: "Q2",
          status: "done",
          context,
          files: [],
        },
        {
          role: "assistant",
          content: "Cut by a crash",
          status: "failed",
          errorCode: "assistant.interrupted",
          context: null,
          files: [],
        },
        {
          role: "user",
          content: "Q3",
          status: "done",
          context,
          files: [],
        },
      ],
    };
    await runTurn(MESSAGE_ID, deps(model));
    const assistantTexts = conversationOf(calls[0])
      .filter((m) => m.role === "assistant")
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : m.content.map((p) => ("text" in p ? p.text : "")).join("")
      );
    expect(assistantTexts).toEqual([
      "Half an ans\n\n(Stopped by the user before the answer was finished.)",
      "Cut by a crash",
    ]);
  });

  it("counts the reasoning of a stopped request in its estimate", async () => {
    const { model } = mockModel([
      {
        reasoning: ["x".repeat(300)],
        text: ["abc"],
        finish: "stop",
        usage: NO_USAGE,
      },
    ]);
    const { saveParts } = await import("@/lib/assistant/turn-store");
    vi.mocked(saveParts).mockImplementationOnce(async () => {
      state.message.status = "failed";
      state.message.errorCode = "assistant.stopped";
      return false;
    });
    await runTurn(MESSAGE_ID, deps(model));
    expect(state.usage).toHaveLength(1);
    // 300 reasoning + 3 text characters.
    expect(state.usage[0]).toMatchObject({
      estimated: true,
      outputTokens: Math.ceil(303 / CHARS_PER_TOKEN),
    });
  });

  it("fails with not_configured when the runtime is missing or its key cannot be decrypted", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model, calls } = mockModel([]);
    await runTurn(MESSAGE_ID, deps(model, { loadRuntime: async () => null }));
    expect(state.message.errorCode).toBe("assistant.not_configured");

    state.message = {
      status: "queued",
      content: "",
      errorCode: null,
      sources: null,
    };
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        loadRuntime: async () => {
          throw new Error("Unsupported state or unable to authenticate data");
        },
      })
    );
    expect(state.message.status).toBe("failed");
    expect(state.message.errorCode).toBe("assistant.not_configured");
    expect(calls).toHaveLength(0);
    error.mockRestore();
  });

  it("fails with refused when the provider's content filter stops the answer", async () => {
    const { model } = mockModel([
      { text: ["Mulai"], finish: "content-filter" },
    ]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(state.message.errorCode).toBe("assistant.refused");
    expect(state.message.content).toBe("Mulai");
    expect(state.usage).toHaveLength(1);
  });

  it("fails a truncated answer", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { model } = mockModel([{ text: ["Pot"], finish: "length" }]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(state.message.errorCode).toBe("assistant.failed");
    expect(state.message.content).toBe("Pot");
    error.mockRestore();
  });

  it("names unavailable components and still runs the turn", async () => {
    const { model, calls } = mockModel([{ text: ["ok"], finish: "stop" }]);
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        ensureSnapshot: async () => {
          throw new SnapshotUnavailableError("unsupported-forge");
        },
      })
    );
    const note = sourceNoteOf(calls[0]);
    expect(note).toContain("unavailable: unsupported-forge");
    expect(note).toContain("No source code is available");
    expect(state.message.status).toBe("done");
    expect(state.message.sources).toEqual([{ ...SOURCE, commitSha: null }]);
  });

  it("reads the running commits when the question names an environment", async () => {
    const resolveSources = vi.fn(async () => [SOURCE]);
    const resolveProjectSources = vi.fn(async () => [PROJECT_SOURCE]);
    const { model, calls } = mockModel([{ text: ["ok"], finish: "stop" }]);
    await runTurn(
      MESSAGE_ID,
      deps(model, { resolveSources, resolveProjectSources })
    );
    expect(resolveSources).toHaveBeenCalledExactlyOnceWith("env-1");
    expect(resolveProjectSources).not.toHaveBeenCalled();
    const note = sourceNoteOf(calls[0]);
    expect(note).toContain("Environment: Dev 1");
    expect(note).not.toContain("Source: project branches");
    expect(note).toContain(
      "- backend: repo acme/acme-membership, commit abcdef1234, deployed at"
    );
    expect(state.message.sources).toEqual([SOURCE]);
  });

  it("reads the project branches when the question names no environment", async () => {
    state.turn = { ...baseTurn(), context: PROJECT_CONTEXT };
    const resolveSources = vi.fn(async () => [SOURCE]);
    const resolveProjectSources = vi.fn(async () => [PROJECT_SOURCE]);
    const ensureSnapshot = vi.fn(async () => ({
      dir: "/cache/acme__acme-membership/9999999999cccc",
      commitSha: "9999999999cccc",
      withheld: 0,
    }));
    const { model, calls } = mockModel([{ text: ["ok"], finish: "stop" }]);
    await runTurn(
      MESSAGE_ID,
      deps(model, { resolveSources, resolveProjectSources, ensureSnapshot })
    );
    expect(resolveProjectSources).toHaveBeenCalledExactlyOnceWith("project-1");
    expect(resolveSources).not.toHaveBeenCalled();
    expect(ensureSnapshot).toHaveBeenCalledWith(PROJECT_SOURCE);
    const note = sourceNoteOf(calls[0]);
    expect(note).toContain("Source: project branches");
    expect(note).not.toContain("Environment:");
    expect(note).toContain(
      "- backend: repo acme/acme-membership, commit 9999999999, branch kestrel/development head"
    );
    // The commit read is stored, so the answer stays reproducible.
    expect(state.message.sources).toEqual([
      { ...PROJECT_SOURCE, commitSha: "9999999999cccc" },
    ]);
    expect(state.message.status).toBe("done");
  });

  it("passes the user's role, title, timezone and gaps into the cached system message", async () => {
    state.turn = {
      ...baseTurn(),
      userTitle: "QA Lead",
      timeZone: "Asia/Makassar",
    };
    const { model, calls } = mockModel([{ text: ["ok"], finish: "stop" }]);
    await runTurn(MESSAGE_ID, deps(model));
    const [cached, volatile] = calls[0]?.prompt ?? [];
    expect(cached?.role).toBe("system");
    const text = String(cached?.content);
    expect(text).toContain("Asia/Makassar");
    expect(text).toContain("QA Lead");
    expect(text).toContain("tests the systems");
    // A qa viewer has no servers or activity log; it queries databases
    // through the DB client (database:query).
    expect(text).not.toContain("no database tools");
    expect(text).toContain("no server access");
    expect(text).toContain("no activity log access");
    expect(text).not.toContain("no project data");
    expect(volatile?.role).toBe("system");
    expect(String(volatile?.content)).toContain("(Asia/Makassar)");
  });

  it("keeps the cached system message identical whatever the question's source", async () => {
    const cachedOf = async (turn: TurnContext) => {
      state.turn = turn;
      state.message = {
        status: "queued",
        content: "",
        errorCode: null,
        sources: null,
      };
      const { model, calls } = mockModel([{ text: ["ok"], finish: "stop" }]);
      await runTurn(MESSAGE_ID, deps(model));
      return calls[0]?.prompt[0];
    };
    const environment = await cachedOf(baseTurn());
    const project = await cachedOf({
      ...baseTurn(),
      context: PROJECT_CONTEXT,
    });
    const auto = await cachedOf(autoTurn());
    expect(environment).toMatchObject({ providerOptions: CACHE });
    expect(project).toEqual(environment);
    expect(auto).toEqual(environment);
    expect(String(project?.content)).not.toContain("Dev 1");
    expect(String(project?.content)).not.toContain("kestrel/development");
  });

  it("replays the earlier messages byte-identically whatever the new question's source", async () => {
    const history: TurnContext["history"] = [
      {
        role: "user",
        content: "Di Dev 1?",
        status: "done",
        context: envContext("Dev 1"),
        files: [],
      },
      {
        role: "assistant",
        content: "Jawab 1",
        status: "done",
        context: null,
        files: [],
      },
      {
        role: "user",
        content: "Di branch?",
        status: "done",
        context: PROJECT_CONTEXT,
        files: [],
      },
      {
        role: "assistant",
        content: "Jawab 2",
        status: "done",
        context: null,
        files: [],
      },
      {
        role: "user",
        content: "Lalu?",
        status: "done",
        context: PROJECT_CONTEXT,
        files: [],
      },
    ];
    const promptOf = async (turn: TurnContext) => {
      state.turn = turn;
      state.message = {
        status: "queued",
        content: "",
        errorCode: null,
        sources: null,
      };
      const { model, calls } = mockModel([{ text: ["ok"], finish: "stop" }]);
      await runTurn(MESSAGE_ID, deps(model));
      return calls[0]?.prompt ?? [];
    };
    const environment = await promptOf({ ...baseTurn(), history });
    const project = await promptOf({
      ...baseTurn(),
      history,
      context: PROJECT_CONTEXT,
    });
    // Everything before the new question: both system messages and the
    // replayed turns.
    expect(project.slice(0, -1)).toEqual(environment.slice(0, -1));
    expect(project.length).toBe(environment.length);
    expect(project.at(-1)).not.toEqual(environment.at(-1));
  });

  it("fails with environment_gone when the question's environment was deleted", async () => {
    state.turn = {
      ...baseTurn(),
      context: { kind: "gone", of: "environment", label: "Dev 1" },
    };
    const resolveSources = vi.fn(async () => [SOURCE]);
    const resolveProjectSources = vi.fn(async () => [PROJECT_SOURCE]);
    const { model, calls } = mockModel([]);
    await runTurn(
      MESSAGE_ID,
      deps(model, { resolveSources, resolveProjectSources })
    );
    expect(calls).toHaveLength(0);
    expect(resolveSources).not.toHaveBeenCalled();
    expect(resolveProjectSources).not.toHaveBeenCalled();
    expect(state.message.status).toBe("failed");
    expect(state.message.errorCode).toBe("assistant.environment_gone");
    expect(state.usage).toEqual([]);
  });

  it.each([
    ["a pinned project", PROJECT_CONTEXT],
    ["an environment", envContext("Dev 1", "env-1")],
  ])(
    "fails with context_gone when the user lost %s's project after sending",
    async (_label, context) => {
      state.turn = { ...baseTurn(), context };
      const resolveSources = vi.fn(async () => [SOURCE]);
      const resolveProjectSources = vi.fn(async () => [PROJECT_SOURCE]);
      const { model, calls } = mockModel([]);
      await runTurn(
        MESSAGE_ID,
        deps(model, {
          resolveSources,
          resolveProjectSources,
          loadViewer: async () => ({
            userId: USER_ID,
            orgRole: "qa",
            projectIds: ["another-project"],
            canManageKnowledge: false,
            scope: {
              userId: USER_ID,
              orgRole: "qa",
              projectRoles: { "another-project": "qa" },
              seesAllProjects: false,
            },
          }),
        })
      );
      expect(calls).toHaveLength(0);
      expect(resolveSources).not.toHaveBeenCalled();
      expect(resolveProjectSources).not.toHaveBeenCalled();
      expect(state.message.status).toBe("failed");
      expect(state.message.errorCode).toBe("assistant.context_gone");
      expect(state.usage).toEqual([]);
    }
  );

  it("fails with context_gone when the pinned project is no longer listed", async () => {
    state.turn = { ...baseTurn(), context: PROJECT_CONTEXT };
    const { model, calls } = mockModel([]);
    await runTurn(MESSAGE_ID, deps(model, { loadProjects: async () => [] }));
    expect(calls).toHaveLength(0);
    expect(state.message.errorCode).toBe("assistant.context_gone");
  });

  it("fails with context_gone when the pinned project was deleted", async () => {
    state.turn = {
      ...baseTurn(),
      context: { kind: "gone", of: "project", label: "Kestrel Membership" },
    };
    const resolveProjectSources = vi.fn(async () => [PROJECT_SOURCE]);
    const { model, calls } = mockModel([]);
    await runTurn(MESSAGE_ID, deps(model, { resolveProjectSources }));
    expect(calls).toHaveLength(0);
    expect(resolveProjectSources).not.toHaveBeenCalled();
    expect(state.message.errorCode).toBe("assistant.context_gone");
  });

  it("sends pinned questions the Stage 2 tools, without list_projects or a project argument", async () => {
    const loadProjects = vi.fn(async () => PROJECTS);
    const { model, calls } = mockModel([{ text: ["ok"], finish: "stop" }]);
    await runTurn(MESSAGE_ID, deps(model, { loadProjects }));
    const tools = toolsOf(calls[0]) as Array<{
      name: string;
      inputSchema: { properties: Record<string, unknown> };
    }>;
    expect(tools.map((t) => t.name)).not.toContain("list_projects");
    // The Stage 2 tools; Menara tools that follow may name a project.
    for (const t of tools.slice(0, 7))
      expect(t.inputSchema.properties).not.toHaveProperty("project");
    expect(tools.slice(7).map((t) => t.name)).toContain("list_environments");
    // Once, for the pinned project's key and url.
    expect(loadProjects).toHaveBeenCalledOnce();
  });

  it.each([envContext("Dev 1", "env-1"), PROJECT_CONTEXT])(
    "links the pinned project in the note of a $kind question",
    async (context) => {
      state.turn = { ...baseTurn(), context };
      const { model, calls } = mockModel([{ text: ["ok"], finish: "stop" }]);
      await runTurn(MESSAGE_ID, deps(model));
      expect(sourceNoteOf(calls[0])).toContain(
        `Project: [Kestrel Membership (KST)](${instanceOrigin()}/KST)\n`
      );
    }
  );

  it("probes at most 10 environments live in a turn; a hung probe reads unknown and the turn goes on", async () => {
    state.turn = autoTurn();
    const envs = Array.from({ length: 15 }, (_, i) => ({
      id: `env-${i}`,
      projectId: "project-1",
      key: "KST",
      name: `Env ${i}`,
      slug: `env-${i}`,
      kind: null,
      url: null,
      ownerId: null,
      serviceRoles: ["backend"],
    }));
    const getServiceStatuses = vi.fn(async (_scope: unknown, id: string) =>
      id === "env-0"
        ? new Promise<never>(() => {})
        : [{ role: "backend", state: "running", raw: "" }]
    );
    const calls15 = envs.map((e, i) => ({
      id: `tu_${i}`,
      name: "get_environment_status",
      input: { environment: `kst/${e.slug}` },
    }));
    const { model, calls } = mockModel([
      { toolCalls: calls15, finish: "tool-calls" },
      { text: ["Semua berjalan"], finish: "stop" },
    ]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        executeTool: undefined,
        probeTimeoutMs: 20,
        dataCores: {
          listEnvironments: async () => envs,
          getServiceStatuses,
          getEnvironmentRunning: async () => ({ items: [] }),
          getDeployLockState: async () => ({ lock: null, heldCount: 0 }),
          getEnvironmentKpis: async () => ({
            lastBackup: null,
            lastRestore: null,
            lastMock: null,
            totalRuns7d: 0,
            successRate7d: null,
            prevTotalRuns7d: 0,
            dailyRuns: [],
          }),
        },
      })
    );
    error.mockRestore();
    expect(getServiceStatuses).toHaveBeenCalledTimes(10);
    expect(state.message.status).toBe("done");
    expect(state.message.content).toBe("Semua berjalan");
    expect(state.toolCalls).toHaveLength(15);
    const checked = state.toolCalls.map((c) => c.resultMeta.checked);
    expect(checked.filter((c) => c === true)).toHaveLength(10);
    expect(checked.filter((c) => c === false)).toHaveLength(5);
    expect(
      state.toolCalls.find((c) => c.input.environment === "kst/env-0")
        ?.resultMeta
    ).toEqual({ project: "KST", environment: "KST/env-0", checked: true });
    // What the model read back: the hung probe is unknown.
    const results = conversationOf(calls[1])
      .filter((m) => m.role === "tool")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .map((part) =>
        "output" in part && part.output.type === "text"
          ? JSON.parse(part.output.value)
          : null
      );
    expect(results[0]).toMatchObject({
      environment: "KST/env-0",
      checked: true,
      services: [{ role: "backend", state: "unknown" }],
    });
    expect(
      results.filter((r) => r?.checked === false && r.reason === "limit")
    ).toHaveLength(5);
  });

  it("lists only the visible projects in an automatic question's note and in list_projects", async () => {
    state.turn = autoTurn();
    const resolveSources = vi.fn(async () => [SOURCE]);
    const resolveProjectSources = vi.fn(sourcesOfProject);
    const ensureSnapshot = vi.fn(snapshotOf);
    const { model, calls } = mockModel([
      {
        toolCalls: [{ id: "tu_1", name: "list_projects", input: {} }],
        finish: "tool-calls",
      },
      { text: ["ok"], finish: "stop" },
    ]);
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        resolveSources,
        resolveProjectSources,
        ensureSnapshot,
        loadProjects: async () => PROJECTS,
        executeTool: undefined,
      })
    );
    const note = sourceNoteOf(calls[0]);
    expect(note).toContain("Context: automatic");
    expect(note).toContain(
      `- KST — Kestrel Membership (Acme) — ${instanceOrigin()}/KST\n- OSP — Osprey — ${instanceOrigin()}/OSP — no source code`
    );
    expect(note).not.toContain("SEC");
    expect(note).not.toContain("Secret Ledger");
    expect(toolsOf(calls[0]).map((t) => t.name)).toContain("list_projects");
    const listed = JSON.stringify(calls[1]?.prompt);
    expect(listed).toContain("Kestrel Membership");
    expect(listed).toContain('\\"group\\":\\"Acme\\"');
    expect(listed).toContain('\\"hasSources\\":false');
    expect(listed).toContain('\\"components\\":[\\"backend\\"]');
    expect(listed).not.toContain("Secret Ledger");
    expect(resolveProjectSources).not.toHaveBeenCalledWith("project-secret");
    expect(resolveSources).not.toHaveBeenCalled();
    // Listing reads no code.
    expect(ensureSnapshot).not.toHaveBeenCalled();
    expect(state.message.sources).toEqual([]);
    expect(state.message.status).toBe("done");
  });

  it("refuses an invisible project and loads a visible one's snapshots once per turn", async () => {
    state.turn = autoTurn();
    const resolveProjectSources = vi.fn(sourcesOfProject);
    const ensureSnapshot = vi.fn(snapshotOf);
    const read = (id: string, project: string) => ({
      id,
      name: "read_file",
      input: {
        project,
        path: "backend/src/Iuran.java",
        start_line: null,
        end_line: null,
      },
    });
    const { model, calls } = mockModel([
      {
        toolCalls: [
          read("tu_1", "SEC"),
          read("tu_2", "KST"),
          read("tu_3", "KST"),
        ],
        finish: "tool-calls",
      },
      { toolCalls: [read("tu_4", "KST")], finish: "tool-calls" },
      { text: ["ok"], finish: "stop" },
    ]);
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        resolveProjectSources,
        ensureSnapshot,
        loadProjects: async () => PROJECTS,
        executeTool: undefined,
      })
    );
    expect(resolveProjectSources).toHaveBeenCalledExactlyOnceWith("project-1");
    expect(ensureSnapshot).toHaveBeenCalledExactlyOnceWith(PROJECT_SOURCE);
    expect(JSON.stringify(calls[1]?.prompt)).toContain(
      "Unknown project SEC. Call list_projects."
    );
    expect(state.toolCalls.map((c) => c.resultMeta.project)).toEqual([
      "SEC",
      "KST",
      "KST",
      "KST",
    ]);
    // The answer's sources are the projects actually opened.
    expect(state.message.sources).toEqual([
      {
        ...PROJECT_SOURCE,
        commitSha: "kst0000000001",
        projectKey: "KST",
        projectName: "Kestrel Membership",
        opened: true,
      },
    ]);
    expect(state.message.status).toBe("done");
  });

  it("loads list_projects' components at most 4 projects at a time", async () => {
    state.turn = autoTurn();
    const many = Array.from({ length: 10 }, (_, i) => ({
      id: `project-${i + 1}`,
      key: `P${i + 1}`,
      name: `Project ${i + 1}`,
      group: null,
      description: null,
      hasSources: true,
    }));
    let inFlight = 0;
    let peak = 0;
    const resolveProjectSources = vi.fn(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return [PROJECT_SOURCE];
    });
    const { model, calls } = mockModel([
      {
        toolCalls: [{ id: "tu_1", name: "list_projects", input: {} }],
        finish: "tool-calls",
      },
      { text: ["ok"], finish: "stop" },
    ]);
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        resolveProjectSources,
        loadProjects: async () => many,
        loadViewer: async () => ({
          userId: USER_ID,
          orgRole: "admin",
          projectIds: "all",
          canManageKnowledge: true,
          scope: {
            userId: USER_ID,
            orgRole: "admin",
            projectRoles: {},
            seesAllProjects: true,
          },
        }),
        executeTool: undefined,
      })
    );
    expect(resolveProjectSources).toHaveBeenCalledTimes(10);
    expect(peak).toBeLessThanOrEqual(4);
    const listed = JSON.stringify(calls[1]?.prompt);
    expect(listed).toContain("Project 10");
    expect(state.message.status).toBe("done");
  });

  it("retries a project whose sources failed to load earlier in the turn", async () => {
    state.turn = autoTurn();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const resolveProjectSources = vi
      .fn(sourcesOfProject)
      .mockRejectedValueOnce(new Error("db blip"));
    const read = (id: string) => ({
      id,
      name: "read_file",
      input: {
        project: "KST",
        path: "backend/src/Iuran.java",
        start_line: null,
        end_line: null,
      },
    });
    const { model, calls } = mockModel([
      { toolCalls: [read("tu_1")], finish: "tool-calls" },
      { toolCalls: [read("tu_2")], finish: "tool-calls" },
      { text: ["ok"], finish: "stop" },
    ]);
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        resolveProjectSources,
        ensureSnapshot: snapshotOf,
        loadProjects: async () => PROJECTS,
        executeTool: undefined,
      })
    );
    spy.mockRestore();
    expect(JSON.stringify(calls[1]?.prompt)).toContain(
      "read_file failed unexpectedly"
    );
    expect(resolveProjectSources).toHaveBeenCalledTimes(2);
    expect(state.message.sources).toEqual([
      {
        ...PROJECT_SOURCE,
        commitSha: "kst0000000001",
        projectKey: "KST",
        projectName: "Kestrel Membership",
        opened: true,
      },
    ]);
    expect(state.message.status).toBe("done");
  });

  it("lists a project's sources once when writing them failed and the load was retried", async () => {
    state.turn = autoTurn();
    state.sourceWriteFailures = 1;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const read = (id: string, project: string) => ({
      id,
      name: "read_file",
      input: {
        project,
        path: "backend/src/Iuran.java",
        start_line: null,
        end_line: null,
      },
    });
    const { model, calls } = mockModel([
      { toolCalls: [read("tu_1", "KST")], finish: "tool-calls" },
      { toolCalls: [read("tu_2", "KST")], finish: "tool-calls" },
      { toolCalls: [read("tu_3", "OSP")], finish: "tool-calls" },
      { text: ["ok"], finish: "stop" },
    ]);
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        resolveProjectSources: sourcesOfProject,
        ensureSnapshot: snapshotOf,
        loadProjects: async () => PROJECTS,
        executeTool: undefined,
      })
    );
    spy.mockRestore();
    expect(JSON.stringify(calls[1]?.prompt)).toContain(
      "read_file failed unexpectedly"
    );
    expect(state.message.sources).toEqual([
      {
        ...PROJECT_SOURCE,
        commitSha: "kst0000000001",
        projectKey: "KST",
        projectName: "Kestrel Membership",
        opened: true,
      },
      {
        ...OSP_SOURCE,
        commitSha: "osp0000000001",
        projectKey: "OSP",
        projectName: "Osprey",
        opened: true,
      },
    ]);
    expect(state.message.status).toBe("done");
  });

  it("keeps the sources of two projects apart when they share a component key", async () => {
    state.turn = autoTurn();
    const read = (id: string, project: string) => ({
      id,
      name: "list_files",
      input: { project, glob: "backend/**" },
    });
    const executeTool = vi.fn(realExecuteTool);
    const { model } = mockModel([
      { toolCalls: [read("tu_1", "KST")], finish: "tool-calls" },
      { toolCalls: [read("tu_2", "OSP")], finish: "tool-calls" },
      { text: ["ok"], finish: "stop" },
    ]);
    await runTurn(
      MESSAGE_ID,
      deps(model, {
        resolveProjectSources: sourcesOfProject,
        ensureSnapshot: snapshotOf,
        loadProjects: async () => PROJECTS,
        executeTool,
      })
    );
    expect(state.message.sources).toEqual([
      {
        ...PROJECT_SOURCE,
        commitSha: "kst0000000001",
        projectKey: "KST",
        projectName: "Kestrel Membership",
        opened: true,
      },
      {
        ...OSP_SOURCE,
        commitSha: "osp0000000001",
        projectKey: "OSP",
        projectName: "Osprey",
        opened: true,
      },
    ]);
    expect(state.toolCalls).toEqual([
      expect.objectContaining({
        tool: "list_files",
        input: { ...OWN_VERSION, project: "KST", glob: "backend/**" },
        resultMeta: expect.objectContaining({ project: "KST" }),
      }),
      expect.objectContaining({
        tool: "list_files",
        input: { ...OWN_VERSION, project: "OSP", glob: "backend/**" },
        resultMeta: expect.objectContaining({ project: "OSP" }),
      }),
    ]);
  });

  describe("reading another version", () => {
    const listFiles = (id: string, input: Record<string, unknown>) => ({
      id,
      name: "list_files",
      input: { glob: "backend/**", ...input },
    });
    const HEAD = "c".repeat(40);
    const versionDeps = {
      executeTool: undefined,
      resolveProjectSources: sourcesOfProject,
      ensureSnapshot: async (source: AssistantSource) => ({
        dir: "/nonexistent",
        commitSha: source.commitSha ?? "kst0000000001",
        withheld: 0,
      }),
      branchHead: async () => HEAD,
    };
    const onBranch = (name: string): AssistantSource => ({
      ...PROJECT_SOURCE,
      ref: name,
      commitSha: HEAD,
      version: { kind: "branch", name },
      opened: true,
    });
    const KST = { projectKey: "KST", projectName: "Kestrel Membership" };

    it("saves the versions a pinned question opened after its own", async () => {
      const { model, calls } = mockModel([
        {
          toolCalls: ["b1", "b2", "b3", "b4"].map((branch, i) =>
            listFiles(`tu_${i}`, { branch })
          ),
          finish: "tool-calls",
        },
        { text: ["ok"], finish: "stop" },
      ]);
      await runTurn(MESSAGE_ID, deps(model, versionDeps));
      expect(state.message.status).toBe("done");
      const sources = state.message.sources as AssistantSource[];
      expect(sources[0]).toEqual(SOURCE);
      // Its own counts: three more, not four.
      expect(sources).toHaveLength(4);
      expect(sources).toContainEqual(onBranch("b1"));
      expect(JSON.stringify(calls[1]?.prompt)).toContain("at most 4 versions");
      expect(state.toolCalls.map((c) => c.resultMeta.version)).toEqual(
        expect.arrayContaining(["b1", "b2", "b3", "b4"])
      );
    });

    it("lists the pinned environment once when a call names it", async () => {
      const { model, calls } = mockModel([
        {
          toolCalls: [
            { environment: "dev-1" },
            { branch: "b1" },
            { branch: "b2" },
            { branch: "b3" },
          ].map((input, i) => listFiles(`tu_${i}`, input)),
          finish: "tool-calls",
        },
        { text: ["ok"], finish: "stop" },
      ]);
      await runTurn(
        MESSAGE_ID,
        deps(model, {
          ...versionDeps,
          loadEnvironments: async () => [
            { id: "env-1", slug: "dev-1", name: "Dev 1" },
          ],
        })
      );
      expect(state.toolCalls.map((c) => c.resultMeta.version).sort()).toEqual([
        "b1",
        "b2",
        "b3",
        "dev-1",
      ]);
      expect(JSON.stringify(calls[1]?.prompt)).not.toContain("at most 4");
      const sources = state.message.sources as AssistantSource[];
      expect(sources).toHaveLength(4);
      expect(sources[0]).toEqual(SOURCE);
      expect(sources.slice(1)).toEqual(
        expect.arrayContaining(["b1", "b2", "b3"].map(onBranch))
      );
    });

    it("labels a pinned question's own version with its environment's slug", async () => {
      const { model } = mockModel([
        { toolCalls: [listFiles("tu_1", {})], finish: "tool-calls" },
        { text: ["ok"], finish: "stop" },
      ]);
      const labels: unknown[] = [];
      await runTurn(
        MESSAGE_ID,
        deps(model, {
          ...versionDeps,
          loadEnvironments: async () => [
            { id: "env-1", slug: "dev-1", name: "Dev 1" },
          ],
          executeTool: async (
            _name: string,
            _input: unknown,
            ctx: ToolContext
          ) => {
            if (ctx.mode !== "pinned") throw new Error("not pinned");
            const own = await ctx.versions.sources({});
            labels.push(own.ok && own.label.environment);
            return { ok: true, data: {}, meta: {} };
          },
        })
      );
      expect(labels).toEqual(["dev-1"]);
    });

    it("a pinned continuation keeps the stored versions and their count", async () => {
      const stored = ["b1", "b2", "b3"].map(onBranch);
      state.turn = {
        ...baseTurn(),
        continuation: pendingTurn(),
        storedSources: [{ ...SOURCE, commitSha: "0".repeat(40) }, ...stored],
      };
      const { model, calls } = mockModel([
        {
          toolCalls: [listFiles("tu_1", { branch: "b4" })],
          finish: "tool-calls",
        },
        { text: ["ok"], finish: "stop" },
      ]);
      await runTurn(MESSAGE_ID, deps(model, versionDeps));
      expect(state.message.status).toBe("done");
      expect(state.message.sources).toEqual([SOURCE, ...stored]);
      expect(JSON.stringify(calls[1]?.prompt)).toContain("at most 4 versions");
    });

    it("an automatic continuation keeps the projects opened before the pause", async () => {
      const stored = [
        { ...OSP_SOURCE, commitSha: "osp0000000001", projectKey: "OSP" },
        {
          ...PROJECT_SOURCE,
          commitSha: "kst0000000001",
          ...KST,
          opened: true as const,
        },
        { ...onBranch("b1"), ...KST },
        { ...onBranch("b2"), ...KST },
      ];
      state.turn = {
        ...autoTurn(),
        continuation: pendingTurn(),
        storedSources: stored,
      };
      const { model, calls } = mockModel([
        {
          toolCalls: [listFiles("tu_1", { project: "KST", branch: "b3" })],
          finish: "tool-calls",
        },
        {
          toolCalls: [listFiles("tu_2", { project: "KST", branch: "b4" })],
          finish: "tool-calls",
        },
        { text: ["ok"], finish: "stop" },
      ]);
      await runTurn(MESSAGE_ID, deps(model, versionDeps));
      expect(state.message.status).toBe("done");
      expect(state.message.sources).toEqual([
        ...stored,
        { ...onBranch("b3"), ...KST },
      ]);
      expect(JSON.stringify(calls[2]?.prompt)).toContain("at most 4 versions");
    });
  });

  it("rebuilds the history as text and skips empty failed answers", async () => {
    state.turn = {
      ...baseTurn(),
      history: [
        {
          role: "user",
          content: "Q1",
          status: "done",
          context: envContext("UAT"),
          files: [],
        },
        {
          role: "assistant",
          content: "A1",
          status: "done",
          context: null,
          files: [],
        },
        {
          role: "user",
          content: "Q2",
          status: "done",
          context: PROJECT_CONTEXT,
          files: [],
        },
        {
          role: "assistant",
          content: "",
          status: "failed",
          context: null,
          files: [],
        },
        {
          role: "user",
          content: "Q3",
          status: "done",
          context: envContext("Dev 1"),
          files: [],
        },
      ],
      // A malformed (pre-pair) entry is dropped.
      attachmentIds: ["KST-12:10001", "10002"],
    };
    const { model, calls } = mockModel([{ text: ["A3"], finish: "stop" }]);
    await runTurn(MESSAGE_ID, deps(model));
    const text = (t: string) => [{ type: "text", text: t }];
    // Earlier questions name the source they asked about, so the model
    // knows their answers may cite other commits.
    expect(conversationOf(calls[0])).toEqual([
      {
        role: "user",
        content: text("(Context: environment Kestrel Membership / UAT)\nQ1"),
      },
      { role: "assistant", content: text("A1") },
      {
        role: "user",
        content: text("(Context: project Kestrel Membership)\nQ2"),
      },
      {
        role: "user",
        content: [
          { type: "text", text: sourceNoteOf(calls[0]) },
          {
            type: "text",
            text: "Q3\n\n(Attachments ticked for this question, readable with read_attachment:\n- issue_key KST-12, attachment_id 10001)",
          },
        ],
      },
    ]);
    expect(sourceNoteOf(calls[0])).toMatch(/^# Context of this question\n/);
  });

  it("fails a redelivered turn that was already streaming as interrupted", async () => {
    state.turn = { ...baseTurn(), status: "streaming", content: "Sebagian" };
    state.message.status = "streaming";
    const { model, calls } = mockModel([]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(calls).toHaveLength(0);
    expect(state.message.status).toBe("failed");
    expect(state.message.errorCode).toBe("assistant.interrupted");
    expect(state.message.content).toBe("Sebagian");
  });

  it("clears a redelivered turn's stream id even when marking it fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { finishMessage, releaseStream } = await import(
      "@/lib/assistant/turn-store"
    );
    vi.mocked(releaseStream).mockClear();
    vi.mocked(finishMessage).mockRejectedValueOnce(new Error("db blip"));
    state.turn = { ...baseTurn(), status: "streaming", content: "Sebagian" };
    state.message.status = "streaming";
    await runTurn(MESSAGE_ID, deps(mockModel([]).model));
    expect(releaseStream).toHaveBeenCalledExactlyOnceWith(MESSAGE_ID);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("does nothing for a turn that is already finished", async () => {
    state.turn = { ...baseTurn(), status: "done" };
    state.message.status = "done";
    const { model, calls } = mockModel([]);
    await runTurn(MESSAGE_ID, deps(model));
    expect(calls).toHaveLength(0);
    expect(state.message.status).toBe("done");
  });
});

describe("classifyError", () => {
  const api = (statusCode: number | undefined, responseBody = "{}") =>
    new APICallError({
      message: "request failed",
      url: "https://api.example.invalid/v1",
      requestBodyValues: {},
      statusCode,
      responseBody,
    });

  it.each([
    ["401", api(401), "assistant.not_configured"],
    ["403", api(403), "assistant.not_configured"],
    [
      "400 naming the API key",
      api(400, '{"error":{"message":"API key not valid"}}'),
      "assistant.not_configured",
    ],
    ["402", api(402), "assistant.credit_exhausted"],
    [
      "400 credit balance",
      api(400, '{"message":"Your credit balance is too low"}'),
      "assistant.credit_exhausted",
    ],
    [
      "400 quota",
      api(400, '{"message":"quota exceeded for this key"}'),
      "assistant.credit_exhausted",
    ],
    [
      "429 insufficient_quota",
      api(
        429,
        '{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}'
      ),
      "assistant.credit_exhausted",
    ],
    [
      "429 credit balance",
      api(429, '{"message":"Your credit balance is too low"}'),
      "assistant.credit_exhausted",
    ],
    [
      "429 per-day quota",
      api(
        429,
        '{"error":{"details":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel"}]}}'
      ),
      "assistant.credit_exhausted",
    ],
    [
      "429 per-minute quota",
      api(
        429,
        '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. Please retry in 30s.","status":"RESOURCE_EXHAUSTED","details":[{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}]}}'
      ),
      "assistant.unavailable",
    ],
    [
      "429 billing wording only",
      api(429, '{"message":"check your plan and billing details"}'),
      "assistant.unavailable",
    ],
    [
      "429 rate limit",
      api(429, '{"message":"Rate limit reached"}'),
      "assistant.unavailable",
    ],
    ["500", api(500), "assistant.unavailable"],
    ["529", api(529), "assistant.unavailable"],
    ["no status (connection)", api(undefined), "assistant.unavailable"],
    [
      "stream error 529",
      new StreamProviderError({
        message: "Overloaded",
        statusCode: 529,
        isRetryable: true,
      }),
      "assistant.unavailable",
    ],
    [
      "retries exhausted",
      new RetryError({
        message: "x",
        reason: "maxRetriesExceeded",
        errors: [api(529)],
      }),
      "assistant.unavailable",
    ],
    [
      "unsupported tools",
      new UnsupportedFunctionalityError({ functionality: "tools" }),
      "assistant.model_no_tools",
    ],
    [
      "unsupported tool choice",
      new UnsupportedFunctionalityError({
        functionality: "tool choice type: none",
      }),
      "assistant.model_no_tools",
    ],
    [
      "400 tools unsupported",
      api(400, '{"error":"model does not support tools"}'),
      "assistant.model_no_tools",
    ],
    [
      "400 function calling unsupported",
      api(400, '{"message":"Function calling is not supported by this model"}'),
      "assistant.model_no_tools",
    ],
    [
      "400 tool use unsupported",
      api(400, '{"error":"this endpoint does not support tool use"}'),
      "assistant.model_no_tools",
    ],
    [
      "400 tool schema, not support",
      api(400, '{"message":"tools[0].input_schema: unsupported keyword"}'),
      "assistant.failed",
    ],
    [
      "unsupported other",
      new UnsupportedFunctionalityError({ functionality: "audio input" }),
      "assistant.failed",
    ],
    ["400 other", api(400, '{"message":"bad"}'), "assistant.failed"],
    ["plain error", new Error("boom"), "assistant.failed"],
    [
      "turn error",
      new TurnError("assistant.too_many_steps"),
      "assistant.too_many_steps",
    ],
  ])("%s", (_label, error, code) => {
    expect(classifyError(error)).toBe(code);
  });
});

describe("what is on screen", () => {
  const ISSUE = {
    kind: "issue",
    issueId: "issue-1",
    label: "ACME-12",
  } as const;
  const RUN = {
    kind: "run",
    runId: "run-1",
    label: "0.9.0-110",
    runKind: "deploy",
  } as const;
  const SHOWN = {
    issue: { kind: "issue", key: "ACME-12", menaraKey: "ACME-12" },
    run: { kind: "run", runId: "run-1", runKind: "deploy" },
  } as const;
  const asked = (
    content: string,
    subject?: typeof ISSUE | typeof RUN | null
  ): TurnContext["history"][number] => ({
    role: "user",
    content,
    status: "done",
    context: { kind: "auto" },
    ...(subject === undefined ? {} : { subject }),
    files: [],
  });
  const answered: TurnContext["history"][number] = {
    role: "assistant",
    content: "Because.",
    status: "done",
    context: null,
    files: [],
  };

  it("follows the source note of the question, and the context of an earlier one", () => {
    const turn = {
      ...autoTurn(),
      history: [
        asked("Why did it fail?", RUN),
        answered,
        asked("And this?", ISSUE),
      ],
    };
    const messages = buildHistory(turn, "source note", [
      SHOWN.run,
      null,
      SHOWN.issue,
    ]);
    expect(messages[0]?.content).toBe(
      "(Context: automatic; on screen: run `run-1`)\nWhy did it fail?"
    );
    expect(messages[2]?.content).toEqual([
      {
        type: "text",
        text: 'source note\n\nOn screen: issue `ACME-12`. "This" refers to it unless the question says otherwise. Read it with get_issue (key `ACME-12`, source `menara`).',
      },
      { type: "text", text: "And this?" },
    ]);
  });

  it("leaves a history without subjects as it was", () => {
    const history = [asked("One"), answered, asked("Two")];
    const turn = { ...autoTurn(), history };
    const before = [
      { role: "user", content: "(Context: automatic)\nOne" },
      { role: "assistant", content: "Because." },
      {
        role: "user",
        content: [
          { type: "text", text: "source note" },
          { type: "text", text: "Two" },
        ],
      },
    ];
    expect(buildHistory(turn, "source note")).toEqual(before);
    expect(buildHistory(turn, "source note", [null, null, null])).toEqual(
      before
    );
  });

  it("checks every question's subject against the viewer when the turn runs", async () => {
    state.turn = {
      ...autoTurn(),
      history: [
        asked("Why did it fail?", RUN),
        answered,
        asked("And this?", ISSUE),
      ],
    };
    // The run's project was lost since; the issue is still visible.
    const loadSubjects = vi.fn(async () => [null, null, SHOWN.issue]);
    const { model, calls } = mockModel([{ text: ["ok"], finish: "stop" }]);
    await runTurn(MESSAGE_ID, deps(model, { loadSubjects }));
    expect(state.message.status).toBe("done");
    expect(loadSubjects).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: USER_ID }),
      [RUN, null, ISSUE]
    );
    expect(sourceNoteOf(calls[0])).toMatch(/\n\nOn screen: issue `ACME-12`\. /);
    expect(JSON.stringify(conversationOf(calls[0]))).not.toContain("run-1");
  });
});

describe("files made by earlier answers", () => {
  const file = (n: number) => ({
    id: `0197f3a0-1b2c-7def-8000-0000000b000${n}`,
    filename: `cases ${n}.xlsx`,
    mediaType: "application/x-test",
    size: 100 + n,
  });
  const line = (n: number) =>
    `- file_id ${file(n).id}: cases ${n}.xlsx (application/x-test, ${100 + n} bytes)`;
  const madeNote = (...ns: number[]) =>
    `\n\n(Files you made in the answer before this question, usable in read_upload and create_spreadsheet:\n${ns.map(line).join("\n")})`;
  const auto = { kind: "auto" } as const;
  const question = (content: string, ...files: number[]) => ({
    role: "user" as const,
    content,
    status: "done" as const,
    context: auto,
    files: files.map(file),
  });
  const answer = (
    content: string,
    status: "done" | "failed" | "awaiting_approval",
    ...files: number[]
  ) => ({
    role: "assistant" as const,
    content,
    status,
    context: null,
    files: files.map(file),
  });
  const historyOf = (
    history: TurnContext["history"],
    extra: Partial<TurnContext> = {}
  ) => buildHistory({ ...baseTurn(), history, ...extra }, "source note");
  /** The text of the question being answered. */
  const lastText = (messages: ReturnType<typeof buildHistory>) =>
    (messages.at(-1)?.content as { text: string }[] | undefined)?.[1]?.text;

  it("writes nothing for no file", () => {
    expect(madeFilesNote([])).toBe("");
    expect(madeFilesNote([file(1)])).toBe(madeNote(1));
  });

  it("lists them with the next question, also from both answers around an approval", () => {
    const messages = historyOf([
      question("Merge them", 1),
      answer("Before the approval", "awaiting_approval", 2),
      answer("After it", "done", 3),
      question("One more row", 4),
    ]);
    expect(lastText(messages)).toBe(
      `One more row\n\n(Files uploaded with this question, readable with read_upload:\n${line(4)})${madeNote(2, 3)}`
    );
    // Not in the answers, nor with the question they answered.
    expect(messages[1]?.content).toBe("Before the approval");
    expect(messages[2]?.content).toBe("After it");
    expect(JSON.stringify(messages[0])).not.toContain("Files you made");
  });

  it.each(["done", "failed"] as const)(
    "lists those of a %s answer without any text",
    (status) => {
      const messages = historyOf([
        question("Merge them"),
        answer("", status, 1),
        question("And now?"),
      ]);
      expect(messages).toHaveLength(2);
      expect(lastText(messages)).toBe(`And now?${madeNote(1)}`);
    }
  );

  it("keeps messages before the previous question byte-identical from turn to turn", () => {
    const history = [
      question("One", 1),
      answer("First", "done", 2),
      question("Two"),
      answer("Second", "done", 3),
      question("Three"),
      answer("Third", "done"),
      question("Four"),
    ];
    const at = (end: number) => historyOf(history.slice(0, end));
    const [second, third, fourth] = [at(3), at(5), at(7)];
    expect(JSON.stringify(third.slice(0, 2))).toBe(
      JSON.stringify(second.slice(0, 2))
    );
    expect(JSON.stringify(fourth.slice(0, 4))).toBe(
      JSON.stringify(third.slice(0, 4))
    );
    // As history, a question keeps the note it had when it was asked.
    expect(third[2]?.content).toContain(`Two${madeNote(2)}`);
    expect(fourth[2]).toEqual(third[2]);
    expect(lastText(third)).toBe(`Three${madeNote(3)}`);
    // No file since the question before: no note.
    expect(lastText(fourth)).toBe("Four");
  });

  describe("a retry that keeps an earlier part of the answer", () => {
    const asked = [
      question("Before", 1),
      answer("Done", "done", 2),
      question("Merge them", 3),
    ];
    const AGAIN =
      "The rest of your answer to this question was discarded. Answer the question again, going on from what was kept of it. Actions the user already approved may have run: check their result before you ask for them again.";
    const files = (...ns: number[]) =>
      `\nFiles you already made for this question, usable in read_upload and create_spreadsheet:\n${ns.map(line).join("\n")}`;
    const user = (content: string) => ({ role: "user", content });

    it.each([
      ["text", [answer("Kept", "done")], ["Kept"], `(${AGAIN})`],
      [
        "text and files",
        [answer("Kept", "done", 4, 5)],
        ["Kept"],
        `(${AGAIN}${files(4, 5)})`,
      ],
      ["files alone", [answer("", "done", 4)], [], `(${AGAIN}${files(4)})`],
      [
        "two parts",
        [answer("One", "done", 4), answer("Two", "done")],
        ["One", "Two"],
        `(${AGAIN}${files(4)})`,
      ],
      ["a failed part", [answer("Kept", "failed")], ["Kept"], `(${AGAIN})`],
      [
        "a stopped part",
        [
          { ...answer("Kept", "failed"), errorCode: "assistant.stopped" },
          answer("", "failed"),
        ],
        ["Kept\n\n(Stopped by the user before the answer was finished.)"],
        `(${AGAIN})`,
      ],
    ])("ends with a user message after %s", (_label, kept, texts, note) => {
      const messages = historyOf([...asked, ...kept]);
      const plain = historyOf(asked);
      expect(JSON.stringify(messages.slice(0, plain.length))).toBe(
        JSON.stringify(plain)
      );
      expect(messages.slice(plain.length)).toEqual([
        ...texts.map((content) => ({ role: "assistant", content })),
        user(note),
      ]);
    });

    it.each([
      ["one", [answer("", "done")]],
      ["a blank one", [answer(" ", "done")]],
      ["two", [answer("", "done"), answer("", "done")]],
    ])(
      "warns of approved actions after a part without text and files: %s",
      (_label, kept) => {
        // An action asked for at once, with nothing said before it.
        const plain = historyOf(asked);
        const messages = historyOf([...asked, ...kept]);
        expect(messages.slice(0, plain.length)).toEqual(plain);
        expect(messages.slice(plain.length)).toEqual([
          user(
            "(Your answer to this question was discarded. Answer the question again. Actions the user already approved may have run: check their result before you ask for them again.)"
          ),
        ]);
      }
    );

    it("adds nothing to a first answer or a plain retry", () => {
      const plain = historyOf(asked);
      expect(plain).toHaveLength(3);
      expect(lastText(plain)).toBe(
        `Merge them\n\n(Files uploaded with this question, readable with read_upload:\n${line(3)})${madeNote(2)}`
      );
    });
  });

  it("tells a continuation of the paused answer's files only by its tool results", () => {
    const paused: PendingTurn = {
      messages: [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "create_spreadsheet",
              output: { type: "json", value: { file_id: file(1).id } },
            },
          ],
        },
      ],
      approvals: [],
      activeTools: [],
    };
    const messages = historyOf(
      [question("Merge them"), answer("Text", "awaiting_approval", 1)],
      { continuation: paused }
    );
    expect(JSON.stringify(messages)).not.toMatch(
      /Files you (already )?made|discarded/
    );
    expect(JSON.stringify(messages).split(file(1).id)).toHaveLength(2);
    expect(messages.slice(1)).toEqual(
      buildHistory(
        { ...baseTurn(), continuation: paused },
        "source note"
      ).slice(1)
    );
  });
});

describe("isThinkingPrefixError", () => {
  const api = (statusCode: number, message: string) =>
    new APICallError({
      message: "request failed",
      url: "https://api.example.invalid/v1",
      requestBodyValues: {},
      statusCode,
      responseBody: JSON.stringify({ error: { message } }),
    });
  const changed = api(
    400,
    "messages.1.content.0: The block is bound to a different conversation"
  );
  const retried = new RetryError({
    message: "x",
    reason: "errorNotRetryable",
    errors: [changed],
  });

  it.each([
    ["the 400", changed],
    ["the 400 inside a RetryError", retried],
  ])("is true for %s, which still fails the turn", (_label, error) => {
    expect(isThinkingPrefixError(error)).toBe(true);
    expect(classifyError(error)).toBe("assistant.failed");
  });

  it.each([
    ["another 400", api(400, "bad")],
    ["another status", api(500, "bound to a different conversation")],
    ["a plain error", new Error("bound to a different conversation")],
  ])("is false for %s", (_label, error) => {
    expect(isThinkingPrefixError(error)).toBe(false);
  });
});

describe("buildSystemPrompt", () => {
  const prompt = (orgContext: string | null = null) =>
    buildSystemPrompt({
      userName: "Widya",
      preferredName: null,
      orgContext,
      role: "engineer",
      title: null,
      timeZone: "Asia/Jakarta",
      lacking: [],
      appName: "Menara",
    });

  type NoteSources = Parameters<typeof buildSourceNote>[0]["sources"];
  const environmentNote = (sources: NoteSources, timeZone = "Asia/Jakarta") =>
    buildSourceNote(
      {
        source: {
          kind: "environment",
          environmentName: "Dev 1",
          projectName: "Kestrel Membership",
          projectKey: "KST",
          projectUrl: "http://localhost:3000/KST",
        },
        sources,
      },
      timeZone
    );
  const projectNote = (sources: NoteSources) =>
    buildSourceNote(
      {
        source: {
          kind: "project",
          projectName: "Kestrel Membership",
          projectKey: "KST",
          projectUrl: "http://localhost:3000/KST",
        },
        sources,
      },
      "Asia/Jakarta"
    );

  const GENERIC =
    "an internal operations portal of a company that builds and runs pension-fund (DPLK/DPPK) systems";

  it("describes the organization generically when none is configured", () => {
    const text = prompt();
    expect(text).toContain(GENERIC);
    expect(text).not.toContain("# Organization");
  });

  it("explains the pension-fund domain with or without a context", () => {
    for (const text of [prompt(), prompt("Example Org runs pension funds.")]) {
      expect(text).toContain("# Domain");
      for (const term of [
        "DPLK (Dana Pensiun Lembaga Keuangan)",
        "DPPK (Dana Pensiun Pemberi Kerja)",
        "participant membership (Kepesertaan)",
        "contributions (Iuran)",
        "pension benefits (Manfaat Pensiun)",
      ]) {
        expect(text).toContain(term);
      }
    }
  });

  it("includes the configured organization context instead", () => {
    const text = prompt("Example Org runs pension funds.");
    expect(text).toContain("# Organization\nExample Org runs pension funds.");
    expect(text).not.toContain(GENERIC);
    expect(prompt("Example Org runs pension funds.")).toBe(text);
  });

  it("names the answer rules, but no project and no source", () => {
    const text = prompt();
    expect(text).not.toContain("Kestrel Membership");
    // Both sources are explained; which one applies is in the volatile note.
    expect(text).toContain('"Source: project branches"');
    expect(text).toContain('"Environment: <name>"');
    expect(text).not.toContain("Components and the source you can read");
    expect(text).not.toContain("Today's date");
    expect(text).toContain("not found in the code");
    expect(text).not.toContain("Yang dilakukan kode");
    expect(text).toContain("language the user writes");
    expect(text).toContain("component/path:line");
  });

  it("states each component's source state for an environment", () => {
    const text = environmentNote([
      SOURCE,
      {
        ...SOURCE,
        componentKey: "legacy",
        commitSha: "1111111111aaaa",
        ref: "release/kestrel",
      },
      {
        ...SOURCE,
        componentKey: "portal",
        deployed: false,
        deployedAt: null,
        commitSha: "2222222222bbbb",
        ref: "kestrel/development",
      },
      {
        ...SOURCE,
        componentKey: "cms",
        commitSha: null,
        unavailableReason: "no-credentials",
      },
    ]);
    expect(text).toContain("Environment: Dev 1");
    expect(text).toContain(
      "- backend: repo acme/acme-membership, commit abcdef1234, deployed at 2026-11-15 10:00 (Asia/Jakarta)"
    );
    expect(text).toContain(
      "legacy: repo acme/acme-membership, commit 1111111111, deployed but running commit unknown — reading branch release/kestrel head"
    );
    expect(text).toContain(
      "portal: repo acme/acme-membership, commit 2222222222, never deployed — reading branch kestrel/development head"
    );
    expect(text).toContain(
      "cms: repo acme/acme-membership, no commit, unavailable: no-credentials"
    );
    expect(text).not.toContain("No source code is available");
  });

  it("states the branch read for each component of the project branches", () => {
    const text = projectNote([
      { ...PROJECT_SOURCE, commitSha: "3333333333dddd" },
      {
        ...PROJECT_SOURCE,
        componentKey: "portal",
        ciConnectionId: null,
        unavailableReason: "no-connection",
      },
    ]);
    expect(text).toContain("Source: project branches");
    expect(text).not.toContain("Environment:");
    expect(text).toContain(
      "- backend: repo acme/acme-membership, commit 3333333333, branch kestrel/development head"
    );
    expect(text).toContain(
      "- portal: repo acme/acme-membership, no commit, unavailable: no-connection"
    );
  });

  it("says when no source code can be read", () => {
    expect(projectNote([])).toContain("No source code is available");
    expect(projectNote([])).toContain(
      "this project has no components in its Sources"
    );
    expect(environmentNote([])).toContain(
      "this environment has no deploy targets with a source repository"
    );
  });

  it("guides a cheap search strategy and explains withheld files", () => {
    const text = prompt();
    expect(text).toContain("targeted search_code using a specific glob");
    expect(text).toContain("**/*Iuran*.java");
    expect(text).toContain("never list `**/*` across the whole repository");
    expect(text).toContain("read only the line ranges you need");
    expect(text).not.toContain("stop exploring");
    expect(text).toContain("A withheld file exists; it is not missing.");
  });

  it("keeps only the date in the volatile system message", () => {
    expect(
      buildVolatileSystemNote(
        new Date("2026-11-16T05:00:00.000Z"),
        "Asia/Jakarta"
      )
    ).toBe("Today's date is 2026-11-16 (Asia/Jakarta).");
  });

  it("shows deployed-at times in the user's timezone", () => {
    expect(environmentNote([SOURCE], "Asia/Makassar")).toContain(
      "deployed at 2026-11-15 11:00 (Asia/Makassar)"
    );
  });

  it("is stable for the same inputs", () => {
    expect(prompt()).toBe(prompt());
  });
});
