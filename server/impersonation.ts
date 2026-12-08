import { requireSession } from "@/lib/auth-session";
import { CodedHTTPException } from "@/server/errors";

// An admin impersonating a person must not set an agent to work as them: the
// Assistant answers no turn and no MCP grant is issued in an impersonated
// session, so every agent scope derives from the person's own sign-in.

export const AGENT_IMPERSONATION_CODE = "agentImpersonation";

/** The coded 403 for an impersonated session. */
export function agentImpersonation(): CodedHTTPException {
  return new CodedHTTPException(
    403,
    AGENT_IMPERSONATION_CODE,
    "Agents cannot act while an admin impersonates a user"
  );
}

/** Refuses the request when the session is an admin impersonating a user. */
export async function refuseWhileImpersonating(): Promise<void> {
  if ((await requireSession()).session?.impersonatedBy) {
    throw agentImpersonation();
  }
}
