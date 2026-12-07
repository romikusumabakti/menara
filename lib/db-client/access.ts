import type { AccessScope } from "@/lib/access-scope";
import {
  classify,
  type DbClientAccessLevel,
  type StatementKind,
  statementRequiresConfirm,
} from "@/lib/db-client/classify";
import { splitScript } from "@/lib/db-client/split";
import type { EnvironmentKind } from "@/lib/mcp/environment-rule";
import { canProject } from "@/lib/permissions";
import type { DatabaseType } from "@/lib/services";

// Who opens an environment database in the DB client, with which login, and
// which statements of a run need the typed confirm (spec Goal 3, ruling 9).
// Pure and client-safe: the cores (server/services/db-client) enforce it,
// the SQL tab shows the same answer before a run.
//
// - Disposable kinds (dev, qa, sandbox, demo): `full` (the full login,
//   schema changes) for holders of database:queryFull (the engineer set),
//   else `data` (the data login: rows only) for holders of database:query
//   (the qa set: qa, ba, pm).
// - release, prod and unset: `read` (the read-only login) for every holder
//   of database:query; org admin/infra get `full` there, every non-read
//   statement behind the typed confirm (`elevated`); while the full login
//   is off they read with the read-only login instead (the cores'
//   contextFor: level `full`, session login `read`, not elevated).
// - Without database:query on the project (viewer, observer, staff, or a
//   project the user can't see): `none`.
// The credentials are the barrier; the level only picks the login.

export type DbClientLevel = "full" | "data" | "read" | "none";
export type DbClientLoginKind = "full" | "data" | "read";

const DISPOSABLE_KINDS: ReadonlySet<string> = new Set([
  "dev",
  "qa",
  "sandbox",
  "demo",
]);

type ScopeLike = Pick<AccessScope, "orgRole" | "projectRoles">;
type EnvironmentLike = {
  projectId: string;
  kind: EnvironmentKind | null;
};

export function isDisposableKind(kind: EnvironmentKind | null): boolean {
  return kind !== null && DISPOSABLE_KINDS.has(kind);
}

/** Org admin or infra: the job roles elevated on non-disposable environments. */
export function isAdminInfra(scope: Pick<AccessScope, "orgRole">): boolean {
  return scope.orgRole === "admin" || scope.orgRole === "infra";
}

export function dbClientAccess(
  scope: ScopeLike,
  environment: EnvironmentLike
): DbClientLevel {
  const role = scope.projectRoles[environment.projectId] ?? null;
  if (!canProject(role, { database: ["query"] })) return "none";
  if (isDisposableKind(environment.kind)) {
    return canProject(role, { database: ["queryFull"] }) ? "full" : "data";
  }
  return isAdminInfra(scope) ? "full" : "read";
}

/**
 * Whether the scope's write access to the environment comes from the
 * admin/infra elevation (release/prod/unset): then every non-read
 * statement needs the typed confirm.
 */
export function isElevated(
  scope: ScopeLike,
  environment: EnvironmentLike
): boolean {
  return (
    isAdminInfra(scope) &&
    !isDisposableKind(environment.kind) &&
    dbClientAccess(scope, environment) === "full"
  );
}

/**
 * The login a session of `level` uses. A shared binding has no data login
 * (its own role owns the database, which would give the qa set full
 * rights), so `data` falls back to the read-only login there.
 */
export function loginKindFor(
  level: DbClientLevel,
  shared: boolean
): DbClientLoginKind | null {
  if (level === "none") return null;
  if (level === "data" && shared) return "read";
  return level;
}

/** The access the typed-confirm rule reads: `data` confirms like `full`. */
export function confirmAccessOf(login: DbClientLoginKind): DbClientAccessLevel {
  return login === "read" ? "read" : "full";
}

// --- The run plan --------------------------------------------------------------

export type PlannedStatement = {
  text: string;
  start: number;
  end: number;
  batch: number;
  kind: StatementKind;
};

/**
 * What one driver call runs: a statement, or on SQL Server a whole batch
 * (its statements share variables). `statements` are indexes into
 * `RunPlan.statements`; `kind` is the highest of them.
 */
export type RunUnit = {
  text: string;
  start: number;
  end: number;
  batch: number;
  kind: StatementKind;
  statements: number[];
};

export type RunPlan = {
  statements: PlannedStatement[];
  units: RunUnit[];
  // Indexes of the statements that need the typed confirm.
  confirm: number[];
};

const RANK: Record<StatementKind, number> = {
  read: 0,
  write: 1,
  destructive: 2,
};

/**
 * Splits and classifies a script for a session of `login` and lists the
 * statements that need the typed database-name confirm. SQL Server batches
 * are cut from the script by offsets of one batch number (`GO n` repeats
 * share offsets but not batch numbers).
 */
export function planRun(
  engine: DatabaseType,
  script: string,
  session: { login: DbClientLoginKind; elevated: boolean }
): RunPlan {
  const access = confirmAccessOf(session.login);
  const statements: PlannedStatement[] = splitScript(engine, script).map(
    (s) => ({ ...s, kind: classify(engine, s.text) })
  );
  const confirm = statements.flatMap((s, i) =>
    statementRequiresConfirm(s.kind, access, session.elevated) ? [i] : []
  );
  const units: RunUnit[] = [];
  statements.forEach((s, i) => {
    const last = units.at(-1);
    if (engine === "mssql" && last && last.batch === s.batch) {
      last.end = s.end;
      last.text = script.slice(last.start, s.end);
      last.statements.push(i);
      if (RANK[s.kind] > RANK[last.kind]) last.kind = s.kind;
      return;
    }
    units.push({
      text: s.text,
      start: s.start,
      end: s.end,
      batch: s.batch,
      kind: s.kind,
      statements: [i],
    });
  });
  return { statements, units, confirm };
}

// --- Which databases the picker offers ---------------------------------------

/**
 * The databases the DB client never opens beyond restore copies (the
 * server's boundary, server/services/db-client-access): on a shared binding
 * anything but its own (`only`), elsewhere the configured databases of other
 * environments bound to the same server and service (`others`).
 */
export type DbClientDatabaseScope = { only: string | null; others: string[] };

/**
 * Whether the SQL and Data tabs offer `name` in their database picker, as
 * the server's boundary decides (names compared as the engine compares
 * them: case-insensitively on SQL Server and MySQL).
 */
export function dbClientOffersDatabase(
  engine: DatabaseType,
  name: string,
  scope: DbClientDatabaseScope
): boolean {
  const norm = (s: string) => (engine === "postgres" ? s : s.toLowerCase());
  if (scope.only !== null) return norm(name) === norm(scope.only);
  return !scope.others.some((other) => norm(other) === norm(name));
}
