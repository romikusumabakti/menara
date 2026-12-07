import { and, eq } from "drizzle-orm";
import type { AccessScope } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import {
  AssistantDbLoginMissing,
  AssistantDbLoginRefused,
  grantAssistantDbDatabase,
} from "@/lib/assistant-db/provision";
import { db } from "@/lib/db";
import type { ServiceWithServer } from "@/lib/db/schema";
import { databaseHosts, environmentServices } from "@/lib/db/schema";
import { dbClientUnavailableReason } from "@/lib/db-client/availability";
import { coLocatedDatabaseNames } from "@/lib/db-client/co-located";
import {
  forgetGrants,
  type GrantKind,
  isDatabaseGranted,
  recordDatabaseGrant,
} from "@/lib/db-client/grants";
import { openDbHandle } from "@/lib/db-client/handle";
import {
  DbClientLoginMissing,
  DbClientLoginRefused,
  disableDbClientLogin,
  enableDbClientLogin,
  grantDbClientDatabase,
  type PreflightResult,
  preflightLogin,
} from "@/lib/db-client/provision";
import { closeDbClientSessions } from "@/lib/db-client/registry";
import { acquireSsh } from "@/lib/db-client/ssh-pool";
import { type DbServiceRow, resolveTarget } from "@/lib/db-client/target";
import { isReservedFor, isRestoreArtifactName } from "@/lib/db-restore/names";
import {
  environmentName,
  loadEnvironmentWithServers,
} from "@/lib/environments";
import { decryptNullable, encryptNullable } from "@/lib/secrets";
import { findService } from "@/lib/services";
import { redactSecrets } from "@/lib/ssh";
import { tearingDownIn } from "@/lib/teardown/guard";
import { decodeVariableValue } from "@/lib/variables/managed-env";
import { getVariable } from "@/lib/variables/repository";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import {
  approvedScopeActor,
  type DatabaseActor,
  sessionActor,
} from "@/server/services/database-actor";
import { probeServerDatabases } from "@/server/services/databases";
import { withoutRestoreArtifacts } from "@/server/services/previous-copy-guards";
import { teardownRunningError } from "@/server/services/teardown-runs";

// DB client access per environment (spec Goals 2-3): off by default; only
// admin and infra (org server:manage, on top of editing the environment)
// turn it on or off, since enabling creates privileged logins on the
// database server. Enabling provisions the full login and the data (DML
// only) login (lib/db-client/provision), gives both the environment's
// database and proves them (preflight) before the row says enabled;
// disabling turns the row off first, then drops both logins with their
// rights everywhere. A shared binding provisions nothing: its full sessions
// use the binding's own role, which enabling only proves (and only while
// access is on, ruling 17), and it has no data login. Further databases get their rights when the DB client first
// opens them at a level (ensureDatabaseGrant). Passwords never leave the
// server: not in a response, an activity row, an error or a log line.

/** What the settings tab gets back: never a password. */
export type DbClientAccess = {
  enabled: boolean;
  login: string | null;
  dataLogin: string | null;
  enabledAt: string | null;
  // Shared binding: sessions use the binding's own role.
  shared: boolean;
};

const ACTION = "environment.dbClientAccess";

async function refuse(
  status: 409 | 502,
  code: string,
  params?: Record<string, string>
): Promise<never> {
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(status, code, t(code, params), params);
}

