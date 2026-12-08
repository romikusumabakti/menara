import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import {
  type ActionContext,
  type ActionPermission,
  SUMMARY_SECRET_CHANGED,
} from "@/lib/actions/types";
import type { ServiceVariableTemplate, VariableKind } from "@/lib/db/schema";
import { variableKindEnum } from "@/lib/db/schema";
import { componentKeySchema } from "@/lib/deploy/validation";
import { environmentTarget } from "@/lib/mcp/tools/operations";
import {
  IMPORT_TEXT_MAX_BYTES,
  IMPORT_TEXT_MAX_ENTRIES,
} from "@/lib/variables/import-rows";
import { VARIABLE_VALUE_MAX_LENGTH } from "@/lib/variables/validation";
import { saveImportFor } from "@/server/services/variable-import";
import type {
  TemplateConflict,
  VariableView,
} from "@/server/services/variables";
import {
  applyTemplateFor,
  deleteVariableFor,
  deleteVariableTemplateFor,
  listVariablesFor,
  listVariableTemplatesFor,
  putVariableFor,
  putVariableTemplateFor,
  regenerateVariableFor,
  setEnvFileManagedFor,
  VARIABLE_ERRORS,
} from "@/server/services/variables";
import { environmentAction } from "./operation";
import { definedParams, newValues, writeViaOf } from "./shared";

// Environment variables and the services' variable templates as actions,
// write-only (spec Goal 4: agents set secrets, never read a value). Each
// action runs the scope-taking core the variables routes call. The listing
// answers names, kinds, escrow flags and who changed them when: never a
// value, plain ones included, and it takes no reveal switch (the UI's
// reveal needs the session's strong sign-in, which no agent call carries).
// A set, a regenerate or a delete answers without a value; an import takes
// the `.env` text write-only and answers counts. Environment calls follow
// the agent environment rule (dev/qa/sandbox direct, demo behind an
// approval, release/prod/unset only for admins and infra, approved). What
// the UI asks a strong sign-in for — the import, clearing an escrow flag,
// and the templates (org integration:manage) — is `strong`: a write waits
// for a strong approval each call, the template listing reads under a
// strong-read grant. Deletes cannot be undone (approval).

/**
 * The refusals of the variables cores, by code (each is an `actionErrors`
 * key): the environment's name, a variable's rules (VARIABLE_ERRORS, also
 * what setup refuses a new environment's variables with), the escrow, the
 * .env import's and the templates' coded refusals.
 */
export const REFUSALS: readonly string[] = [
  "invalidInput",
  "unknownProject",
  "unknownEnvironment",
  ...Object.keys(VARIABLE_ERRORS),
  "variableEscrowed",
  "variableEscrowedForAgents",
  "envTextTooLarge",
  "envParseError",
  "envTooManyEntries",
  "envFileChanged",
  "variableImportFailed",
  "importRowUnknown",
  "importRowDuplicate",
  "importRowSame",
  "importRowUnimportable",
  "importSourceRequired",
  "importSourceUnknown",
  "unknownPlaceholder",
];

const kind = z
  .enum(variableKindEnum.enumValues)
  .describe(
    "plain (stored and shown in clear), secret (encrypted, never shown) or generated (a random value Menara generates and encrypts)"
  );
const variableName = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .describe("The variable's name, e.g. DATABASE_URL (uppercase, digits, _)");
const ofVariable = z.object({ ...environmentTarget, name: variableName });

const VARIABLE_READ: ActionPermission = { project: { variable: ["read"] } };
const VARIABLE_WRITE: ActionPermission = { project: { variable: ["write"] } };
const INTEGRATION_MANAGE: ActionPermission = {
  org: { integration: ["manage"] },
};

/** A variable as an agent gets it back: never its value. */
const variableOut = (v: VariableView) => ({
  name: v.name,
  kind: v.kind,
  escrow: v.escrow,
  updatedByName: v.updatedByName,
  updatedAt: v.updatedAt,
});

/** A default only a plain definition may show (secrets have none). */
const shownDefault = (kind: VariableKind, value: string | null) =>
  kind === "plain" ? value : null;

const conflictOut = (conflict: TemplateConflict) => ({
  name: conflict.name,
  required: conflict.required,
  options: conflict.options.map((option) => ({
    ...option,
    defaultValue: shownDefault(option.kind, option.defaultValue),
  })),
});

