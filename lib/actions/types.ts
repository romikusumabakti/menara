import type { z } from "zod";
import type { AccessScope, ProjectTarget } from "@/lib/access-scope";
import type { ActionVia } from "@/lib/activity";
import type { ToolContext } from "@/lib/assistant/tool-defs";
import type { environmentKindEnum } from "@/lib/db/schema";
import type { OrgPermissions, ProjectPermissions } from "@/lib/permissions";

// The action registry's shapes (spec Goal 1): every capability a person has
// in the UI is one definition, which the MCP and Assistant adapters expose
// to agents. A definition carries what the adapters need to decide before
// `run` (permission, strong sign-in, environment rule, risk) and the
// scope-taking core the UI routes call too.

export type { ActionVia } from "@/lib/activity";

export type EnvironmentKind = (typeof environmentKindEnum.enumValues)[number];

export type ActionArea =
  | "issues"
  | "knowledge"
  | "deploys"
  | "databases"
  | "dbClient"
  | "environments"
  | "services"
  | "clock"
  | "runs"
  | "projects"
  | "people"
  | "servers"
  | "assistant"
  | "read";

/**
 * `destructive` = irreversible data loss or removal (spec Goal 1 a); for
 * a DB client action, a statement the classifier marks destructive.
 */
export type ActionRisk = "read" | "write" | "destructive";

/**
 * Which environment rule applies to an agent call: none, the agent rule
 * (lib/actions/environment-rule), or the DB client's own level rule.
 */
export type ActionEnvironment = "none" | "agentRule" | "dbClient";

export type AgentChannel = "mcp" | "assistant";

/** Why an agent call waits for the person (spec Goal 1 a–f). */
export type ApprovalReason =
  | "irreversible"
  | "stop"
  | "strong"
  | "elevated"
  | "demo"
  | "statement";

/** What the approval page shows: a localized title with display params. */
export type ApprovalSummary = {
  titleKey: string;
  params: Record<string, string | number>;
  target?: string;
  environment?: string;
};

/**
 * Output keys (at any depth) whose strings are free text: under
 * `secretLines` every string passes redactSecretLines, under `pii` then
 * redactPii, as today's Assistant tools filter logs, files and texts. Keys
 * not named (ids, statuses, counts) are never touched.
 */
export type AgentOutputFilter = {
  secretLines?: readonly string[];
  pii?: readonly string[];
};

export type ActionContext = {
  via: ActionVia;
  /** The approval this call consumed, recorded on its activity row. */
  approvalId?: string;
  /**
   * The environment the agent runner resolved and checked its rules on
   * (Ruling 11): an environment action acts on this one rather than
   * resolving its input again. Absent for callers without the runner.
   */
  environment?: { id: string; kind: EnvironmentKind | null };
  signal?: AbortSignal;
  /**
   * The Assistant turn's tool context (the chat's attachments and uploads,
   * per-turn limits). Absent outside a chat: a read action then builds one
   * for the call, and a chat-only action does not exist.
   */
  toolContext?: ToolContext;
};

// A per-input decision. Declared through a method so a definition with a
// narrow input still assigns to the registry's wide one (method parameters
// are bivariant; plain function properties are not under strictFunctionTypes).
type ByInput<I, R> = { decide(input: I): R }["decide"];

/** One UI permission statement, on a project (the target's) or the org. */
export type ActionPermission =
  | { project: ProjectPermissions }
  | { org: OrgPermissions };

/**
 * A statement per input: `of` picks the one a call needs, `variants` are
 * all it can pick (an agent is offered the action when it holds any).
 */
export type PerInputPermission<I> = {
  variants: readonly ActionPermission[];
  of: ByInput<I, ActionPermission>;
};

export type ActionDefinition<I extends z.ZodType = z.ZodType, O = unknown> = {
  /** `area.verb` in camelCase segments, e.g. `database.drop`. */
  id: `${string}.${string}`;
  area: ActionArea;
  titleKey: string;
  /** The LLM-facing description (English). */
  description: string;
  input: I;
  /**
   * The same statement the UI checks; per input when the UI checks a
   * different one per variant (a service stop vs a restart).
   */
  permission: ActionPermission | PerInputPermission<z.infer<I>>;
  /** The UI requires a strong sign-in. */
  strong: boolean | ByInput<z.infer<I>, boolean>;
  environment: ActionEnvironment;
  risk: ActionRisk | ByInput<z.infer<I>, ActionRisk>;
  /** The call interrupts a running service (a stop; spec Goal 1 b). */
  interrupts?: boolean | ByInput<z.infer<I>, boolean>;
  /** Restricts the agent channels; needs `channelReason`. Absent = both. */
  channels?: AgentChannel[];
  channelReason?: string;
  /** The MCP tool name when it differs from the id-derived one. */
  mcpName?: string;
  /** Further tool names the action answers to (earlier names). */
  aliases?: string[];
  idempotent?: boolean;
  /** The MCP tool title (English) the tool has always carried. */
  mcpTitle?: string;
  /**
   * MCP's destructiveHint when it is not the risk's: a write that changes
   * what is running (a deploy, a service stop) though nothing is lost.
   */
  destructiveHint?: boolean;
  /** `writeOnly`: may set a secret; its output never contains a value. */
  secrets?: "none" | "writeOnly";
  /** The environment the input targets (agentRule/dbClient actions). */
  environmentOf?: {
    resolve(
      input: z.infer<I>,
      scope: AccessScope
    ): Promise<{ id: string; kind: EnvironmentKind | null } | null>;
  }["resolve"];
  /**
   * The project the input targets when no environment names it, for the
   * agent runner's permission pre-check (an environment-targeted action is
   * checked on its environment's project). Required for a project action
   * without an environment rule (Ruling 8, checked at registration). null:
   * the input names no project — a read then needs the permission in any
   * visible project, any other call is not found.
   */
  projectOf?: {
    resolve(
      input: z.infer<I>,
      scope: AccessScope
    ): Promise<ProjectTarget | null>;
  }["resolve"];
  /** Free-text output fields the agent runner filters (spec Goal 1). */
  outputFilter?: AgentOutputFilter;
  summary: ByInput<z.infer<I>, ApprovalSummary>;
  run(scope: AccessScope, input: z.infer<I>, ctx: ActionContext): Promise<O>;
};