function view(row: {
  dbClientEnabled: boolean;
  dbClientLogin: string | null;
  dbClientDataLogin: string | null;
  dbClientEnabledAt: Date | null;
  dbKind: string | null;
}): DbClientAccess {
  return {
    enabled: row.dbClientEnabled,
    login: row.dbClientLogin,
    dataLogin: row.dbClientDataLogin,
    enabledAt: row.dbClientEnabledAt?.toISOString() ?? null,
    shared: row.dbKind === "shared",
  };
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const serviceRow = (id: string) => eq(environmentServices.id, id);

/** Every secret a provisioning error could echo, for redaction. */
function secretsOf(service: ServiceWithServer, ...more: (string | null)[]) {
  return [
    service.dbPassword,
    service.dbClientPassword,
    service.dbClientDataPassword,
    service.assistantDbPassword,
    service.server.password,
    ...more,
  ].filter((s): s is string => Boolean(s));
}

/** Turns DB client access on (admin/infra). See setDbClientAccess. */
export function enableDbClient(environmentId: string) {
  return setDbClientAccess(environmentId, true);
}

/** Turns DB client access off and drops both logins (admin/infra). */
export function disableDbClient(environmentId: string) {
  return setDbClientAccess(environmentId, false);
}

/**
 * Turns DB client access for an environment on or off. 403 below
 * admin/infra; 409 without a database service, for a database the DB
 * client can't serve (dbClientUnavailable), a login name taken by someone
 * else, or a failed preflight (its code: dbClientTrustAuth,
 * dbClientTrustworthy, dbClientAuthFailed, …); 502 when the database server
 * refused (the reason redacted). Enabling again refreshes the login and
 * keeps its password; disabling one that is off is a no-op.
 */
export async function setDbClientAccess(
  environmentId: string,
  enabled: boolean
): Promise<DbClientAccess> {
  return setAccess(sessionActor, environmentId, enabled);
}

/**
 * setDbClientAccess for a scope (an agent's): org server:manage stands on a strong
 * approval of the call; the activity row names the agent.
 */
export async function setDbClientAccessFor(
  scope: AccessScope,
  environmentId: string,
  enabled: boolean,
  via?: WriteVia
): Promise<DbClientAccess> {
  return setAccess(
    await approvedScopeActor(scope, via),
    environmentId,
    enabled
  );
}

async function setAccess(
  actor: DatabaseActor,
  environmentId: string,
  enabled: boolean
): Promise<DbClientAccess> {
  const user = await actor.require(
    { environmentId },
    { environment: ["update"] }
  );
  user.org.require({ server: ["manage"] });
  const environment = await loadEnvironmentWithServers(environmentId);
  const stored = environment ? findService(environment, "db") : undefined;
  if (!stored) return refuse(409, "dbClientNoDatabase");
  const name = (await environmentName(environmentId)) ?? "";
  return enabled
    ? enable(environmentId, stored, user.userId, name, actor.via)
    : disable(environmentId, stored, user.userId, name, actor.via);
}

type EnableOutcome =
  | { ok: true; row: typeof environmentServices.$inferSelect; was: boolean }
  | { ok: false; tearingDown: true }
  | { ok: false; refused: string }
  | { ok: false; preflight: Extract<PreflightResult, { ok: false }> }
  | { ok: false; error: string };

async function enable(
  environmentId: string,
  stored: ServiceWithServer,
  actorId: string,
  name: string,
  via: WriteVia | undefined
): Promise<DbClientAccess> {
  const reason = dbClientUnavailableReason({
    dbKind: stored.dbKind,
    serviceType: stored.serviceType,
    dbType: stored.dbType,
    dbName: stored.dbName,
    dbRole: stored.dbRole,
    dbPasswordVariable: stored.dbPasswordVariable,
    hasAdminPassword: Boolean(stored.dbPassword),
  });
  if (reason) return refuse(409, "dbClientUnavailable", { reason });
  const database = stored.dbName as string;
  const shared = stored.dbKind === "shared";
  // Logins this enable made that no committed row records yet: if the row
  // write or the commit fails they are dropped again, else the next enable
  // would find them and refuse (dbClientLoginExists).
  let unrecorded: string[] = [];
  // The passwords this enable generated, for redaction (not stored yet).
  const generated: string[] = [];
  const dropUnrecorded = async (why: string) => {
    const logins = unrecorded;
    unrecorded = [];
    for (const login of logins) {
      await disableDbClientLogin(stored, { environmentId, login }).catch(
        (error: unknown) => {
          console.error(
            `Dropping the unrecorded DB client login ${login} of environment ${environmentId} failed: ${redactSecrets(messageOf(error), secretsOf(stored, ...generated))}`
          );
        }
      );
    }
    if (logins.length > 0) {
      console.error(
        `DB client logins ${logins.join(", ")} of environment ${environmentId} dropped again: ${why}`
      );
    }
  };
  // The row lock serializes toggles and grants of one environment; the
  // environment's shared lock keeps a teardown or a Menara-only delete out
  // while a login is made.
  let result: EnableOutcome | null;
  try {
    result = await enableInTransaction();
  } catch (error) {
    await dropUnrecorded(
      `storing them failed: ${redactSecrets(messageOf(error), secretsOf(stored, ...generated))}`
    );
    throw error;
  }
  if (!result?.ok) await dropUnrecorded("the environment was not updated");
  unrecorded = [];
  async function enableInTransaction() {
    return db.transaction(async (tx): Promise<EnableOutcome | null> => {
      if (await tearingDownIn(tx, environmentId)) {
        return { ok: false, tearingDown: true };
      }
      const [locked] = await tx
        .select({
          enabled: environmentServices.dbClientEnabled,
          login: environmentServices.dbClientLogin,
          dataLogin: environmentServices.dbClientDataLogin,
        })
        .from(environmentServices)
        .where(serviceRow(stored.id))
        .for("update");
      if (!locked) return null;
      let full: { login: string; password: string } | null = null;
      let data: { login: string; password: string } | null = null;
      // A first enable leaves nothing behind; the environment's own logins
      // stay (they were working before).
      const dropNew = async () => {
        unrecorded = [];
        for (const [made, own] of [
          [full, locked.login],
          [data, locked.dataLogin],
        ] as const) {
          if (made && made.login !== own) {
            await disableDbClientLogin(stored, {
              environmentId,
              login: made.login,
            }).catch(() => {});
          }
        }
      };
      const track = () => {
        unrecorded = [
          ...(full && full.login !== locked.login ? [full.login] : []),
          ...(data && data.login !== locked.dataLogin ? [data.login] : []),
        ];
      };
      if (!shared) {
        try {
          full = await enableDbClientLogin(stored, {
            environmentId,
            ownLogin: locked.login,
            password: stored.dbClientPassword,
            kind: "full",
          });
          track();
          generated.push(full.password);
          await grantDbClientDatabase(stored, {
            environmentId,
            login: full.login,
            database,
            readLogin: stored.assistantDbEnabled
              ? stored.assistantDbLogin
              : null,
            kind: "full",
          });
          data = await enableDbClientLogin(stored, {
            environmentId,
            ownLogin: locked.dataLogin,
            password: stored.dbClientDataPassword,
            kind: "data",
          });
          track();
          generated.push(data.password);
          await grantDbClientDatabase(stored, {
            environmentId,
            login: data.login,
            database,
            readLogin: null,
            kind: "data",
            fullLogin: full.login,
          });
        } catch (error) {
          await dropNew();
          if (error instanceof DbClientLoginRefused) {
            return { ok: false, refused: error.login };
          }
          if (error instanceof CodedHTTPException) {
            return {
              ok: false,
              preflight: {
                ok: false,
                code: error.code,
                params: error.params ?? {},
              },
            };
          }
          return { ok: false, error: messageOf(error) };
        }
      }
      const fullCreds = full
        ? { user: full.login, password: full.password }
        : await bindingCredentials(stored);
      let checked: PreflightResult = fullCreds
        ? await preflight(stored, database, { creds: fullCreds })
        : { ok: false, code: "dbClientBindingPasswordMissing", params: {} };
      if (checked.ok && data) {
        checked = await preflight(stored, database, {
          creds: { user: data.login, password: data.password },
        });
      }
      if (!checked.ok) {
        await dropNew();
        return { ok: false, preflight: checked };
      }
      const [row] = await tx
        .update(environmentServices)
        .set({
          dbClientEnabled: true,
          dbClientLogin: full?.login ?? null,
          dbClientPassword: encryptNullable(full?.password ?? null),
          dbClientDataLogin: data?.login ?? null,
          dbClientDataPassword: encryptNullable(data?.password ?? null),
          ...(locked.enabled
            ? {}
            : { dbClientEnabledAt: new Date(), dbClientEnabledBy: actorId }),
        })
        .where(serviceRow(stored.id))
        .returning();
      if (full) await recordDatabaseGrant(stored.id, database, "full", tx);
      if (data) await recordDatabaseGrant(stored.id, database, "data", tx);
      return row ? { ok: true, row, was: locked.enabled } : null;
    });
  }
  if (!result) return refuse(409, "dbClientNoDatabase");
  if (!result.ok) {
    if ("tearingDown" in result) throw teardownRunningError();
    if ("refused" in result) {
      return refuse(409, "dbClientLoginExists", { login: result.refused });
    }
    if ("preflight" in result) {
      const { code, params } = result.preflight;
      return refuse(409, code, stringParams(params));
    }
    const reasonText = redactSecrets(result.error, secretsOf(stored));
    console.error(
      `DB client login for environment ${environmentId} failed: ${reasonText}`
    );
    return refuse(502, "dbClientProvisionFailed", { reason: reasonText });
  }
  if (!result.was) {
    await recordActivity({
      actorId,
      action: ACTION,
      entityType: "environment",
      entityId: environmentId,
      data: { environment: name, enabled: "true", ...viaActivityData(via) },
    });
  }
  return view(result.row);
}

function stringParams(
  params: Record<string, string | number>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(params).map(([k, v]) => [k, String(v)])
  );
}

