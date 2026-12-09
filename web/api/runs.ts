import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { parseFacetParam } from "@/lib/facet-filter";
import { api } from "@/web/api/client";

const routes = api.api.runs;

export async function getEnvironmentsLastActivity() {
  return parseResponse(routes["get-environments-last-activity"].$get());
}

export const getEnvironmentsLastActivityQuery = (
  ...args: Parameters<typeof getEnvironmentsLastActivity>
) =>
  queryOptions({
    queryKey: ["runs", "getEnvironmentsLastActivity", args],
    queryFn: () => getEnvironmentsLastActivity(...args),
  });

export async function getActiveRuns() {
  return parseResponse(routes["get-active-runs"].$get());
}

export const getActiveRunsQuery = (...args: Parameters<typeof getActiveRuns>) =>
  queryOptions({
    queryKey: ["runs", "getActiveRuns", args],
    queryFn: () => getActiveRuns(...args),
  });

export async function getEnvironmentRuns(environmentId: string) {
  return parseResponse(
    routes["get-environment-runs"].$get({ query: { environmentId } })
  );
}

export const getEnvironmentRunsQuery = (
  ...args: Parameters<typeof getEnvironmentRuns>
) =>
  queryOptions({
    queryKey: ["runs", "getEnvironmentRuns", args],
    queryFn: () => getEnvironmentRuns(...args),
  });

/** The history list's server-side filters (server: RunsPageQuery). */
export type RunsPageFilters = {
  q?: string;
  kinds?: string[];
  statuses?: ("started" | "success" | "failed")[];
  users?: string[];
};

/** The URL params the history table writes (`urlKey` "hist"). */
export const HISTORY_SEARCH_KEYS = [
  "hist_q",
  "hist_f_status",
  "hist_f_kind",
  "hist_f_user",
] as const;
export type HistorySearch = Partial<
  Record<(typeof HISTORY_SEARCH_KEYS)[number], string>
>;

const RUN_STATUSES = ["started", "success", "failed"] as const;

/**
 * The server filters a history URL asks for. Unknown statuses are dropped and
 * empty filters left out, so the query key stays the same for equal views.
 */
export function runsFiltersFromSearch(
  search: Record<string, unknown>
): RunsPageFilters {
  const text = (key: string) =>
    typeof search[key] === "string" ? (search[key] as string) : "";
  const q = text("hist_q").trim();
  const kinds = parseFacetParam(text("hist_f_kind"));
  const statuses = parseFacetParam(text("hist_f_status")).filter(
    (s): s is (typeof RUN_STATUSES)[number] =>
      (RUN_STATUSES as readonly string[]).includes(s)
  );
  const users = parseFacetParam(text("hist_f_user"));
  return {
    ...(q ? { q } : {}),
    ...(kinds.length ? { kinds } : {}),
    ...(statuses.length ? { statuses } : {}),
    ...(users.length ? { users } : {}),
  };
}

async function listEnvironmentRunsPage(
  environmentId: string,
  filters: RunsPageFilters,
  cursor?: string
) {
  return parseResponse(
    routes["list-environment-runs-page"].$get({
      query: {
        q: JSON.stringify({
          environmentId,
          ...filters,
          ...(cursor ? { cursor } : {}),
        }),
      },
    })
  );
}

/**
 * Infinite scroll over an environment's run history. Invalidate by the prefix
 * `["runs", "listEnvironmentRunsPage", environmentId]`.
 */
export const listEnvironmentRunsInfiniteQuery = (
  environmentId: string,
  filters: RunsPageFilters
) =>
  infiniteQueryOptions({
    queryKey: ["runs", "listEnvironmentRunsPage", environmentId, filters],
    queryFn: ({ pageParam }) =>
      listEnvironmentRunsPage(environmentId, filters, pageParam ?? undefined),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });

export async function getRunSnapshot(runId: string) {
  return parseResponse(routes["get-run-snapshot"].$get({ query: { runId } }));
}

export const getRunSnapshotQuery = (
  ...args: Parameters<typeof getRunSnapshot>
) =>
  queryOptions({
    queryKey: ["runs", "getRunSnapshot", args],
    queryFn: () => getRunSnapshot(...args),
  });

/**
 * One run for its page, with its actor; rejects with a 404 ApiError for an
 * unknown run or one in a project the caller can't see.
 */
export async function getRun(runId: string) {
  return parseResponse(routes[":id"].$get({ param: { id: runId } }));
}

export const getRunQuery = (...args: Parameters<typeof getRun>) =>
  queryOptions({
    queryKey: ["runs", "getRun", args],
    queryFn: () => getRun(...args),
  });

export async function getEnvironmentKpis(environmentId: string) {
  return parseResponse(
    routes["get-environment-kpis"].$get({ query: { environmentId } })
  );
}

export const getEnvironmentKpisQuery = (
  ...args: Parameters<typeof getEnvironmentKpis>
) =>
  queryOptions({
    queryKey: ["runs", "getEnvironmentKpis", args],
    queryFn: () => getEnvironmentKpis(...args),
  });

export type ActiveRun = Awaited<ReturnType<typeof getActiveRuns>>[number];
export type EnvironmentActivity = Awaited<
  ReturnType<typeof getEnvironmentsLastActivity>
>[string];
export type RunWithUser = Awaited<
  ReturnType<typeof getEnvironmentRuns>
>[number];
export type RunPageRow = Awaited<
  ReturnType<typeof listEnvironmentRunsPage>
>["rows"][number];
export type RunsPageFacets = NonNullable<
  Awaited<ReturnType<typeof listEnvironmentRunsPage>>["facets"]
>;
export type RunDetail = Awaited<ReturnType<typeof getRun>>;
export type EnvironmentKpis = Awaited<ReturnType<typeof getEnvironmentKpis>>;
export type KpiEntry = EnvironmentKpis["lastBackup"];
