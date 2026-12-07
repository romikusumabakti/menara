import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { accessScopeFromSession } from "@/lib/access-scope";
import type { GridEdit } from "@/lib/db-client/edits";
import {
  dbClientRequestTooLarge,
  dbClientScriptTooLarge,
} from "@/lib/db-client/errors";
import type { TableReadRequest } from "@/lib/db-client/table-read";
import { toWireRows } from "@/lib/db-client/wire";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  applyEditsFor,
  cancelQueryFor,
  commitFor,
  dbClientAccessFor,
  fetchMoreFor,
  listObjectsFor,
  MAX_SCRIPT_LENGTH,
  readTableFor,
  rollbackFor,
  runQueryFor,
} from "@/server/services/db-client";
import {
  createSavedQueryFor,
  deleteSavedQueryFor,
  listHistoryFor,
  listSavedQueriesFor,
  recordDbClientHistory,
  updateSavedQueryFor,
} from "@/server/services/db-client-queries";
import { json, param, query } from "@/server/validation";

// The DB client (spec Goals 5-10), mounted at /api/db-client. Every route
// resolves the caller's scope and hands it to a scope core
// (server/services/db-client, …-queries), which decides the permission,
// the environment rule, the login, the typed confirm and the audit; a core's
// coded refusal (dbClientBusy, dbClientConfirmRequired, teardownRunning, …)
// reaches the client as it is. The request shapes are only bounded here:
// the script's length and the number of edits are the cores' rules (coded
// there); a body past the limits below is refused by code before it is
// parsed. Result cells go out JSON-safe (lib/db-client/wire).

// A script of MAX_SCRIPT_LENGTH characters fits: a character takes 1-3 bytes
// of UTF-8, and only control characters take a 6-byte JSON escape.
export const RUN_BODY_LIMIT = 8 * 1024 * 1024;
// Up to MAX_EDITS rows of changed cells (each cut at 64 KiB when read).
export const EDITS_BODY_LIMIT = 8 * 1024 * 1024;

// A saved query's text is cut at 100,000 characters by the service.
export const SAVED_QUERY_BODY_LIMIT = 1024 * 1024;

// The calls that carry only the target (and a cursor id).
export const SMALL_BODY_LIMIT = 16 * 1024;

// A table read: up to 20 filters of 4,096 characters, a sort and a key.
export const TABLE_BODY_LIMIT = 256 * 1024;

const runBodyLimit = bodyLimit({
  maxSize: RUN_BODY_LIMIT,
  onError: () => {
    throw dbClientScriptTooLarge(MAX_SCRIPT_LENGTH);
  },
});
const editsBodyLimit = bodyLimit({
  maxSize: EDITS_BODY_LIMIT,
  onError: () => {
    throw dbClientRequestTooLarge(EDITS_BODY_LIMIT);
  },
});

// The cores check the name against the environment's databases.
const database = z.string().min(1).max(256);
const target = z.object({ environmentId: uuidSchema, database });
const confirmDatabase = z.string().max(256).optional();

const gridEdit = z.object({
  table: z.object({ schema: z.string().max(256), name: z.string().max(256) }),
  op: z.enum(["update", "insert", "delete"]),
  key: z.record(z.string().max(256), z.unknown()).optional(),
  values: z.record(z.string().max(256), z.unknown()).optional(),
});

const smallBodyLimit = bodyLimit({
  maxSize: SMALL_BODY_LIMIT,
  onError: () => {
    throw dbClientRequestTooLarge(SMALL_BODY_LIMIT);
  },
});
const tableBodyLimit = bodyLimit({
  maxSize: TABLE_BODY_LIMIT,
  onError: () => {
    throw dbClientRequestTooLarge(TABLE_BODY_LIMIT);
  },
});
// The operators, the filter count and the cursor's fit to the table are
// the core's rules (dbClientInvalidRead); only the shapes are checked here.
const keyCell = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.object({ bytes: z.string() }),
]);
const tableRead = target.extend({
  schema: z.string().max(256),
  table: z.string().max(256),
  limit: z.number().int().optional(),
  after: z
    .union([
      z.object({ key: z.array(keyCell).max(256) }),
      z.object({ offset: z.number().int() }),
    ])
    .optional(),
  sort: z
    .array(
      z.object({ column: z.string().max(256), dir: z.enum(["asc", "desc"]) })
    )
    .max(1000)
    .optional(),
  filters: z
    .array(
      z.object({
        column: z.string().max(256),
        op: z.string().max(32),
        value: z.string().optional(),
      })
    )
    .max(1000)
    .optional(),
});
const savedQueryBodyLimit = bodyLimit({
  maxSize: SAVED_QUERY_BODY_LIMIT,
  onError: () => {
    throw dbClientRequestTooLarge(SAVED_QUERY_BODY_LIMIT);
  },
});

const savedQueryName = z.string().max(1000);
const savedQueryText = z.string();
const savedQueryDatabase = z.string().max(1000).nullable();

