import { queryOptions } from "@tanstack/react-query";
import { type InferRequestType, parseResponse } from "hono/client";
import { ApiError, api, NO_REFETCH, type PostJson } from "@/web/api/client";
import { recordDbSessionActivity } from "@/web/api/db-client-activity";
import { queryClient, REMOTE_PROBE } from "@/web/query-client";

// The DB client's API (server/routes/db-client.ts) for the SQL and Data tabs.
// Every call rejects with an ApiError on a refusal (rule 2 of the error
// contract): the components read its `code` and `params` (dbClientBusy,
// dbClientConfirmRequired with the statements to list, dbClientNoTransaction,
// teardownRunning, …) and word it from actionErrors.
//
// The calls that touch the environment database skip the refetch after a
// mutation (NO_REFETCH): their answer is the new state, and refetching the
// page after every statement would re-read the object tree over SSH. A run
// refreshes the caller's history; saved-query changes refresh the list.
// Result cells arrive as lib/db-client/wire's WireCell.

const routes = api.api["db-client"];
type Body<K extends keyof typeof routes> = PostJson<typeof routes, K>;
type Target = { environmentId: string; database: string };

const MODULE = "db-client";

// Refusals of a statement the session ran (its idle clocks restarted);
// other refusals (busy, confirm, access, …) never reached it.
const RAN_ON_SESSION = new Set([
  "dbClientStatementFailed",
  "dbClientPermissionDenied",
  "dbClientStatementTimeout",
  "dbClientCancelled",
  "dbClientInvalidRead",
  "dbClientTransactionAborted",
]);

/**
 * A call that runs on the target's session: its answer is recorded as the
 * session's latest activity (and transaction state, when it says).
 */
async function onSession<T>(target: Target, call: Promise<T>): Promise<T> {
  try {
    const answer = await call;
    const open = (answer as { inTransaction?: unknown }).inTransaction;
    recordDbSessionActivity(target, typeof open === "boolean" ? open : null);
    return answer;
  } catch (error) {
    if (error instanceof ApiError && RAN_ON_SESSION.has(error.code ?? "")) {
      recordDbSessionActivity(target, null);
    }
    // The run closed its session (a USE switched databases): whatever
    // transaction it held is rolled back.
    if (error instanceof ApiError && error.code === "dbClientDatabaseChanged") {
      recordDbSessionActivity(target, false);
    }
    throw error;
  }
}

/** The caller's access level, login and engine on the environment's database. */
export async function getDbClientAccess(environmentId: string) {
  return parseResponse(routes.access.$get({ query: { environmentId } }));
}

export const dbClientAccessQuery = (environmentId: string) =>
  queryOptions({
    queryKey: [MODULE, "access", environmentId],
    queryFn: () => getDbClientAccess(environmentId),
  });

/** Schemas, tables and views with columns and primary keys. */
export async function listDbObjects({ environmentId, database }: Target) {
  return onSession(
    { environmentId, database },
    parseResponse(routes.objects.$get({ query: { environmentId, database } }))
  );
}

// Read over the database session: a remote probe, refetched only on demand.
export const dbObjectsQuery = (target: Target) =>
  queryOptions({
    queryKey: [MODULE, "objects", target.environmentId, target.database],
    queryFn: () => listDbObjects(target),
    ...REMOTE_PROBE,
  });

export const dbHistoryKey = ({ environmentId, database }: Target) =>
  [MODULE, "history", environmentId, database] as const;

/**
 * Runs a script. `confirmDatabase` is the typed confirm (the database name)
 * after a dbClientConfirmRequired refusal.
 */
export async function runDbQuery(
  target: Target,
  script: Body<"run">["script"],
  confirmDatabase?: string
) {
  try {
    return await onSession(
      target,
      parseResponse(
        routes.run.$post(
          { json: { ...target, script, confirmDatabase } },
          NO_REFETCH
        )
      )
    );
  } finally {
    // Statement failures are history too; refusals are not, a refetch is
    // harmless.
    void queryClient.invalidateQueries({ queryKey: dbHistoryKey(target) });
  }
}

