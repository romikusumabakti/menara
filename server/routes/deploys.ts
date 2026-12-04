import { z } from "zod";
import { deployTagSchema } from "@/lib/deploy/validation";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  createDeployTarget,
  createTargetSchema,
  deleteDeployTarget,
  deployTag,
  listConfigComponentKeysForPage,
  listDeployTargets,
  rollbackTarget,
  updateDeployTarget,
  updateTargetSchema,
} from "@/server/services/deploys";
import {
  getImportOptions,
  importRepository,
  importRepositorySchema,
} from "@/server/services/deploys-import";
import { json, param, query } from "@/server/validation";

/**
 * Menara deploys: targets, manual deploys and rollbacks. Viewing needs any
 * project role; deploy, rollback and configuring need the engineer role
 * (the service functions check it against the target's environment).
 */
export const deploysRouter = sessionRouter()
  .get("/targets", query(z.object({ environmentId: uuidSchema })), async (c) =>
    c.json(await listDeployTargets(c.req.valid("query").environmentId))
  )
  .get(
    "/config-components",
    query(z.object({ environmentId: uuidSchema })),
    async (c) =>
      c.json(
        await listConfigComponentKeysForPage(c.req.valid("query").environmentId)
      )
  )
  .post("/targets", json(createTargetSchema), async (c) =>
    c.json(await createDeployTarget(c.req.valid("json")))
  )
  .patch(
    "/targets/:id",
    param(z.object({ id: uuidSchema })),
    json(updateTargetSchema),
    async (c) =>
      c.json(
        await updateDeployTarget(c.req.valid("param").id, c.req.valid("json"))
      )
  )
  .delete("/targets/:id", param(z.object({ id: uuidSchema })), async (c) => {
    await deleteDeployTarget(c.req.valid("param").id);
    return c.json({ ok: true });
  })
  .post(
    "/deploy",
    json(z.object({ targetId: uuidSchema, tag: deployTagSchema })),
    async (c) => {
      const { targetId, tag } = c.req.valid("json");
      return c.json(await deployTag(targetId, tag));
    }
  )
  .post("/rollback", json(z.object({ targetId: uuidSchema })), async (c) =>
    c.json(await rollbackTarget(c.req.valid("json").targetId))
  )
  // Import repository (the target dialog): whether the caller may, and from
  // which CI connections; then the import itself (registration if needed and
  // the project source). The target is created through POST /targets.
  .get(
    "/import-options",
    query(z.object({ environmentId: uuidSchema })),
    async (c) =>
      c.json(await getImportOptions(c.req.valid("query").environmentId))
  )
  .post("/import-repository", json(importRepositorySchema), async (c) => {
    const { environmentId, ...input } = c.req.valid("json");
    return c.json(await importRepository(environmentId, input));
  });
