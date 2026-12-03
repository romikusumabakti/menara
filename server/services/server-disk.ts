import { HTTPException } from "hono/http-exception";
import {
  accessScopeFromSession,
  ForbiddenError,
  roleOn,
} from "@/lib/access-scope";
import { requireSession } from "@/lib/auth-session";
import { checkServerDisk } from "@/lib/disk/monitor";
import type { ServerDisk } from "@/lib/disk/types";
import { canOrgAccessTarget } from "@/lib/permissions";
import {
  isStrongSignIn,
  STRONG_SIGN_IN_CODE,
  STRONG_SIGN_IN_MESSAGE,
} from "@/lib/sign-in-method";
import {
  findServerForDiskCheck,
  projectIdsUsingServer,
} from "@/server/services/server-disk-repository";

// One probe per server at a time in this process: concurrent "Check now"
// requests for the same server share it.
const inFlight = new Map<string, Promise<ServerDisk | null>>();
const CHECK_COOLDOWN_MS = 60_000;

function coalescedCheck(serverId: string): Promise<ServerDisk | null> {
  const running = inFlight.get(serverId);
  if (running) return running;
  const check = checkServerDisk(serverId).finally(() => {
    inFlight.delete(serverId);
  });
  inFlight.set(serverId, check);
  return check;
}

/**
 * "Check now" on a server's disk: org `server:manage` (strong sign-in, the
 * org role alone on an infra-only server), or any project role on a project
 * with an environment whose services run on the server. Returns the stored
 * result; one checked less than a minute ago is returned without probing.
 */
export async function checkServerDiskAction(
  serverId: string
): Promise<ServerDisk> {
  const session = await requireSession();
  const server = await findServerForDiskCheck(serverId);
  if (!server) throw new HTTPException(404, { message: "Not Found" });

  const holdsManage = canOrgAccessTarget(
    session.user.role,
    { server: ["manage"] },
    server.infraOnly
  );
  const strong = isStrongSignIn(session.session.signInMethod);
  if (!(holdsManage && strong)) {
    const projectIds = await projectIdsUsingServer(serverId);
    const scope = projectIds.length > 0 ? await accessScopeFromSession() : null;
    if (!scope || !projectIds.some((id) => roleOn(scope, id) !== null)) {
      // Like the other server:manage actions: the coded refusal when only the
      // sign-in is too weak.
      throw holdsManage
        ? new ForbiddenError(STRONG_SIGN_IN_MESSAGE, STRONG_SIGN_IN_CODE)
        : new ForbiddenError();
    }
  }

  // A result under a minute old is answered as is: repeated clicks never
  // open one SSH session after another.
  const stored = server.disk;
  if (
    stored &&
    Date.now() - (Date.parse(stored.checkedAt) || 0) < CHECK_COOLDOWN_MS
  ) {
    return stored;
  }
  const disk = await coalescedCheck(serverId);
  if (!disk) throw new HTTPException(404, { message: "Not Found" });
  return disk;
}