async function disable(
  environmentId: string,
  stored: ServiceWithServer,
  actorId: string,
  name: string,
  via: WriteVia | undefined
): Promise<DbClientAccess> {
  // Off first and committed: no new DB client session starts, even if the
  // database server can't be reached to drop the login.
  const [off] = await db
    .update(environmentServices)
    .set({ dbClientEnabled: false })
    .where(
      and(serviceRow(stored.id), eq(environmentServices.dbClientEnabled, true))
    )
    .returning({ id: environmentServices.id });
  if (off) {
    await recordActivity({
      actorId,
      action: ACTION,
      entityType: "environment",
      entityId: environmentId,
      data: { environment: name, enabled: "false", ...viaActivityData(via) },
    });
  }
  // Open sessions keep their connections otherwise (dropping a role
  // doesn't end them): close them, rolling back what they held.
  await closeDbClientSessions(environmentId, ["full", "data"]);
  const result = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({
        login: environmentServices.dbClientLogin,
        dataLogin: environmentServices.dbClientDataLogin,
      })
      .from(environmentServices)
      .where(serviceRow(stored.id))
      .for("update");
    if (!locked) return null;
    // Each login dropped is forgotten at once: a failure on the other one
    // keeps only that one recorded (a retry drops it).
    for (const [kind, login] of [
      ["full", locked.login],
      ["data", locked.dataLogin],
    ] as const) {
      if (login) {
        try {
          await disableDbClientLogin(stored, { environmentId, login });
        } catch (error) {
          return {
            ok: false as const,
            error: redactSecrets(messageOf(error), secretsOf(stored)),
            login,
          };
        }
      }
      await forgetGrants(stored.id, kind, tx);
      await tx
        .update(environmentServices)
        .set(
          kind === "full"
            ? { dbClientLogin: null, dbClientPassword: null }
            : { dbClientDataLogin: null, dbClientDataPassword: null }
        )
        .where(serviceRow(stored.id));
    }
    const [row] = await tx
      .update(environmentServices)
      .set({
        dbClientEnabled: false,
        dbClientLogin: null,
        dbClientPassword: null,
        dbClientDataLogin: null,
        dbClientDataPassword: null,
        dbClientEnabledAt: null,
        dbClientEnabledBy: null,
      })
      .where(serviceRow(stored.id))
      .returning();
    return row ? { ok: true as const, row } : null;
  });
  if (!result) return refuse(409, "dbClientNoDatabase");
  if (!result.ok) {
    console.error(
      `Dropping the DB client login of environment ${environmentId} failed: ${result.error}`
    );
    return refuse(502, "dbClientDropFailed", {
      login: result.login,
      reason: result.error,
    });
  }
  return view(result.row);
}

