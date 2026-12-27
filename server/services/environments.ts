import {
  and,
  asc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  type AccessScope,
  accessScopeFromSession,
  projectRoleIn,
  requireProjectPermissionIn,
  scopedProjectFilter,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { changedFields } from "@/lib/activity-diff";
import {
  databaseHostNameOf,
  projectNameOf,
  serverNameOf,
  userNameOf,
  withoutCredentials,
} from "@/lib/activity-names";
import { viaActivityData } from "@/lib/activity-via";
import { assignableUsersWhere } from "@/lib/assignees";
import { getServerSession } from "@/lib/auth-session";
import {
  ForbiddenError,
  getProjectRole,
  projectScope,
  requireProjectPermission,
} from "@/lib/authz";
import { type DbTransaction, db } from "@/lib/db";
import { one } from "@/lib/db/one";
import type {
  EnvironmentWithServers,
  SafeEnvironmentWithServers,
} from "@/lib/db/schema";
import {
  databaseHosts,
  deployments,
  deployTargets,
  type Environment,
  type EnvironmentListItem,
  environmentAccess,
  environmentFavorites,
  environmentMailpit,
  environmentServices,
  environmentSlugAliases,
  environmentStorage,
  environments,
  environmentVariables,
  type NewEnvironment,
  type NewEnvironmentService,
  projectMembers,
  projects,
  servers,
  users as userTable,
} from "@/lib/db/schema";
import { dbLocationOf, relocatePreviousCopies } from "@/lib/db-restore/copies";
import { pgErrorCode } from "@/lib/domains/errors";
import {
  projectSlugsInUse,
  resolveEnvironmentBySlug,
} from "@/lib/environment-slug";
import { drainLegacyConnections } from "@/lib/environment-storage";
import {
  changedInfraFields,
  loadEnvironmentWithServers,
  loadSafeEnvironment,
  ownerIdToVerify,
} from "@/lib/environments";
import {
  canOrg,
  canPlaceEnvironment,
  type ProjectRole,
} from "@/lib/permissions";
import { recordTargetSourceIn } from "@/lib/project-sources";
import { projectReleasableSql } from "@/lib/releases/repository";
import { RESERVED_ENV_SLUGS } from "@/lib/reserved-paths";
import {
  type RunningTarget,
  resolveRunningTargets,
  resolveRunningTargetsByEnvironment,
} from "@/lib/running-sources";
import { encryptNullable } from "@/lib/secrets";
import { findService, hasService, type ServiceRole } from "@/lib/services";
import {
  baseEnvSlug,
  ENV_SLUG_MAX_LENGTH,
  envSlugProblem,
} from "@/lib/setup/slug";
import { holdEnvironmentExclusive, tearingDownIn } from "@/lib/teardown/guard";
import { teardownState } from "@/lib/teardown/repository";
import type { ActionResponse } from "@/lib/types";
import type { EnvironmentInput } from "@/lib/validation";
import {
  environmentInputSchema,
  environmentUpdateSchema,
  sharedDatabaseNameSchema,
  sharedDatabaseNamesOverlap,
} from "@/lib/validation";
import { badRequest, CodedHTTPException, notFound } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import {
  approvedScopeActor,
  type DatabaseActor,
  sessionActor,
} from "@/server/services/database-actor";
import { teardownRunningError } from "@/server/services/teardown-runs";

// The form posts one flat payload (db*/backend*/frontend* fields); storage is
// one `environments` row plus one `environment_services` row per role. These
// helpers are the single place that mapping lives.
//
// Secret columns (the DB admin password, mock-time API key) are encrypted at rest
// here, mirroring the decrypt boundary in
// lib/environments#loadEnvironmentWithServers.

type ServiceValues = Omit<NewEnvironmentService, "environmentId">;
type EnvironmentUpdate = Partial<EnvironmentInput>;

// db and frontend are optional: the builders return undefined when a required
// field is absent (the input schema guarantees them whenever the matching
// flag is on; an update patch may omit them).
function dbServiceValues(d: EnvironmentUpdate): ServiceValues | undefined {
  if (
    !(
      d.dbServerId &&
      d.dbServiceType &&
      d.dbServiceName &&
      d.dbType &&
      d.dbName &&
      d.dbBackupPath
    )
  ) {
    return undefined;
  }
  return {
    role: "db",
    serverId: d.dbServerId,
    serviceType: d.dbServiceType,
    serviceName: d.dbServiceName,
    dbType: d.dbType,
    dbName: d.dbName,
    dbUser: d.dbUser,
    dbPassword: encryptNullable(d.dbPassword),
    dbBackupPath: d.dbBackupPath,
    dbKind: d.dbKind ?? null,
    databaseHostId: d.databaseHostId ?? null,
    dbRole: d.dbRole ?? null,
    dbPasswordVariable: d.dbPasswordVariable ?? null,
  };
}

function backendServiceValues(d: EnvironmentUpdate): ServiceValues | undefined {
  if (!(d.backendServerId && d.backendServiceType && d.backendServiceName)) {
    return undefined;
  }
  return {
    role: "backend",
    serverId: d.backendServerId,
    serviceType: d.backendServiceType,
    serviceName: d.backendServiceName,
    mockTimeApiUrl: d.backendMockTimeApiUrl,
    mockTimeApiKey: encryptNullable(d.backendMockTimeApiKey),
  };
}

function frontendServiceValues(
  d: EnvironmentUpdate
): ServiceValues | undefined {
  if (!(d.frontendServerId && d.frontendServiceType && d.frontendServiceName)) {
    return undefined;
  }
  return {
    role: "frontend",
    serverId: d.frontendServerId,
    serviceType: d.frontendServiceType,
    serviceName: d.frontendServiceName,
  };
}

// Partial-update variants: only keys actually present in the payload are
// carried over, so an edit that touches one field can't null out the rest.
// `undefined` values are dropped; an explicit null still clears a column.
function pickPresent<T extends Record<string, unknown>>(patch: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(patch).filter(([, v]) => v !== undefined)
  ) as Partial<T>;
}

function dbServicePatch(d: EnvironmentUpdate) {
  return pickPresent({
    serverId: d.dbServerId,
    serviceType: d.dbServiceType,
    serviceName: d.dbServiceName,
    dbType: d.dbType,
    dbName: d.dbName,
    dbUser: d.dbUser,
    dbPassword: "dbPassword" in d ? encryptNullable(d.dbPassword) : undefined,
    dbBackupPath: d.dbBackupPath,
    dbKind: d.dbKind,
    databaseHostId: d.databaseHostId,
    dbRole: d.dbRole,
    dbPasswordVariable: d.dbPasswordVariable,
  });
}

function backendServicePatch(d: EnvironmentUpdate) {
  return pickPresent({
    serverId: d.backendServerId,
    serviceType: d.backendServiceType,
    serviceName: d.backendServiceName,
    mockTimeApiUrl: d.backendMockTimeApiUrl,
    mockTimeApiKey:
      "backendMockTimeApiKey" in d
        ? encryptNullable(d.backendMockTimeApiKey)
        : undefined,
  });
}

function frontendServicePatch(d: EnvironmentUpdate) {
  return pickPresent({
    serverId: d.frontendServerId,
    serviceType: d.frontendServiceType,
    serviceName: d.frontendServiceName,
  });
}

/**
 * GET: Fetch every environment (without server details — used for the header
 * picker, sidebar, etc. where only id+name matters).
 */
export async function listEnvironments(): Promise<EnvironmentListItem[]> {
  let scope: AccessScope;
  try {
    scope = await accessScopeFromSession();
  } catch (error) {
    // A refusal (no session) propagates; a failed lookup is an empty list,
    // like a failed query below.
    if (error instanceof HTTPException) throw error;
    console.error("Failed to fetch environments:", error);
    return [];
  }
  return listEnvironmentsFor(scope);
}

