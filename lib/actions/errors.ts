import type { EnvironmentKind } from "@/lib/actions/types";
import { CodedHTTPException } from "@/server/errors";

// Coded refusals of the agent action layer (RFC 9457 `code` + `params`; the
// client words them from its catalog, the message is the English sentence
// for logs). Params never carry input values, only ids and kinds.

export type ActionErrorCode =
  | "agentEnvironmentReadOnly"
  | "actionNotFound"
  | "approvalRequired"
  | "approvalDenied"
  | "approvalExpired"
  | "approvalAlreadyUsed"
  | "approvalMismatch"
  | "approvalStale"
  | "approvalAlreadyDecided"
  | "approvalImpersonation"
  | "approvalNotRevocable"
  | "approvalBatchMixed";

/** The environment rule refused an agent's non-read call (spec Goal 5). */
export function agentEnvironmentReadOnly(
  kind: EnvironmentKind | null
): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "agentEnvironmentReadOnly",
    "Agents may change only dev and (with an approval) demo environments. Use the web UI for this one.",
    { kind: kind ?? "unset" }
  );
}

/**
 * The call's target (an environment or project named by the input) does not
 * exist or is invisible: the same `notFound` a core's 404 answers.
 */
export function targetNotFound(): CodedHTTPException {
  return new CodedHTTPException(404, "notFound", "Not Found");
}

/** No action answers to the tool name or id. */
export function actionNotFound(name: string): CodedHTTPException {
  return new CodedHTTPException(404, "actionNotFound", "Unknown action", {
    name,
  });
}

/** The call waits for the person to approve it on the approval page. */
export function approvalRequired(
  approvalId: string,
  url: string
): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "approvalRequired",
    "This call needs the person's approval. Approve it, then repeat the same call.",
    { approvalId, url }
  );
}

export function approvalDenied(approvalId: string): CodedHTTPException {
  return new CodedHTTPException(
    403,
    "approvalDenied",
    "The person denied this call",
    { approvalId }
  );
}

export function approvalExpired(approvalId: string): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "approvalExpired",
    "The approval for this call expired",
    { approvalId }
  );
}

export function approvalAlreadyUsed(approvalId: string): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "approvalAlreadyUsed",
    "The approval was already used by an earlier call",
    { approvalId }
  );
}

/** The approval belongs to another action, input, person or client. */
export function approvalMismatch(approvalId: string): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "approvalMismatch",
    "The approval does not match this call",
    { approvalId }
  );
}

/**
 * The approval was given for fewer reasons than the call needs now (its
 * environment became production since, say): it no longer covers the call,
 * which asks again.
 */
export function approvalStale(approvalId: string): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "approvalStale",
    "The approval no longer covers this call (it now needs more); repeat the call to ask again",
    { approvalId }
  );
}

/** The approval was already approved, denied or used: decided once only. */
export function approvalAlreadyDecided(approvalId: string): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "approvalAlreadyDecided",
    "This approval was already decided",
    { approvalId }
  );
}

/** Only the person decides: never an admin acting as them. */
export function approvalImpersonation(approvalId: string): CodedHTTPException {
  return new CodedHTTPException(
    403,
    "approvalImpersonation",
    "Approvals cannot be decided while impersonating a user",
    { approvalId }
  );
}

/**
 * Only an active strong-read grant can be revoked: not a call's approval,
 * nor a grant that is pending, denied, lapsed or already revoked.
 */
export function approvalNotRevocable(approvalId: string): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "approvalNotRevocable",
    "Only an active strong-read grant can be revoked",
    { approvalId }
  );
}

/**
 * A batch decision covers one agent context's pending calls only: approvals
 * of several agents, or a strong-read grant, are decided one by one.
 */
export function approvalBatchMixed(): CodedHTTPException {
  return new CodedHTTPException(
    400,
    "approvalBatchMixed",
    "These approvals belong to different agents or include a grant; decide them separately"
  );
}