export const dbClientRouter = sessionRouter()
  /** The caller's access level on the environment's database (the badge). */
  .get("/access", query(z.object({ environmentId: uuidSchema })), async (c) =>
    c.json(
      await dbClientAccessFor(
        await accessScopeFromSession(),
        c.req.valid("query").environmentId
      )
    )
  )
  /** Schemas, tables and views with columns (object tree, autocomplete). */
  .get("/objects", query(target), async (c) => {
    const { environmentId, database } = c.req.valid("query");
    return c.json(
      await listObjectsFor(
        await accessScopeFromSession(),
        environmentId,
        database
      )
    );
  })
  /** Runs a script; the run goes into the caller's history. */
  .post(
    "/run",
    runBodyLimit,
    json(target.extend({ script: z.string(), confirmDatabase })),
    async (c) => {
      const { environmentId, database, script, confirmDatabase } =
        c.req.valid("json");
      const run = await runQueryFor(
        await accessScopeFromSession(),
        environmentId,
        database,
        script,
        { confirmDatabase, onRecorded: recordDbClientHistory }
      );
      return c.json({
        ...run,
        results: run.results.map((result) =>
          "error" in result
            ? result
            : { ...result, rows: toWireRows(result.rows) }
        ),
      });
    }
  )
  .post("/cancel", smallBodyLimit, json(target), async (c) => {
    const { environmentId, database } = c.req.valid("json");
    return c.json(
      await cancelQueryFor(
        await accessScopeFromSession(),
        environmentId,
        database
      )
    );
  })
  /** The next page of a result's kept rows. */
  .post(
    "/more",
    smallBodyLimit,
    json(target.extend({ cursorId: uuidSchema })),
    async (c) => {
      const { environmentId, database, cursorId } = c.req.valid("json");
      const page = await fetchMoreFor(
        await accessScopeFromSession(),
        environmentId,
        database,
        cursorId
      );
      return c.json({ ...page, rows: toWireRows(page.rows) });
    }
  )
  /** Grid edits in the session's transaction, kept open until commit/rollback. */
  .post(
    "/edits/apply",
    editsBodyLimit,
    json(target.extend({ edits: z.array(gridEdit), confirmDatabase })),
    async (c) => {
      const { environmentId, database, edits, confirmDatabase } =
        c.req.valid("json");
      return c.json(
        await applyEditsFor(
          await accessScopeFromSession(),
          environmentId,
          database,
          edits as GridEdit[],
          { confirmDatabase }
        )
      );
    }
  )
  .post("/edits/commit", smallBodyLimit, json(target), async (c) => {
    const { environmentId, database } = c.req.valid("json");
    return c.json(
      await commitFor(await accessScopeFromSession(), environmentId, database)
    );
  })
  .post("/edits/rollback", smallBodyLimit, json(target), async (c) => {
    const { environmentId, database } = c.req.valid("json");
    return c.json(
      await rollbackFor(await accessScopeFromSession(), environmentId, database)
    );
  })
  /** One page of a table or view (Data tab): keyset or offset paging. */
  .post("/table", tableBodyLimit, json(tableRead), async (c) => {
    const { environmentId, database, ...request } = c.req.valid("json");
    const page = await readTableFor(
      await accessScopeFromSession(),
      environmentId,
      database,
      request as TableReadRequest
    );
    return c.json({ ...page, rows: toWireRows(page.rows) });
  })
  /** The caller's own runs on the database, newest first. */
  .get(
    "/history",
    query(target.extend({ before: uuidSchema.optional() })),
    async (c) => {
      const { environmentId, database, before } = c.req.valid("query");
      return c.json(
        await listHistoryFor(
          await accessScopeFromSession(),
          environmentId,
          database,
          before
        )
      );
    }
  )
  .get(
    "/saved-queries",
    query(z.object({ environmentId: uuidSchema })),
    async (c) =>
      c.json(
        await listSavedQueriesFor(
          await accessScopeFromSession(),
          c.req.valid("query").environmentId
        )
      )
  )
  .post(
    "/saved-queries",
    savedQueryBodyLimit,
    json(
      z.object({
        environmentId: uuidSchema,
        database: savedQueryDatabase,
        name: savedQueryName,
        text: savedQueryText,
        shared: z.boolean(),
      })
    ),
    async (c) =>
      c.json(
        await createSavedQueryFor(
          await accessScopeFromSession(),
          c.req.valid("json")
        )
      )
  )
  .patch(
    "/saved-queries/:id",
    param(z.object({ id: uuidSchema })),
    savedQueryBodyLimit,
    json(
      z.object({
        database: savedQueryDatabase.optional(),
        name: savedQueryName.optional(),
        text: savedQueryText.optional(),
        shared: z.boolean().optional(),
      })
    ),
    async (c) =>
      c.json(
        await updateSavedQueryFor(
          await accessScopeFromSession(),
          c.req.valid("param").id,
          c.req.valid("json")
        )
      )
  )
  .delete(
    "/saved-queries/:id",
    param(z.object({ id: uuidSchema })),
    async (c) =>
      c.json(
        await deleteSavedQueryFor(
          await accessScopeFromSession(),
          c.req.valid("param").id
        )
      )
  );