// --- environment variables ---------------------------------------------------

const listVariables = environmentAction({
  id: "variables.list",
  area: "variables",
  mcpName: "list_variables",
  mcpTitle: "List environment variables",
  description:
    "List an environment's variables: name, kind (plain, secret, generated), escrow flag and who changed each when, plus whether Menara writes the environment's .env on deploy. Values are never returned, not even plain ones.",
  input: z.object(environmentTarget),
  permission: VARIABLE_READ,
  risk: "read",
  run: async (scope, env) => {
    const listing = await listVariablesFor(scope, env.id);
    return {
      envFileManaged: listing.envFileManaged,
      hasServices: listing.hasServices,
      variables: listing.variables.map(variableOut),
    };
  },
});

const setInput = z.object({
  ...environmentTarget,
  name: variableName,
  kind,
  value: z
    .string()
    .max(VARIABLE_VALUE_MAX_LENGTH)
    .optional()
    .describe(
      "The new value (write-only: never shown back). Omit to keep an existing variable's value, or to generate a new generated one; a new plain or secret variable needs one"
    ),
  escrow: z
    .boolean()
    .optional()
    .describe(
      "Escrow the variable: it can no longer be changed, regenerated or deleted until an admin clears the flag"
    ),
  confirmEscrowRemoval: z
    .boolean()
    .optional()
    .describe(
      "With escrow false, clears an escrowed variable's flag (admins only; waits for a strong approval)"
    ),
});

/** The call clears an escrow flag: the UI's strong org right. */
const clearsEscrow = (input: z.infer<typeof setInput>) =>
  input.escrow === false && input.confirmEscrowRemoval === true;

const setVariable = environmentAction({
  id: "variables.set",
  area: "variables",
  mcpName: "set_variable",
  mcpTitle: "Set an environment variable",
  description:
    "Create or change one environment variable (its value is write-only: never shown back, not even in the answer). A secret or generated variable turned plain needs a new value. Escrowed variables are refused unless an admin clears the flag (escrow false with confirmEscrowRemoval, which waits for a strong approval). The next deploy writes it to .env when Menara manages the file.",
  input: setInput,
  permission: VARIABLE_WRITE,
  risk: "write",
  strong: clearsEscrow,
  writeOnlyInputs: ["value"],
  params: (input) => ({
    name: input.name,
    ...newValues(input, {
      kind: "plain",
      value: "secret",
      escrow: "plain",
      confirmEscrowRemoval: "plain",
    }),
  }),
  run: async (scope, env, input, via) =>
    variableOut(
      await putVariableFor(
        scope,
        env.id,
        input.name,
        {
          kind: input.kind,
          ...(input.value !== undefined && { value: input.value }),
          ...(input.escrow !== undefined && { escrow: input.escrow }),
          ...(input.confirmEscrowRemoval !== undefined && {
            confirmEscrowRemoval: input.confirmEscrowRemoval,
          }),
        },
        via
      )
    ),
});

const regenerateVariable = environmentAction({
  id: "variables.regenerate",
  area: "variables",
  mcpName: "regenerate_variable",
  mcpTitle: "Regenerate a generated variable",
  description:
    "Replace a generated variable's value with a new random one (never shown back). The old value is gone: running services keep it until the next deploy writes the new one. Escrowed variables are refused.",
  input: ofVariable,
  permission: VARIABLE_WRITE,
  risk: "write",
  params: (input) => ({ name: input.name }),
  run: async (scope, env, input, via) =>
    variableOut(await regenerateVariableFor(scope, env.id, input.name, via)),
});

