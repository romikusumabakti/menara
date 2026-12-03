import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { api } from "@/web/api/client";

const routes = api.api;

export async function listProjectReleases(projectId: string) {
  return parseResponse(
    routes.projects[":projectId"].releases.$get({ param: { projectId } })
  );
}

export const listProjectReleasesQuery = (
  ...args: Parameters<typeof listProjectReleases>
) =>
  queryOptions({
    queryKey: ["releases", "listProjectReleases", args],
    queryFn: () => listProjectReleases(...args),
  });

export type ProjectReleases = Awaited<ReturnType<typeof listProjectReleases>>;
export type ReleaseListItem = ProjectReleases["releases"][number];

export async function createRelease(
  environmentId: string,
  input: {
    deploymentId: string;
    version: string;
    notes?: string;
    configEnvironmentId?: string;
  }
) {
  return parseResponse(
    routes.environments[":environmentId"].releases.$post({
      param: { environmentId },
      json: input,
    })
  );
}

export async function listReleaseConfigEnvironments(
  environmentId: string,
  deploymentId: string
) {
  return parseResponse(
    routes.environments[":environmentId"].releases["config-environments"].$get({
      param: { environmentId },
      query: { deploymentId },
    })
  );
}

/** The environments a release may take its runtime config from. */
export const releaseConfigEnvironmentsQuery = (
  ...args: Parameters<typeof listReleaseConfigEnvironments>
) =>
  queryOptions({
    queryKey: ["releases", "configEnvironments", args],
    queryFn: () => listReleaseConfigEnvironments(...args),
  });

export async function deleteRelease(id: string) {
  return parseResponse(routes.releases[":id"].$delete({ param: { id } }));
}

/** Where a ready release is downloaded from (a plain link: the API streams it). */
export const releaseDownloadHref = (id: string) =>
  `/api/releases/${id}/download`;
