import { infiniteQueryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import type { ActivityArea } from "@/lib/activity-areas";
import { api } from "@/web/api/client";

const routes = api.api.activity;

/** The Activity page's filters, as they appear in its URL. */
export type ActivityFilters = {
  actor?: string;
  area?: ActivityArea;
  from?: string;
  to?: string;
};

export async function listActivityPage(
  filters: ActivityFilters,
  cursor?: string
) {
  return parseResponse(
    routes["list-activity"].$get({ query: { ...filters, cursor } })
  );
}

export type ActivityRow = Awaited<
  ReturnType<typeof listActivityPage>
>["items"][number];

export const listActivityInfiniteQuery = (filters: ActivityFilters) =>
  infiniteQueryOptions({
    queryKey: ["activity", "listActivityPage", filters],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => listActivityPage(filters, pageParam),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
