import { z } from "zod";
import { buildSpecSchema } from "@/lib/ci/build-spec";
import { registerServicesSchema } from "@/lib/ci/registration";
import {
  appKeySchema,
  branchSchema,
  componentKeySchema,
} from "@/lib/deploy/validation";
import { sessionRouter } from "@/server/router";
import {
  getActiveComponentBuild,
  getServicePage,
  listAllServices,
  listServicesOverview,
  previewPipeline,
  registerServices,
  resolveLegacyApp,
  retryPipelineFileCommit,
  rotateNotifySecret,
  triggerComponentBuild,
} from "@/server/services/apps";
import {
  cancelComponentPipeline,
  getComponentPipeline,
  getComponentPipelineLog,
  listComponentPipelines,
  restartComponentPipeline,
} from "@/server/services/ci-pipelines";
import { json, jsonQuery, param, query } from "@/server/validation";

const serviceParam = param(z.object({ componentKey: componentKeySchema }));
const ciNumber = z.coerce
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
const pipelineParam = param(
  z.object({ componentKey: componentKeySchema, number: ciNumber })
);
const stepParam = param(
  z.object({
    componentKey: componentKeySchema,
    number: ciNumber,
    stepId: ciNumber,
  })
);
const branchQuery = query(z.object({ branch: branchSchema }));
const branchBody = json(z.object({ branch: branchSchema }));

/**
 * Services (Stage 8; the rows of `app_components`), addressed by their key
 * alone, with or without a legacy app. Listing is for every signed-in user who
 * works with projects; registering is for registrants (admins and project
 * engineers; generated pipelines for admins only); starting a build is for
 * admins and project engineers (see triggerComponentBuild); reading a
 * branch's running build is for whoever views that branch's deploys (see
 * getActiveComponentBuild), as are its pipelines not yet registered as a
 * build, their steps and logs; canceling or restarting one is for whoever
 * runs that branch's deploys (see server/services/ci-pipelines); rotating a
 * notify secret and committing the pipeline file are for admins, as are the
 * overview and a service's page. Each service function checks its own
 * permission. Replaces `/api/apps/*` (only `/legacy-apps/:appKey` still knows
 * an app key: old UI links).
 */
export const serviceCatalogRouter = sessionRouter()
  .get("/", async (c) => c.json(await listAllServices()))
  .get("/overview", async (c) => c.json(await listServicesOverview()))
  .get(
    "/legacy-apps/:appKey",
    param(z.object({ appKey: appKeySchema })),
    async (c) => c.json(await resolveLegacyApp(c.req.valid("param").appKey))
  )
  .post("/", json(registerServicesSchema), async (c) =>
    c.json(await registerServices(c.req.valid("json")), 201)
  )
  // A read with a structured argument, so it travels as `q` (see jsonQuery).
  .get(
    "/pipeline-preview",
    jsonQuery(
      z.object({ componentKey: componentKeySchema, buildSpec: buildSpecSchema })
    ),
    async (c) => {
      const { componentKey, buildSpec } = c.req.valid("query");
      return c.json(await previewPipeline(componentKey, buildSpec));
    }
  )
  .get("/:componentKey", serviceParam, async (c) =>
    c.json(await getServicePage(c.req.valid("param").componentKey))
  )
  .post(
    "/:componentKey/build",
    serviceParam,
    json(z.object({ branch: branchSchema })),
    async (c) => {
      const { componentKey } = c.req.valid("param");
      const { branch } = c.req.valid("json");
      return c.json(await triggerComponentBuild(componentKey, branch));
    }
  )
  // The branch's newest running pipeline, or null.
  .get(
    "/:componentKey/builds/active",
    serviceParam,
    query(z.object({ branch: branchSchema })),
    async (c) => {
      const { componentKey } = c.req.valid("param");
      const { branch } = c.req.valid("query");
      return c.json(await getActiveComponentBuild(componentKey, branch));
    }
  )
  // The branch's pipelines not yet registered as a build.
  .get("/:componentKey/pipelines", serviceParam, branchQuery, async (c) => {
    const { componentKey } = c.req.valid("param");
    const { branch } = c.req.valid("query");
    return c.json(await listComponentPipelines(componentKey, branch));
  })
  .get(
    "/:componentKey/pipelines/:number",
    pipelineParam,
    branchQuery,
    async (c) => {
      const { componentKey, number } = c.req.valid("param");
      const { branch } = c.req.valid("query");
      return c.json(await getComponentPipeline(componentKey, branch, number));
    }
  )
  .get(
    "/:componentKey/pipelines/:number/steps/:stepId/log",
    stepParam,
    branchQuery,
    async (c) => {
      const { componentKey, number, stepId } = c.req.valid("param");
      const { branch } = c.req.valid("query");
      return c.json(
        await getComponentPipelineLog(componentKey, branch, number, stepId)
      );
    }
  )
  .post(
    "/:componentKey/pipelines/:number/cancel",
    pipelineParam,
    branchBody,
    async (c) => {
      const { componentKey, number } = c.req.valid("param");
      const { branch } = c.req.valid("json");
      return c.json(
        await cancelComponentPipeline(componentKey, branch, number)
      );
    }
  )
  .post(
    "/:componentKey/pipelines/:number/restart",
    pipelineParam,
    branchBody,
    async (c) => {
      const { componentKey, number } = c.req.valid("param");
      const { branch } = c.req.valid("json");
      return c.json(
        await restartComponentPipeline(componentKey, branch, number)
      );
    }
  )
  .post("/:componentKey/rotate-secret", serviceParam, async (c) => {
    const { componentKey } = c.req.valid("param");
    return c.json(await rotateNotifySecret(componentKey));
  })
  // Every built branch, or only `?branch=`.
  .post(
    "/:componentKey/commit-pipeline-file",
    serviceParam,
    query(z.object({ branch: branchSchema.optional() })),
    async (c) => {
      const { componentKey } = c.req.valid("param");
      const { branch } = c.req.valid("query");
      return c.json(await retryPipelineFileCommit(componentKey, branch));
    }
  );
