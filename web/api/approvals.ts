import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { api, orFailure } from "@/web/api/client";

// The person's approvals of agent calls (server/routes/approvals.ts): the
// pending list, one approval, the decision, and revoking a strong-read grant.

const routes = api.api.approvals;

export async function listPendingApprovals() {
  return parseResponse(routes.$get());
}

export const listPendingApprovalsQuery = () =>
  queryOptions({
    queryKey: ["approvals", "listPendingApprovals"],
    queryFn: listPendingApprovals,
  });

export async function getApproval(id: string) {
  return parseResponse(routes[":id"].$get({ param: { id } }));
}

export const getApprovalQuery = (id: string) =>
  queryOptions({
    queryKey: ["approvals", "getApproval", id],
    queryFn: () => getApproval(id),
  });

export type Approval = Awaited<ReturnType<typeof getApproval>>;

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
