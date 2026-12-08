import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { accessScopeFromSession } from "@/lib/access-scope";
import { componentKeySchema } from "@/lib/deploy/validation";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  envTextTooLarge,
  IMPORT_BODY_LIMIT,
  importPreviewInputSchema,
  importSaveInputSchema,
  previewTextImport,
  readServerImport,
  saveImportFor,
} from "@/server/services/variable-import";
import {
  applyTemplateFor,
  applyTemplateInputSchema,
  deleteVariableFor,
  deleteVariableTemplateFor,
  listVariablesFor,
  listVariableTemplatesFor,
  previewEnvFile,
  putVariableFor,
  putVariableTemplateFor,
  regenerateVariableFor,
  setEnvFileManagedFor,
  templateInputSchema,
  variableInputSchema,
} from "@/server/services/variables";
import { json, param, query } from "@/server/validation";

// Names are checked in full by the service (the reserved tag names depend on
// the environment); the route only bounds them.
const nameParam = z.string().min(1).max(128);
const envParam = param(z.object({ id: uuidSchema }));
const variableParam = param(z.object({ id: uuidSchema, name: nameParam }));

// A revealed listing holds decrypted secrets, an import review plain values
// read from a server: never cache them.
const NO_STORE = { "Cache-Control": "no-store" };

// Caps a body carrying `.env` text before it is parsed (a coded 413).
const importBodyLimit = bodyLimit({
  maxSize: IMPORT_BODY_LIMIT,
  onError: () => {
    throw envTextTooLarge();
  },
});

/**
 * An environment's variables, mounted at /api/environments. Each service
 * core checks `variable:read` / `variable:write` itself, on the caller's
 * scope (the agent actions in lib/actions/areas/variables call the same
 * cores; the listing's reveal stays the UI's).
 */
export const environmentVariablesRouter = sessionRouter()
  .get(
    "/:id/variables",
    envParam,
    query(z.object({ reveal: z.enum(["0", "1"]).optional() })),
    async (c) => {
      const reveal = c.req.valid("query").reveal === "1";
      const result = await listVariablesFor(
        await accessScopeFromSession(),
        c.req.valid("param").id,
        { reveal }
      );
      return c.json(result, 200, reveal ? NO_STORE : undefined);
    }
  )
  // Before /:name routes of the same method, so the literal path wins.
  .post(
    "/:id/variables/apply-template",
    envParam,
    json(applyTemplateInputSchema),
    async (c) =>
      c.json(
        await applyTemplateFor(
          await accessScopeFromSession(),
          c.req.valid("param").id,
          c.req.valid("json")
        )
      )
  )
  // Import .env: the review of the deploy dirs' live files (SSH reads), the
  // review of pasted or uploaded text, and the save of either.
  .get("/:id/variables/import", envParam, async (c) =>
    c.json(await readServerImport(c.req.valid("param").id), 200, NO_STORE)
  )
  .post(
    "/:id/variables/import/preview",
    envParam,
    importBodyLimit,
    json(importPreviewInputSchema),
    async (c) =>
      c.json(
        await previewTextImport(
          c.req.valid("param").id,
          c.req.valid("json").text
        ),
        200,
        NO_STORE
      )
  )
  .post(
    "/:id/variables/import",
    envParam,
    importBodyLimit,
    json(importSaveInputSchema),
    async (c) =>
      c.json(
        await saveImportFor(
          await accessScopeFromSession(),
          c.req.valid("param").id,
          c.req.valid("json")
        )
      )
  )
  .put(
    "/:id/variables/:name",
    variableParam,
    json(variableInputSchema),
    async (c) => {
      const { id, name } = c.req.valid("param");
      return c.json(
        await putVariableFor(
          await accessScopeFromSession(),
          id,
          name,
          c.req.valid("json")
        )
      );
    }
  )
  .delete("/:id/variables/:name", variableParam, async (c) => {
    const { id, name } = c.req.valid("param");
    await deleteVariableFor(await accessScopeFromSession(), id, name);
    return c.json({ ok: true });
  })
  .post("/:id/variables/:name/regenerate", variableParam, async (c) => {
    const { id, name } = c.req.valid("param");
    return c.json(
      await regenerateVariableFor(await accessScopeFromSession(), id, name)
    );
  })
  // The managed .env the next deploy would install, diffed per dir against
  // the live file (SSH reads; no-store like the import review).
  .get("/:id/env-file/preview", envParam, async (c) =>
    c.json(await previewEnvFile(c.req.valid("param").id), 200, NO_STORE)
  )
  .patch(
    "/:id/env-file-managed",
    envParam,
    json(
      z
        .object({
          enabled: z.boolean(),
          // The preview changes the user confirmed (client-reported).
          acknowledgedChanges: z.number().int().min(0).max(100_000).optional(),
        })
        .strict()
    ),
    async (c) => {
      const { enabled, acknowledgedChanges } = c.req.valid("json");
      return c.json(
        await setEnvFileManagedFor(
          await accessScopeFromSession(),
          c.req.valid("param").id,
          enabled,
          { acknowledgedChanges }
        )
      );
    }
  );

const serviceParam = param(z.object({ componentKey: componentKeySchema }));
const templateParam = param(
  z.object({ componentKey: componentKeySchema, name: nameParam })
);

/**
 * A service's variable templates, mounted at /api/service-catalog; org
 * `integration:manage` (checked by the service).
 */
export const variableTemplatesRouter = sessionRouter()
  .get("/:componentKey/variable-templates", serviceParam, async (c) =>
    c.json(
      await listVariableTemplatesFor(
        await accessScopeFromSession(),
        c.req.valid("param").componentKey
      )
    )
  )
  .put(
    "/:componentKey/variable-templates/:name",
    templateParam,
    json(templateInputSchema),
    async (c) => {
      const { componentKey, name } = c.req.valid("param");
      return c.json(
        await putVariableTemplateFor(
          await accessScopeFromSession(),
          componentKey,
          name,
          c.req.valid("json")
        )
      );
    }
  )
  .delete(
    "/:componentKey/variable-templates/:name",
    templateParam,
    async (c) => {
      const { componentKey, name } = c.req.valid("param");
      await deleteVariableTemplateFor(
        await accessScopeFromSession(),
        componentKey,
        name
      );
      return c.json({ ok: true });
    }
  );