/** listEnvironments for an explicit scope (the assistant worker has no session). */
export async function listEnvironmentsFor(
  scope: AccessScope
): Promise<EnvironmentListItem[]> {
  try {
    // Order by the caller's recency (most-recently-opened first), falling back
    // to name for environments they've never opened. `nulls last` keeps unvisited
    // environments below visited ones instead of Postgres' default nulls-first.
    // Joins the owning project's `key` so consumers can build readable URLs
    // (/[key]/[slug]/…) without a second query, plus the `db` service's engine
    // and database name — the two service fields list views render, joined here
    // so the grid doesn't fetch services per row.
    return await db
      .select({
        ...getTableColumns(environments),
        key: projects.key,
        dbType: environmentServices.dbType,
        dbName: environmentServices.dbName,
        // Sidebar's Mail entry. EXISTS, not a join, so the secret columns
        // never enter this client-bound projection.
        hasMailpit: sql<boolean>`exists (select 1 from ${environmentMailpit} where ${environmentMailpit.environmentId} = ${environments.id})`,
        // Sidebar's Storage entry; EXISTS for the same reason.
        hasStorage: sql<boolean>`exists (select 1 from ${environmentStorage} where ${environmentStorage.environmentId} = ${environments.id})`,
        // Sidebar's Releases entry: legacy jar/static components only.
        projectReleasable: projectReleasableSql(environments.projectId),
        // Roles present, so the sidebar can hide sections the environment has
        // no service for. json_agg, not an array type, to keep driver parsing
        // out of the picture.
        serviceRoles: sql<
          ServiceRole[]
        >`coalesce((select json_agg(${environmentServices.role}) from ${environmentServices} where ${environmentServices.environmentId} = ${environments.id}), '[]'::json)`,
        // Already left-joined for the ordering below; null = never opened.
        lastAccessedAt: environmentAccess.lastAccessedAt,
      })
      .from(environments)
      .innerJoin(projects, eq(projects.id, environments.projectId))
      .leftJoin(
        environmentServices,
        and(
          eq(environmentServices.environmentId, environments.id),
          eq(environmentServices.role, "db")
        )
      )
      .leftJoin(
        environmentAccess,
        and(
          eq(environmentAccess.environmentId, environments.id),
          eq(environmentAccess.userId, scope.userId)
        )
      )
      .where(scopedProjectFilter(scope, environments.projectId))
      .orderBy(
        sql`${environmentAccess.lastAccessedAt} desc nulls last`,
        asc(environments.name)
      );
  } catch (error) {
    console.error("Failed to fetch environments:", error);
    return [];
  }
}

/**
 * Record that the current user just opened an environment, bumping its recency
 * so the header switcher surfaces it first next time. Fire-and-forget: any
 * failure is logged, never thrown, so it can't break an environment page render.
 */
export async function recordEnvironmentAccess(
  environmentId: string
): Promise<void> {
  const session = await getServerSession();
  if (!session) return;
  // Only environments the caller can see; also rejects non-uuid ids.
  if (!(await getProjectRole({ environmentId }))) return;
  try {
    await db
      .insert(environmentAccess)
      .values({ userId: session.user.id, environmentId })
      .onConflictDoUpdate({
        target: [environmentAccess.userId, environmentAccess.environmentId],
        set: { lastAccessedAt: sql`now()` },
      });
  } catch (error) {
    console.error("Failed to record environment access:", error);
  }
}

/**
 * Per-user "recently opened" timestamps (epoch ms) keyed by environment id, for
 * the environment list's "Recently opened" sort. Mirrors the header switcher's
 * MRU but as a map the client can sort by. Missing entry = never opened by this
 * user.
 */
export async function getEnvironmentsLastOpened(): Promise<
  Record<string, number>
> {
  const session = await getServerSession();
  if (!session) return {};
  try {
    const rows = await db
      .select({
        environmentId: environmentAccess.environmentId,
        lastAccessedAt: environmentAccess.lastAccessedAt,
      })
      .from(environmentAccess)
      .innerJoin(
        environments,
        eq(environments.id, environmentAccess.environmentId)
      )
      .where(
        and(
          eq(environmentAccess.userId, session.user.id),
          await projectScope(environments.projectId)
        )
      );
    const map: Record<string, number> = {};
    for (const r of rows) map[r.environmentId] = r.lastAccessedAt.getTime();
    return map;
  } catch (error) {
    console.error("Failed to fetch environment open times:", error);
    return {};
  }
}

/** One starred environment, with what the sidebar and the lists need to show it. */
export type FavoriteEnvironmentItem = {
  environmentId: string;
  name: string;
  slug: string;
  projectKey: string;
  projectName: string;
  kind: Environment["kind"];
  favoritedAt: Date;
};

/** The caller's starred environments, in the order they starred them. */
export async function listFavoriteEnvironments(): Promise<
  FavoriteEnvironmentItem[]
> {
  return listFavoriteEnvironmentsFor(await accessScopeFromSession());
}

/**
 * listFavoriteEnvironments for an explicit scope: oldest star first, and only
 * environments the scope can still read (a person who lost a project no longer
 * sees its stars; the rows stay, so regaining access restores them).
 */
export async function listFavoriteEnvironmentsFor(
  scope: AccessScope
): Promise<FavoriteEnvironmentItem[]> {
  return db
    .select({
      environmentId: environments.id,
      name: environments.name,
      slug: environments.slug,
      projectKey: projects.key,
      projectName: projects.name,
      kind: environments.kind,
      favoritedAt: environmentFavorites.createdAt,
    })
    .from(environmentFavorites)
    .innerJoin(
      environments,
      eq(environments.id, environmentFavorites.environmentId)
    )
    .innerJoin(projects, eq(projects.id, environments.projectId))
    .where(
      and(
        eq(environmentFavorites.userId, scope.userId),
        scopedProjectFilter(scope, environments.projectId)
      )
    )
    .orderBy(asc(environmentFavorites.createdAt), asc(environments.name));
}

/** Star or unstar an environment for the caller; see setEnvironmentFavoriteFor. */
export async function setEnvironmentFavorite(
  environmentId: string,
  favorite: boolean
): Promise<{ favorite: boolean }> {
  return setEnvironmentFavoriteFor(
    await accessScopeFromSession(),
    environmentId,
    favorite
  );
}

/**
 * Star (or unstar) an environment for the scope's person. Idempotent: starring
 * twice keeps one row and the first time, unstarring what is not starred is a
 * no-op. 404 when the person cannot read the environment's project (or it does
 * not exist), so a star never reveals an environment they cannot see.
 */
export async function setEnvironmentFavoriteFor(
  scope: AccessScope,
  environmentId: string,
  favorite: boolean
): Promise<{ favorite: boolean }> {
  if (!(await projectRoleIn(scope, { environmentId }))) notFound();
  if (favorite) {
    await db
      .insert(environmentFavorites)
      .values({ userId: scope.userId, environmentId })
      .onConflictDoNothing();
  } else {
    await db
      .delete(environmentFavorites)
      .where(
        and(
          eq(environmentFavorites.userId, scope.userId),
          eq(environmentFavorites.environmentId, environmentId)
        )
      );
  }
  return { favorite };
}

/**
 * GET: Fetch a single environment by ID with its three server relations loaded.
 * Returns a CREDENTIAL-FREE projection — SSH/DB passwords and the mock-time API
 * key are stripped before the data crosses to the client. Actions that need the
 * real credentials re-load them server-side via lib/environments.
 */
export async function getEnvironmentById(
  id: string
): Promise<SafeEnvironmentWithServers | undefined> {
  return getEnvironmentByIdFor(await accessScopeFromSession(), id);
}

/** getEnvironmentById for an explicit scope; undefined when invisible. */
export async function getEnvironmentByIdFor(
  scope: AccessScope,
  id: string
): Promise<SafeEnvironmentWithServers | undefined> {
  if (!(await projectRoleIn(scope, { environmentId: id }))) return undefined;
  try {
    return (await loadSafeEnvironment(id)) ?? undefined;
  } catch (error) {
    console.error(`Failed to fetch environment ${id}:`, error);
    return undefined;
  }
}

/** A running source as the client sees it: no CI connection id. */
export type EnvironmentRunningItem = Omit<RunningTarget, "ciConnectionId">;

/**
 * What each deploy target of the environment runs (the dashboard's Running
 * card). Project read, like the other environment reads: 404 when the
 * project is invisible to the caller.
 */
export async function getEnvironmentRunning(
  environmentId: string
): Promise<{ items: EnvironmentRunningItem[] }> {
  return getEnvironmentRunningFor(
    await accessScopeFromSession(),
    environmentId
  );
}

/** getEnvironmentRunning for an explicit scope. */
export async function getEnvironmentRunningFor(
  scope: AccessScope,
  environmentId: string
): Promise<{ items: EnvironmentRunningItem[] }> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { project: ["read"] }
  );
  return { items: runningItems(await resolveRunningTargets(environmentId)) };
}

const runningItems = (targets: RunningTarget[]): EnvironmentRunningItem[] =>
  targets.map(({ ciConnectionId: _ci, ...item }) => item);

/**
 * getEnvironmentRunning of every environment of the project, by environment
 * id (the project's Environments page). An environment without a deploy
 * target has no entry.
 */
export async function getProjectRunning(
  projectId: string
): Promise<Record<string, EnvironmentRunningItem[]>> {
  return getProjectRunningFor(await accessScopeFromSession(), projectId);
}

/** getProjectRunning for an explicit scope. */
export async function getProjectRunningFor(
  scope: AccessScope,
  projectId: string
): Promise<Record<string, EnvironmentRunningItem[]>> {
  await requireProjectPermissionIn(scope, { projectId }, { project: ["read"] });
  const rows = await db
    .select({ id: environments.id })
    .from(environments)
    .where(eq(environments.projectId, projectId));
  const byEnvironment = await resolveRunningTargetsByEnvironment(
    rows.map((r) => r.id)
  );
  return Object.fromEntries(
    Object.entries(byEnvironment).map(([id, t]) => [id, runningItems(t)])
  );
}

