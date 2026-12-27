import { queryOptions } from "@tanstack/react-query";
import { type InferRequestType, parseResponse } from "hono/client";
import {
  ApiError,
  api,
  NO_REFETCH,
  orFailure,
  type PostJson,
} from "@/web/api/client";

const routes = api.api.environments;
type Body<K extends keyof typeof routes> = PostJson<typeof routes, K>;

export async function listEnvironments() {
  return parseResponse(routes["list-environments"].$get());
}

export const listEnvironmentsQuery = (
  ...args: Parameters<typeof listEnvironments>
) =>
  queryOptions({
    queryKey: ["environments", "listEnvironments", args],
    queryFn: () => listEnvironments(...args),
  });

export async function getEnvironmentsLastOpened() {
  return parseResponse(routes["get-environments-last-opened"].$get());
}

export const getEnvironmentsLastOpenedQuery = (
  ...args: Parameters<typeof getEnvironmentsLastOpened>
) =>
  queryOptions({
    queryKey: ["environments", "getEnvironmentsLastOpened", args],
    queryFn: () => getEnvironmentsLastOpened(...args),
  });

export async function getEnvironmentById(id: string) {
  return parseResponse(routes["get-environment-by-id"].$get({ query: { id } }));
}

export const getEnvironmentByIdQuery = (
  ...args: Parameters<typeof getEnvironmentById>
) =>
  queryOptions({
    queryKey: ["environments", "getEnvironmentById", args],
    queryFn: () => getEnvironmentById(...args),
  });

/**
 * Bookkeeping (the switcher's and Home's recency order): skips the refetch
 * after a mutation, since nothing on the current screen shows it.
 */
export async function recordEnvironmentAccess(
  environmentId: Body<"record-environment-access">["environmentId"]
) {
  return parseResponse(
    routes["record-environment-access"].$post(
      { json: { environmentId } },
      NO_REFETCH
    )
  );
}

export async function listFavoriteEnvironments() {
  return parseResponse(routes["list-favorite-environments"].$get());
}

/** The caller's starred environments (oldest star first); the sidebar's Favorites. */
export const favoriteEnvironmentsQuery = () =>
  queryOptions({
    queryKey: ["environments", "favorites"],
    queryFn: listFavoriteEnvironments,
  });

/**
 * Stars or unstars an environment for the caller. Skips the blanket refetch
 * of every active query; the caller invalidates just the favorites list.
 */
export async function setEnvironmentFavorite(
  input: Body<"set-environment-favorite">
) {
  return parseResponse(
    routes["set-environment-favorite"].$post({ json: input }, NO_REFETCH)
  );
}

/** A refused update carries the refusal's `code` (a URL name taken, …). */
export async function updateEnvironment(
  id: Body<"update-environment">["id"],
  data: Body<"update-environment">["data"]
) {
  return orFailure(
    () =>
      parseResponse(routes["update-environment"].$post({ json: { id, data } })),
    (message, error) => ({ success: false, message, code: error.code }) as const
  );
}

/**
 * The live check of a URL name: the code a save would refuse `slug` with
 * in the project (`environmentId` = the environment being renamed), or null.
 */
export async function checkEnvironmentSlug(
  projectId: string,
  slug: string,
  environmentId?: string
) {
  return parseResponse(
    routes["check-slug"].$get({
      query: { projectId, slug, ...(environmentId ? { environmentId } : {}) },
    })
  );
}

export const checkEnvironmentSlugQuery = (
  ...args: Parameters<typeof checkEnvironmentSlug>
) =>
  queryOptions({
    queryKey: ["environments", "checkEnvironmentSlug", args],
    queryFn: () => checkEnvironmentSlug(...args),
  });

/**
 * "Remove from Menara only" (org server:manage): deletes the rows, nothing on
 * the servers. `escrowed` is true when it was refused because the
 * environment has escrowed variables (409); an admin may then repeat it with
 * `confirmEscrowedDeletion`.
 */
export async function deleteEnvironment(
  id: string,
  confirmEscrowedDeletion?: boolean
): Promise<{
  success: boolean;
  message?: string;
  escrowed?: boolean;
  code?: string;
}> {
  try {
    return await parseResponse(
      routes[":id"].$delete({
        param: { id },
        json: { confirmEscrowedDeletion },
      })
    );
  } catch (error) {
    if (error instanceof ApiError && error.status !== 401) {
      return {
        success: false,
        message: error.message,
        escrowed: error.code === "environmentHasEscrowedVariables",
        ...(error.code ? { code: error.code } : {}),
      };
    }
    throw error;
  }
}

/** The teardown's steps and newest run, or null before any teardown. */
export async function getTeardown(environmentId: string) {
  return parseResponse(
    routes[":id"].teardown.$get({ param: { id: environmentId } })
  );
}

