import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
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
export type EnvironmentKpis = Awaited<ReturnType<typeof getEnvironmentKpis>>;
export type KpiEntry = EnvironmentKpis["lastBackup"];