/**
 * CREATE: Add a new environment. Server FKs (dbServerId, backendServerId,
 * frontendServerId) must already exist — create them via createServer first.
 */
// A slug unique within the project — append -2, -3, … on collision, cut so
// the result stays within ENV_SLUG_MAX_LENGTH. Slugs another environment had
// before a rename (aliases) are taken: they keep pointing at that
// environment. Slugs that would shadow one of the project's own sub-routes
// are treated as taken, so an environment named "Issues" becomes `issues-2`
// instead of an unreachable page.
export async function uniqueEnvSlug(
  projectId: string,
  name: string
): Promise<string> {
  const base = baseEnvSlug(name);
  const taken = await projectSlugsInUse(projectId);
  for (const reserved of RESERVED_ENV_SLUGS) taken.add(reserved);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const head = base
      .slice(0, ENV_SLUG_MAX_LENGTH - suffix.length)
      .replace(/-+$/, "");
    const slug = `${head}${suffix}`;
    if (!taken.has(slug)) return slug;
  }
}

/**
 * Refuses `slug` as the slug of environment `environmentId` in `projectId`
 * with a coded error: not a valid URL name (400 environmentSlugInvalid), a
 * project sub-route (400 environmentSlugReserved), another environment's
 * current slug (409 environmentSlugTaken) or one it had before a rename (409
 * environmentSlugAliasTaken). The environment's own old slug is free:
 * renaming back reuses it; a new environment passes `environmentId` null.
 * `format: false` skips the URL-name rules, for a slug the environment
 * already has (one older than the 40-character cap stays valid until
 * renamed).
 */
export async function requireAvailableEnvSlug(
  projectId: string,
  slug: string,
  environmentId: string | null,
  {
    format = true,
    executor = db,
  }: { format?: boolean; executor?: Pick<typeof db, "select"> } = {}
): Promise<void> {
  const problem = format ? envSlugProblem(slug) : null;
  const holder = problem
    ? null
    : await resolveEnvironmentBySlug(projectId, slug, executor);
  const code =
    problem ??
    (holder && holder.environment.id !== environmentId
      ? holder.viaAlias
        ? "environmentSlugAliasTaken"
        : "environmentSlugTaken"
      : null);
  if (!code) return;
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(problem ? 400 : 409, code, t(code));
}

/**
 * The forms' live check of a URL name: the code requireAvailableEnvSlug
 * would refuse `slug` with in the project, else null. `environmentId` is the
 * environment being renamed (its own old slugs are free). Needs project read:
 * the slugs in use are what the project's environment links show anyway.
 */
export async function checkEnvSlug(
  projectId: string,
  slug: string,
  environmentId: string | null
): Promise<{ code: string | null }> {
  await requireProjectPermission({ projectId }, { project: ["read"] });
  try {
    await requireAvailableEnvSlug(projectId, slug, environmentId);
    return { code: null };
  } catch (error) {
    if (error instanceof CodedHTTPException) return { code: error.code };
    throw error;
  }
}

