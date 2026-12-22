import {
  asSchema,
  type FlexibleSchema,
  type ToolApprovalStatus,
  type ToolSet,
  tool,
} from "ai";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import "@/lib/actions/index";
import { riskOf } from "@/lib/actions/approval-rule";
import { mayWrite, offeredTo } from "@/lib/actions/offer";
import {
  type AnyActionDefinition,
  defaultToolName,
  listActions,
} from "@/lib/actions/registry";
import {
  type AgentCaller,
  type AgentRunResult,
  previewAgentAction,
  runAgentAction,
} from "@/lib/actions/run-agent";
import type { ActionArea, AssistantMode } from "@/lib/actions/types";
import { errorSummary } from "@/lib/error-summary";
import { consumeMinuteQuota } from "@/lib/rate-limit";
import type { ProviderOptions, StrictBudget } from "./providers";
import {
  type RecordedToolCall,
  strictTools,
  type ToolContext,
  type ToolExecutor,
  toolModelOutput,
} from "./tool-defs";
import type { ToolMeta, ToolResult } from "./tools/code";
import { DATA_TOOL_NAMES } from "./tools/data";
import { foundToolNames } from "./turn-approvals";

// The Assistant's tools, generated from the action registry (lib/actions,
// spec Goal 2): every action the person may do is a tool, called through the
// agent runner (permission on the target, environment and approval rules,
// output filter) as the Assistant conversation. The model starts with a
// fixed always-on set; `find_actions` searches the rest, and what it finds
// is callable from the next step. Where the provider needs a stable tool
// list (defersTools), every tool is sent from the start, the rest deferred,
// and `find_actions` refers the model to what it found. An action that
// needs the person's approval is an AI SDK tool approval request
// (toolApproval): the turn stops, the chat shows the approval card, and a
// continuation runs (or denies) the call once the person decided
// (lib/assistant/approval-turns).

export const FIND_ACTIONS = "find_actions";

/**
 * The tools every turn starts with, in the order the model is sent them
 * (≤ 32): the context, chat and data reads the Assistant has always had,
 * the common writes, get_run and find_actions. The database reads and every
 * other action are found with find_actions.
 */
export const ALWAYS_ON_ACTIONS: readonly string[] = [
  "list_projects",
  "list_files",
  "search_code",
  "read_file",
  "get_issue",
  "read_attachment",
  "search_knowledge",
  "read_knowledge",
  "list_commits",
  "get_commit",
  "propose_brd_draft",
  "propose_jira_draft",
  "read_upload",
  ...DATA_TOOL_NAMES,
  "create_issue",
  "update_issue",
  "add_issue_comment",
  "deploy",
  "rollback",
  "get_run",
  FIND_ACTIONS,
];

/** The most actions one find_actions call returns. */
export const MAX_FOUND_ACTIONS = 10;

/** Approval-free writes per conversation and minute (like MCP's per client). */
export const ASSISTANT_WRITE_LIMIT = 20;

/** One action as the Assistant offers it in a question context. */
export type AssistantAction = {
  /** The tool name the model calls. */
  name: string;
  def: AnyActionDefinition;
  description: string;
  inputSchema: FlexibleSchema<unknown>;
  /** The model-facing schema is strict-ready (Ruling 13). */
  strictReady: boolean;
};

/** The tool name the Assistant offers an action under. */
export function assistantToolName(def: AnyActionDefinition): string {
  return def.assistant?.name ?? def.mcpName ?? defaultToolName(def.id);
}

function onAssistant(def: AnyActionDefinition, mode: AssistantMode): boolean {
  if (def.channels && !def.channels.includes("assistant")) return false;
  return !def.assistant?.modes || def.assistant.modes.includes(mode);
}

/**
 * The actions offered to the scope in a question context: those its role
 * may do (as MCP lists them), always-on first in their order, then the rest
 * in registry order.
 */
