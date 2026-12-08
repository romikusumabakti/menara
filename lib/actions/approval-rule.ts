import type { AccessScope } from "@/lib/access-scope";
import { agentEnvironmentDecision } from "@/lib/actions/environment-rule";
import { agentEnvironmentReadOnly } from "@/lib/actions/errors";
import type {
  ActionDefinition,
  ActionEnvironment,
  ActionRisk,
  ApprovalReason,
  TargetEnvironment,
} from "@/lib/actions/types";
import { isAdminInfra, isDisposableKind } from "@/lib/db-client/access";

// When an agent call waits for the person (spec Goal 1, Romi 2026-12-07:
// irreversible only). Reads never ask for an approval (a strong read runs
// under a strong-read grant instead, strongReadOf). A non-read call asks when it is
//   (a) destructive: irreversible loss (`irreversible`), or for a DB client
//       action a statement the classifier marks destructive (`statement`);
//   (b) a stop of a running service (`stop`);
//   (c) a change to a server's or a storage's files (`files`, the `files`
//       area) or a command run on a server (`command`, the `commands`
//       area), on top of their strong sign-in (batch 12b);
//   (d) strong: the UI requires a strong sign-in (`strong`);
//   (e)/(f) on an environment: `demo` always, `elevated` on
//       release/prod/unset (the admin/infra elevation).
// Everything else runs without a click. Pure: no side effects, so the
// Assistant can ask it before a tool call.
//
// A DB client action keeps the DB client's own level rule (docs/db-client.md,
// spec Goal 5) instead of the agent environment rule: nothing is refused here
// (the session's login is the barrier), and the approval stands in for the
// typed confirm: on dev/qa/sandbox/demo a destructive statement asks
// (`statement`), and demo asks for every non-read call (`demo`); on
// release/prod/unset admin/infra are elevated (`elevated`: every non-read
// call), everyone else reads with the read-only login, which needs no
// confirm (the engine refuses a write). The login the call will run on,
// when the target names it, decides first: the read-only login never asks.

const ORDER: readonly ApprovalReason[] = [
  "irreversible",
  "stop",
  "strong",
  "files",
  "command",
  "elevated",
  "demo",
  "statement",
];

function byInput<T>(value: T | ((input: unknown) => T), input: unknown): T {
  return typeof value === "function"
    ? (value as (input: unknown) => T)(input)
    : value;
}

/**
 * The action's risk for this input (`byInput` actions decide per call; a
 * DB client action by the target's engine when `env` names it).
 */
export function riskOf(
  def: ActionDefinition,
  input: unknown,
  env?: Pick<TargetEnvironment, "engine"> | null
): ActionRisk {
  return typeof def.risk === "function"
    ? def.risk(input, env ?? undefined)
    : def.risk;
}

/** Whether the UI requires a strong sign-in for this input on `env`. */
export function strongOf(
  def: Pick<ActionDefinition, "strong">,
  input: unknown,
  env?: Pick<TargetEnvironment, "kind"> | null
): boolean {
  return typeof def.strong === "function"
    ? def.strong(input, env ?? undefined)
    : def.strong;
}

/**
 * The environment rule for this input: an action whose input may or may
 * not target an environment (a file action on a storage or a server)
 * decides per call.
 */
export function environmentRuleOf(
  def: Pick<ActionDefinition, "environment">,
  input: unknown
): ActionEnvironment {
  return typeof def.environment === "function"
    ? def.environment(input)
    : def.environment;
}

/**
 * A strong read (batch 12b): a read whose UI requires a strong sign-in. It
 * never asks for a one-shot approval; an agent runs it under the binding's
 * active strong-read grant (lib/approvals/store#activeStrongReadGrant).
 */
export function strongReadOf(
  def: ActionDefinition,
  input: unknown,
  env?: Pick<TargetEnvironment, "kind" | "engine"> | null
): boolean {
  return riskOf(def, input, env) === "read" && strongOf(def, input, env);
}

/**
 * `env` is the environment the input targets; null when none was resolved.
 * For an agentRule/dbClient action that counts as unset (fail closed); an
 * action with `environment: "none"` ignores it.
 *
 * Throws `agentEnvironmentReadOnly` (409) when the agent environment rule
 * refuses the call (a non-admin's non-read call on release/prod/unset):
 * that is a refusal, never an approval the person could grant themselves.
 * A DB client action is never refused here (its level rule, above).
 */
export function needsApproval(
  def: ActionDefinition,
  input: unknown,
  env: Pick<TargetEnvironment, "kind" | "engine" | "dbLogin"> | null,
  scope: Pick<AccessScope, "orgRole">
): { needed: boolean; reasons: ApprovalReason[] } {
  const risk = riskOf(def, input, env);
  if (risk === "read") return { needed: false, reasons: [] };

  const rule = environmentRuleOf(def, input);
  const reasons = new Set<ApprovalReason>();
  if (risk === "destructive" && rule !== "dbClient") {
    reasons.add("irreversible");
  }
  if (def.interrupts !== undefined && byInput(def.interrupts, input)) {
    reasons.add("stop");
  }
  if (strongOf(def, input, env)) reasons.add("strong");
  if (def.area === "files") reasons.add("files");
  if (def.area === "commands") reasons.add("command");
  if (rule === "dbClient") {
    for (const reason of dbClientReasons(env, risk, scope)) {
      reasons.add(reason);
    }
  } else if (rule !== "none") {
    const decision = agentEnvironmentDecision(
      scope,
      env ?? { kind: null },
      risk
    );
    if (!decision.allowed) throw agentEnvironmentReadOnly(env?.kind ?? null);
    if (decision.elevated) reasons.add("elevated");
    if (decision.demo) reasons.add("demo");
  }

  const ordered = ORDER.filter((reason) => reasons.has(reason));
  return { needed: ordered.length > 0, reasons: ordered };
}

/**
 * The DB client's typed-confirm rule as approval reasons (non-read calls).
 * A call that runs on the read-only login asks nothing (Ruling 25): the
 * engine refuses its writes (an admin whose full login is off, a data
 * session on a shared binding, a read level).
 */
function dbClientReasons(
  env: Pick<TargetEnvironment, "kind" | "dbLogin"> | null,
  risk: Exclude<ActionRisk, "read">,
  scope: Pick<AccessScope, "orgRole">
): ApprovalReason[] {
  if (env?.dbLogin === "read") return [];
  const kind = env?.kind ?? null;
  if (isDisposableKind(kind)) {
    return [
      ...(risk === "destructive" ? (["statement"] as const) : []),
      ...(kind === "demo" ? (["demo"] as const) : []),
    ];
  }
  if (!isAdminInfra(scope)) return [];
  return [
    "elevated",
    ...(risk === "destructive" ? (["statement"] as const) : []),
  ];
}
