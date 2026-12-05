import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { api, orFailure, type PostJson } from "@/web/api/client";
import { REMOTE_PROBE } from "@/web/query-client";

const routes = api.api.databases;
type Body<K extends keyof typeof routes> = PostJson<typeof routes, K>;

export async function getDatabaseList(environmentId: string) {
  return orFailure(
    () =>
      parseResponse(
        routes["get-database-list"].$get({ query: { environmentId } })
      ),
    (message) => ({ success: false, error: message }) as const
  );
}

export const getDatabaseListQuery = (
  ...args: Parameters<typeof getDatabaseList>
) =>
  queryOptions({
    queryKey: ["databases", "getDatabaseList", args],
    queryFn: () => getDatabaseList(...args),
    ...REMOTE_PROBE,
  });

export async function createDatabase(
  environmentId: Body<"create-database">["environmentId"],
  options: Body<"create-database">["options"]
) {
  return parseResponse(
    routes["create-database"].$post({ json: { environmentId, options } })
  );
}

export async function dropDatabase(
  environmentId: Body<"drop-database">["environmentId"],
  options: Body<"drop-database">["options"]
) {
  return parseResponse(
    routes["drop-database"].$post({ json: { environmentId, options } })
  );
}

export async function renameDatabase(
  environmentId: Body<"rename-database">["environmentId"],
  options: Body<"rename-database">["options"]
) {
  return parseResponse(
    routes["rename-database"].$post({ json: { environmentId, options } })
  );
}

export type DatabaseEntry = Extract<
  Awaited<ReturnType<typeof getDatabaseList>>,
  { success: true }
>["data"][number];

// The previous copy a restore kept of one database
// (server/services/previous-copies.ts). The view is fetched for one database
// at a time, never per list row.
const previousRoutes =
  api.api.environments[":id"].databases[":database"].previous;

export async function getPreviousCopy(environmentId: string, database: string) {
  return parseResponse(
    previousRoutes.$get({ param: { id: environmentId, database } })
  );
}

export const getPreviousCopyQuery = (
  ...args: Parameters<typeof getPreviousCopy>
) =>
  queryOptions({
    queryKey: ["databases", "getPreviousCopy", args],
    queryFn: () => getPreviousCopy(...args),
    ...REMOTE_PROBE,
  });

export type PreviousCopyView = NonNullable<
  Awaited<ReturnType<typeof getPreviousCopy>>
>;

export async function undoRestore(environmentId: string, database: string) {
  return parseResponse(
    previousRoutes.undo.$post({ param: { id: environmentId, database } })
  );
}

export async function adoptPreviousCopy(
  environmentId: string,
  database: string
) {
  return parseResponse(
    previousRoutes.adopt.$post({ param: { id: environmentId, database } })
  );
}

export async function deletePreviousCopy(
  environmentId: string,
  database: string
) {
  return parseResponse(
    previousRoutes.$delete({ param: { id: environmentId, database } })
  );
}
