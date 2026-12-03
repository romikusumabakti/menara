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
import { isStrongSignIn } from "@/lib/sign-in-method";
import {
  findServerForDiskCheck,
  projectIdsUsingServer,
} from "@/server/services/server-disk-repository";

/**
 * "Check now" on a server's disk: org `server:manage` (strong sign-in, the
 * org role alone on an infra-only server), or any project role on a project
 * with an environment whose services run on the server. Returns the stored
 * result.
 */
export async function checkServerDiskAction(
  serverId: string
): Promise<ServerDisk> {
  const session = await requireSession();
  const server = await findServerForDiskCheck(serverId);
  if (!server) throw new HTTPException(404, { message: "Not Found" });

  const manages =
    canOrgAccessTarget(
      session.user.role,
      { server: ["manage"] },
      server.infraOnly
    ) && isStrongSignIn(session.session.signInMethod);
  if (!manages) {
    const projectIds = await projectIdsUsingServer(serverId);
    const scope = projectIds.length > 0 ? await accessScopeFromSession() : null;
    if (!scope || !projectIds.some((id) => roleOn(scope, id) !== null)) {
      throw new ForbiddenError();
    }
  }

  const disk = await checkServerDisk(serverId);
  if (!disk) throw new HTTPException(404, { message: "Not Found" });
  return disk;
}