const applyTemplate = environmentAction({
  id: "variables.applyTemplate",
  area: "variables",
  mcpName: "apply_variable_templates",
  mcpTitle: "Fill variables from the service templates",
  description:
    "Add the variables the templates of the environment's services define and it lacks: plain defaults (placeholders resolved), generated values generated now; existing variables are never touched. Answers the names added, the required names still missing, and the names whose services disagree (conflicts): pick one service per conflict in choices and call again.",
  input: z.object({
    ...environmentTarget,
    choices: z
      .record(variableName, componentKeySchema)
      .refine((choices) => Object.keys(choices).length <= 200)
      .optional()
      .describe(
        "For a conflicting name, the service (component key) whose definition to fill it from"
      ),
  }),
  permission: VARIABLE_WRITE,
  risk: "write",
  params: (input) => newValues(input, { choices: "plain" }),
  run: async (scope, env, input, via) => {
    const result = await applyTemplateFor(
      scope,
      env.id,
      input.choices ? { choices: input.choices } : {},
      via
    );
    return { ...result, conflicts: result.conflicts.map(conflictOut) };
  },
});

const importInput = z.object({
  ...environmentTarget,
  text: z
    .string()
    .min(1)
    .max(IMPORT_TEXT_MAX_BYTES)
    .describe(
      "The .env text to import (KEY=value lines; write-only: never shown back). At most 256 KiB and 1000 variables"
    ),
  rows: z
    .array(z.object({ name: variableName, kind }))
    .min(1)
    .max(IMPORT_TEXT_MAX_ENTRIES)
    .describe(
      "The variables of the text to import, each with its kind; a stored variable of the same name is overwritten"
    ),
});

const importVariables = environmentAction({
  id: "variables.import",
  area: "variables",
  mcpName: "import_variables",
  mcpTitle: "Import variables from .env text",
  description:
    "Import variables from .env text into an environment: the rows named, each with its kind, in one transaction (all or none); a stored variable of the same name is overwritten. Waits for a strong approval each call. Refusals name the row only (an unknown name, a value equal to the stored one, an escrowed or unimportable variable). Answers counts, never a value.",
  input: importInput,
  permission: { project: { variable: ["read", "write"] } },
  risk: "write",
  strong: true,
  writeOnlyInputs: ["text"],
  params: (input) => ({
    text: SUMMARY_SECRET_CHANGED,
    variables: input.rows.map((row) => `${row.name} (${row.kind})`).join(", "),
  }),
  run: async (scope, env, input, via) =>
    saveImportFor(
      scope,
      env.id,
      { source: "text", text: input.text, rows: input.rows },
      via
    ),
});

const setEnvFileManaged = environmentAction({
  id: "variables.setEnvFileManaged",
  area: "variables",
  mcpName: "set_env_file_managed",
  mcpTitle: "Switch whether Menara writes the environment's .env",
  description:
    "Switch whether deploys write the environment's .env from its variables (enabled true) or leave the live file alone (false). The next deploy then replaces the whole .env. Turning it on is refused while another environment deploys into the same dir or a required template variable is missing.",
  input: z.object({
    ...environmentTarget,
    enabled: z.boolean().describe("true: Menara writes .env on deploy"),
  }),
  permission: { project: { variable: ["write"], deploy: ["configure"] } },
  risk: "write",
  idempotent: true,
  params: (input) => ({ enabled: String(input.enabled) }),
  run: async (scope, env, input, via) =>
    setEnvFileManagedFor(scope, env.id, input.enabled, {}, via),
});

const deleteVariable = environmentAction({
  id: "variables.delete",
  area: "variables",
  mcpName: "delete_variable",
  mcpTitle: "Delete an environment variable",
  description:
    "Delete one environment variable and its value (cannot be undone; waits for your approval). Escrowed variables are refused. The next deploy drops it from .env when Menara manages the file.",
  input: ofVariable,
  permission: VARIABLE_WRITE,
  risk: "destructive",
  params: (input) => ({ name: input.name }),
  run: async (scope, env, input, via) => {
    await deleteVariableFor(scope, env.id, input.name, via);
    return { deleted: true, name: input.name };
  },
});

// --- variable templates (org integration:manage, strong) -----------------------

const component = componentKeySchema.describe(
  "The service (its component key, e.g. acme-backend) whose variable templates these are"
);

/** A template as an agent gets it back: a secret's default never shown. */
const templateOut = (t: ServiceVariableTemplate) => ({
  name: t.name,
  kind: t.kind,
  required: t.required,
  defaultValue: shownDefault(t.kind, t.defaultValue),
  generatedLength: t.generatedLength,
  escrow: t.escrow,
  description: t.description,
  updatedAt: t.updatedAt,
});

