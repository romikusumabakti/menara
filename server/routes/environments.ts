import { z } from "zod";
import { requireProjectPage } from "@/lib/authz";
import { resolveEnvByKeySlug } from "@/lib/env-url";
import {
  environmentInputSchema,
  environmentUpdateSchema,
  uuidSchema,
} from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import { setDbClientAccess } from "@/server/services/db-client-access";
import { setAssistantDbAccess } from "@/server/services/environment-assistant-db";
import {
  cancelTeardown,
  getTeardown,
  retryTeardown,
  retryTeardownSchema,
  startTeardown,
  startTeardownSchema,
} from "@/server/services/environment-teardown";
import {
  checkEnvSlug,
  createEnvironment,
  deleteEnvironment,
  getEnvironmentById,
  getEnvironmentRunning,
  getEnvironmentsLastOpened,
  getProjectRunning,
  listEnvironments,
  listFavoriteEnvironments,
  recordEnvironmentAccess,
  setEnvironmentFavorite,
  updateEnvironment,
} from "@/server/services/environments";
import { json, param, query } from "@/server/validation";

const envParam = param(z.object({ id: uuidSchema }));

export const environmentsRouter = sessionRouter()
  .get("/list-environments", async (c) => c.json(await listEnvironments()))
  .get("/get-environments-last-opened", async (c) =>
    c.json(await getEnvironmentsLastOpened())
  )
  .get("/list-favorite-environments", async (c) =>
    c.json(await listFavoriteEnvironments())
  )
  .get(
    "/get-environment-by-id",
    query(z.object({ id: uuidSchema })),
    async (c) =>
      c.json((await getEnvironmentById(c.req.valid("query").id)) ?? null)
  )
  /**
   * Page data for every `/[projectKey]/[envSlug]/**` page: the readable URL
   * resolved to its environment id, plus the caller's role in its project
   * (the layout's ProjectRoleProvider). Same guard the layout applied — 404
   * when the key/slug don't match or the project is invisible to the caller.
   * An old slug (renamed since) resolves too; `projectKey`/`envSlug` are the
   * environment's current ones, so the client redirects when they differ.
   */
  .get(
    "/resolve",
    query(
      z.object({
        projectKey: z.string().trim().min(1).max(32),
        envSlug: z.string().trim().min(1).max(64),
      })
    ),
    async (c) => {
      const { projectKey, envSlug } = c.req.valid("query");
      const resolved = await resolveEnvByKeySlug(projectKey, envSlug);
      const { environmentId } = resolved;
      const { role } = await requireProjectPage({ environmentId });
      return c.json({
        environmentId,
        role,
        projectKey: resolved.projectKey,
        envSlug: resolved.envSlug,
      });
    }
  )
  /**
   * The URL-name fields' live check: the refusal code of `slug` in the
   * project (environmentId = the environment being renamed), or null.
   */
  .get(
    "/check-slug",
    query(
      z.object({
        projectId: uuidSchema,
        slug: z.string().max(64),
        environmentId: uuidSchema.optional(),
      })
    ),
    async (c) => {
      const { projectId, slug, environmentId } = c.req.valid("query");
      return c.json(await checkEnvSlug(projectId, slug, environmentId ?? null));
    }
  )
  .post(
    "/record-environment-access",
    json(z.object({ environmentId: uuidSchema })),
    async (c) => {
      await recordEnvironmentAccess(c.req.valid("json").environmentId);
      return c.json(null);
    }
  )
  .post(
    "/set-environment-favorite",
    json(z.object({ environmentId: uuidSchema, favorite: z.boolean() })),
    async (c) => {
      const { environmentId, favorite } = c.req.valid("json");
      return c.json(await setEnvironmentFavorite(environmentId, favorite));
    }
  )
  .post(
    "/create-environment",
    json(z.object({ data: environmentInputSchema })),
    async (c) => c.json(await createEnvironment(c.req.valid("json").data))
  )
  .post(
    "/update-environment",
    json(z.object({ id: uuidSchema, data: environmentUpdateSchema })),
    async (c) => {
      const { id, data } = c.req.valid("json");
      return c.json(await updateEnvironment(id, data));
    }
  )
  /** What each deploy target runs: tag, commit, when (dashboard card). */
  .get("/:id/running", envParam, async (c) =>
    c.json(await getEnvironmentRunning(c.req.valid("param").id))
  )
  /** The same for every environment of a project, by environment id. */
  .get(
    "/project-running",
    query(z.object({ projectId: uuidSchema })),
    async (c) => c.json(await getProjectRunning(c.req.valid("query").projectId))
  )
  /**
   * The Assistant's read-only database login (admin/infra): provisions or
   * drops it on the database server, then answers the new state.
   */
  .post(
    "/:id/assistant-db-access",
    envParam,
    json(z.object({ enabled: z.boolean() })),
    async (c) =>
      c.json(
        await setAssistantDbAccess(
          c.req.valid("param").id,
          c.req.valid("json").enabled
        )
      )
  )
  /**
   * The DB client's full-access login (admin/infra): provisions, grants and
   * proves it, or drops it, then answers the new state.
   */
  .post(
    "/:id/db-client-access",
    envParam,
    json(z.object({ enabled: z.boolean() })),
    async (c) =>
      c.json(
        await setDbClientAccess(
          c.req.valid("param").id,
          c.req.valid("json").enabled
        )
      )
  )
  /** Delete for good: archive, bring down, remove (environment-teardown). */
  .get("/:id/teardown", envParam, async (c) =>
    c.json(await getTeardown(c.req.valid("param").id))
  )
  .post("/:id/teardown", envParam, json(startTeardownSchema), async (c) =>
    c.json(
      await startTeardown(c.req.valid("param").id, c.req.valid("json")),
      202
    )
  )
  .post("/:id/teardown/retry", envParam, json(retryTeardownSchema), async (c) =>
    c.json(
      await retryTeardown(c.req.valid("param").id, c.req.valid("json")),
      202
    )
  )
  .post("/:id/teardown/cancel", envParam, async (c) =>
    c.json(await cancelTeardown(c.req.valid("param").id))
  )
  /** "Remove from Menara only": the rows, nothing on the servers. */
  .delete(
    "/:id",
    envParam,
    json(
      z.object({
        // Admins (integration:manage) only: also deletes escrowed variables.
        confirmEscrowedDeletion: z.boolean().optional(),
      })
    ),
    async (c) => {
      const { confirmEscrowedDeletion } = c.req.valid("json");
      return c.json(
        await deleteEnvironment(c.req.valid("param").id, {
          confirmEscrowedDeletion,
        })
      );
    }
  );
