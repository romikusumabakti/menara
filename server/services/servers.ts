import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import {
  type AccessScope,
  accessScopeFromSession,
  type OrgScope,
  requireOrgPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { changedFields } from "@/lib/activity-diff";
import { bestEffort, joinNames } from "@/lib/activity-names";
import { viaActivityData } from "@/lib/activity-via";
import { requireSession } from "@/lib/auth-session";
import { db } from "@/lib/db";
import { one } from "@/lib/db/one";
import {
  type Environment,
  environmentServices,
  environments,
  type NewServer,
  projects,
  type SafeServer,
  type Server,
  servers,
} from "@/lib/db/schema";
import { normalizeOrgRole, type OrgPermissions } from "@/lib/permissions";
import {
  type ServerProxmox,
  serverProxmoxFor,
} from "@/lib/proxmox/server-status";
import { decryptNullable, encryptSecret } from "@/lib/secrets";
import { type ServerView, serverView, toSafeServer } from "@/lib/server-view";
import { testSshConnection } from "@/lib/ssh";
import { HOST_KEY_CLEARED, type SshTarget } from "@/lib/ssh-connect";
import {
  ensureCurrentKey,
  isValidFrom,
  KEY_NOT_VERIFIED,
} from "@/lib/ssh-keys";
import type { ActionResponse } from "@/lib/types";
import {
  type ServerInput,
  serverInputSchema,
  serverUpdateSchema,
  uuidSchema,
} from "@/lib/validation";
import { getServerTranslator } from "@/server/i18n";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";

/** The strong org right every server change needs. */
const MANAGE: OrgPermissions = { server: ["manage"] };

export type ServerUsage = {
  // The environment that uses this server, with the parts needed to link to its
  // readable URL (`/[projectKey]/[envSlug]`).
  environment: Pick<Environment, "id" | "name" | "slug"> & {
    projectKey: string;
    projectName: string;
  };
  roles: ("db" | "backend" | "frontend")[];
};

export async function getServerUsage(serverId: string): Promise<ServerUsage[]> {
  const session = await requireSession();
  return getServerUsageFor(
    { orgRole: normalizeOrgRole(session.user.role) },
    serverId
  );
}

/**
 * The environments that use a server, for an explicit scope (server:read, a
 * weak org read).
 */
export async function getServerUsageFor(
  scope: OrgScope,
  serverId: string
): Promise<ServerUsage[]> {
  requireOrgPermissionIn(scope, { server: ["read"] });
  // The server↔environment relationship now lives on environmentServices (one
  // row per role), not a flat FK triple on environments — join through it and
  // fold the per-role rows back into one entry per environment.
  const rows = await db
    .select({
      id: environments.id,
      name: environments.name,
      slug: environments.slug,
      projectKey: projects.key,
      projectName: projects.name,
      role: environmentServices.role,
    })
    .from(environmentServices)
    .innerJoin(
      environments,
      eq(environmentServices.environmentId, environments.id)
    )
    .innerJoin(projects, eq(projects.id, environments.projectId))
    .where(eq(environmentServices.serverId, serverId))
    .orderBy(environments.name);

  const usageByEnvironment = new Map<string, ServerUsage>();
  for (const row of rows) {
    let usage = usageByEnvironment.get(row.id);
    if (!usage) {
      usage = {
        environment: {
          id: row.id,
          name: row.name,
          slug: row.slug,
          projectKey: row.projectKey,
          projectName: row.projectName,
        },
        roles: [],
      };
      usageByEnvironment.set(row.id, usage);
    }
    if (
      row.role === "db" ||
      row.role === "backend" ||
      row.role === "frontend"
    ) {
      usage.roles.push(row.role);
    }
  }
  return Array.from(usageByEnvironment.values());
}

// The gated raw rows, encrypted password and host key blobs included. Only
// this module sees them: the page wrappers hand out serverView, the scope
// cores toSafeServer. `orderBy` defaults to the Servers page's order.
async function serverRowsIn(
  scope: OrgScope,
  where?: SQL,
  orderBy: PgColumn[] = [servers.name]
): Promise<Server[]> {
  requireOrgPermissionIn(scope, { server: ["read"] });
  return db
    .select()
    .from(servers)
    .where(where)
    .orderBy(...orderBy);
}

/** A server on the servers pages with its Proxmox guest's status. */
export type ServerWithProxmox = ServerView & { proxmox: ServerProxmox | null };

/**
 * serverView rows with their Proxmox status, as the servers pages get them
 * (also a created or adopted server, from its route).
 */
export async function withProxmox(
  views: ServerView[]
): Promise<ServerWithProxmox[]> {
  const proxmox = await serverProxmoxFor(views);
  return views.map((view) => ({
    ...view,
    proxmox: proxmox.get(view.id) ?? null,
  }));
}

/**
 * The Servers page (server:read): no password or host key blobs. Whoever sees
 * a server sees its Proxmox status.
 */
export async function getServers(): Promise<ServerWithProxmox[]> {
  const session = await requireSession();
  const rows = await serverRowsIn({
    orgRole: normalizeOrgRole(session.user.role),
  });
  return withProxmox(rows.map(serverView));
}

export async function getServerById(
  id: string
): Promise<ServerWithProxmox | undefined> {
  const session = await requireSession();
  const [row] = await serverRowsIn(
    { orgRole: normalizeOrgRole(session.user.role) },
    eq(servers.id, id)
  );
  if (!row) return undefined;
  const [view] = await withProxmox([serverView(row)]);
  return view;
}

/**
 * The servers list for an explicit scope (the assistant worker has no
 * session): the rows the Servers page lists, as SafeServer (where each server
 * is, never how Menara signs in: no password, key, host key or from=).
 * Name ties are broken by id, so the order is stable.
 */
export async function getServersFor(scope: OrgScope): Promise<SafeServer[]> {
  return (await serverRowsIn(scope, undefined, [servers.name, servers.id])).map(
    toSafeServer
  );
}

/**
 * One server for an explicit scope, by id or by name (case-insensitive). A
 * name more than one server shares is ambiguous and finds none, like an
 * unknown one. SafeServer only, as getServersFor.
 */
export async function getServerFor(
  scope: OrgScope,
  idOrName: string
): Promise<SafeServer | undefined> {
  const needle = idOrName.trim();
  const rows = await serverRowsIn(
    scope,
    uuidSchema.safeParse(needle).success
      ? eq(servers.id, needle)
      : sql`lower(${servers.name}) = lower(${needle})`
  );
  return rows.length === 1 && rows[0] ? toSafeServer(rows[0]) : undefined;
}

export type PreparedServer =
  | { success: true; values: NewServer }
  | { success: false; message: string; code: string };

/**
 * A new server's row from the form input, or the translated refusal. Checks
 * no permission: createServer and adoptGuest do. A key server gets the
 * current instance key (created on first use).
 */
export async function prepareNewServer(
  data: ServerInput
): Promise<PreparedServer> {
  const t = await getServerTranslator("actionErrors");
  const refused = (code: string) => ({
    success: false as const,
    message: t(code),
    code,
  });
  const parsed = serverInputSchema.safeParse(data);
  if (!parsed.success) return refused("invalidInput");
  const { auth = "password", password, sshFrom, ...fields } = parsed.data;
  if (auth === "key") {
    // Installed by hand: the server signs in with the current key, restricted
    // to the from= address its line was written with. No password at all.
    if (password !== undefined) return refused("invalidInput");
    if (sshFrom === undefined || !isValidFrom(sshFrom)) {
      return refused("invalidFrom");
    }
    const key = await ensureCurrentKey();
    return {
      success: true,
      values: {
        ...fields,
        auth: "key",
        password: null,
        sshKeyId: key.id,
        sshFrom,
        // Not proven until a key login succeeds: Check key login on the
        // server page (or a move or rotation) clears it.
        keyError: KEY_NOT_VERIFIED,
      },
    };
  }
  if (sshFrom !== undefined) return refused("invalidInput");
  return {
    success: true,
    values: {
      ...fields,
      auth: "password",
      password: password === undefined ? null : encryptSecret(password),
    },
  };
}

/** Insert a prepared server, on `tx` when the caller holds a transaction. */
export async function insertServer(
  tx: Pick<typeof db, "insert">,
  values: NewServer
): Promise<Server> {
  return one(await tx.insert(servers).values(values).returning(), "server");
}

/** The `server.created` row. Display fields only: never the password. */
export async function recordServerCreated(
  actorId: string,
  created: Server,
  via?: WriteVia
): Promise<void> {
  await recordActivity({
    actorId,
    action: "server.created",
    entityType: "server",
    entityId: created.id,
    data: {
      server: created.name,
      host: created.host,
      username: created.username,
      auth: created.auth,
      placement: created.placement,
      infraOnly: String(created.infraOnly),
      ...(created.sshFrom ? { sshFrom: created.sshFrom } : {}),
      ...viaActivityData(via),
    },
  });
}

export async function createServer(
  data: ServerInput
): Promise<ActionResponse<Server>> {
  return createServerFor(await accessScopeFromSession(), data);
}

/**
 * createServer for an explicit scope (the agent actions): the UI's strong
 * sign-in, or an agent's strong approval. A refusal carries its code.
 */
export async function createServerFor(
  scope: AccessScope,
  data: ServerInput,
  via?: WriteVia
): Promise<ActionResponse<Server>> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const prepared = await prepareNewServer(data);
  if (!prepared.success) return prepared;
  const t = await getServerTranslator("actionErrors");
  try {
    const created = await insertServer(db, prepared.values);
    await recordServerCreated(scope.userId, created, via);
    return { success: true, data: created, message: t("serverCreated") };
  } catch (error) {
    console.error("Failed to create server:", error);
    return failed(t, "serverCreateFailed");
  }
}