type TemplateSpec<I extends z.ZodObject<{ component: typeof component }>> = {
  id: `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  risk: "read" | "write" | "destructive";
  idempotent?: boolean;
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(
    scope: AccessScope,
    input: z.infer<I>,
    ctx: ActionContext
  ): Promise<unknown>;
};

/** A template action: org integration:manage, which the UI asks strongly. */
function templateAction<I extends z.ZodObject<{ component: typeof component }>>(
  spec: TemplateSpec<I>
): AnyActionDefinition {
  return defineAction({
    id: spec.id,
    area: "variables",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: INTEGRATION_MANAGE,
    strong: true,
    environment: "none",
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams({
        component: input.component,
        ...spec.params?.(input),
      }),
      target: input.component,
    }),
    run: spec.run,
  });
}

const listTemplates = templateAction({
  id: "variableTemplates.list",
  mcpName: "list_variable_templates",
  mcpTitle: "List a service's variable templates",
  description:
    "List the variable templates of one service (what new environments and Fill from template give it): name, kind, required, the default of a plain one, a generated one's length, escrow and description. Reads under your strong-read grant.",
  input: z.object({ component }),
  risk: "read",
  run: async (scope, input, ctx) => ({
    component: input.component,
    templates: (
      await listVariableTemplatesFor(scope, input.component, writeViaOf(ctx))
    ).map(templateOut),
  }),
});

const putTemplate = templateAction({
  id: "variableTemplates.put",
  mcpName: "set_variable_template",
  mcpTitle: "Set a service's variable template",
  description:
    "Create or replace one variable template of a service. A default value only on a plain template (placeholders such as {url} resolve per environment), a length (16-128) only on a generated one, neither on a secret. Waits for a strong approval.",
  input: z
    .object({
      component,
      name: variableName,
      kind,
      required: z
        .boolean()
        .optional()
        .describe("Every environment of the service must define it"),
      defaultValue: z
        .string()
        .max(VARIABLE_VALUE_MAX_LENGTH)
        .nullish()
        .describe("A plain template's default value"),
      generatedLength: z
        .number()
        .int()
        .nullish()
        .describe("A generated template's length, 16 to 128"),
      escrow: z
        .boolean()
        .optional()
        .describe("Variables filled from it are escrowed"),
      description: z.string().trim().max(500).nullish(),
    })
    // Refused before any approval, summary or audit row holds it: a
    // secret's (or a generated one's) default would be a stored secret.
    .refine(
      (input) =>
        input.kind === "plain" ||
        input.defaultValue === undefined ||
        input.defaultValue === null,
      {
        path: ["defaultValue"],
        message: "Only a plain template can have a default value",
      }
    ),
  risk: "write",
  idempotent: true,
  params: (input) => ({
    name: input.name,
    ...newValues(input, {
      kind: "plain",
      required: "plain",
      defaultValue: "text",
      generatedLength: "plain",
      escrow: "plain",
      description: "text",
    }),
  }),
  run: async (scope, input, ctx) =>
    templateOut(
      await putVariableTemplateFor(
        scope,
        input.component,
        input.name,
        {
          kind: input.kind,
          required: input.required ?? false,
          defaultValue: input.defaultValue,
          generatedLength: input.generatedLength,
          escrow: input.escrow ?? false,
          description: input.description,
        },
        writeViaOf(ctx)
      )
    ),
});

const deleteTemplate = templateAction({
  id: "variableTemplates.delete",
  mcpName: "delete_variable_template",
  mcpTitle: "Delete a service's variable template",
  description:
    "Delete one variable template of a service (cannot be undone; waits for a strong approval). Variables already filled from it stay.",
  input: z.object({ component, name: variableName }),
  risk: "destructive",
  params: (input) => ({ name: input.name }),
  run: async (scope, input, ctx) => {
    await deleteVariableTemplateFor(
      scope,
      input.component,
      input.name,
      writeViaOf(ctx)
    );
    return { deleted: true, component: input.component, name: input.name };
  },
});

export const VARIABLE_ACTIONS: readonly AnyActionDefinition[] = [
  listVariables,
  setVariable,
  regenerateVariable,
  applyTemplate,
  importVariables,
  setEnvFileManaged,
  deleteVariable,
  listTemplates,
  putTemplate,
  deleteTemplate,
];
