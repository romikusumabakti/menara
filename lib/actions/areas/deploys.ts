import type { AnyActionDefinition } from "@/lib/actions/registry";
import {
  lockDeploysCore,
  lockDeploysSpec,
  unlockDeploysCore,
  unlockDeploysSpec,
} from "@/lib/mcp/tools/operations";
import {
  deployCore,
  deploySpec,
  resolveDeployEnvironment,
  rollbackCore,
  rollbackSpec,
} from "@/lib/mcp/write-tools";
import { byProjectAndSlug, operationAction } from "./operation";
import { viewerRef } from "./shared";

// Deploys, rollbacks and deploy locks as actions. A deploy or rollback names
// its environment as projectKey + environmentSlug, the lock tools as
// project + environment.

/** A deploy or rollback's environment, in the operation shape. */
async function deployEnvironment(
  scope: Parameters<typeof viewerRef>[0],
  input: { projectKey: string; environmentSlug: string }
) {
  const env = await resolveDeployEnvironment(viewerRef(scope), input);
  // The slug as given: a deploy core reads only the id.
  return { id: env.id, project: env.project.key, slug: input.environmentSlug };
}

const deployWhere = (input: {
  projectKey: string;
  environmentSlug: string;
}) => ({
  project: input.projectKey,
  environment: input.environmentSlug,
});

const operationWhere = (input: { project: string; environment: string }) => ({
  project: input.project,
  environment: input.environment,
});

export const DEPLOY_ACTIONS: AnyActionDefinition[] = [
  operationAction({
    id: "deploy.run",
    area: "deploys",
    spec: deploySpec,
    resolve: deployEnvironment,
    core: (scope, env, input, via) =>
      deployCore(viewerRef(scope), env, input, via),
    where: deployWhere,
    params: (input) => ({ component: input.component, tag: input.tag }),
  }),
  operationAction({
    id: "deploy.rollback",
    area: "deploys",
    spec: rollbackSpec,
    resolve: deployEnvironment,
    core: (scope, env, input, via) =>
      rollbackCore(viewerRef(scope), env, input, via),
    where: deployWhere,
    params: (input) => ({ component: input.component }),
  }),
  operationAction({
    id: "deploys.lock",
    area: "deploys",
    spec: lockDeploysSpec,
    resolve: byProjectAndSlug,
    core: lockDeploysCore,
    where: operationWhere,
    params: (input) => ({ expiresAt: input.expiresAt }),
  }),
  operationAction({
    id: "deploys.unlock",
    area: "deploys",
    spec: unlockDeploysSpec,
    resolve: byProjectAndSlug,
    core: unlockDeploysCore,
    where: operationWhere,
    params: () => ({}),
  }),
];