/** A refusal as the server pages answer it: its words and its code. */
function failed(
  t: (key: string) => string,
  code: string
): { success: false; message: string; code: string } {
  return { success: false, message: t(code), code };
}

/** Also the Proxmox address update's (proxmox-discovery). */
export async function updateServer(
  id: string,
  data: Partial<NewServer>
): Promise<ActionResponse> {
  return updateServerFor(await accessScopeFromSession(), id, data);
}

/**
 * updateServer for an explicit scope (the agent actions): the UI's strong
 * sign-in, or an agent's strong approval. A refusal carries its code.
 */
export async function updateServerFor(
  scope: AccessScope,
  id: string,
  data: Partial<NewServer>,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  const parsed = serverUpdateSchema.safeParse(data);
  if (!parsed.success) return failed(t, "invalidInput");
  // Encrypt the password only when the edit actually supplies one; an omitted
  // password means "keep the stored (already-encrypted) value".
  const patch = { ...parsed.data };
  const settingPassword = Boolean(patch.password);
  if (patch.password) patch.password = encryptSecret(patch.password);
  const [before] = await db
    .select({
      name: servers.name,
      host: servers.host,
      username: servers.username,
      sftpRoot: servers.sftpRoot,
      placement: servers.placement,
      infraOnly: servers.infraOnly,
      auth: servers.auth,
    })
    .from(servers)
    .where(eq(servers.id, id))
    .limit(1);
  if (settingPassword && before?.auth === "key") {
    return failed(t, "keyServerNoPassword");
  }
  // The stored password must not follow the server to another host (as a
  // connection test's must not): a new host needs the password again. A key
  // server's key only signs a challenge.
  const passwordFollowsHost = (current: { host: string; auth: string }) =>
    patch.host !== undefined &&
    current.host !== patch.host &&
    current.auth === "password" &&
    !settingPassword;
  if (before && passwordFollowsHost(before)) {
    return failed(t, "serverPasswordRequiredForHostChange");
  }
  let hostKeyCleared = false;
  let passwordRequired = false;
  try {
    const write = (
      tx: Pick<typeof db, "update">,
      reset: Partial<NewServer> = {}
    ) =>
      tx
        .update(servers)
        .set({ ...patch, ...reset, updatedAt: new Date() })
        // A key server stores no password: one sent for it is refused, also
        // when the server moved to the key since it was read.
        .where(
          settingPassword
            ? and(eq(servers.id, id), eq(servers.auth, "password"))
            : eq(servers.id, id)
        )
        .returning();
    const newHost = patch.host;
    // A new address never inherits the old pin. The row is locked so a
    // connection pinning the old host's key cannot land in between.
    const [updated] =
      newHost === undefined
        ? await write(db)
        : await db.transaction(async (tx) => {
            const [current] = await tx
              .select({ host: servers.host, auth: servers.auth })
              .from(servers)
              .where(eq(servers.id, id))
              .for("update");
            // Moved to the password since it was read: nothing is written.
            if (current && passwordFollowsHost(current)) {
              passwordRequired = true;
              return [];
            }
            const moved = current !== undefined && current.host !== newHost;
            hostKeyCleared = moved;
            // The old name's stored lookup does not describe the new host;
            // the next Proxmox sync resolves it.
            return write(
              tx,
              moved
                ? {
                    ...HOST_KEY_CLEARED,
                    resolvedAddresses: null,
                    resolvedAt: null,
                  }
                : {}
            );
          });
    if (passwordRequired) {
      return failed(t, "serverPasswordRequiredForHostChange");
    }
    if (!updated) return failed(t, "serverNotFound");
    // Shown fields as from -> to; the password only as "changed".
    const changes = before
      ? changedFields(
          { ...before, password: null as string | null },
          { ...parsed.data, password: patch.password },
          {
            show: [
              "name",
              "host",
              "username",
              "sftpRoot",
              "placement",
              "infraOnly",
            ],
            secret: ["password"],
          }
        )
      : {};
    if (Object.keys(changes).length > 0) {
      await recordActivity({
        actorId: scope.userId,
        action: "server.updated",
        entityType: "server",
        entityId: id,
        data: {
          server: parsed.data.name ?? before?.name ?? "",
          ...changes,
          ...(hostKeyCleared ? { hostKeyCleared: "true" } : {}),
          ...viaActivityData(via),
        },
      });
    }
    return { success: true, message: t("serverUpdated") };
  } catch (error) {
    console.error(`Failed to update server ${id}:`, error);
    return failed(t, "serverUpdateFailed");
  }
}