// --- Per-database grants -------------------------------------------------------

/**
 * Gives the login of `kind` its rights in `database` the first time the DB
 * client opens it there, and records it (db_client_grants). The boundary
 * (requireEnvironmentDatabase) runs first on every call, recorded or not —
 * for a dedicated binding that lists the server's databases; only the grant
 * itself is skipped for a recorded database. `full`: the DB client's full
 * login (a shared binding needs nothing: its role owns its database);
 * `data`: its
 * data (DML only) login, refused with dbClientDataLoginMissing when there is
 * none (a shared binding, or access enabled before it existed: turning
 * access off and on again makes it); `read`: the environment's read-only
 * (Assistant) login, refused with dbClientReadOnlyLoginMissing while that is
 * off. `full` and `data` are refused (dbClientDisabled) while DB client
 * access is off. Refuses (dbClientDatabaseNotAllowed) a database that is not
 * one of the environment's own. Coded errors only, never a password.
 */
export async function ensureDatabaseGrant(
  service: ServiceWithServer,
  database: string,
  kind: GrantKind
): Promise<void> {
  await requireEnvironmentDatabase(service, database);
  if (kind === "full" && service.dbKind === "shared") return;
  if (kind === "data" && service.dbKind === "shared") {
    return refuse(409, "dbClientDataLoginMissing");
  }
  if (await isDatabaseGranted(service.id, database, kind)) return;
  const failure = await db.transaction(
    async (tx): Promise<GrantFailure | { teardown: true } | null> => {
      const [locked] = await tx
        .select({
          environmentId: environmentServices.environmentId,
          enabled: environmentServices.dbClientEnabled,
          login: environmentServices.dbClientLogin,
          dataLogin: environmentServices.dbClientDataLogin,
          readEnabled: environmentServices.assistantDbEnabled,
          readLogin: environmentServices.assistantDbLogin,
          readPassword: environmentServices.assistantDbPassword,
        })
        .from(environmentServices)
        .where(serviceRow(service.id))
        .for("update");
      if (!locked) return { code: "dbClientNoDatabase" };
      if (await tearingDownIn(tx, locked.environmentId)) {
        return { teardown: true };
      }
      if (await isDatabaseGranted(service.id, database, kind, tx)) return null;
      if (kind === "full") {
        if (!(locked.enabled && locked.login)) {
          return { code: "dbClientDisabled" };
        }
        try {
          await grantDbClientDatabase(service, {
            environmentId: locked.environmentId,
            login: locked.login,
            database,
            readLogin: locked.readEnabled ? locked.readLogin : null,
            kind: "full",
          });
        } catch (error) {
          return grantFailure(error, service, database);
        }
      } else if (kind === "data") {
        if (!locked.enabled) return { code: "dbClientDisabled" };
        if (!locked.dataLogin) return { code: "dbClientDataLoginMissing" };
        try {
          await grantDbClientDatabase(service, {
            environmentId: locked.environmentId,
            login: locked.dataLogin,
            database,
            readLogin: null,
            kind: "data",
            fullLogin: locked.login,
          });
        } catch (error) {
          return grantFailure(error, service, database);
        }
      } else {
        if (!(locked.readEnabled && locked.readLogin)) {
          return { code: "dbClientReadOnlyLoginMissing" };
        }
        // The stored password as the locked row holds it (not the caller's
        // snapshot): two first opens never set two different passwords.
        const stored = storedPassword(locked.readPassword);
        let granted: { password: string | null };
        try {
          granted = await grantAssistantDbDatabase(service, {
            environmentId: locked.environmentId,
            login: locked.readLogin,
            password: stored,
            database,
            appRoles: [service.dbRole, locked.login].filter((r): r is string =>
              Boolean(r)
            ),
          });
        } catch (error) {
          return grantFailure(error, service, database);
        }
        if (granted.password !== stored) {
          await tx
            .update(environmentServices)
            .set({ assistantDbPassword: encryptNullable(granted.password) })
            .where(
              and(
                serviceRow(service.id),
                eq(environmentServices.assistantDbLogin, locked.readLogin)
              )
            );
        }
      }
      await recordDatabaseGrant(service.id, database, kind, tx);
      return null;
    }
  );
  if (!failure) return;
  if ("teardown" in failure) throw teardownRunningError();
  return refuse(failure.status ?? 409, failure.code, failure.params);
}