export function assistantActions(
  scope: AccessScope,
  mode: AssistantMode
): AssistantAction[] {
  const offered = listActions()
    .filter((def) => onAssistant(def, mode) && offeredTo(scope, def))
    .map(
      (def): AssistantAction => ({
        name: assistantToolName(def),
        def,
        description: def.assistant?.description ?? def.description,
        inputSchema: (def.assistant?.input ??
          def.input) as FlexibleSchema<unknown>,
        strictReady: def.assistant?.input !== undefined,
      })
    );
  const rank = (name: string) => {
    const index = ALWAYS_ON_ACTIONS.indexOf(name);
    return index === -1 ? ALWAYS_ON_ACTIONS.length : index;
  };
  // Array.prototype.sort is stable: the rest keep the registry order.
  return offered.sort((a, b) => rank(a.name) - rank(b.name));
}

/** One action find_actions returns. */
export type FoundAction = {
  id: string;
  tool: string;
  description: string;
  inputSchema: unknown;
};

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);

/**
 * The offered actions matching the query, best first: each query word found
 * in the tool name, id or area scores 2, in the description 1. At most
 * MAX_FOUND_ACTIONS; none for a query without a match.
 */
export async function findActions(
  actions: readonly AssistantAction[],
  query: string,
  area?: ActionArea | null
): Promise<FoundAction[]> {
  const terms = [...new Set(words(query))];
  const scored = actions
    .filter((action) => action.name !== FIND_ACTIONS)
    .filter((action) => !area || action.def.area === area)
    .map((action) => {
      const naming = new Set(
        words(`${action.name} ${action.def.id} ${action.def.area}`)
      );
      const described = new Set(words(action.description));
      let score = 0;
      for (const term of terms) {
        if (naming.has(term)) score += 2;
        else if (described.has(term)) score += 1;
      }
      return { action, score };
    })
    .filter(({ score }) => terms.length === 0 || score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_FOUND_ACTIONS);
  return Promise.all(
    scored.map(async ({ action }) => ({
      id: action.def.id,
      tool: action.name,
      description: action.description,
      inputSchema: await asSchema(action.inputSchema).jsonSchema,
    }))
  );
}

const ACTION_AREAS = [
  "issues",
  "knowledge",
  "deploys",
  "databases",
  "dbClient",
  "environments",
  "services",
  "clock",
  "runs",
  "projects",
  "people",
  "servers",
  "assistant",
  "read",
] as const satisfies readonly ActionArea[];

const FIND_ACTIONS_DESCRIPTION = `Find more Menara actions the user may do, beyond the tools you have now: by keywords of what to do (e.g. "drop database", "restart service", "database query"), optionally within one area. Returns up to ${MAX_FOUND_ACTIONS} actions with their tool name, description and input schema; the tools found can be called from your next step. Some calls need the user's approval: the chat then shows them an approval card and you continue once they decided.`;

/** What find_actions takes: strict for the model, lenient when validated. */
const findActionsModelInput = z.strictObject({
  query: z
    .string()
    .describe("Keywords of what to do, in English (e.g. drop database)."),
  area: z
    .enum(ACTION_AREAS)
    .nullable()
    .describe("Only actions of this area; null for every area."),
});
const findActionsInput = z.strictObject({
  query: z.string(),
  area: z.enum(ACTION_AREAS).nullish(),
});

/** The caller of the turn's actions: the person, as this conversation. */
export function assistantCaller(ctx: ToolContext): AgentCaller {
  const { conversationId } = ctx;
  // Approvals and DB client sessions are bound to the conversation: a turn
  // without one would share them with every other chat.
  if (!conversationId) {
    throw new Error("An Assistant turn's tools need its conversationId");
  }
  return {
    scope: ctx.viewer.scope,
    via: { channel: "assistant", conversationId },
    bindingKey: conversationId,
  };
}

/**
 * Counts one write against the conversation's minute quota: every call
 * whose input writes and every approval request (Ruling 19); the approved
 * call itself is not counted again (Ruling 21).
 */
