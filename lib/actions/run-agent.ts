import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import {
  type AccessScope,
  ForbiddenError,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import {
  environmentRuleOf,
  needsApproval,
  riskOf,
  strongReadOf,
} from "@/lib/actions/approval-rule";
import {
  actionNotFound,
  approvalAlreadyUsed,
  approvalDenied,
  approvalExpired,
  approvalMismatch,
  approvalStale,
  targetNotFound,
} from "@/lib/actions/errors";
import { canonicalInputHash } from "@/lib/actions/input-hash";
import { filterAgentOutput } from "@/lib/actions/output-filter";
import { permissionFor, permissionVariants } from "@/lib/actions/permission";
import { getAction } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionDefinition,
  ActionVia,
  AgentChannel,
  ApprovalReason,
  TargetEnvironment,
} from "@/lib/actions/types";
import {
  activeStrongReadGrant,
  consumeApproval,
  type GrantBinding,
  peekApproval,
  recentlyDeniedStrongReadGrant,
  requestApproval,
  requestStrongReadGrant,
} from "@/lib/approvals/store";
import {
  canOrgAccess,
  canProject,
  holdsEngineerAnywhere,
} from "@/lib/permissions";
import { CodedHTTPException, refusalCode } from "@/server/errors";

// The one path every agent call takes (spec Goals 1, 3, 5), whichever
// adapter (MCP, Assistant) it came through:
//   the action → its channel → the input (zod) → the environment it targets
//   → the person's permission on the target and the target's own
//   restriction (Ruling 2: before any approval row exists) → the agent environment rule and the approval rule → the
//   call's approval (consumed before a new one is asked for), or for a
//   strong read the binding's active strong-read grant (asked for when
//   there is none) → the core → the output filter.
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
  /** The Assistant turn's tool context (ActionContext.toolContext). */
  toolContext?: ActionContext["toolContext"];
  /** Receives a read's audit metadata (ActionContext.reportMeta). */
  reportMeta?: ActionContext["reportMeta"];
};

function refused(
  error: HTTPException
): Extract<AgentRunResult, { status: "refused" }> {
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
  return permissionVariants({ permission }).some((statement) => {
    if ("signedIn" in statement) return true;
    if ("engineerAnywhere" in statement) {
      return holdsEngineerAnywhere(scope.orgRole);
    }
    return "org" in statement
      ? canOrgAccess(scope.orgRole, statement.org)
      : Object.values(scope.projectRoles).some((role) =>
          canProject(role, statement.project)
        );
  });
}

/**
 * Ruling 2: a non-read action's permission (the statement its input
 * needs, Ruling 14) on the call's project or the org (reads skip it,
 * Ruling 12). A project action is checked on its
 * environment's project (one it names: `id`), else on the project `projectOf` names
 * (registration requires one of the two); naming none is not found.
 */
async function assertPermitted(
  def: ActionDefinition,
  scope: AccessScope,
  input: unknown,
  env: TargetEnvironment | null
): Promise<void> {
  const permission = permissionFor(def, input, env);
  // A session is all the UI asks: the scope is that person's.
  if ("signedIn" in permission) return;
  if ("engineerAnywhere" in permission) {
    if (!holdsEngineerAnywhere(scope.orgRole)) throw new ForbiddenError();
    return;
  }
  if ("org" in permission) {
    if (!canOrgAccess(scope.orgRole, permission.org)) {
      throw new ForbiddenError();
    }
    return;
  }
  const target = env?.id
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
  if (!caller.bindingKey || bindingKeyOf(caller.via) !== caller.bindingKey) {
    throw new Error(
      "The agent caller's binding key is missing or not its via's"
    );
  }
  try {
    return await runChecked(caller, actionId, rawInput, opts);
  } catch (error) {
    if (error instanceof HTTPException) return refused(error);
    throw error;
  }
}

/** A call that passed every check before its approval and its core. */
type CheckedCall = {
  def: ActionDefinition;
  input: unknown;
  env: TargetEnvironment | null;
  approval: { needed: boolean; reasons: ApprovalReason[] };
  /** A read whose UI needs a strong sign-in: it runs under a grant. */
  strongRead: boolean;
};

/** A refine's issue carrying `params.refusal`: that coded refusal. */
const INPUT_REFUSAL = "refusal";

