import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { api, orFailure } from "@/web/api/client";

// The person's approvals of agent calls (server/routes/approvals.ts): the
// pending list, one approval with its agent's other pending calls, the
// decision (of one or of several), and revoking a strong-read grant. A
// decision can come from another tab or the agent's own lapse, so the
// approval queries are always refetched when read (`staleTime: 0`).

const routes = api.api.approvals;

export async function listPendingApprovals() {
  return parseResponse(routes.$get());
}

export const listPendingApprovalsQuery = () =>
  queryOptions({
    queryKey: ["approvals", "listPendingApprovals"],
    queryFn: listPendingApprovals,
    staleTime: 0,
  });

export async function getApproval(id: string) {
  return parseResponse(routes[":id"].$get({ param: { id } }));
}

export const getApprovalQuery = (id: string) =>
  queryOptions({
    queryKey: ["approvals", "getApproval", id],
    queryFn: () => getApproval(id),
    staleTime: 0,
  });

export type Approval = Awaited<ReturnType<typeof getApproval>>;

/** The other pending calls of the same agent context, newest first. */
export async function listRelatedApprovals(id: string) {
  return parseResponse(routes[":id"].related.$get({ param: { id } }));
}

export const listRelatedApprovalsQuery = (id: string) =>
  queryOptions({
    queryKey: ["approvals", "listRelated", id],
    queryFn: () => listRelatedApprovals(id),
    staleTime: 0,
  });

/**
 * Approves or denies; a refusal keeps its code and params for the card to
 * word (`strong_sign_in_required`, `approvalExpired`,
 * `approvalAlreadyDecided`, `approvalImpersonation`).
 */
export type DecideApprovalResult =
  | { success: true; approval: Approval }
  | {
      success: false;
      message: string;
      code: string | undefined;
      params: Record<string, string | number> | undefined;
    };

export async function decideApproval(
  id: string,
  decision: "approve" | "deny"
): Promise<DecideApprovalResult> {
  return orFailure<DecideApprovalResult>(
    async () => ({
      success: true,
      approval: await parseResponse(
        routes[":id"].decide.$post({ param: { id }, json: { decision } })
      ),
    }),
    (message, error) => ({
      success: false,
      message,
      code: error.code,
      params: error.params,
    })
  );
}

function postDecisions(ids: string[], decision: "approve" | "deny") {
  return parseResponse(routes.decide.$post({ json: { ids, decision } }));
}

export type BatchDecision = Awaited<ReturnType<typeof postDecisions>>;

/**
 * Approves or denies several pending calls of one agent context at once:
 * items that lapsed or were decided meanwhile come back in `refused`. A
 * refusal of the whole request keeps its code and params
 * (`strong_sign_in_required`, `approvalBatchMixed`, `approvalImpersonation`).
 */
export type DecideApprovalsResult =
  | { success: true; result: BatchDecision }
  | {
      success: false;
      message: string;
      code: string | undefined;
      params: Record<string, string | number> | undefined;
    };

export async function decideApprovals(
  ids: string[],
  decision: "approve" | "deny"
): Promise<DecideApprovalsResult> {
  return orFailure<DecideApprovalsResult>(
    async () => ({
      success: true,
      result: await postDecisions(ids, decision),
    }),
    (message, error) => ({
      success: false,
      message,
      code: error.code,
      params: error.params,
    })
  );
}

/**
 * Revokes an active strong-read grant; a refusal keeps its code and params
 * (`approvalNotRevocable`, `approvalImpersonation`).
 */
export async function revokeApproval(
  id: string
): Promise<DecideApprovalResult> {
  return orFailure<DecideApprovalResult>(
    async () => ({
      success: true,
      approval: await parseResponse(
        routes[":id"].revoke.$post({ param: { id } })
      ),
    }),
    (message, error) => ({
      success: false,
      message,
      code: error.code,
      params: error.params,
    })
  );
}