export type DbRun = Awaited<ReturnType<typeof runDbQuery>>;
export type DbRunResult = DbRun["results"][number];

/** Cancels the caller's running statement on that database. */
export async function cancelDbQuery(target: Target) {
  return parseResponse(routes.cancel.$post({ json: target }, NO_REFETCH));
}

/** The next page of a result's rows (dbClientCursorExpired once gone). */
export async function fetchMoreDbRows(target: Target, cursorId: string) {
  return parseResponse(
    routes.more.$post({ json: { ...target, cursorId } }, NO_REFETCH)
  );
}

/** Applies grid edits in the session's transaction, which stays open. */
export async function applyDbEdits(
  target: Target,
  edits: PostJson<typeof routes.edits, "apply">["edits"],
  confirmDatabase?: string
) {
  return onSession(
    target,
    parseResponse(
      routes.edits.apply.$post(
        { json: { ...target, edits, confirmDatabase } },
        NO_REFETCH
      )
    )
  );
}

export async function commitDbEdits(target: Target) {
  return onSession(
    target,
    parseResponse(routes.edits.commit.$post({ json: target }, NO_REFETCH))
  );
}

export async function rollbackDbEdits(target: Target) {
  return onSession(
    target,
    parseResponse(routes.edits.rollback.$post({ json: target }, NO_REFETCH))
  );
}

/**
 * One page of a table or view (Data tab). `after` is the previous page's
 * `next`; sort and filter names are the object's columns.
 */
export async function readDbTable(
  target: Target,
  request: Omit<Body<"table">, "environmentId" | "database">
) {
  return onSession(
    target,
    parseResponse(
      routes.table.$post({ json: { ...target, ...request } }, NO_REFETCH)
    )
  );
}

export type DbTablePage = Awaited<ReturnType<typeof readDbTable>>;

/** The caller's own runs, newest first; `before` = the last entry's id. */
export async function listDbHistory(target: Target, before?: string) {
  return parseResponse(
    routes.history.$get({
      query: { ...target, ...(before ? { before } : {}) },
    })
  );
}

export const dbHistoryQuery = (target: Target) =>
  queryOptions({
    queryKey: dbHistoryKey(target),
    queryFn: () => listDbHistory(target),
  });

const savedQueriesKey = (environmentId: string) =>
  [MODULE, "savedQueries", environmentId] as const;

/** The caller's saved queries in the project and the shared ones. */
export async function listSavedQueries(environmentId: string) {
  return parseResponse(
    routes["saved-queries"].$get({ query: { environmentId } })
  );
}

export const savedQueriesQuery = (environmentId: string) =>
  queryOptions({
    queryKey: savedQueriesKey(environmentId),
    queryFn: () => listSavedQueries(environmentId),
  });

export type SavedQuery = Awaited<ReturnType<typeof listSavedQueries>>[number];

const refreshSaved = () =>
  queryClient.invalidateQueries({ queryKey: [MODULE, "savedQueries"] });

export async function createSavedQuery(input: Body<"saved-queries">) {
  const saved = await parseResponse(
    routes["saved-queries"].$post({ json: input }, NO_REFETCH)
  );
  await refreshSaved();
  return saved;
}

/** The fields a saved-query change may carry, as the route takes them. */
export type SavedQueryPatch = InferRequestType<
  (typeof routes)["saved-queries"][":id"]["$patch"]
>["json"];

export async function updateSavedQuery(id: string, patch: SavedQueryPatch) {
  const saved = await parseResponse(
    routes["saved-queries"][":id"].$patch(
      { param: { id }, json: patch },
      NO_REFETCH
    )
  );
  await refreshSaved();
  return saved;
}

export async function deleteSavedQuery(id: string) {
  const deleted = await parseResponse(
    routes["saved-queries"][":id"].$delete({ param: { id } }, NO_REFETCH)
  );
  await refreshSaved();
  return deleted;
}
