import { z } from "zod";
import { databaseNameSchema, uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  createDatabase,
  dropDatabase,
  getDatabaseList,
  renameDatabase,
} from "@/server/services/databases";
import {
  adoptPreviousCopy,
  deletePreviousCopy,
  getPreviousCopyFor,
  undoRestore,
} from "@/server/services/previous-copies";
import { json, param, query } from "@/server/validation";

export const databasesRouter = sessionRouter()
  // A synchronous SSH probe of the DB server: slow, so the client caches it
  // (staleTime 30s) rather than refetching on every navigation.
  .get(
    "/get-database-list",
    query(z.object({ environmentId: uuidSchema })),
    async (c) =>
      c.json(await getDatabaseList(c.req.valid("query").environmentId))
  )
  .post(
    "/create-database",
    json(
      z.object({
        environmentId: uuidSchema,
        options: z.object({ database: databaseNameSchema }),
      })
    ),
    async (c) => {
      const { environmentId, options } = c.req.valid("json");
      return c.json(await createDatabase(environmentId, options));
    }
  )
  .post(
    "/drop-database",
    json(
      z.object({
        environmentId: uuidSchema,
        options: z.object({ database: databaseNameSchema }),
      })
    ),
    async (c) => {
      const { environmentId, options } = c.req.valid("json");
      return c.json(await dropDatabase(environmentId, options));
    }
  )
  .post(
    "/rename-database",
    json(
      z.object({
        environmentId: uuidSchema,
        options: z.object({ from: databaseNameSchema, to: databaseNameSchema }),
      })
    ),
    async (c) => {
      const { environmentId, options } = c.req.valid("json");
      return c.json(await renameDatabase(environmentId, options));
    }
  );

// The previous copy a restore kept of one database, mounted at
// /api/environments. The name is bounded here and validated by the service
// (the configured database may predate the identifier rule).
const previousParam = param(
  z.object({ id: uuidSchema, database: z.string().min(1).max(255) })
);

export const previousCopiesRouter = sessionRouter()
  .get("/:id/databases/:database/previous", previousParam, async (c) => {
    const { id, database } = c.req.valid("param");
    return c.json(await getPreviousCopyFor(id, database));
  })
  .post("/:id/databases/:database/previous/undo", previousParam, async (c) => {
    const { id, database } = c.req.valid("param");
    return c.json(await undoRestore(id, database));
  })
  .post("/:id/databases/:database/previous/adopt", previousParam, async (c) => {
    const { id, database } = c.req.valid("param");
    return c.json(await adoptPreviousCopy(id, database));
  })
  .delete("/:id/databases/:database/previous", previousParam, async (c) => {
    const { id, database } = c.req.valid("param");
    return c.json(await deletePreviousCopy(id, database));
  });