const invalidInput = (
  error: z.ZodError
): Extract<AgentRunResult, { status: "refused" }> => {
  const coded = error.issues.find(
    (issue) =>
      issue.code === "custom" &&
      typeof issue.params?.[INPUT_REFUSAL] === "string"
  );
  if (coded?.code === "custom") {
    return {
      status: "refused",
      code: String(coded.params?.[INPUT_REFUSAL]),
      params: {},
      message: coded.message,
    };
  }
  return schemaMismatch(error);
};

const schemaMismatch = (
  error: z.ZodError
): Extract<AgentRunResult, { status: "refused" }> => ({
  status: "refused",
  code: "invalidInput",
  message: "The input does not match the tool's schema.",
  params: {
    issues: error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  },
});

/**
 * The checks before a call's approval: the action and its channel, the
 * input, the environment it targets, the person's permission and the
 * environment and approval rules. Throws the HTTPException refusals.
 */
async function checkCall(
  caller: AgentCaller,
  actionId: string,
  rawInput: unknown
): Promise<CheckedCall | Extract<AgentRunResult, { status: "refused" }>> {
  const { scope, via } = caller;
  const def = getAction(actionId);
  // An action closed to this channel does not exist for it (never listed).
  if (!def || (def.channels && !def.channels.includes(via.channel))) {
    throw actionNotFound(actionId);
  }

  const parsed = await (def.input as z.ZodType).safeParseAsync(rawInput);
  if (!parsed.success) return invalidInput(parsed.error);
  const input = parsed.data;

  // An environment action's target must resolve: an unknown or invisible
  // one is not found, never "unset" (which would refuse with the wrong code,
  // or ask an admin to approve a call on nothing).
  let env: TargetEnvironment | null = null;
  if (environmentRuleOf(def, input) !== "none") {
    env = (await def.environmentOf?.(input, scope)) ?? null;
    if (!env) throw targetNotFound();
  }
  // Ruling 12: reads never ask for an approval, so Ruling 2's pre-check has
  // nothing to protect; the read's core scopes itself (a person without
  // visible projects gets its empty answer, not a refusal). A strong read
  // may ask for a grant: it is pre-checked like a write.
  const strongRead = strongReadOf(def, input, env);
  if (strongRead || riskOf(def, input, env) !== "read") {
    await assertPermitted(def, scope, input, env);
    // A restricted target (an infra-only server) refuses here too, so no
    // one approves a call that can never run.
    await def.targetCheck?.(input, scope);
  }

  // Throws agentEnvironmentReadOnly when the environment rule refuses.
  const approval = needsApproval(def, input, env, scope);
  return { def, input, env, approval, strongRead };
}

function grantBindingOf(caller: AgentCaller): GrantBinding {
  return {
    userId: caller.scope.userId,
    channel: caller.via.channel,
    bindingKey: caller.bindingKey,
  };
}

function bindingOfCall(
  caller: AgentCaller,
  call: CheckedCall
): Parameters<typeof consumeApproval>[0] {
  return {
    userId: caller.scope.userId,
    channel: caller.via.channel,
    bindingKey: caller.bindingKey,
    actionId: call.def.id,
    inputHash: canonicalInputHash(call.def.id, call.input),
  };
}

async function runChecked(
  caller: AgentCaller,
  actionId: string,
  rawInput: unknown,
  opts: AgentRunOptions
): Promise<AgentRunResult> {
  const call = await checkCall(caller, actionId, rawInput);
  if ("status" in call) return call;
  const { def, input, env, approval } = call;
  let via: ActionContext["via"] = caller.via;
  if (call.strongRead) {
    const grant = await activeStrongReadGrant(grantBindingOf(caller));
    if (!grant) {
      // The continuation's grant ended (revoked, lapsed) before the call.
      if (opts.preApproved) throw approvalExpired(opts.preApproved);
      const denied = await recentlyDeniedStrongReadGrant(
        grantBindingOf(caller)
      );
      if (denied) throw approvalDenied(denied);
      return askForGrant(caller);
    }
    // A continuation names the grant it waited for: the binding's active one.
    if (opts.preApproved && grant.id !== opts.preApproved) {
      throw approvalMismatch(opts.preApproved);
    }
    via = { ...caller.via, strongReadGrant: grant };
  }
  let approvalId: string | undefined;
  let inputHash: string | undefined;
  if (approval.needed) {
    const binding = bindingOfCall(caller, call);
    inputHash = binding.inputHash;
    const found = await consumeApproval(binding, approval.reasons);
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
      case "stale":
        throw approvalStale(found.id);
      case "none":
        // A decided approval the continuation names is gone: used already.
        if (preApproved) throw approvalAlreadyUsed(preApproved);
        return askFor(caller, call, binding.inputHash);
      case "pending":
        // Reuses the open row: no second notification.
        return askFor(caller, call, binding.inputHash);
    }
  }

  const output = await def.run(caller.scope, input, {
    via,
    approvalId,
    ...(approvalId &&
      inputHash && {
        approval: { id: approvalId, actionId: def.id, inputHash },
      }),
    signal: opts.signal,
    ...(env?.id && { environment: { ...env, id: env.id } }),
    ...(opts.toolContext && { toolContext: opts.toolContext }),
    ...(opts.reportMeta && { reportMeta: opts.reportMeta }),
  });
  return { status: "ok", output: filterAgentOutput(output, def.outputFilter) };
}

