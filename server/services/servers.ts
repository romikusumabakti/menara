import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { type OrgScope, requireOrgPermissionIn } from "@/lib/access-scope";
import { recordActivity } from "@/lib/activity";
import { changedFields } from "@/lib/activity-diff";
import { bestEffort, joinNames } from "@/lib/activity-names";
import { requireSession } from "@/lib/auth-session";
import { requireOrgPermission } from "@/lib/authz";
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
import { normalizeOrgRole } from "@/lib/permissions";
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
  await requireOrgPermission({ server: ["read"] });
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
  | { success: false; message: string };

/**
 * A new server's row from the form input, or the translated refusal. Checks
 * no permission: createServer and adoptGuest do. A key server gets the
 * current instance key (created on first use).
 */
export async function prepareNewServer(
  data: ServerInput
): Promise<PreparedServer> {
  const t = await getServerTranslator("actionErrors");
  const parsed = serverInputSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, message: t("invalidInput") };
  }
  const { auth = "password", password, sshFrom, ...fields } = parsed.data;
  if (auth === "key") {
    // Installed by hand: the server signs in with the current key, restricted
    // to the from= address its line was written with. No password at all.
    if (password !== undefined) {
      return { success: false, message: t("invalidInput") };
    }
    if (sshFrom === undefined || !isValidFrom(sshFrom)) {
      return { success: false, message: t("invalidFrom") };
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
  if (sshFrom !== undefined) {
    return { success: false, message: t("invalidInput") };
  }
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
  created: Server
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
    },
  });
}

export async function createServer(
  data: ServerInput
): Promise<ActionResponse<Server>> {
  const session = await requireOrgPermission({ server: ["manage"] });
  const prepared = await prepareNewServer(data);
  if (!prepared.success) return prepared;
  const t = await getServerTranslator("actionErrors");
  try {
    const created = await insertServer(db, prepared.values);
    await recordServerCreated(session.user.id, created);
    return { success: true, data: created, message: t("serverCreated") };
  } catch (error) {
    console.error("Failed to create server:", error);
    return { success: false, message: t("serverCreateFailed") };
  }
}

export async function updateServer(
  id: string,
  data: Partial<NewServer>
): Promise<ActionResponse> {
  const session = await requireOrgPermission({ server: ["manage"] });
  const t = await getServerTranslator("actionErrors");
  const parsed = serverUpdateSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, message: t("invalidInput") };
  }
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
    return { success: false, message: t("keyServerNoPassword") };
  }
  let hostKeyCleared = false;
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
              .select({ host: servers.host })
              .from(servers)
              .where(eq(servers.id, id))
              .for("update");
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
    if (!updated) {
      return { success: false, message: t("serverNotFound") };
    }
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
        actorId: session.user.id,
        action: "server.updated",
        entityType: "server",
        entityId: id,
        data: {
          server: parsed.data.name ?? before?.name ?? "",
          ...changes,
          ...(hostKeyCleared ? { hostKeyCleared: "true" } : {}),
        },
      });
    }
    return { success: true, message: t("serverUpdated") };
  } catch (error) {
    console.error(`Failed to update server ${id}:`, error);
    return { success: false, message: t("serverUpdateFailed") };
  }
}

/**
 * Probe an SSH connection; nothing is persisted except a first-use host key
 * pin for a saved server. Used by the "Test
 * connection" button on server forms. In edit mode, the password may be
 * omitted — the server is then tested with its stored password or its key,
 * and its host key is verified (or pinned) like any other connection.
 */
export async function testServerConnection(input: {
  host: string;
  username: string;
  password?: string;
  serverId?: string;
  // An unsaved server whose key line was installed by hand.
  auth?: "key";
}): Promise<
  | { ok: true }
  | {
      ok: false;
      message: string;
      code?: "passwordRequired" | "hostKeyMismatch";
    }
> {
  const session = await requireOrgPermission({ server: ["manage"] });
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

  const result = await testSshConnection(target, { actor: session.user.id });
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
      failed: { id: string; message: string }[];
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
  const session = await requireOrgPermission({ server: ["manage"] });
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
  const failed: { id: string; message: string }[] = [];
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
        failed.push({ id, message: t("serverNotFound") });
      }
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "23503") {
        failed.push({ id, message: t("serverInUse") });
        continue;
      }
      console.error(`Failed to delete server ${id}:`, error);
      failed.push({ id, message: t("serverDeleteFailed") });
    }
  }
  if (deleted > 0) {
    await recordActivity({
      actorId: session.user.id,
      action: "server.bulkDeleted",
      entityType: "server",
      data: { servers: joinNames(deletedNames), count: deleted },
    });
  }
  return { success: true, deleted, failed };
}

export async function deleteServer(id: string): Promise<ActionResponse> {
  const session = await requireOrgPermission({ server: ["manage"] });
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
        actorId: session.user.id,
        action: "server.deleted",
        entityType: "server",
        entityId: id,
        data: { server: named.name },
      });
    }
    return { success: true, message: t("serverDeleted") };
  } catch (error) {
    // FK violation: server is referenced by at least one project.
    const code = (error as { code?: string })?.code;
    if (code === "23503") {
      return { success: false, message: t("serverInUse") };
    }
    console.error(`Failed to delete server ${id}:`, error);
    return { success: false, message: t("serverDeleteFailed") };
  }
}