export function consumeAssistantWrite(
  conversationId: string
): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }> {
  return consumeMinuteQuota(
    `assistant:rl:write:${conversationId}`,
    ASSISTANT_WRITE_LIMIT
  );
}

/**
 * Whether this input of the action writes: its risk for the input, read
 * only when the input is valid (an invalid one is refused, never run).
 */
export async function writesWith(
  def: AnyActionDefinition,
  input: unknown
): Promise<boolean> {
  if (!mayWrite(def)) return false;
  const parsed = await (def.input as z.ZodType).safeParseAsync(input);
  return parsed.success && riskOf(def, parsed.data) !== "read";
}

/** A runner refusal in words for the model (never shown in the chat UI). */
function refusalText(
  refusal: Extract<AgentRunResult, { status: "refused" }>
): string {
  const { message: paramMessage, ...rest } = refusal.params;
  // A read tool's guidance travels as the param, as the tool always said it.
  if (refusal.code === "toolRefused" && typeof paramMessage === "string") {
    return paramMessage;
  }
  const params = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : "";
  return `${refusal.code}: ${typeof paramMessage === "string" ? paramMessage : refusal.message}${params}`;
}

/**
 * A tool result with the refusal code and display params the chat words it
 * from (never the text, which only the model reads).
 */
export type ActionToolResult = ToolResult<unknown> & {
  code?: string;
  params?: Record<string, string | number>;
};

/** A refusal's params the chat may show: scalars, never a message text. */
function displayParams(
  params: Record<string, unknown>
): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(params).filter(
      ([key, value]) =>
        key !== "message" &&
        (typeof value === "string" || typeof value === "number")
    )
  ) as Record<string, string | number>;
}

const failed = (
  error: string,
  code: string,
  meta: ToolMeta = {},
  params: Record<string, string | number> = {}
): ActionToolResult => ({ ok: false, error, code, params, meta });

/**
 * What the call's sources line names when the action reports no metadata of
 * its own: the environment, else the project, its input targets (as given).
 */
function subjectOf(input: unknown): ToolMeta {
  if (typeof input !== "object" || input === null) return {};
  const { environment, project } = input as Record<string, unknown>;
  if (typeof environment === "string") return { environment };
  if (typeof project === "string") return { project };
  return {};
}

type CallOptions = {
  signal?: AbortSignal;
  /** The continuation's approval for this call, when the person approved. */
  preApproved?: string;
};

/**
 * Runs one call of an action through the agent runner as the conversation.
 * A call whose input writes counts against the conversation's minute quota.
 * Unexpected failures are logged (summary only) and answered generically.
 */
export async function callAssistantAction(
  ctx: ToolContext,
  action: AssistantAction,
  input: unknown,
  opts: CallOptions = {}
): Promise<ActionToolResult> {
  const caller = assistantCaller(ctx);
  // An approved call was counted when its approval was requested (Ruling
  // 21): once the person approved, the quota never refuses it.
  if (!opts.preApproved && (await writesWith(action.def, input))) {
    const quota = await consumeAssistantWrite(caller.bindingKey);
    if (!quota.ok) {
      return failed(
        `assistantWriteLimited: too many changes in this chat; try again in ${quota.retryAfterSeconds} seconds.`,
        "assistantWriteLimited",
        {},
        { retryAfterSeconds: quota.retryAfterSeconds }
      );
    }
  }
  let meta: ToolMeta = subjectOf(input);
  try {
    const result = await runAgentAction(caller, action.def.id, input, {
      signal: opts.signal,
      preApproved: opts.preApproved,
      toolContext: ctx,
      reportMeta: (reported) => {
        meta = reported as ToolMeta;
      },
    });
    switch (result.status) {
      case "ok":
        return { ok: true, data: result.output, meta };
      case "refused":
        return failed(
          refusalText(result),
          result.code,
          meta,
          displayParams(result.params)
        );
      case "approvalRequired":
        // The approval was asked for before the call (toolApproval); a
        // call that still finds one open waits for it.
        return failed(
          `approvalRequired: this call waits for the user's approval (${result.approvalId}).`,
          "approvalRequired",
          meta
        );
    }
  } catch (error) {
    // Never the error object: a failed query carries its parameters.
    console.error(
      `[assistant] tool ${action.name} failed: ${errorSummary(error)}`
    );
    return failed(`${action.name} failed unexpectedly`, "unexpected");
  }
}

