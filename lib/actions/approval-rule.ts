import type { AccessScope } from "@/lib/access-scope";
import { agentEnvironmentDecision } from "@/lib/actions/environment-rule";
import { agentEnvironmentReadOnly } from "@/lib/actions/errors";
import type {
  ActionDefinition,
  ActionRisk,
  ApprovalReason,
  EnvironmentKind,
} from "@/lib/actions/types";

// When an agent call waits for the person (spec Goal 1, Romi 2026-12-07:
// irreversible only). Reads never ask. A non-read call asks when it is
//   (a) destructive: irreversible loss (`irreversible`), or for a DB client
//       action a statement the classifier marks destructive (`statement`);
//   (b) a stop of a running service (`stop`);
//   (d) strong: the UI requires a strong sign-in (`strong`);
//   (e)/(f) on an environment: `demo` always, `elevated` on
//       release/prod/unset (the admin/infra elevation).
// (c), server commands and file writes, are strong actions (batch 12b).
// Everything else runs without a click. Pure: no side effects, so the
// Assistant can ask it before a tool call.

const ORDER: readonly ApprovalReason[] = [
  "irreversible",
  "stop",
  "strong",
  "elevated",
  "demo",
  "statement",
];

function byInput<T>(value: T | ((input: unknown) => T), input: unknown): T {
  return typeof value === "function"
    ? (value as (input: unknown) => T)(input)
    : value;
}

/** The action's risk for this input (`byInput` actions decide per call). */
export function riskOf(def: ActionDefinition, input: unknown): ActionRisk {
  return byInput(def.risk, input);
}

/**
 * `env` is the environment the input targets; null when none was resolved.
 * For an agentRule/dbClient action that counts as unset (fail closed); an
 * action with `environment: "none"` ignores it.
 *
 * Throws `agentEnvironmentReadOnly` (409) when the environment rule refuses
 * the call (a non-admin's non-read call on release/prod/unset): that is a
 * refusal, never an approval the person could grant themselves.
 */
export function needsApproval(
  def: ActionDefinition,
  input: unknown,
  env: { kind: EnvironmentKind | null } | null,
  scope: Pick<AccessScope, "orgRole">
): { needed: boolean; reasons: ApprovalReason[] } {
  const risk = riskOf(def, input);
  if (risk === "read") return { needed: false, reasons: [] };

  const reasons = new Set<ApprovalReason>();
  if (risk === "destructive") {
    reasons.add(def.environment === "dbClient" ? "statement" : "irreversible");
  }
  if (def.interrupts !== undefined && byInput(def.interrupts, input)) {
    reasons.add("stop");
  }
  if (byInput(def.strong, input)) reasons.add("strong");
  if (def.environment !== "none") {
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
