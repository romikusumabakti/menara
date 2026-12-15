import { z } from "zod";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  listRegistrableRepos,
  listRegistrationConnections,
  listRepoBranches,
  repoFullNameSchema,
} from "@/server/services/apps";
import {
  listCiConnections,
  updateCiConnection,
  updateCiConnectionSchema,
  verifyCiConnection,
} from "@/server/services/ci-connections";
import { json, param, query } from "@/server/validation";

const idParam = param(z.object({ id: uuidSchema }));

/**
 * CI server connections. Each service function states its own permission:
 * org integration:manage for the admin routes, app registrants (admins and
 * project engineers) for `/options` and `/:id/repos`; `/:id/branches` also
 * for project members who configure environments or deploys (its service
 * states the rule).
 */
export const ciConnectionsRouter = sessionRouter()
  .get("/", async (c) => c.json(await listCiConnections()))
  .get("/options", async (c) => c.json(await listRegistrationConnections()))
  .get("/:id/repos", idParam, async (c) =>
    c.json(await listRegistrableRepos(c.req.valid("param").id))
  )
  .get(
    "/:id/branches",
    idParam,
    query(
      z.object({ repo: repoFullNameSchema, projectId: uuidSchema.optional() })
    ),
    async (c) => {
      const { repo, projectId } = c.req.valid("query");
      return c.json(
        await listRepoBranches({
          connectionId: c.req.valid("param").id,
          repoFullName: repo,
          ...(projectId && { projectId }),
        })
      );
    }
  )
  .post("/:id/verify", idParam, async (c) =>
    c.json(await verifyCiConnection(c.req.valid("param").id))
  )
  .patch("/:id", idParam, json(updateCiConnectionSchema), async (c) =>
    c.json(
      await updateCiConnection(c.req.valid("param").id, c.req.valid("json"))
    )
  );
