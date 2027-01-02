import type { z } from "zod";
import type { AccessScope, ProjectTarget } from "@/lib/access-scope";
import type { ActionVia } from "@/lib/activity";
import type { ToolContext } from "@/lib/assistant/tool-defs";
import type { environmentKindEnum } from "@/lib/db/schema";
import type { DbClientLoginKind } from "@/lib/db-client/access";
import type { OrgPermissions, ProjectPermissions } from "@/lib/permissions";
import type { DatabaseType } from "@/lib/services";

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
  | "variables"
  | "files"
  | "commands"
  | "profile"
  | "chat"
  | "mail"
  | "admin"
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

/**
 * Why an agent call waits for the person (spec Goal 1 a–f). `strongRead`
 * marks a strong-read grant: a read whose UI needs a strong sign-in waits
 * for one (batch 12b), never for a one-shot approval. `files` and `command`
 * are rule (c): a change to a server's or a storage's files, and a command
 * run on a server.
 */
export type ApprovalReason =
  | "irreversible"
  | "stop"
  | "strong"
  | "elevated"
  | "demo"
  | "statement"
  | "strongRead"
  | "files"
  | "command";

/**
 * A summary param's value for a write-only field the call sets (a password,
 * an API key): never the value. The approval card words it ("changed").
 */
export const SUMMARY_SECRET_CHANGED = "[changed]";
/** A summary param's value for a field the call clears (null). */
export const SUMMARY_VALUE_REMOVED = "[removed]";