/**
 * Whether a call would wait for the person, without side effects (the
 * Assistant asks before its tool call runs): `approval` when it needs one
 * that is neither approved nor recently denied or expired; `run` otherwise,
 * including a call the checks refuse (running it answers the refusal).
 */
export async function previewAgentAction(
  caller: AgentCaller,
  actionId: string,
  rawInput: unknown
): Promise<"approval" | "run"> {
  try {
    const call = await checkCall(caller, actionId, rawInput);
    if ("status" in call) return "run";
    if (call.strongRead) {
      const binding = grantBindingOf(caller);
      const waits =
        !(await activeStrongReadGrant(binding)) &&
        !(await recentlyDeniedStrongReadGrant(binding));
      return waits ? "approval" : "run";
    }
    if (!call.approval.needed) return "run";
    const found = await peekApproval(
      bindingOfCall(caller, call),
      call.approval.reasons
    );
    return found === "pending" || found === "none" ? "approval" : "run";
  } catch (error) {
    if (error instanceof HTTPException) return "run";
    throw error;
  }
}

/**
 * Opens (or reuses) the approval a call waits for, after the same checks as
 * a run; never runs the core. `refused` when the checks refuse it, or when
 * it turned out to need no approval (`approvalNotNeeded`).
 */
export async function requestAgentApproval(
  caller: AgentCaller,
  actionId: string,
  rawInput: unknown
): Promise<
  | Extract<AgentRunResult, { status: "approvalRequired" }>
  | Extract<AgentRunResult, { status: "refused" }>
> {
  if (!caller.bindingKey || bindingKeyOf(caller.via) !== caller.bindingKey) {
    throw new Error(
      "The agent caller's binding key is missing or not its via's"
    );
  }
  try {
    const call = await checkCall(caller, actionId, rawInput);
    if ("status" in call) return call;
    if (
      call.strongRead &&
      !(await activeStrongReadGrant(grantBindingOf(caller)))
    ) {
      // A recent denial answers as it does for the call itself.
      const denied = await recentlyDeniedStrongReadGrant(
        grantBindingOf(caller)
      );
      if (denied) throw approvalDenied(denied);
      return askForGrant(caller);
    }
    if (!call.approval.needed) {
      return {
        status: "refused",
        code: "approvalNotNeeded",
        params: {},
        message: "This call needs no approval.",
      };
    }
    const asked = await askFor(
      caller,
      call,
      bindingOfCall(caller, call).inputHash
    );
    if (asked.status !== "approvalRequired") {
      throw new Error("askFor answered without an approval");
    }
    return asked;
  } catch (error) {
    if (error instanceof HTTPException) {
      return refused(error);
    }
    throw error;
  }
}

/** Opens (or reuses) the binding's strong-read grant a strong read waits for. */
async function askForGrant(
  caller: AgentCaller
): Promise<Extract<AgentRunResult, { status: "approvalRequired" }>> {
  const grant = await requestStrongReadGrant(caller);
  return {
    status: "approvalRequired",
    approvalId: grant.id,
    url: grant.url,
    expiresAt: grant.expiresAt,
  };
}

async function askFor(
  caller: AgentCaller,
  call: CheckedCall,
  inputHash: string
): Promise<AgentRunResult> {
  const { reasons } = call.approval;
  const approval = await requestApproval({
    scope: caller.scope,
    via: caller.via,
    action: call.def,
    input: call.input,
    inputHash,
    reasons,
    strong: reasons.includes("strong"),
    environmentId: call.env?.id ?? undefined,
  });
  return {
    status: "approvalRequired",
    approvalId: approval.id,
    url: approval.url,
    expiresAt: approval.expiresAt,
  };
}