/** Decrypted; null when there is none or it can't be decrypted (a new one is made). */
function storedPassword(encrypted: string | null): string | null {
  try {
    return decryptNullable(encrypted);
  } catch {
    return null;
  }
}

/**
 * Refuses (dbClientDatabaseNotAllowed) a database that is not one of the
 * environment's own, before anything else: a shared binding reaches its
 * own database only (the host holds other environments'); a dedicated one
 * the databases its server lists, as the Databases page shows them, never
 * a restore's own databases (previous copies, scratch, swapping, retiring),
 * recorded or not, and never another environment's configured database at
 * the same location or a restore name reserved for it (admin/infra may bind
 * several environments to one server; compared as the engine compares
 * names: case-insensitively on SQL Server and MySQL). The configured
 * database is always the environment's.
 */
async function requireEnvironmentDatabase(
  service: ServiceWithServer,
  database: string
): Promise<void> {
  const notAllowed = () =>
    refuse(409, "dbClientDatabaseNotAllowed", { database });
  if (database === service.dbName) return;
  if (service.dbKind === "shared" || !service.dbType) return notAllowed();
  const engine = service.dbType;
  if (isRestoreArtifactName(engine, database)) return notAllowed();
  const norm =
    engine === "postgres" ? (s: string) => s : (s: string) => s.toLowerCase();
  const others = await coLocatedDatabaseNames(service);
  if (
    others.some(
      (other) =>
        norm(other) === norm(database) || isReservedFor(engine, other, database)
    )
  ) {
    return notAllowed();
  }
  const environment = await loadEnvironmentWithServers(service.environmentId);
  if (!environment) return refuse(409, "dbClientNoDatabase");
  let listed: { name: string }[];
  try {
    listed = await withoutRestoreArtifacts(
      environment,
      await probeServerDatabases(environment)
    );
  } catch (error) {
    const reason = redactSecrets(messageOf(error), secretsOf(service));
    console.error(`Listing the databases for the DB client failed: ${reason}`);
    return refuse(502, "dbClientGrantFailed", { database, reason });
  }
  if (!listed.some((e) => e.name === database)) return notAllowed();
}

