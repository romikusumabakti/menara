import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import type { BuildSpec } from "@/lib/ci/build-spec";
import { api } from "@/web/api/client";

// Services (Stage 8), addressed by key alone (server/routes/service-catalog.ts).
const routes = api.api["service-catalog"];

export async function listServices() {
  return parseResponse(routes.$get());
}

export const listServicesQuery = () =>
  queryOptions({
    queryKey: ["service-catalog", "listServices"],
    queryFn: listServices,
  });

export type ServiceRow = Awaited<ReturnType<typeof listServices>>[number];

/** Admin › Services: every service with its usage and last build. */
export async function listServicesOverview() {
  return parseResponse(routes.overview.$get());
}

export const listServicesOverviewQuery = () =>
  queryOptions({
    queryKey: ["service-catalog", "overview"],
    queryFn: listServicesOverview,
  });

export type ServiceOverviewRow = Awaited<
  ReturnType<typeof listServicesOverview>
>[number];

export async function getService(componentKey: string) {
  return parseResponse(
    routes[":componentKey"].$get({ param: { componentKey } })
  );
}

export const getServiceQuery = (componentKey: string) =>
  queryOptions({
    queryKey: ["service-catalog", "service", componentKey],
    queryFn: () => getService(componentKey),
  });

export type ServiceDetail = Awaited<ReturnType<typeof getService>>;

/** Registers one or more services from repositories (no app). */
export async function registerServices(
  json: Parameters<(typeof routes)["$post"]>[0]["json"]
) {
  return parseResponse(routes.$post({ json }));
}

/** The services an old app URL stands for (see legacyAppServices). */
export async function resolveLegacyApp(appKey: string) {
  return parseResponse(
    routes["legacy-apps"][":appKey"].$get({ param: { appKey } })
  );
}

export async function rotateNotifySecret(componentKey: string) {
  return parseResponse(
    routes[":componentKey"]["rotate-secret"].$post({ param: { componentKey } })
  );
}

/** Starts a build of the service's branch (who may: the server's rule). */
export async function startComponentBuild(
  componentKey: string,
  branch: string
) {
  return parseResponse(
    routes[":componentKey"].build.$post({
      param: { componentKey },
      json: { branch },
    })
  );
}

/**
 * The branch's pipelines that have not become a registered build, newest
 * first, or `ciUnavailable` when the CI server could not be read (who may:
 * the server's rule, server/services/ci-pipelines.ts).
 */
export async function listComponentPipelines(
  componentKey: string,
  branch: string
) {
  return parseResponse(
    routes[":componentKey"].pipelines.$get({
      param: { componentKey },
      query: { branch },
    })
  );
}

export type ComponentPipelineRow = Awaited<
  ReturnType<typeof listComponentPipelines>
>["pipelines"][number];
export type PipelineState = ComponentPipelineRow["state"];

/** States Woodpecker may still move on from (queued, running, blocked). */
export function isActivePipeline(state: PipelineState): boolean {
  return state === "waiting" || state === "building" || state === "approval";
}

const PIPELINES_POLL_MS = 10_000;
/** The open pipeline and its selected step's log, while it runs. */
export const PIPELINE_DETAIL_POLL_MS = 3000;

/**
 * Read from Woodpecker on every fetch, so other modules' mutations skip it
 * (REMOTE_PROBE's meta); a cancel or restart under /api/service-catalog
 * refetches it. Polled every 10 s while a pipeline may still change, else
 * refreshed on window focus only.
 */
export const componentPipelinesQuery = (componentKey: string, branch: string) =>
  queryOptions({
    queryKey: ["service-catalog", "pipelines", componentKey, branch],
    queryFn: () => listComponentPipelines(componentKey, branch),
    meta: { remoteProbe: true },
    refetchOnWindowFocus: true,
    refetchInterval: (query) =>
      query.state.data?.pipelines.some((p) => isActivePipeline(p.state))
        ? PIPELINES_POLL_MS
        : false,
  });