export const getTeardownQuery = (environmentId: string) =>
  queryOptions({
    queryKey: ["environments", "getTeardown", environmentId],
    queryFn: () => getTeardown(environmentId),
  });

/** What each deploy target of the environment runs (dashboard card). */
export async function getEnvironmentRunning(environmentId: string) {
  return parseResponse(
    routes[":id"].running.$get({ param: { id: environmentId } })
  );
}

const RUNNING_POLL_MS = 5000;
const runningPollMs = (items: EnvironmentRunningItem[] | undefined) =>
  items?.some((i) => i.status.kind === "deploying") ? RUNNING_POLL_MS : false;

export const getEnvironmentRunningQuery = (environmentId: string) =>
  queryOptions({
    queryKey: ["environments", "getEnvironmentRunning", environmentId],
    queryFn: () => getEnvironmentRunning(environmentId),
    // Follows a deploy to its end (the interval of the deploys tab).
    refetchInterval: (query) => runningPollMs(query.state.data?.items),
  });

/** What every environment of a project runs, by environment id. */
export const getProjectRunningQuery = (projectId: string) =>
  queryOptions({
    // Under getEnvironmentRunning, so what invalidates one refreshes both.
    queryKey: ["environments", "getEnvironmentRunning", "project", projectId],
    queryFn: () =>
      parseResponse(routes["project-running"].$get({ query: { projectId } })),
    refetchInterval: (query) =>
      runningPollMs(Object.values(query.state.data ?? {}).flat()),
  });

export type EnvironmentRunningItem = Awaited<
  ReturnType<typeof getEnvironmentRunning>
>["items"][number];

export type StartTeardownBody = InferRequestType<
  (typeof routes)[":id"]["teardown"]["$post"]
>["json"];

/**
 * Deletes the environment for good (archive, bring down, remove). Rejects
 * with an ApiError whose `code` is a teardown.errors key (or
 * environmentHasEscrowedVariables) when refused.
 */
export async function startTeardown(
  environmentId: string,
  json: StartTeardownBody
) {
  return parseResponse(
    routes[":id"].teardown.$post({ param: { id: environmentId }, json })
  );
}

/**
 * Resumes a stopped teardown at the step it stopped at. An admin with
 * integration:manage may confirm deleting escrowed variables with it.
 */
export async function retryTeardown(
  environmentId: string,
  json: { confirmEscrowedDeletion?: boolean } = {}
) {
  return parseResponse(
    routes[":id"].teardown.retry.$post({ param: { id: environmentId }, json })
  );
}

/**
 * Turns the Assistant's read-only database login on or off (admin/infra).
 * Rejects with an ApiError (409 assistantDbUnavailable / assistantDbNoDatabase,
 * 502 assistantDbProvisionFailed / assistantDbDropFailed) when refused.
 */
export async function setAssistantDbAccess(
  environmentId: string,
  enabled: boolean
) {
  return parseResponse(
    routes[":id"]["assistant-db-access"].$post({
      param: { id: environmentId },
      json: { enabled },
    })
  );
}

/**
 * Turns DB client access (the full-access login) on or off (admin/infra).
 * Rejects with an ApiError (409 dbClientUnavailable / dbClientLoginExists /
 * a preflight code such as dbClientTrustAuth, 502 dbClientProvisionFailed /
 * dbClientDropFailed) when refused.
 */
export async function setDbClientAccess(
  environmentId: string,
  enabled: boolean
) {
  return parseResponse(
    routes[":id"]["db-client-access"].$post({
      param: { id: environmentId },
      json: { enabled },
    })
  );
}

/** Cancels a teardown that has only checked and archived so far. */
export async function cancelTeardown(environmentId: string) {
  return parseResponse(
    routes[":id"].teardown.cancel.$post({ param: { id: environmentId } })
  );
}

export type TeardownStatus = NonNullable<
  Awaited<ReturnType<typeof getTeardown>>
>;

/**
 * Page data: the environment behind `/<KEY>/<envSlug>` and the caller's
 * project role there. Rejects with a 404 ApiError when the key or slug is
 * unknown or the project is invisible to the caller.
 */
export async function resolveEnvironment(projectKey: string, envSlug: string) {
  return parseResponse(routes.resolve.$get({ query: { projectKey, envSlug } }));
}

export const resolveEnvironmentQuery = (
  ...args: Parameters<typeof resolveEnvironment>
) =>
  queryOptions({
    queryKey: ["environments", "resolveEnvironment", args],
    queryFn: () => resolveEnvironment(...args),
  });

export type EnvironmentListItem = Awaited<
  ReturnType<typeof listEnvironments>
>[number];

/** An environment with its services as the API sends it (dates as ISO strings). */
export type EnvironmentWithServers = NonNullable<
  Awaited<ReturnType<typeof getEnvironmentById>>
>;
