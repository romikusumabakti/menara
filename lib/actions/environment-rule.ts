import type { AccessScope } from "@/lib/access-scope";
import type { ActionRisk, EnvironmentKind } from "@/lib/actions/types";
import { isAdminInfra } from "@/lib/db-client/access";

// Where an agent may change things (spec Goal 5). Applied by the agent
// adapters before `run`, never to UI calls; DB client actions keep their own
// level rule. Reads are open everywhere. Non-read calls:
// - dev, qa, sandbox: open (approval only per the approval rule);
// - demo: open behind an approval for every call (client-facing);
// - release, prod, unset: refused, except for org admin/infra, who proceed
//   elevated, behind an approval (fail closed for an unclassified kind).

export type AgentEnvironmentDecision =
  | { allowed: true; elevated: boolean; demo: boolean }
  | { allowed: false; code: "agentEnvironmentReadOnly" };

const OPEN_KINDS: ReadonlySet<EnvironmentKind> = new Set([
  "dev",
  "qa",
  "sandbox",
]);

export function agentEnvironmentDecision(
  scope: Pick<AccessScope, "orgRole">,
  env: { kind: EnvironmentKind | null },
  risk: ActionRisk
): AgentEnvironmentDecision {
  if (risk === "read" || (env.kind !== null && OPEN_KINDS.has(env.kind))) {
    return { allowed: true, elevated: false, demo: false };
  }
  if (env.kind === "demo")
    return { allowed: true, elevated: false, demo: true };
  if (isAdminInfra(scope))
    return { allowed: true, elevated: true, demo: false };
  return { allowed: false, code: "agentEnvironmentReadOnly" };
}