export async function getComponentPipeline(
  componentKey: string,
  branch: string,
  number: number
) {
  return parseResponse(
    routes[":componentKey"].pipelines[":number"].$get({
      param: { componentKey, number: String(number) },
      query: { branch },
    })
  );
}

export type ComponentPipelineDetail = Awaited<
  ReturnType<typeof getComponentPipeline>
>;

/**
 * One pipeline with its workflows and steps; polled every 3 s while active.
 * A failed refetch keeps the old data, so polling stops on error (it resumes
 * on window focus or a manual retry).
 */
export const componentPipelineQuery = (
  componentKey: string,
  branch: string,
  number: number
) =>
  queryOptions({
    queryKey: ["service-catalog", "pipeline", componentKey, branch, number],
    queryFn: () => getComponentPipeline(componentKey, branch, number),
    meta: { remoteProbe: true },
    refetchInterval: (query) =>
      query.state.status !== "error" &&
      query.state.data &&
      isActivePipeline(query.state.data.state)
        ? PIPELINE_DETAIL_POLL_MS
        : false,
  });

export async function getPipelineStepLog(
  componentKey: string,
  branch: string,
  number: number,
  stepId: number
) {
  return parseResponse(
    routes[":componentKey"].pipelines[":number"].steps[":stepId"].log.$get({
      param: {
        componentKey,
        number: String(number),
        stepId: String(stepId),
      },
      query: { branch },
    })
  );
}

/**
 * A step's log (the last lines, `truncated` when cut). Not polled by itself:
 * the caller adds `refetchInterval: PIPELINE_DETAIL_POLL_MS` while the
 * pipeline runs.
 */
export const pipelineStepLogQuery = (
  componentKey: string,
  branch: string,
  number: number,
  stepId: number
) =>
  queryOptions({
    queryKey: [
      "service-catalog",
      "pipelineStepLog",
      componentKey,
      branch,
      number,
      stepId,
    ],
    queryFn: () => getPipelineStepLog(componentKey, branch, number, stepId),
    meta: { remoteProbe: true },
  });

/** Cancels a queued or running pipeline (who may: the server's rule). */
export async function cancelComponentPipeline(
  componentKey: string,
  branch: string,
  number: number
) {
  return parseResponse(
    routes[":componentKey"].pipelines[":number"].cancel.$post({
      param: { componentKey, number: String(number) },
      json: { branch },
    })
  );
}

/** Runs a finished pipeline again; resolves with the new pipeline's number. */
export async function restartComponentPipeline(
  componentKey: string,
  branch: string,
  number: number
) {
  return parseResponse(
    routes[":componentKey"].pipelines[":number"].restart.$post({
      param: { componentKey, number: String(number) },
      json: { branch },
    })
  );
}

/** Commits the generated pipeline file to every built branch, or to one. */
export async function commitPipelineFile(
  componentKey: string,
  branch?: string
) {
  return parseResponse(
    routes[":componentKey"]["commit-pipeline-file"].$post({
      param: { componentKey },
      query: branch === undefined ? {} : { branch },
    })
  );
}

export async function getPipelinePreview(
  componentKey: string,
  buildSpec: BuildSpec
) {
  return parseResponse(
    routes["pipeline-preview"].$get({
      query: { q: JSON.stringify({ componentKey, buildSpec }) },
    })
  );
}

/** The generated YAML for a valid spec; keeps the last one while typing. */
export const pipelinePreviewQuery = (
  componentKey: string,
  buildSpec: BuildSpec | null
) =>
  queryOptions({
    queryKey: ["service-catalog", "pipelinePreview", componentKey, buildSpec],
    queryFn: () => getPipelinePreview(componentKey, buildSpec as BuildSpec),
    enabled: buildSpec !== null,
    placeholderData: keepPreviousData,
  });