// The transaction-scoped advisory lock on a project's slugs: renames and
// moves into the project take it before their final check, so two of them
// can't both claim one slug (one as a current slug, one as an alias, which
// no unique index sees). Creates with a slug take it too. In a fixed order,
// so two never deadlock.
export async function holdProjectSlugs(
  tx: DbTransaction,
  projectIds: string[]
): Promise<void> {
  for (const projectId of [...new Set(projectIds)].sort()) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`environment-slug:${projectId}`}, 0))`
    );
  }
}

// The unique indexes a slug write can run into when another rename, move or
// create took the slug after the checks (one without the slug lock).
const SLUG_UNIQUE_CONSTRAINTS = new Set([
  "environments_project_slug_idx",
  "environment_slug_aliases_pkey",
]);

/** The coded 409 of a slug lost to a concurrent write, else null. */
export async function slugRaceRefusal(
  error: unknown
): Promise<CodedHTTPException | null> {
  if (pgErrorCode(error) !== "23505") return null;
  const e = error as {
    constraint_name?: string;
    cause?: { constraint_name?: string };
  };
  const constraint = e.constraint_name ?? e.cause?.constraint_name ?? "";
  if (!SLUG_UNIQUE_CONSTRAINTS.has(constraint)) return null;
  const t = await getServerTranslator("actionErrors");
  return new CodedHTTPException(
    409,
    "environmentSlugTaken",
    t("environmentSlugTaken")
  );
}

// An owner must be someone who can be assigned issues in the environment's
// project: a non-banned org admin/infra or a member of it (the same predicate
// as listAssignableUsers, which feeds the form's owner picker).
async function canOwnEnvironment(
  ownerId: string,
  projectId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: userTable.id })
    .from(userTable)
    .where(
      and(
        eq(userTable.id, ownerId),
        assignableUsersWhere(eq(projectMembers.projectId, projectId))
      )
    )
    .limit(1);
  return !!row;
}

// Refuse (400) an owner who isn't eligible for `projectId`.
async function requireEligibleOwner(
  ownerId: string | null,
  projectId: string
): Promise<void> {
  if (!ownerId || (await canOwnEnvironment(ownerId, projectId))) return;
  const t = await getServerTranslator("actionErrors");
  badRequest(t("environmentOwnerIneligible"), "environmentOwnerIneligible");
}

// A service an environment binds: the server and the service name that
// service control, logs and database backup/restore then act on. A shared
// database binding also names its database host, database and role.
type SharedDb = { hostId: string; dbName: string; dbRole: string | null };
type Binding = { serverId: string; serviceName: string; sharedDb?: SharedDb };
export type EnvironmentBinding = Binding;

function sharedDbOf(d: {
  dbKind?: string | null;
  databaseHostId?: string | null;
  dbName?: string | null;
  dbRole?: string | null;
}): SharedDb | undefined {
  return d.dbKind === "shared" && d.databaseHostId && d.dbName
    ? { hostId: d.databaseHostId, dbName: d.dbName, dbRole: d.dbRole ?? null }
    : undefined;
}

// The bindings of a new environment: backend always, db and frontend when the
// payload enables them (the same rule the service rows follow).
function createdBindings(input: EnvironmentInput): Binding[] {
  return [
    input.hasDatabase && input.dbServerId && input.dbServiceName
      ? {
          serverId: input.dbServerId,
          serviceName: input.dbServiceName,
          sharedDb: sharedDbOf(input),
        }
      : undefined,
    { serverId: input.backendServerId, serviceName: input.backendServiceName },
    input.hasFrontend && input.frontendServerId && input.frontendServiceName
      ? {
          serverId: input.frontendServerId,
          serviceName: input.frontendServiceName,
        }
      : undefined,
  ].filter((b): b is Binding => b !== undefined);
}

const BINDING_FIELDS = {
  db: ["dbServerId", "dbServiceName"],
  backend: ["backendServerId", "backendServiceName"],
  frontend: ["frontendServerId", "frontendServiceName"],
} as const satisfies Record<ServiceRole, readonly [string, string]>;

const BACKEND_BINDING_KEYS = [
  "backendServerId",
  "backendServiceType",
  "backendServiceName",
] as const;

// The backend binding fields the payload carries with a value. Mock-time
// fields and empty or null binding values do not count (the Settings form
// always sends a null mock-time URL).
function backendBindingPresent(d: EnvironmentUpdate) {
  return BACKEND_BINDING_KEYS.filter((key) => Boolean(d[key])).length;
}

// Backend has no flag (environments made through the form always have one):
// a payload that carries all three binding fields while none is stored adds it.
function bindingFlag(
  input: EnvironmentUpdate,
  role: ServiceRole,
  stored: EnvironmentWithServers
) {
  if (role === "db") return input.hasDatabase;
  if (role === "frontend") return input.hasFrontend;
  return !hasService(stored, "backend") &&
    backendBindingPresent(input) === BACKEND_BINDING_KEYS.length
    ? true
    : undefined;
}

// The bindings an update leaves the environment with: stored services patched
// by the payload, minus the ones it turns off, plus the ones it turns on.
function updatedBindings(
  input: EnvironmentUpdate,
  stored: EnvironmentWithServers
): Binding[] {
  const bindings: Binding[] = [];
  for (const role of ["db", "backend", "frontend"] as const) {
    const flag = bindingFlag(input, role, stored);
    const service = findService(stored, role);
    if (flag === false || (!service && flag !== true)) continue;
    const [serverKey, nameKey] = BINDING_FIELDS[role];
    const serverId = input[serverKey] ?? service?.serverId;
    const serviceName = input[nameKey] ?? service?.serviceName;
    if (!(serverId && serviceName)) continue;
    const sharedDb =
      role === "db" ? sharedDbOf(effectiveDbFields(input, service)) : undefined;
    bindings.push({ serverId, serviceName, sharedDb });
  }
  return bindings;
}

type StoredDbFields = {
  dbKind?: string | null;
  databaseHostId?: string | null;
  dbName?: string | null;
  dbRole?: string | null;
};

// The db binding fields an update leaves: the payload's where present, else
// the stored ones.
function effectiveDbFields(
  input: EnvironmentUpdate,
  service: StoredDbFields | undefined
): StoredDbFields {
  const pick = <K extends keyof StoredDbFields>(key: K) =>
    input[key] !== undefined ? input[key] : (service?.[key] ?? null);
  return {
    dbKind: pick("dbKind"),
    databaseHostId: pick("databaseHostId"),
    dbName: pick("dbName"),
    dbRole: pick("dbRole"),
  };
}

// True when the update sets a shared binding's kind, host, database or role
// to something other than what is stored.
function changesSharedDb(
  input: EnvironmentUpdate,
  stored: EnvironmentWithServers
): boolean {
  const service = findService(stored, "db");
  return (["dbKind", "databaseHostId", "dbName", "dbRole"] as const).some(
    (key) => input[key] !== undefined && input[key] !== (service?.[key] ?? null)
  );
}

const DB_INPUT_KEYS = [
  "dbServerId",
  "dbServiceType",
  "dbServiceName",
  "dbType",
  "dbName",
  "dbBackupPath",
  "dbKind",
  "databaseHostId",
  "dbRole",
  "dbPasswordVariable",
] as const;

/**
 * A shared database binding takes its server, container, engine and backup
 * path from its database host; whatever the client sent for those is
 * replaced. The host is named by `databaseHostId`, or by the server and
 * container (`dbServerId` + `dbServiceName`) of a registered host. Any other
 * kind keeps the client's values and drops a host reference. On an update the
 * stored kind and host apply when the payload does not change them. Returns
 * the payload to store; 400 when a shared binding names no registered host.
 */
async function withDerivedDbBinding<T extends EnvironmentUpdate>(
  input: T,
  stored?: EnvironmentWithServers
): Promise<T> {
  const service = stored ? findService(stored, "db") : undefined;
  const touchesDb =
    input.hasDatabase === true ||
    DB_INPUT_KEYS.some((k) => input[k] !== undefined);
  if (!touchesDb || input.hasDatabase === false) return input;
  const kind =
    input.dbKind !== undefined ? input.dbKind : (service?.dbKind ?? null);
  if (kind !== "shared") {
    return input.dbKind !== undefined
      ? { ...input, databaseHostId: null }
      : input;
  }
  const host = await findDatabaseHost(
    input.databaseHostId
      ? { id: input.databaseHostId }
      : input.dbServerId && input.dbServiceName
        ? { serverId: input.dbServerId, containerName: input.dbServiceName }
        : service?.databaseHostId
          ? { id: service.databaseHostId }
          : null
  );
  if (!host) {
    const t = await getServerTranslator("actionErrors");
    badRequest(t("databaseHostNotFound"), "databaseHostNotFound");
  }
  return {
    ...input,
    dbKind: "shared",
    databaseHostId: host.id,
    dbServerId: host.serverId,
    dbServiceType: "docker",
    dbServiceName: host.containerName,
    dbType: "postgres",
    dbBackupPath: host.backupPath,
  };
}

async function findDatabaseHost(
  ref: { id: string } | { serverId: string; containerName: string } | null
) {
  if (!ref) return undefined;
  const [host] = await db
    .select()
    .from(databaseHosts)
    .where(
      "id" in ref
        ? eq(databaseHosts.id, ref.id)
        : and(
            eq(databaseHosts.serverId, ref.serverId),
            eq(databaseHosts.containerName, ref.containerName)
          )
    )
    .limit(1);
  return host;
}

/**
 * The database and role of a shared binding are named
 * `<project key lowercased>_<suffix>` (400 otherwise), whoever binds them.
 */
async function requireSharedDbNames(
  projectId: string,
  sharedDb: SharedDb | undefined
): Promise<void> {
  if (!sharedDb) return;
  const prefix = await sharedDbPrefix(projectId);
  const names = [sharedDb.dbName, sharedDb.dbRole];
  if (names.every((n) => n !== null && hasSharedDbPrefix(n, prefix))) return;
  const t = await getServerTranslator("actionErrors");
  badRequest(
    t("sharedDatabaseNamePrefix", { prefix: prefix ?? "" }),
    "sharedDatabaseNamePrefix"
  );
}

async function projectKeyOf(projectId: string): Promise<string | null> {
  const [project] = await db
    .select({ key: projects.key })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return project ? project.key.toLowerCase() : null;
}

async function sharedDbPrefix(projectId: string): Promise<string | null> {
  const key = await projectKeyOf(projectId);
  return key === null ? null : `${key}_`;
}

function hasSharedDbPrefix(name: string, prefix: string | null): boolean {
  return (
    prefix !== null &&
    sharedDatabaseNameSchema.safeParse(name).success &&
    name.startsWith(prefix) &&
    name.length > prefix.length
  );
}

// True when the update adds a service or points one at another server or
// service name.
function changesBindings(
  input: EnvironmentUpdate,
  stored: EnvironmentWithServers
): boolean {
  return (["db", "backend", "frontend"] as const).some((role) => {
    const service = findService(stored, role);
    if (bindingFlag(input, role, stored) === true && !service) return true;
    const [serverKey, nameKey] = BINDING_FIELDS[role];
    return (
      (input[serverKey] !== undefined &&
        input[serverKey] !== service?.serverId) ||
      (input[nameKey] !== undefined && input[nameKey] !== service?.serviceName)
    );
  });
}

// Binding servers and service names gives service control, logs and database
// backup/restore over them, so a placement is checked like this:
// - every bound server must admit the caller under its placement policy
//   (lib/permissions#canPlaceEnvironment); a server not found is restricted,
//   and the project's default server admits its engineers;
// - on an open server or the project's default server, a caller without org
//   server:manage may only bind
//   service names that start with the project's key lowercased plus "-"
//   (`hris-backend` in HRIS) and that no other environment on that server
//   uses, so an open placement never reaches another environment's
//   containers or databases, nor an unregistered container (Menara's own
//   database, ZITADEL, the CI server);
// - the one exception is a shared database binding: its container is a
//   registered database host (withDerivedDbBinding resolved it), so the
//   caller may bind it unprefixed, provided its database and role are named
//   `<key>_…`. Database operations on it are then confined to those names
//   (lib/provisioning/database#allowedDatabaseName). No other environment on
//   the host may use either; requireNoSharedDbOverlap checks that for every
//   caller;
// - conversely, a registered host's container may not be bound other than
//   as shared, even when its name carries the prefix (`hris-db`).
// Changing a server's placement re-checks nothing: only new placements.
async function requireEnvironmentPlacement(
  orgRole: string | null | undefined,
  projectId: string,
  projectRole: ProjectRole,
  bindings: Binding[],
  exceptEnvironmentId?: string
): Promise<void> {
  const serverIds = [...new Set(bindings.map((b) => b.serverId))];
  const rows = serverIds.length
    ? await db
        .select({ id: servers.id, placement: servers.placement })
        .from(servers)
        .where(inArray(servers.id, serverIds))
    : [];
  const placementOf = new Map(rows.map((r) => [r.id, r.placement]));
  const [project] = await db
    .select({ defaultServerId: projects.defaultServerId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const allowed = serverIds.every((id) =>
    canPlaceEnvironment(
      orgRole,
      projectRole,
      placementOf.get(id) ?? "restricted",
      project?.defaultServerId === id
    )
  );
  if (!allowed) throw new ForbiddenError("Forbidden", "placementForbidden");
  if (canOrg(orgRole, { server: ["manage"] })) return;
  // Everything admitted without server:manage is confined: open servers, and
  // the project's own default server even when it is restricted.
  const confinedIds = serverIds.filter(
    (id) => placementOf.get(id) === "open" || id === project?.defaultServerId
  );
  if (confinedIds.length === 0) return;
  const onOpen = bindings.filter((b) => confinedIds.includes(b.serverId));
  const services = onOpen.filter((b) => !b.sharedDb);
  const shared = onOpen.filter((b) => b.sharedDb);
  const key = await projectKeyOf(projectId);
  const prefix = key === null ? null : `${key}-`;
  const unprefixed = services.some(
    (b) =>
      prefix === null ||
      !b.serviceName.startsWith(prefix) ||
      b.serviceName.length === prefix.length
  );
  if (unprefixed) {
    const t = await getServerTranslator("actionErrors");
    throw new ForbiddenError(
      t("placementServiceName", { prefix: prefix ?? "" }),
      "placementServiceName"
    );
  }
  // A registered database host's container serves every environment on the
  // host; bound other than as shared (even when its name happens to carry
  // the prefix, `hris-db`), it would give the caller unconfined database
  // operations on it.
  if (services.length > 0) {
    const hosts = await db
      .select({
        serverId: databaseHosts.serverId,
        containerName: databaseHosts.containerName,
      })
      .from(databaseHosts)
      .where(inArray(databaseHosts.serverId, confinedIds));
    const onHost = services.some((b) =>
      hosts.some(
        (h) => h.serverId === b.serverId && h.containerName === b.serviceName
      )
    );
    if (onHost) {
      const t = await getServerTranslator("actionErrors");
      throw new ForbiddenError(
        t("placementDatabaseHostContainer"),
        "placementDatabaseHostContainer"
      );
    }
  }
  const dbPrefix = key === null ? null : `${key}_`;
  const badDbName = shared.some(
    ({ sharedDb }) =>
      !(
        sharedDb &&
        hasSharedDbPrefix(sharedDb.dbName, dbPrefix) &&
        sharedDb.dbRole !== null &&
        hasSharedDbPrefix(sharedDb.dbRole, dbPrefix)
      )
  );
  if (badDbName) {
    const t = await getServerTranslator("actionErrors");
    throw new ForbiddenError(
      t("placementDatabaseName", { prefix: dbPrefix ?? "" }),
      "placementDatabaseName"
    );
  }
  const used = (
    await db
      .select({
        environmentId: environmentServices.environmentId,
        serverId: environmentServices.serverId,
        serviceName: environmentServices.serviceName,
      })
      .from(environmentServices)
      .where(inArray(environmentServices.serverId, confinedIds))
  ).filter((u) => u.environmentId !== exceptEnvironmentId);
  const clash = services.some((b) =>
    used.some(
      (u) => u.serverId === b.serverId && u.serviceName === b.serviceName
    )
  );
  if (clash) {
    const t = await getServerTranslator("actionErrors");
    throw new ForbiddenError(
      t("placementServiceInUse"),
      "placementServiceInUse"
    );
  }
}

/**
 * 403 when a shared binding's database or role overlaps another
 * environment's in the same container, for every caller (admins too): a
 * database `X` and another `X_…` share the backup file prefix, and a role
 * that is another environment's database, role or legacy login reaches its
 * data. The container counts as the same when bound to the host, or to its
 * server and container name before the host was registered.
 */
async function requireNoSharedDbOverlap(
  bindings: Binding[],
  exceptEnvironmentId?: string
): Promise<void> {
  const shared = bindings.filter(
    (b): b is Binding & { sharedDb: SharedDb } => b.sharedDb !== undefined
  );
  if (shared.length === 0) return;
  const used = (
    await db
      .select({
        environmentId: environmentServices.environmentId,
        serverId: environmentServices.serverId,
        serviceName: environmentServices.serviceName,
        databaseHostId: environmentServices.databaseHostId,
        dbName: environmentServices.dbName,
        dbRole: environmentServices.dbRole,
        dbUser: environmentServices.dbUser,
      })
      .from(environmentServices)
      .where(
        or(
          inArray(
            environmentServices.databaseHostId,
            shared.map((b) => b.sharedDb.hostId)
          ),
          inArray(
            environmentServices.serverId,
            shared.map((b) => b.serverId)
          )
        )
      )
  ).filter((u) => u.environmentId !== exceptEnvironmentId);
  const dbClash = shared.some(({ serverId, serviceName, sharedDb }) =>
    used.some(
      (u) =>
        (u.databaseHostId === sharedDb.hostId ||
          (u.serverId === serverId && u.serviceName === serviceName)) &&
        ((u.dbName != null &&
          sharedDatabaseNamesOverlap(u.dbName, sharedDb.dbName)) ||
          (sharedDb.dbRole !== null &&
            [u.dbName, u.dbRole, u.dbUser].includes(sharedDb.dbRole)))
    )
  );
  if (dbClash) {
    const t = await getServerTranslator("actionErrors");
    throw new ForbiddenError(
      t("placementDatabaseInUse"),
      "placementDatabaseInUse"
    );
  }
}

/**
 * Every rule a new environment must pass, in the order createEnvironment has
 * always checked them: the shared database binding resolved from its host,
 * placement on the bound servers, no shared database overlap, the shared
 * database names, and an eligible owner. `extraBindings` are services the
 * caller binds besides the payload's (the setup wizard's database container).
 * Throws the refusal of the first rule that fails; returns the payload to
 * store.
 */
export async function validateNewEnvironment(
  data: EnvironmentInput,
  caller: { orgRole: string | null | undefined; projectRole: ProjectRole },
  extraBindings: Binding[] = []
): Promise<EnvironmentInput> {
  const input = await withDerivedDbBinding(data);
  const bindings = [...createdBindings(input), ...extraBindings];
  await requireEnvironmentPlacement(
    caller.orgRole,
    input.projectId,
    caller.projectRole,
    bindings
  );
  await requireNoSharedDbOverlap(bindings);
  if (input.hasDatabase) {
    await requireSharedDbNames(input.projectId, sharedDbOf(input));
  }
  await requireEligibleOwner(ownerIdToVerify(input), input.projectId);
  return input;
}

/** Whether the project already has an environment of this name. */
export async function environmentNameTaken(
  projectId: string,
  name: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: environments.id })
    .from(environments)
    .where(
      and(eq(environments.projectId, projectId), eq(environments.name, name))
    )
    .limit(1);
  return !!row;
}

/**
 * Inserts a validated environment (validateNewEnvironment) and its service
 * rows inside the caller's transaction. `extra` carries the columns only the
 * setup wizard sets; `extraServices` are rows besides the payload's.
 */
export async function insertEnvironmentIn(
  tx: DbTransaction,
  input: EnvironmentInput,
  {
    slug,
    ownerId,
    extra = {},
    extraServices = [],
  }: {
    slug: string;
    ownerId: string;
    extra?: Pick<NewEnvironment, "envFileManaged" | "entryPort">;
    extraServices?: ServiceValues[];
  }
): Promise<Environment> {
  const env = one(
    await tx
      .insert(environments)
      .values({
        projectId: input.projectId,
        name: input.name,
        slug,
        createdSlug: slug,
        kind: input.kind,
        ownerId,
        url: input.url,
        ...extra,
      })
      .returning(),
    "environment"
  );
  // No project source is written here: each deploy target adds its service
  // (insertDeployTargetIn).
  const services = [
    input.hasDatabase ? dbServiceValues(input) : undefined,
    backendServiceValues(input),
    input.hasFrontend ? frontendServiceValues(input) : undefined,
    ...extraServices,
  ].filter((s): s is ServiceValues => s !== undefined);
  await tx
    .insert(environmentServices)
    .values(services.map((s) => ({ ...s, environmentId: env.id })));
  return env;
}

export type EnvironmentServiceValues = ServiceValues;

export async function createEnvironment(
  data: unknown
): Promise<ActionResponse<Environment>> {
  return createEnvironmentAs(sessionActor, data);
}

/** createEnvironment for a scope (an agent's); the activity row names it. */
export async function createEnvironmentFor(
  scope: AccessScope,
  data: unknown,
  via?: WriteVia
): Promise<ActionResponse<Environment>> {
  return createEnvironmentAs(await approvedScopeActor(scope, via), data);
}

async function createEnvironmentAs(
  actor: DatabaseActor,
  data: unknown
): Promise<ActionResponse<Environment>> {
  const parsed = environmentInputSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, message: "Invalid environment data" };
  }
  // Visibility first (404 for an invisible project), then the placement rule
  // of the chosen servers decides who may create here.
  const user = await actor.require(
    { projectId: parsed.data.projectId },
    { project: ["read"] }
  );
  const input = await validateNewEnvironment(parsed.data, {
    orgRole: user.grantRole,
    projectRole: user.role,
  });
  try {
    const slug = await uniqueEnvSlug(input.projectId, input.name);
    // One transaction: an environment without its services is unusable, so the
    // four inserts must land together.
    const insertedEnvironment = await db.transaction((tx) =>
      // The creator owns the environment unless the form names someone.
      insertEnvironmentIn(tx, input, {
        slug,
        ownerId: input.ownerId ?? user.userId,
      })
    );

    // Display names only: never the database password or the clock API key.
    await recordActivity({
      actorId: user.userId,
      action: "environment.created",
      entityType: "environment",
      entityId: insertedEnvironment.id,
      data: {
        environment: insertedEnvironment.name,
        project: await projectNameOf(insertedEnvironment.projectId),
        kind: insertedEnvironment.kind ?? "",
        owner: await userNameOf(insertedEnvironment.ownerId),
        ...viaActivityData(actor.via),
      },
    });

    return {
      success: true,
      message: "Environment created successfully",
      data: insertedEnvironment,
    };
  } catch (error) {
    console.error("Failed to create environment:", error);
    return { success: false, message: "Failed to create environment" };
  }
}

// True when the update turns on a service the environment does not have yet.
function addsService(
  input: EnvironmentUpdate,
  stored: EnvironmentWithServers
): boolean {
  return (["db", "backend", "frontend"] as const).some(
    (role) =>
      bindingFlag(input, role, stored) === true && !findService(stored, role)
  );
}

const SERVER_ID_FIELDS: ReadonlySet<string> = new Set([
  "dbServerId",
  "backendServerId",
  "frontendServerId",
]);

// Any deploy at all, of any target of the environment, whatever its status.
async function hasDeployment(environmentId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: deployments.id })
    .from(deployments)
    .where(eq(deployments.environmentId, environmentId))
    .limit(1);
  return row !== undefined;
}

export async function updateEnvironment(
  id: string,
  data: unknown
): Promise<ActionResponse<Environment>> {
  return updateEnvironmentAs(sessionActor, id, data);
}

/**
 * updateEnvironment for a scope (an agent's): what needs org server:manage
 * (a rebind, the production mark) stands on a strong approval of the call;
 * the activity rows name the agent.
 */
export async function updateEnvironmentFor(
  scope: AccessScope,
  id: string,
  data: unknown,
  via?: WriteVia
): Promise<ActionResponse<Environment>> {
  return updateEnvironmentAs(await approvedScopeActor(scope, via), id, data);
}

async function updateEnvironmentAs(
  actor: DatabaseActor,
  id: string,
  data: unknown
): Promise<ActionResponse<Environment>> {
  const user = await actor.require(
    { environmentId: id },
    { environment: ["update"] }
  );
  const { role } = user;
  const parsed = environmentUpdateSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, message: "Invalid environment data" };
  }
  // Rebinding infrastructure (servers, service names, database credentials,
  // the mock-time URL) needs org server:manage. Only fields whose value really
  // changes count, so an engineer re-saving the full form is still fine.
  // Exception: rebinding only server ids is open to an engineer while the
  // environment has never been deployed, provided every new server admits
  // them (canPlaceEnvironment, checked below by requireEnvironmentPlacement).
  const stored = await loadEnvironmentWithServers(id);
  if (!stored) return { success: false, message: "Environment not found" };
  // A shared database binding's server, container, engine and backup path
  // come from its host, before anything compares them with the stored ones.
  const input = await withDerivedDbBinding(parsed.data, stored);
  // Only an admin may delete a production environment
  // (environment-teardown), so only one may mark an environment as
  // production or un-mark it: else an engineer re-marks it and deletes it.
  if (
    input.kind !== undefined &&
    (input.kind === "prod") !== (stored.kind === "prod") &&
    !user.org.allows({ server: ["manage"] })
  ) {
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(
      403,
      "environmentKindProductionAdminOnly",
      t("environmentKindProductionAdminOnly")
    );
  }
  // A backend binding without a stored backend must be complete: a partial
  // set would be half a binding.
  const backendBindingFields = backendBindingPresent(input);
  if (
    !hasService(stored, "backend") &&
    backendBindingFields > 0 &&
    backendBindingFields < BACKEND_BINDING_KEYS.length
  ) {
    const t = await getServerTranslator("actionErrors");
    return { success: false, message: t("backendFieldsRequired") };
  }
  const removesService =
    (input.hasDatabase === false && hasService(stored, "db")) ||
    (input.hasFrontend === false && hasService(stored, "frontend"));
  const changedInfra = changedInfraFields(input, stored);
  await requireAssistantDbUnbound(input, stored, changedInfra);
  if (removesService || changedInfra.length > 0) {
    const mayRebind =
      !removesService &&
      !addsService(input, stored) &&
      changedInfra.every((field) => SERVER_ID_FIELDS.has(field)) &&
      !(await hasDeployment(id));
    if (!mayRebind) await user.org.requirePermission({ server: ["manage"] });
  }
  // A deploy that backs up first needs the db service; dropping it would make
  // every later deploy of that target fail.
  if (input.hasDatabase === false && hasService(stored, "db")) {
    const [backupTarget] = await db
      .select({ id: deployTargets.id })
      .from(deployTargets)
      .where(
        and(
          eq(deployTargets.environmentId, id),
          eq(deployTargets.backupBeforeDeploy, true)
        )
      )
      .limit(1);
    if (backupTarget) {
      const t = await getServerTranslator("actionErrors");
      throw new HTTPException(409, {
        message: t("backupTargetsBlockDatabaseRemoval"),
      });
    }
  }
  // Moving an environment into another project is a placement there: the
  // caller's role in the target project must pass the placement rule of the
  // servers the environment ends up bound to. A binding change within the
  // project is checked the same way against the current project role.
  const targetProjectId = input.projectId;
  if (targetProjectId !== undefined && targetProjectId !== stored.projectId) {
    const { role: targetRole } = await actor.require(
      { projectId: targetProjectId },
      { project: ["read"] }
    );
    await requireEnvironmentPlacement(
      user.grantRole,
      targetProjectId,
      targetRole,
      updatedBindings(input, stored),
      id
    );
  } else if (changesBindings(input, stored)) {
    await requireEnvironmentPlacement(
      user.grantRole,
      stored.projectId,
      role,
      updatedBindings(input, stored),
      id
    );
  }
  if (
    (targetProjectId !== undefined && targetProjectId !== stored.projectId) ||
    changesBindings(input, stored) ||
    changesSharedDb(input, stored)
  ) {
    await requireNoSharedDbOverlap(updatedBindings(input, stored), id);
  }
  await requireEligibleOwner(
    ownerIdToVerify(input, stored),
    input.projectId ?? stored.projectId
  );
  if (changesSharedDb(input, stored)) {
    await requireSharedDbNames(
      input.projectId ?? stored.projectId,
      sharedDbOf(effectiveDbFields(input, findService(stored, "db")))
    );
  }
  // A rename of the URL name, or a move that takes the slug into another
  // project: the slug must be free there. The old slug stays an alias, so
  // links to it keep opening this environment.
  const renamedSlug =
    input.slug !== undefined && input.slug !== stored.slug
      ? input.slug
      : undefined;
  const slugProjectId = input.projectId ?? stored.projectId;
  const slugChecked =
    renamedSlug !== undefined || slugProjectId !== stored.projectId;
  const slugCheck = (executor: Pick<typeof db, "select"> = db) =>
    requireAvailableEnvSlug(slugProjectId, renamedSlug ?? stored.slug, id, {
      format: renamedSlug !== undefined,
      executor,
    });
  if (slugChecked) await slugCheck();
  try {
    const envPatch = pickPresent({
      projectId: input.projectId,
      slug: renamedSlug,
      name: input.name,
      kind: input.kind,
      ownerId: input.ownerId,
      url: input.url,
    });
    // Optional services: a flag turned off drops the role's row, turned on
    // while the row is missing inserts it from the payload (all required
    // fields must be present), and an absent flag is today's partial patch.
    const optional = [
      {
        role: "db" as const,
        flag: input.hasDatabase,
        values: dbServiceValues(input),
        patch: dbServicePatch(input),
        missingMessage: "Database fields are required",
      },
      {
        role: "frontend" as const,
        flag: input.hasFrontend,
        values: frontendServiceValues(input),
        patch: frontendServicePatch(input),
        missingMessage: "Frontend fields are required",
      },
    ];
    const servicePatches: { role: ServiceRole; patch: object }[] = [];
    const removeRoles: ServiceRole[] = [];
    const insertValues: ServiceValues[] = [];
    // Backend: patched when stored, inserted when missing and complete (the
    // incomplete case was refused above).
    const backendValues = backendServiceValues(input);
    if (hasService(stored, "backend")) {
      servicePatches.push({
        role: "backend",
        patch: backendServicePatch(input),
      });
    } else if (backendValues) {
      insertValues.push(backendValues);
    }
    for (const { role, flag, values, patch, missingMessage } of optional) {
      if (flag === false) {
        removeRoles.push(role);
      } else if (flag === true && !hasService(stored, role)) {
        if (!values) return { success: false, message: missingMessage };
        insertValues.push(values);
      } else {
        servicePatches.push({ role, patch });
      }
    }
    const patchesToApply = servicePatches.filter(
      ({ patch }) => Object.keys(patch).length > 0
    );

    // The slug the rename replaced, read under the slug lock; null when the
    // slug did not change.
    let slugChangedFrom: string | null = null;
    const updatedEnvironment = await db.transaction(async (tx) => {
      // A service edited while a teardown takes the environment apart would
      // not be undone by it (its steps were planned from the old rows).
      if (await tearingDownIn(tx, id)) return "teardownRunning" as const;
      if (slugChecked) {
        await holdProjectSlugs(tx, [stored.projectId, slugProjectId]);
        // Another rename (or move) may have committed since `stored` was
        // read: the slug that becomes an alias is the one the row has now.
        const [current] = await tx
          .select({
            slug: environments.slug,
            projectId: environments.projectId,
          })
          .from(environments)
          .where(eq(environments.id, id))
          .for("update");
        if (!current) return undefined;
        await slugCheck(tx);
        // A rename or a move each leave a URL behind: the old /KEY/slug stays
        // an alias in the project it was used in.
        const slugRenamed =
          renamedSlug !== undefined && current.slug !== renamedSlug;
        if (slugRenamed || current.projectId !== slugProjectId) {
          await tx.insert(environmentSlugAliases).values({
            projectId: current.projectId,
            slug: current.slug,
            environmentId: id,
          });
        }
        if (slugRenamed) slugChangedFrom = current.slug;
        // Renaming back to an old slug makes it current again: its alias goes.
        await tx
          .delete(environmentSlugAliases)
          .where(
            and(
              eq(environmentSlugAliases.projectId, slugProjectId),
              eq(environmentSlugAliases.slug, renamedSlug ?? stored.slug),
              eq(environmentSlugAliases.environmentId, id)
            )
          );
      }
      // Always re-read the row so a services-only edit still reports "not found"
      // for a bad id; only issue the UPDATE when the env itself changed.
      const [env] = Object.keys(envPatch).length
        ? await tx
            .update(environments)
            .set(envPatch)
            .where(eq(environments.id, id))
            .returning()
        : await tx.select().from(environments).where(eq(environments.id, id));
      if (!env) return undefined;

      for (const role of removeRoles) {
        await tx
          .delete(environmentServices)
          .where(
            and(
              eq(environmentServices.environmentId, id),
              eq(environmentServices.role, role)
            )
          );
      }
      if (insertValues.length > 0) {
        await tx
          .insert(environmentServices)
          .values(insertValues.map((v) => ({ ...v, environmentId: id })));
      }
      for (const { role, patch } of patchesToApply) {
        await tx
          .update(environmentServices)
          .set(patch)
          .where(
            and(
              eq(environmentServices.environmentId, id),
              eq(environmentServices.role, role)
            )
          );
      }
      // A dedicated database's previous copies are keyed by its service name:
      // follow a rename on the same server. A server change is left to the
      // reconciliation that finds the copies on the new host.
      const storedDb = findService(stored, "db");
      const dbPatch = patchesToApply.find((p) => p.role === "db")?.patch;
      if (storedDb && dbPatch) {
        const next = { ...storedDb, ...dbPatch };
        if (storedDb.dbKind !== "shared" && next.dbKind !== "shared") {
          await relocatePreviousCopies(
            dbLocationOf(storedDb),
            dbLocationOf(next),
            tx
          );
        }
      }
      // Silent, first-wins, like the auto-add on target create: the target
      // project gets each target's service and any default branch it is
      // missing.
      if (
        targetProjectId !== undefined &&
        targetProjectId !== stored.projectId
      ) {
        const targets = await tx
          .select({
            componentKey: deployTargets.componentKey,
            sourceBranch: deployTargets.sourceBranch,
          })
          .from(deployTargets)
          .where(eq(deployTargets.environmentId, id));
        for (const target of targets) {
          await recordTargetSourceIn(tx, { environmentId: id, ...target });
        }
      }
      return env;
    });

    if (updatedEnvironment === "teardownRunning") {
      throw teardownRunningError();
    }
    if (!updatedEnvironment) {
      return { success: false, message: "Environment not found" };
    }
    await recordEnvironmentUpdate({
      actorId: user.userId,
      via: actor.via,
      stored,
      input,
      updated: updatedEnvironment,
      addedRoles: insertValues.map((v) => v.role),
      removedRoles: removeRoles.filter((role) => hasService(stored, role)),
    });
    if (slugChangedFrom !== null) {
      await recordActivity({
        actorId: user.userId,
        action: "environment.slugChanged",
        entityType: "environment",
        entityId: id,
        data: {
          environment: updatedEnvironment.name,
          from: slugChangedFrom,
          to: updatedEnvironment.slug,
          ...viaActivityData(actor.via),
        },
      });
    }

    // An edit can move the environment to another project or rename it, which
    // changes its readable URL — revalidate the whole tree rather than guessing
    // the old /[projectKey]/[envSlug] path.

    return {
      success: true,
      message: "Environment updated successfully",
      data: updatedEnvironment,
    };
  } catch (error) {
    if (error instanceof CodedHTTPException) throw error;
    const slugTaken = await slugRaceRefusal(error);
    if (slugTaken) throw slugTaken;
    console.error(`Failed to update environment ${id}:`, error);
    return { success: false, message: "Failed to update environment" };
  }
}

// The `environment.updated` row: shown fields as from -> to (owner and project
// by display name), the two secrets only as "changed", and the roles of the
// services added or removed. The URL name has its own row (slugChanged). Nothing
// is recorded when none of this changed.
export async function recordEnvironmentUpdate({
  actorId,
  via,
  stored,
  input,
  updated,
  addedRoles,
  removedRoles,
}: {
  actorId: string;
  /** The agent the update came through; none for the UI. */
  via?: WriteVia;
  stored: EnvironmentWithServers;
  input: EnvironmentUpdate;
  updated: Environment;
  addedRoles: string[];
  removedRoles: string[];
}): Promise<void> {
  const storedDb = findService(stored, "db");
  const storedBackend = findService(stored, "backend");
  const storedFrontend = findService(stored, "frontend");
  // A service that is being added has nothing to compare with; its row is
  // listed under servicesAdded.
  const own = (role: string) => !addedRoles.includes(role);
  const movedTo = (next: string | null | undefined, current: string | null) =>
    next !== undefined && next !== null && next !== current ? next : undefined;
  const dbServerTo = own("db")
    ? movedTo(input.dbServerId, storedDb?.serverId ?? null)
    : undefined;
  const backendServerTo = own("backend")
    ? movedTo(input.backendServerId, storedBackend?.serverId ?? null)
    : undefined;
  const frontendServerTo = own("frontend")
    ? movedTo(input.frontendServerId, storedFrontend?.serverId ?? null)
    : undefined;
  const hostTo = own("db")
    ? movedTo(input.databaseHostId, storedDb?.databaseHostId ?? null)
    : undefined;
  const pair = (
    to: string | undefined,
    from: string | null | undefined,
    nameOf: (id: string) => Promise<string>
  ) =>
    to === undefined
      ? undefined
      : Promise.all([from ? nameOf(from) : Promise.resolve(""), nameOf(to)]);
  const [project, owner, dbServer, backendServer, frontendServer, dbHost] =
    await Promise.all([
      input.projectId !== undefined && input.projectId !== stored.projectId
        ? Promise.all([
            projectNameOf(stored.projectId),
            projectNameOf(input.projectId),
          ])
        : undefined,
      input.ownerId !== undefined && input.ownerId !== stored.ownerId
        ? Promise.all([userNameOf(stored.ownerId), userNameOf(input.ownerId)])
        : undefined,
      pair(dbServerTo, storedDb?.serverId, serverNameOf),
      pair(backendServerTo, storedBackend?.serverId, serverNameOf),
      pair(frontendServerTo, storedFrontend?.serverId, serverNameOf),
      pair(hostTo, storedDb?.databaseHostId, databaseHostNameOf),
    ]);
  // An empty login or variable name is the same as none.
  const blank = (value: string | null | undefined) =>
    value === undefined ? undefined : value || null;
  const onlyIf = <T>(role: string, value: T) => (own(role) ? value : undefined);
  const changes = changedFields(
    {
      name: stored.name,
      kind: stored.kind,
      url: withoutCredentials(stored.url),
      owner: owner?.[0],
      project: project?.[0],
      dbServer: dbServer?.[0],
      databaseHost: dbHost?.[0],
      dbServiceName: storedDb?.serviceName,
      dbName: storedDb?.dbName,
      dbUser: blank(storedDb?.dbUser),
      dbPasswordVariable: blank(storedDb?.dbPasswordVariable),
      backendServer: backendServer?.[0],
      backendServiceName: storedBackend?.serviceName,
      backendMockTimeApiUrl: storedBackend?.mockTimeApiUrl,
      frontendServer: frontendServer?.[0],
      frontendServiceName: storedFrontend?.serviceName,
      dbPassword: storedDb?.dbPassword,
      backendMockTimeApiKey: storedBackend?.mockTimeApiKey,
    } as Record<string, string | null | undefined>,
    {
      name: input.name,
      kind: input.kind,
      url: input.url === undefined ? undefined : withoutCredentials(input.url),
      owner: owner?.[1],
      project: project?.[1],
      dbServer: dbServer?.[1],
      databaseHost: dbHost?.[1],
      dbServiceName: onlyIf("db", input.dbServiceName),
      dbName: onlyIf("db", input.dbName),
      dbUser: onlyIf("db", blank(input.dbUser)),
      dbPasswordVariable: onlyIf("db", blank(input.dbPasswordVariable)),
      backendServer: backendServer?.[1],
      backendServiceName: onlyIf("backend", input.backendServiceName),
      backendMockTimeApiUrl: onlyIf("backend", input.backendMockTimeApiUrl),
      frontendServer: frontendServer?.[1],
      frontendServiceName: onlyIf("frontend", input.frontendServiceName),
      dbPassword: input.dbPassword,
      backendMockTimeApiKey: input.backendMockTimeApiKey,
    },
    {
      show: [
        "name",
        "kind",
        "url",
        "owner",
        "project",
        "dbServer",
        "databaseHost",
        "dbServiceName",
        "dbName",
        "dbUser",
        "backendServer",
        "backendServiceName",
        "frontendServer",
        "frontendServiceName",
      ],
      secret: ["dbPassword", "backendMockTimeApiKey"],
    }
  );
  if (
    Object.keys(changes).length === 0 &&
    addedRoles.length === 0 &&
    removedRoles.length === 0
  ) {
    return;
  }
  await recordActivity({
    actorId,
    action: "environment.updated",
    entityType: "environment",
    entityId: updated.id,
    data: {
      environment: updated.name,
      ...changes,
      ...(addedRoles.length > 0 ? { servicesAdded: addedRoles.join(",") } : {}),
      ...(removedRoles.length > 0
        ? { servicesRemoved: removedRoles.join(",") }
        : {}),
      ...viaActivityData(via),
    },
  });
}

// The db binding fields that move the database somewhere else: the
// Assistant's read-only login lives on the current one.
const ASSISTANT_DB_BINDING_FIELDS: ReadonlySet<string> = new Set([
  "dbServerId",
  "dbServiceType",
  "dbServiceName",
  "dbType",
  "dbName",
  "dbKind",
  "databaseHostId",
]);

/**
 * 409 when an update would move or remove a database the Assistant has a
 * read-only login on (or a login still left to drop): the login would stay
 * behind on the old database. Turning the access off first drops it.
 */
async function requireAssistantDbUnbound(
  input: EnvironmentUpdate,
  stored: EnvironmentWithServers,
  changedInfra: readonly string[]
): Promise<void> {
  const service = findService(stored, "db");
  const assistant = Boolean(
    service?.assistantDbEnabled || service?.assistantDbLogin
  );
  // The DB client's logins likewise (a shared binding has none, but its
  // access would move with the binding unseen).
  const dbClient = Boolean(
    service?.dbClientEnabled ||
      service?.dbClientLogin ||
      service?.dbClientDataLogin
  );
  if (!(assistant || dbClient)) return;
  const moves =
    input.hasDatabase === false ||
    changedInfra.some((field) => ASSISTANT_DB_BINDING_FIELDS.has(field));
  if (!moves) return;
  const code = assistant
    ? "assistantDbAccessBlocksRebind"
    : "dbClientAccessBlocksRebind";
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(409, code, t(code));
}

// Thrown inside deleteEnvironment's transaction when the conditional DELETE
// matched nothing, so the statements before it roll back; `deleted` then
// stays undefined.
class DeleteRefused extends Error {}

/** The 409 of a delete refused because the environment has escrowed variables. */
export async function escrowRefusal(): Promise<CodedHTTPException> {
  const t = await getServerTranslator("actionErrors");
  return new CodedHTTPException(
    409,
    "environmentHasEscrowedVariables",
    t("environmentHasEscrowedVariables")
  );
}

/**
 * "Remove from Menara only": deletes the environment's rows and leaves its
 * servers, databases and Cloudflare objects alone (a full delete is
 * startTeardown). Org server:manage only, on top of project
 * environment:delete. Its services, deploy targets and variables go with
 * it. Escrowed variables (e.g. a data encryption key) exist nowhere else, so
 * while the environment has any the delete is refused (409) unless an admin
 * with org integration:manage passes `confirmEscrowedDeletion`. The delete
 * itself re-checks escrow, so a variable escrowed after the check still
 * blocks it. Refused (409 teardownRunning) while a teardown runs. Every
 * delete is recorded in the activity feed; one that removes variables with
 * their names and count, never their values.
 */
export async function deleteEnvironment(
  id: string,
  options: { confirmEscrowedDeletion?: boolean } = {}
): Promise<ActionResponse> {
  return removeEnvironmentAs(sessionActor, id, options);
}

/**
 * deleteEnvironment for a scope (an agent's): org server:manage stands on a
 * strong approval of the call; the activity row names the agent.
 */
export async function deleteEnvironmentFor(
  scope: AccessScope,
  id: string,
  options: { confirmEscrowedDeletion?: boolean },
  via?: WriteVia
): Promise<ActionResponse> {
  return removeEnvironmentAs(await approvedScopeActor(scope, via), id, options);
}

async function removeEnvironmentAs(
  actor: DatabaseActor,
  id: string,
  { confirmEscrowedDeletion = false }: { confirmEscrowedDeletion?: boolean }
): Promise<ActionResponse> {
  const user = await actor.require(
    { environmentId: id },
    { environment: ["delete"] }
  );
  user.org.require({ server: ["manage"] });
  const variables = await db
    .select({
      name: environmentVariables.name,
      escrow: environmentVariables.escrow,
    })
    .from(environmentVariables)
    .where(eq(environmentVariables.environmentId, id))
    .orderBy(asc(environmentVariables.name));
  const confirmed =
    confirmEscrowedDeletion && user.org.allows({ integration: ["manage"] });
  const refuseEscrowed = async (): Promise<never> => {
    throw await escrowRefusal();
  };
  if (!confirmed && variables.some((v) => v.escrow)) await refuseEscrowed();

  let deleted:
    | { name: string }
    | "teardownRunning"
    | "assistantDbLoginRecorded"
    | "dbClientLoginRecorded"
    | undefined;
  try {
    deleted = await db.transaction(async (tx) => {
      // Exclusively, as a teardown start takes it: a running teardown's job
      // would go on acting for rows that are gone and leave its archive open.
      await holdEnvironmentExclusive(tx, id);
      if ((await teardownState(id, tx)).running) {
        return "teardownRunning" as const;
      }
      // Removing only the rows would leave the Assistant's read-only login on
      // the database server with nothing tracking it; turning the access off
      // drops it first.
      const [withLogin] = await tx
        .select({ id: environmentServices.id })
        .from(environmentServices)
        .where(
          and(
            eq(environmentServices.environmentId, id),
            isNotNull(environmentServices.assistantDbLogin)
          )
        )
        .limit(1);
      if (withLogin) return "assistantDbLoginRecorded" as const;
      // The DB client's logins likewise: turning its access off drops them.
      const [withDbClientLogin] = await tx
        .select({ id: environmentServices.id })
        .from(environmentServices)
        .where(
          and(
            eq(environmentServices.environmentId, id),
            or(
              isNotNull(environmentServices.dbClientLogin),
              isNotNull(environmentServices.dbClientDataLogin)
            )
          )
        )
        .limit(1);
      if (withDbClientLogin) return "dbClientLoginRecorded" as const;
      // Before the row goes: its FK would only null environment_id.
      await drainLegacyConnections(tx, id);
      const [row] = await tx
        .delete(environments)
        .where(
          confirmed
            ? eq(environments.id, id)
            : and(
                eq(environments.id, id),
                notExists(
                  db
                    .select({ id: environmentVariables.id })
                    .from(environmentVariables)
                    .where(
                      and(
                        eq(environmentVariables.environmentId, id),
                        eq(environmentVariables.escrow, true)
                      )
                    )
                )
              )
        )
        .returning({ name: environments.name });
      // Refused (a variable escrowed since the check): undo the drain too.
      if (!row) throw new DeleteRefused();
      return row;
    });
  } catch (error) {
    if (!(error instanceof DeleteRefused)) {
      console.error(`Failed to delete environment ${id}:`, error);
      return { success: false, message: "Failed to delete environment" };
    }
  }
  if (deleted === "teardownRunning") throw teardownRunningError();
  if (
    deleted === "assistantDbLoginRecorded" ||
    deleted === "dbClientLoginRecorded"
  ) {
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(409, deleted, t(deleted));
  }
  // The environment exists (the guard found it): nothing deleted means a
  // variable was escrowed since the check.
  if (!deleted) {
    if (!confirmed) await refuseEscrowed();
    return { success: false, message: "Environment not found" };
  }
  // One row per delete: with the variables it removed (names and count,
  // never values), else the plain delete, both naming the agent's via.
  await recordActivity({
    actorId: user.userId,
    entityType: "environment",
    entityId: id,
    ...(variables.length > 0
      ? {
          action: "environment.deletedWithVariables",
          data: {
            environment: deleted.name,
            count: variables.length,
            names: variables.map((v) => v.name).join(", "),
            ...viaActivityData(actor.via),
          },
        }
      : {
          action: "environment.deleted",
          data: { environment: deleted.name, ...viaActivityData(actor.via) },
        }),
  });
  return { success: true, message: "Environment deleted successfully" };
}