export type AssistantToolsOptions = {
  /** Replaces the agent runner for every call (tests). */
  execute?: ToolExecutor;
  lastToolProviderOptions?: ProviderOptions;
  /** The provider's strict-schema budgets per request (strictBudgetFor). */
  strictBudget?: StrictBudget | null;
  /** A continuation's approved calls: tool call id → approval id. */
  approvedCalls?: ReadonlyMap<string, string>;
  /** Told the tool names find_actions found (callable next step). */
  onFound?: (names: string[]) => void;
  /**
   * Send every tool on every request, deferred outside the always-on set,
   * none strict (defersTools).
   */
  deferTools?: boolean;
  /** With deferTools: tools sent loaded besides the always-on set. */
  loadedTools?: ReadonlySet<string>;
};

export type AssistantTools = {
  /**
   * Every offered action as a tool, and find_actions, in the order they are
   * sent: with deferTools the always-on ones first, else find_actions last.
   */
  tools: ToolSet;
  /** The always-on tools offered to this person, in order. */
  alwaysOn: string[];
  /**
   * The tools of the next request, given those find_actions found: with
   * deferTools always every tool, else the always-on ones and the found.
   */
  activeTools(found: ReadonlySet<string>): string[];
  /** Asks the approval rule before each call (streamText toolApproval). */
  toolApproval: (options: {
    toolCall: { toolName: string; input: unknown };
  }) => Promise<ToolApprovalStatus>;
  /** The action behind a tool name. */
  actionOf(name: string): AssistantAction | undefined;
};

/**
 * The turn's tools: each call runs through the agent runner and is then
 * passed to `record` for the audit trail (a failing `record` fails the
 * call). Strict mode goes to the tools whose model-facing schema is
 * strict-ready, within the provider's budgets (none with deferTools); the
 * last always-on tool carries `lastToolProviderOptions` (a prompt-cache
 * breakpoint).
 */
