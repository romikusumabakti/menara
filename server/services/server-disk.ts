import { HTTPException } from "hono/http-exception";
import {
  type AccessScope,
  accessScopeFromSession,
  ForbiddenError,
  roleOn,
} from "@/lib/access-scope";
import type { WriteVia } from "@/lib/activity";
import { checkServerDisk } from "@/lib/disk/monitor";
import type { ServerDisk } from "@/lib/disk/types";
import { canOrgAccessTarget, type OrgPermissions } from "@/lib/permissions";
import {
  STRONG_SIGN_IN_CODE,
  STRONG_SIGN_IN_MESSAGE,
} from "@/lib/sign-in-method";
import { requireStrongTargetIn } from "@/server/services/database-actor";
import {
  findServerForDiskCheck,
  projectIdsUsingServer,
} from "@/server/services/server-disk-repository";

// One probe per server at a time in this process: concurrent "Check now"
// requests for the same server share it.
const inFlight = new Map<string, Promise<ServerDisk | null>>();
const CHECK_COOLDOWN_MS = 60_000;
const MANAGE: OrgPermissions = { server: ["manage"] };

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
  return checkServerDiskFor(await accessScopeFromSession(), serverId);
}

/**
 * checkServerDiskAction for an explicit scope (the agent actions). The org
 * path stands on the UI's strong sign-in or an agent's strong approval;
 * without it the project path decides, as for a weak sign-in.
 */
export async function checkServerDiskFor(
  scope: AccessScope,
  serverId: string,
  via?: WriteVia
): Promise<ServerDisk> {
  const server = await findServerForDiskCheck(serverId);
  if (!server) throw new HTTPException(404, { message: "Not Found" });

  const holdsManage = canOrgAccessTarget(
    scope.orgRole,
    MANAGE,
    server.infraOnly
  );
  if (!(holdsManage && (await managesStrongly(scope, server, via)))) {
    const projectIds = await projectIdsUsingServer(serverId);
    if (!projectIds.some((id) => roleOn(scope, id) !== null)) {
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

/** Whether the org path stands on a strong sign-in (or strong approval). */
async function managesStrongly(
  scope: AccessScope,
  server: { infraOnly: boolean },
  via: WriteVia | undefined
): Promise<boolean> {
  try {
    await requireStrongTargetIn(scope, MANAGE, server.infraOnly, via, "write");
    return true;
  } catch (error) {
    if (error instanceof ForbiddenError) return false;
    throw error;
  }
}
