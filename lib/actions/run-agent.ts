import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import {
  type AccessScope,
  ForbiddenError,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { needsApproval, riskOf } from "@/lib/actions/approval-rule";
import {
  actionNotFound,
  approvalAlreadyUsed,
  approvalDenied,
  approvalExpired,
  approvalMismatch,
  targetNotFound,
} from "@/lib/actions/errors";
import { canonicalInputHash } from "@/lib/actions/input-hash";
import { filterAgentOutput } from "@/lib/actions/output-filter";
import { permissionFor, permissionVariants } from "@/lib/actions/permission";
import { getAction } from "@/lib/actions/registry";
import type {
  ActionDefinition,
  ActionVia,
  AgentChannel,
  EnvironmentKind,
} from "@/lib/actions/types";
import { consumeApproval, requestApproval } from "@/lib/approvals/store";
import { canOrgAccess, canProject } from "@/lib/permissions";
import { CodedHTTPException, refusalCode } from "@/server/errors";

// The one path every agent call takes (spec Goals 1, 3, 5), whichever
// adapter (MCP, Assistant) it came through:
//   the action → its channel → the input (zod) → the environment it targets
//   → the person's permission on the target (Ruling 2: before any approval
//   row exists) → the agent environment rule and the approval rule → the
//   call's approval (consumed before a new one is asked for) → the core →
//   the output filter.
// The core's own checks still run; the pre-check only keeps a person's
// approvals free of calls they could never make. Refusals come back as a
// code with params (the adapter words them); an unexpected failure is
// thrown to the adapter, which logs it.

export type AgentCaller = {
  scope: AccessScope;
  via: ActionVia & { channel: AgentChannel };
  /** The MCP client id or the Assistant conversation id. */
  bindingKey: string;
};

export type AgentRunResult =
  | { status: "ok"; output: unknown }
  | {
      status: "approvalRequired";
      approvalId: string;
      url: string;
      expiresAt: Date;
    }
  | {
      status: "refused";
      code: string;
      params: Record<string, unknown>;
      /**
       * The refusal's English text, for an agent adapter that answers the
       * model in words (MCP). Display text is localized from code + params.
       */
      message: string;
    };

export type AgentRunOptions = {
  signal?: AbortSignal;
  /**
   * The Assistant's continuation after the person decided the approval
   * card: the call consumes that approval and never asks for another.
   */
  preApproved?: string;
};

function refused(error: HTTPException): AgentRunResult {
  return {
    status: "refused",
    code: refusalCode(error),
    params: error instanceof CodedHTTPException ? { ...error.params } : {},
    message: error.message || refusalCode(error),
  };
}

/** The client id (MCP) or conversation id (Assistant) the call is bound to. */
function bindingKeyOf(via: AgentCaller["via"]): string | undefined {
  return via.channel === "mcp" ? via.clientId : via.conversationId;
}

/**
 * May the scope do the action anywhere (any visible project, or the org)?
 * What the adapters list; the runner narrows it to the call's target.
 */
export function permittedAnywhere(
  scope: AccessScope,
  permission: ActionDefinition["permission"]
): boolean {
  return permissionVariants({ permission }).some((statement) =>
    "org" in statement
      ? canOrgAccess(scope.orgRole, statement.org)
      : Object.values(scope.projectRoles).some((role) =>
          canProject(role, statement.project)
        )
  );
}

/**
 * Ruling 2: a non-read action's permission (the statement its input
 * needs, Ruling 14) on the call's project or the org (reads skip it,
 * Ruling 12). A project action is checked on its
 * environment's project, else on the project `projectOf` names
 * (registration requires one of the two); naming none is not found.
 */
async function assertPermitted(
  def: ActionDefinition,
  scope: AccessScope,
  input: unknown,
  env: { id: string } | null
): Promise<void> {
  const permission = permissionFor(def, input);
  if ("org" in permission) {
    if (!canOrgAccess(scope.orgRole, permission.org)) {
      throw new ForbiddenError();
    }
    return;
  }
  const target = env
    ? { environmentId: env.id }
    : await def.projectOf?.(input, scope);
  if (target) {
    await requireProjectPermissionIn(scope, target, permission.project);
    return;
  }
  throw targetNotFound();
}

export async function runAgentAction(
  caller: AgentCaller,
  actionId: string,
  rawInput: unknown,
  opts: AgentRunOptions = {}
): Promise<AgentRunResult> {
  // An adapter bug, not a refusal: an approval keyed to another client or
  // conversation than the call's would be one nobody can consume.
  if (bindingKeyOf(caller.via) !== caller.bindingKey) {
    throw new Error("The agent caller's binding key is not its via's");
  }
  try {
    return await runChecked(caller, actionId, rawInput, opts);
  } catch (error) {
    if (error instanceof HTTPException) return refused(error);
    throw error;
  }
}

async function runChecked(
  caller: AgentCaller,
  actionId: string,
  rawInput: unknown,
  opts: AgentRunOptions
): Promise<AgentRunResult> {
  const { scope, via } = caller;
  const def = getAction(actionId);
  // An action closed to this channel does not exist for it (never listed).
  if (!def || (def.channels && !def.channels.includes(via.channel))) {
    throw actionNotFound(actionId);
  }

  const parsed = await (def.input as z.ZodType).safeParseAsync(rawInput);
  if (!parsed.success) {
    return {
      status: "refused",
      code: "invalidInput",
      message: "The input does not match the tool's schema.",
      params: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.map(String).join("."),
          message: issue.message,
        })),
      },
    };
  }
  const input = parsed.data;

  // An environment action's target must resolve: an unknown or invisible
  // one is not found, never "unset" (which would refuse with the wrong code,
  // or ask an admin to approve a call on nothing).
  let env: { id: string; kind: EnvironmentKind | null } | null = null;
  if (def.environment !== "none") {
    env = (await def.environmentOf?.(input, scope)) ?? null;
    if (!env) throw targetNotFound();
  }
  // Ruling 12: reads never ask for an approval, so Ruling 2's pre-check has
  // nothing to protect; the read's core scopes itself (a person without
  // visible projects gets its empty answer, not a refusal).
  if (riskOf(def, input) !== "read") {
    await assertPermitted(def, scope, input, env);
  }

  // Throws agentEnvironmentReadOnly when the environment rule refuses.
  const approval = needsApproval(def, input, env, scope);
  let approvalId: string | undefined;
  if (approval.needed) {
    const inputHash = canonicalInputHash(def.id, input);
    const found = await consumeApproval({
      userId: scope.userId,
      channel: via.channel,
      bindingKey: caller.bindingKey,
      actionId: def.id,
      inputHash,
    });
    const { preApproved } = opts;
    switch (found.status) {
      case "consumed":
        if (preApproved && found.id !== preApproved) {
          throw approvalMismatch(preApproved);
        }
        approvalId = found.id;
        break;
      case "denied":
        throw approvalDenied(found.id);
      case "expired":
        throw approvalExpired(found.id);
      case "none":
        // A decided approval the continuation names is gone: used already.
        if (preApproved) throw approvalAlreadyUsed(preApproved);
        return askFor(caller, def, input, inputHash, approval.reasons, env);
      case "pending":
        // Reuses the open row: no second notification.
        return askFor(caller, def, input, inputHash, approval.reasons, env);
    }
  }

  const output = await def.run(scope, input, {
    via,
    approvalId,
    signal: opts.signal,
    ...(env && { environment: env }),
  });
  return { status: "ok", output: filterAgentOutput(output, def.outputFilter) };
}

async function askFor(
  caller: AgentCaller,
  def: ActionDefinition,
  input: unknown,
  inputHash: string,
  reasons: string[],
  env: { id: string } | null
): Promise<AgentRunResult> {
  const approval = await requestApproval({
    scope: caller.scope,
    via: caller.via,
    action: def,
    input,
    inputHash,
    reasons,
    strong: reasons.includes("strong"),
    environmentId: env?.id,
  });
  return {
    status: "approvalRequired",
    approvalId: approval.id,
    url: approval.url,
    expiresAt: approval.expiresAt,
  };
}