/** What the approval page shows: a localized title with display params. */
export type ApprovalSummary = {
  titleKey: string;
  params: Record<string, string | number>;
  target?: string;
  environment?: string;
  /**
   * Params only the approval's owner sees, verbatim (a command to run):
   * stored encrypted, decrypted into `params` on the owner's approval page.
   */
  sealed?: Record<string, string>;
  /** The sealed params a view leaves out (the list): open the approval. */
  hidden?: string[];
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

/** The Assistant's question contexts (lib/assistant/tool-defs ToolContext). */
export type AssistantMode = "auto" | "pinned";

/**
 * The Assistant's view of an action (Ruling 13): the tool name, description
 * and model-facing input schema its model has always been sent (strict,
 * every property described and required, optional ones nullable), kept
 * apart from `input`, which validates the call. Without one the Assistant
 * shows the MCP tool name, `description` and `input` (not strict).
 */
export type AssistantToolSpec = {
  /** The tool name, when not the MCP one (the pinned-context variants). */
  name?: string;
  description: string;
  /** A zod schema or an AI SDK jsonSchema; strict-ready. */
  input: unknown;
  /** The question contexts the tool is offered in; absent = both. */
  modes?: readonly AssistantMode[];
};

export type ActionContext = {
  via: ActionVia;
  /** The approval this call consumed, recorded on its activity row. */
  approvalId?: string;
  /**
   * The approval this call consumed and the call it was consumed for (its
   * action and input hash), which a core verifies against the store before
   * the approval stands in for a strong sign-in or a typed confirm.
   */
  approval?: { id: string; actionId: string; inputHash: string };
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
  /**
   * Receives a read's audit metadata (what the Assistant records with the
   * call and shows as its sources), success or refusal alike.
   */
  reportMeta?: (meta: Record<string, unknown>) => void;
};

// A per-input decision. Declared through a method so a definition with a
// narrow input still assigns to the registry's wide one (method parameters
// are bivariant; plain function properties are not under strictFunctionTypes).
type ByInput<I, R> = { decide(input: I): R }["decide"];

/**
 * The environment an agent call targets, as `environmentOf` resolves it.
 * For a DB client action also `engine`, its database engine, and
 * `dbLogin`, the login the call would run on (null: none, the core
 * refuses).
 */
export type TargetEnvironment = {
  /**
   * null: the call names no environment it acts on but reaches some (it
   * creates one and starts its provisioning, copies from one, or starts a
   * build that deploys to others). The rule weighs `kind`, the strictest
   * kind the call reaches; the permission is checked where `projectOf`
   * (or the org statement) says, and no environment is handed to the run.
   */
  id: string | null;
  kind: EnvironmentKind | null;
  engine?: DatabaseType | null;
  dbLogin?: DbClientLoginKind | null;
  /**
   * The kind of the previous copy the input names (a previous-copy action:
   * its statement depends on it), read before any approval is asked for.
   */
  copyMechanism?: "swap" | "dump";
};

// A per-input risk; a DB client action also reads the target's engine
// (its statements classify per dialect). Without the target (a caller that
// resolved none) it must answer for any engine.
type RiskByInput<I> = {
  decide(input: I, env?: Pick<TargetEnvironment, "engine">): ActionRisk;
}["decide"];

// The environment rule for this input (a file action targets an
// environment's storage or a server).
type EnvironmentByInput<I> = {
  decide(input: I): ActionEnvironment;
}["decide"];

// Whether the UI requires a strong sign-in for this input; an environment
// action also reads the target's kind (production needs an admin's strong
// sign-in). Without the target it must answer for any kind.
type StrongByInput<I> = {
  decide(input: I, env?: Pick<TargetEnvironment, "kind">): boolean;
}["decide"];

/**
 * One UI permission statement, on a project (the target's) or the org; or
 * `signedIn`, what the UI asks only a session for (the person's own saved
 * views, the workspace labels): every signed-in person, no project; or
 * `engineerAnywhere`, what the UI asks of every job role that holds the
 * engineer set (admin, infra, engineer; lib/permissions#holdsEngineerAnywhere)
 * with no project in play, such as creating a project.
 */
export type ActionPermission =
  | { project: ProjectPermissions }
  | { org: OrgPermissions }
  | { signedIn: true }
  | { engineerAnywhere: true };

/**
 * A statement per input: `of` picks the one a call needs (by the input, and
 * the target `environmentOf` resolved when the action has one), `variants`
 * are all it can pick (an agent is offered the action when it holds any).
 */
export type PerInputPermission<I> = {
  variants: readonly ActionPermission[];
  of: {
    decide(input: I, env?: TargetEnvironment): ActionPermission;
  }["decide"];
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
  /** The UI requires a strong sign-in (per input, and target kind). */
  strong: boolean | StrongByInput<z.infer<I>>;
  /**
   * The environment rule, per input when the input picks whether it
   * targets an environment at all (environmentOf then resolves it).
   */
  environment: ActionEnvironment | EnvironmentByInput<z.infer<I>>;
  risk: ActionRisk | RiskByInput<z.infer<I>>;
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
  /**
   * The input fields that set a secret (a password, an API key): a
   * top-level key, or a path into one (`variables[].value`: `[]` maps an
   * array, `.` enters an object) whose string leaves are the secrets. The
   * approval summary shows them only as changed, the Assistant's audit
   * and saved chat never hold their value, and an answer awaiting approval
   * keeps them encrypted. The output never contains a secret's value.
   */
  writeOnlyInputs?: readonly string[];
  /**
   * Top-level text inputs the Assistant's audit and saved chat hold only
   * through this filter (a command with its secret values masked, a file's
   * content with its credential lines replaced); an answer awaiting
   * approval keeps them encrypted, as it keeps write-only values.
   */
  inputDisplay?: Readonly<Record<string, (value: string) => string>>;
  /** The environment the input targets (agentRule/dbClient actions). */
  environmentOf?: {
    resolve(
      input: z.infer<I>,
      scope: AccessScope
    ): Promise<TargetEnvironment | null>;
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
  /**
   * The target's own restriction beyond the permission statement (an
   * infra-only server, a storage in the backup destination: what the
   * engineer grant does not reach), checked by the agent runner after the
   * permission and before any approval or strong-read grant is asked for.
   * Throws the core's refusal; the core still checks it.
   */
  targetCheck?: {
    check(input: z.infer<I>, scope: AccessScope): Promise<void>;
  }["check"];
  /** Free-text output fields the agent runner filters (spec Goal 1). */
  outputFilter?: AgentOutputFilter;
  /** What the Assistant's model is shown, when not the defaults (Ruling 13). */
  assistant?: AssistantToolSpec;
  summary: ByInput<z.infer<I>, ApprovalSummary>;
  /**
   * The approval page's target when it names a row the input only refers
   * to by id (a server's name and host); replaces the summary's `target`.
   */
  summaryTarget?: {
    resolve(input: z.infer<I>): Promise<string | null>;
  }["resolve"];
  /**
   * Params the approver must read verbatim but no one else may (a command
   * may hold credentials): the approval row keeps them encrypted, only its
   * owner's approval page shows them (ApprovalSummary.sealed).
   */
  summarySealed?: {
    params(input: z.infer<I>): Record<string, string>;
  }["params"];
  run(scope: AccessScope, input: z.infer<I>, ctx: ActionContext): Promise<O>;
};