type GrantFailure = {
  code: string;
  status?: 409 | 502;
  params?: Record<string, string>;
};

function grantFailure(
  error: unknown,
  service: ServiceWithServer,
  database: string
): GrantFailure {
  if (error instanceof CodedHTTPException) {
    return { code: error.code, params: stringParams(error.params ?? {}) };
  }
  if (error instanceof DbClientLoginMissing) {
    return { code: "dbClientLoginMissing", params: { login: error.login } };
  }
  if (error instanceof AssistantDbLoginMissing) {
    return { code: "dbClientReadOnlyLoginMissing" };
  }
  if (
    error instanceof DbClientLoginRefused ||
    error instanceof AssistantDbLoginRefused
  ) {
    return { code: "dbClientLoginExists", params: { login: error.login } };
  }
  const reason = redactSecrets(messageOf(error), secretsOf(service));
  console.error(`DB client grant on ${database} failed: ${reason}`);
  return {
    code: "dbClientGrantFailed",
    status: 502,
    params: { database, reason },
  };
}

// --- Credentials, target, preflight ----------------------------------------------

/**
 * The credentials a DB client session of `kind` logs in with: `full` the
 * DB client's full login (a shared binding: its own role, password from its
 * variable; either only while DB client access is on), `data` its data login (none on a shared binding), `read` the
 * read-only login. Null when there is none (the caller answers
 * dbClientDisabled / dbClientDataLoginMissing /
 * dbClientReadOnlyLoginMissing). Server-only.
 */
export async function dbClientCredentials(
  service: ServiceWithServer,
  kind: GrantKind
): Promise<{ user: string; password: string } | null> {
  if (kind === "read") {
    return service.assistantDbEnabled &&
      service.assistantDbLogin &&
      service.assistantDbPassword
      ? {
          user: service.assistantDbLogin,
          password: service.assistantDbPassword,
        }
      : null;
  }
  if (kind === "data") {
    return service.dbKind !== "shared" &&
      service.dbClientEnabled &&
      service.dbClientDataLogin &&
      service.dbClientDataPassword
      ? {
          user: service.dbClientDataLogin,
          password: service.dbClientDataPassword,
        }
      : null;
  }
  // DB client access off means off on a shared binding too (ruling 17).
  if (!service.dbClientEnabled) return null;
  if (service.dbKind === "shared") return bindingCredentials(service);
  return service.dbClientEnabled &&
    service.dbClientLogin &&
    service.dbClientPassword
    ? { user: service.dbClientLogin, password: service.dbClientPassword }
    : null;
}