export function buildAssistantTools(
  ctx: ToolContext,
  record: (call: RecordedToolCall) => Promise<void>,
  options: AssistantToolsOptions = {}
): AssistantTools {
  const actions = assistantActions(ctx.viewer.scope, ctx.mode);
  const byName = new Map(actions.map((action) => [action.name, action]));
  const alwaysOn = [
    ...actions
      .filter((action) => ALWAYS_ON_ACTIONS.includes(action.name))
      .map((action) => action.name),
    FIND_ACTIONS,
  ];
  // The tools with a strict-ready schema are the Assistant's own reads, so
  // the strict set stays what it was (the database reads first, active or
  // not); the registry's other actions are never strict.
  const strict = options.deferTools
    ? new Set<string>()
    : strictTools(
        actions
          .filter((action) => action.strictReady)
          .map((action) => [action.name, { inputSchema: action.inputSchema }]),
        options.strictBudget ?? null
      );
  // Sent but kept out of the model's context until find_actions refers to it.
  const isDeferred = (name: string) =>
    options.deferTools === true &&
    !alwaysOn.includes(name) &&
    !options.loadedTools?.has(name);
  const last = alwaysOn.at(-1);
  const providerOptionsOf = (name: string) => {
    if (isDeferred(name)) {
      return { providerOptions: { anthropic: { deferLoading: true } } };
    }
    return name === last && options.lastToolProviderOptions
      ? { providerOptions: options.lastToolProviderOptions }
      : {};
  };

  const tools: ToolSet = {};
  for (const action of actions) {
    const { name } = action;
    tools[name] = tool({
      description: action.description,
      inputSchema: action.inputSchema as FlexibleSchema<
        Record<string, unknown>
      >,
      strict: strict.has(name),
      ...providerOptionsOf(name),
      execute: async (
        input: Record<string, unknown>,
        { toolCallId, abortSignal }
      ) => {
        const result = options.execute
          ? await options.execute(name, input, ctx)
          : await callAssistantAction(ctx, action, input, {
              signal: abortSignal,
              preApproved: options.approvedCalls?.get(toolCallId),
            });
        await record({
          tool: name,
          input: input ?? {},
          resultMeta: result.meta as Record<string, unknown>,
        });
        return result;
      },
      toModelOutput: ({ output }) =>
        toolModelOutput(name, output as ToolResult<unknown>),
    });
  }
  tools[FIND_ACTIONS] = tool({
    description: FIND_ACTIONS_DESCRIPTION,
    inputSchema: findActionsModelInput,
    ...providerOptionsOf(FIND_ACTIONS),
    execute: async (input: unknown) => {
      const parsed = findActionsInput.safeParse(input);
      const result: ActionToolResult = parsed.success
        ? await (async () => {
            const found = await findActions(
              actions,
              parsed.data.query,
              parsed.data.area
            );
            options.onFound?.(found.map((action) => action.tool));
            return {
              ok: true as const,
              data: { actions: found },
              meta: { tools: found.map((action) => action.tool) } as ToolMeta,
            };
          })()
        : failed(
            `invalid input for ${FIND_ACTIONS}: ${z.prettifyError(parsed.error)}`,
            "invalidInput"
          );
      await record({
        tool: FIND_ACTIONS,
        input: (input ?? {}) as Record<string, unknown>,
        resultMeta: result.meta as Record<string, unknown>,
      });
      return result;
    },
    toModelOutput: ({ output }) => {
      const result = output as ToolResult<{ actions: FoundAction[] }>;
      if (!options.deferTools || !result.ok) {
        return toolModelOutput(FIND_ACTIONS, result);
      }
      // Anthropic's custom tool search: a reference loads a deferred tool.
      // The model has the others already.
      const names = result.data.actions.map((action) => action.tool);
      const references = names.filter(isDeferred);
      if (references.length === 0) {
        return foundToolNames(names);
      }
      return {
        type: "content",
        value: references.map((toolName) => ({
          type: "custom" as const,
          providerOptions: {
            anthropic: { type: "tool-reference", toolName },
          },
        })),
      };
    },
  });

  const caller = assistantCaller(ctx);
  const toolApproval: AssistantTools["toolApproval"] = async ({ toolCall }) => {
    const action = byName.get(toolCall.toolName);
    if (!action || options.execute) return "not-applicable";
    try {
      const verdict = await previewAgentAction(
        caller,
        action.def.id,
        toolCall.input
      );
      return verdict === "approval" ? "user-approval" : "not-applicable";
    } catch (error) {
      // The call then runs through the runner, which asks again.
      console.error(
        `[assistant] approval check of ${action.name} failed: ${errorSummary(error)}`
      );
      return "not-applicable";
    }
  };

  // The provider is sent the tools in the object's order: the loaded prefix
  // first, the same on every request.
  const ordered: ToolSet = options.deferTools
    ? Object.fromEntries(
        [...new Set([...alwaysOn, ...Object.keys(tools)])].map((name) => [
          name,
          tools[name] as ToolSet[string],
        ])
      )
    : tools;

  return {
    tools: ordered,
    alwaysOn,
    activeTools: (found) => {
      if (options.deferTools) return Object.keys(ordered);
      const added = [...found].filter(
        (name) => Object.hasOwn(tools, name) && !alwaysOn.includes(name)
      );
      return [...alwaysOn, ...added];
    },
    toolApproval,
    actionOf: (name) => byName.get(name),
  };
}

/** The turn's tools as a tool set (buildAssistantTools without the rest). */
export function buildTools(
  ctx: ToolContext,
  record: (call: RecordedToolCall) => Promise<void>,
  options: AssistantToolsOptions = {}
): ToolSet {
  return buildAssistantTools(ctx, record, options).tools;
}