/**
 * Probe an SSH connection; nothing is persisted except a first-use host key
 * pin for a saved server. Used by the "Test
 * connection" button on server forms. In edit mode, the password may be
 * omitted — the server is then tested with its stored password or its key,
 * and its host key is verified (or pinned) like any other connection.
 */
export type ServerConnectionTest = {
  host: string;
  username: string;
  password?: string;
  serverId?: string;
  // An unsaved server whose key line was installed by hand.
  auth?: "key";
};

export type ServerConnectionResult =
  | { ok: true }
  | {
      ok: false;
      message: string;
      code?: "passwordRequired" | "hostKeyMismatch";
    };

export async function testServerConnection(
  input: ServerConnectionTest
): Promise<ServerConnectionResult> {
  return testServerConnectionFor(await accessScopeFromSession(), input);
}

/**
 * testServerConnection for an explicit scope (the agent actions): the UI's
 * strong sign-in, or an agent's strong approval (the probe may pin a saved
 * server's first host key, recorded with the agent).
 */
export async function testServerConnectionFor(
  scope: AccessScope,
  input: ServerConnectionTest,
  via?: WriteVia
): Promise<ServerConnectionResult> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");

  const host = input.host.trim();
  const username = input.username.trim();

  if (!host || !username) {
    return { ok: false, message: t("hostAndUsernameRequired") };
  }

  // A typed password is tested as a password login. Otherwise an existing
  // server is tested the way it signs in (its stored password, or the key).
  const keyOnly = input.auth === "key" && !input.password;
  let target: SshTarget = {
    serverId: null,
    host,
    username,
    password: keyOnly ? null : input.password || null,
    auth: keyOnly ? "key" : "password",
  };
  if (input.serverId != null) {
    const [row] = await db
      .select({
        id: servers.id,
        host: servers.host,
        password: servers.password,
        auth: servers.auth,
      })
      .from(servers)
      .where(eq(servers.id, input.serverId))
      .limit(1);
    if (!row) return { ok: false, message: t("serverNotFound") };
    // A host typed over the stored one is another machine, checked against no
    // pin: the stored password must never be sent to it. The key is fine (it
    // only signs a challenge).
    const sameHost = row.host === host;
    if (!input.password && !sameHost && row.auth === "password") {
      return {
        ok: false,
        code: "passwordRequired",
        message: t("passwordRequired"),
      };
    }
    target = {
      serverId: sameHost ? row.id : null,
      host,
      username,
      password:
        input.password || (sameHost ? decryptNullable(row.password) : null),
      auth: input.password ? "password" : row.auth,
    };
  }

  if (target.auth === "password" && !target.password) {
    return { ok: false, message: t("passwordRequiredForTest") };
  }

  const result = await testSshConnection(target, {
    actor: scope.userId,
    ...(via && { via }),
  });
  if (!result.ok && result.code === "hostKeyMismatch") {
    return {
      ok: false,
      code: "hostKeyMismatch",
      message: t("hostKeyMismatch"),
    };
  }
  return result;
}