/**
 * The login a DB client session of `kind` connects as while that login is
 * on — the conditions of dbClientCredentials, without handing a password
 * out — else null. The cores check it on every call: a session whose login
 * was turned off since it opened (a shared binding's too, or one that lost
 * its password variable) is closed.
 */
export async function dbClientLoginName(
  service: ServiceWithServer,
  kind: GrantKind
): Promise<string | null> {
  if (kind === "read") {
    return service.assistantDbEnabled ? service.assistantDbLogin : null;
  }
  if (kind === "data") {
    return service.dbKind !== "shared" && service.dbClientEnabled
      ? service.dbClientDataLogin
      : null;
  }
  if (!service.dbClientEnabled) return null;
  if (service.dbKind === "shared") {
    return service.dbRole && (await bindingPassword(service))
      ? service.dbRole
      : null;
  }
  return service.dbClientEnabled ? service.dbClientLogin : null;
}

/** A shared binding's role and its password from the environment variable. */
async function bindingCredentials(
  service: ServiceWithServer
): Promise<{ user: string; password: string } | null> {
  if (!service.dbRole) return null;
  const password = await bindingPassword(service);
  return password ? { user: service.dbRole, password } : null;
}

/** The binding's password variable's value: a set secret, else null. */
async function bindingPassword(
  service: ServiceWithServer
): Promise<string | null> {
  if (!service.dbPasswordVariable) return null;
  const variable = await getVariable(
    service.environmentId,
    service.dbPasswordVariable
  );
  if (!variable || variable.kind === "plain" || !variable.value) return null;
  return decodeVariableValue(variable) || null;
}

/** Where lib/db-client/target finds the engine for this db service. */
export async function dbServiceRowOf(
  service: ServiceWithServer
): Promise<DbServiceRow> {
  if (!service.dbType) throw new Error("the database service has no engine");
  let databaseHost: DbServiceRow["databaseHost"] = null;
  if (service.databaseHostId) {
    const [host] = await db
      .select({
        containerName: databaseHosts.containerName,
        network: databaseHosts.network,
      })
      .from(databaseHosts)
      .where(eq(databaseHosts.id, service.databaseHostId));
    databaseHost = host ?? null;
  }
  const runtime = service.server.preflight?.runtime;
  return {
    serviceType: service.serviceType,
    serviceName: service.serviceName,
    dbType: service.dbType,
    databaseHost,
    runtime: runtime
      ? { docker: runtime.docker, podman: runtime.podman }
      : null,
    trustServerCertificate: service.dbClientTrustServerCertificate,
  };
}

/**
 * Proves the login of `kind` on `database` the way a DB client session
 * will connect (lib/db-client/provision#preflightLogin): the right password
 * connects, a wrong one is refused (dbClientTrustAuth when it is not,
 * except on the exec bridge, where it is reported as `trustAuth`); SQL
 * Server refuses a TRUSTWORTHY database owned by a sysadmin
 * (dbClientTrustworthy). `creds` overrides the stored credentials (enabling
 * proves a login before it is stored).
 */
export async function preflight(
  service: ServiceWithServer,
  database: string,
  opts: {
    kind?: GrantKind;
    creds?: { user: string; password: string };
  } = {}
): Promise<PreflightResult> {
  const creds =
    opts.creds ?? (await dbClientCredentials(service, opts.kind ?? "full"));
  if (!creds) {
    return {
      ok: false,
      code:
        opts.kind === "read"
          ? "dbClientReadOnlyLoginMissing"
          : opts.kind === "data"
            ? "dbClientDataLoginMissing"
            : "dbClientDisabled",
      params: {},
    };
  }
  let row: DbServiceRow;
  try {
    row = await dbServiceRowOf(service);
  } catch {
    return { ok: false, code: "dbClientPreflightFailed", params: { database } };
  }
  let lease: Awaited<ReturnType<typeof acquireSsh>>;
  try {
    lease = await acquireSsh(service.serverId);
  } catch {
    return { ok: false, code: "dbClientPreflightFailed", params: { database } };
  }
  try {
    return await preflightLogin(
      { service: row, database, creds, ssh: lease.client },
      { resolveTarget, openDbHandle }
    );
  } finally {
    lease.release();
  }
}