export type BulkDeleteServersResult =
  | {
      success: true;
      deleted: number;
      failed: { id: string; message: string; code: string }[];
    }
  | { success: false; message: string };

/**
 * Bulk-delete servers by ID. Servers referenced by any project (FK violation,
 * pg code 23503) are skipped and reported back so the caller can surface a
 * partial-success toast — the operation is intentionally not transactional
 * because one in-use server shouldn't block deleting the rest.
 */
export async function bulkDeleteServers(
  ids: string[]
): Promise<BulkDeleteServersResult> {
  return bulkDeleteServersFor(await accessScopeFromSession(), ids);
}

/**
 * bulkDeleteServers for an explicit scope (the agent actions): the UI's
 * strong sign-in, or an agent's strong approval.
 */
export async function bulkDeleteServersFor(
  scope: AccessScope,
  ids: string[],
  via?: WriteVia
): Promise<BulkDeleteServersResult> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  if (ids.length === 0) {
    return { success: true, deleted: 0, failed: [] };
  }
  // Names are read first: the rows are gone after the delete.
  // A failed read never blocks the delete: the id stands in for the name.
  const named = await bestEffort(
    () =>
      db
        .select({ id: servers.id, name: servers.name })
        .from(servers)
        .where(inArray(servers.id, ids)),
    []
  );
  const nameOf = new Map(named.map((row) => [row.id, row.name]));
  let deleted = 0;
  const deletedNames: string[] = [];
  const failures: { id: string; message: string; code: string }[] = [];
  const fail = (id: string, code: string) =>
    failures.push({ id, message: t(code), code });
  for (const id of ids) {
    try {
      const result = await db
        .delete(servers)
        .where(eq(servers.id, id))
        .returning({ id: servers.id });
      if (result.length > 0) {
        deleted += 1;
        deletedNames.push(nameOf.get(id) ?? id);
      } else {
        fail(id, "serverNotFound");
      }
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "23503") {
        fail(id, "serverInUse");
        continue;
      }
      console.error(`Failed to delete server ${id}:`, error);
      fail(id, "serverDeleteFailed");
    }
  }
  if (deleted > 0) {
    await recordActivity({
      actorId: scope.userId,
      action: "server.bulkDeleted",
      entityType: "server",
      data: {
        servers: joinNames(deletedNames),
        count: deleted,
        ...viaActivityData(via),
      },
    });
  }
  return { success: true, deleted, failed: failures };
}

export async function deleteServer(id: string): Promise<ActionResponse> {
  return deleteServerFor(await accessScopeFromSession(), id);
}

/**
 * deleteServer for an explicit scope (the agent actions): the UI's strong
 * sign-in, or an agent's strong approval. A refusal carries its code.
 */
export async function deleteServerFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  try {
    const [named] = await db
      .select({ name: servers.name })
      .from(servers)
      .where(eq(servers.id, id))
      .limit(1);
    await db.delete(servers).where(eq(servers.id, id));
    if (named) {
      await recordActivity({
        actorId: scope.userId,
        action: "server.deleted",
        entityType: "server",
        entityId: id,
        data: { server: named.name, ...viaActivityData(via) },
      });
    }
    return { success: true, message: t("serverDeleted") };
  } catch (error) {
    // FK violation: server is referenced by at least one project.
    const code = (error as { code?: string })?.code;
    if (code === "23503") return failed(t, "serverInUse");
    console.error(`Failed to delete server ${id}:`, error);
    return failed(t, "serverDeleteFailed");
  }
}
