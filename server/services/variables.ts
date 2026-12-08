import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  type AccessScope,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { assertStrongSession, requireProjectPermission } from "@/lib/authz";
import type { DbTransaction } from "@/lib/db";
import {
  type EnvironmentVariable,
  type ServiceVariableTemplate,
  type VariableKind,
  variableKindEnum,
} from "@/lib/db/schema";
import { deployDirSharedWithOtherEnvironment } from "@/lib/deploy/repository";
import { componentKeySchema, deployTagSchema } from "@/lib/deploy/validation";
import { encryptSecret } from "@/lib/secrets";
import {
  ESCROW_REMOVAL_MESSAGE,
  ESCROWED_MESSAGE,
  MISSING_REQUIRED_PREFIX,
  NO_SERVICES_MESSAGE,
  NOT_GENERATED_MESSAGE,
  RESERVED_PREFIX_MESSAGE,
  SECRET_TO_PLAIN_MESSAGE,
  SHARED_DEPLOY_DIR_MESSAGE,
} from "@/lib/variables/errors";
import {
  decodeVariableValue,
  diffEnvFile,
  type EnvFileChange,
  envFileValues,
  loadEnvFileVariables,
  managedEnvFileInputs,
  renderManagedEnvFile,
} from "@/lib/variables/managed-env";
import {
  deleteTemplate as deleteTemplateRow,
  deleteVariable as deleteVariableRow,
  type EnvironmentContext,
  getEnvironmentContext,
  getVariable,
  hasSharedDeployDir,
  insertVariablesIfMissing,
  listEnvironmentServiceKeys,
  listServiceTemplates,
  listTagVariableNames,
  listVariables as listVariableRows,
  replaceGeneratedValue,
  type StoredVariable,
  saveTemplate,
  saveVariable,
  serviceKeyExists,
  setEnvFileManaged as setEnvFileManagedRow,
  userNameOf,
  type VariableWrite,
} from "@/lib/variables/repository";
import {
  readEnvironmentEnvFiles,
  type ServerEnvFile,
} from "@/lib/variables/server-env";
import {
  type MergedTemplate,
  mergeTemplates,
  type TemplateOption,
} from "@/lib/variables/template-merge";
import {
  generateValue,
  isReservedVariableName,
  type PlaceholderContext,
  resolvePlaceholders,
  variableNameSchema,
  variableValueSchema,
} from "@/lib/variables/validation";
import { badRequest, CodedHTTPException, notFound } from "@/server/errors";
import {
  requireStrongOrgPermissionIn,
  requireStrongSignInIn,
} from "@/server/services/database-actor";

/**
 * An environment's variables (the managed `.env`) and the templates of the
 * services it deploys, which they are filled from (merged per name by
 * lib/variables/template-merge: the strictest required/escrow/length; a
 * differing kind or default is a conflict the user resolves).
 *
 * Secret and generated values are encrypted at rest (lib/secrets) and leave
 * the server only through `listVariablesFor(…, { reveal: true })`, which
 * records who revealed which names (never the values) and is the UI's alone:
 * it needs the session's strong sign-in, which an agent's scope never
 * carries. Reading and writing need project `variable:read` /
 * `variable:write` — engineers and admins (the environment's owner is a
 * label and gets no rights). Escrowed variables are never regenerated,
 * deleted or changed; only an admin with org `integration:manage` (strong)
 * may clear the flag, explicitly. Templates are for `integration:manage`.
 *
 * The cores take the caller's scope (a UI route's accessScopeFromSession,
 * or an agent's) and, for an agent's write, the `via` its activity row
 * records; a strong right stands on the session's strong sign-in, an
 * agent's consumed strong approval (a write) or its strong-read grant (a
 * read): server/services/database-actor's strong seam.
 */

export const DEFAULT_GENERATED_LENGTH = 32;
export const GENERATED_LENGTH_MIN = 16;
export const GENERATED_LENGTH_MAX = 128;

const INTEGRATION_MANAGE = { integration: ["manage"] } as const;

const fail = (status: 403 | 409, message: string): never => {
  throw new HTTPException(status, { message });
};

const kindSchema = z.enum(variableKindEnum.enumValues);

export const variableInputSchema = z
  .object({
    kind: kindSchema,
    // Checked by the service (variableValueSchema) so the 400 says why.
    value: z.string().optional(),
    escrow: z.boolean().optional(),
    // With `escrow: false`, clears the escrow flag (admins only).
    confirmEscrowRemoval: z.boolean().optional(),
  })
  .strict();

export const templateInputSchema = z
  .object({
    kind: kindSchema,
    required: z.boolean().default(false),
    // Checked by the service (variableValueSchema) so the 400 says why.
    defaultValue: z.string().nullish(),
    generatedLength: z.number().int().nullish(),
    escrow: z.boolean().default(false),
    description: z.string().trim().max(500).nullish(),
  })
  .strict();

/** A variable as clients see it: secret and generated values masked. */
export type VariableView = {
  name: string;
  kind: VariableKind;
  /** Plain values always; others only when revealed, else null. */
  value: string | null;
  hasValue: boolean;
  escrow: boolean;
  updatedByName: string | null;
  updatedAt: Date;
};

const isPlain = (kind: VariableKind) => kind === "plain";

/** A value in stored form: plain as is, else encrypted (lib/secrets). */
export function encode(kind: VariableKind, value: string): string {
  return isPlain(kind) ? value : encryptSecret(value);
}

function view(row: StoredVariable, reveal: boolean): VariableView {
  return {
    name: row.name,
    kind: row.kind,
    value: isPlain(row.kind) || reveal ? decodeVariableValue(row) : null,
    hasValue: true,
    escrow: row.escrow,
    updatedByName: row.updatedByName,
    updatedAt: row.updatedAt,
  };
}

function parseOr400<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    return badRequest(result.error.issues[0]?.message ?? "Invalid request");
  }
  return result.data;
}

/**
 * One activity entry for a change to an environment's variables: the names
 * involved, never a value.
 */
export async function audit(
  actorId: string,
  env: EnvironmentContext,
  action: string,
  data: Record<string, string | number> = {},
  via?: WriteVia
): Promise<void> {
  await recordActivity({
    actorId,
    action,
    entityType: "environment",
    entityId: env.id,
    data: { environment: env.name, ...data, ...viaActivityData(via) },
  });
}

export async function requireEnvironment(
  environmentId: string
): Promise<EnvironmentContext> {
  return (await getEnvironmentContext(environmentId)) ?? notFound();
}

/**
 * The merged templates of the environment's services (its deploy targets'
 * and its config components'), with the user's picks for conflicting names.
 */
export async function environmentTemplates(
  environmentId: string,
  choices: Readonly<Record<string, string>> = {}
): Promise<MergedTemplate[]> {
  const keys = await listEnvironmentServiceKeys(environmentId);
  return mergeTemplates(await listServiceTemplates(keys), choices);
}

/** The merged template of `name` in the environment's services, if any. */
async function templateFor(
  env: EnvironmentContext,
  name: string
): Promise<MergedTemplate | undefined> {
  return (await environmentTemplates(env.id)).find((t) => t.name === name);
}

/**
 * The required template variables the environment lacks: every name any of
 * its services requires. Tag variables are left out: the deploy writes those
 * itself.
 */
function missingRequired(
  templates: readonly MergedTemplate[],
  present: Set<string>,
  tagNames: string[]
): string[] {
  return templates
    .filter(
      (t) => t.required && !present.has(t.name) && !tagNames.includes(t.name)
    )
    .map((t) => t.name)
    .sort();
}

/**
 * The environment's variables, secret and generated values masked unless
 * `reveal`, which needs the session's strong sign-in (the UI's: an agent's
 * scope never carries one, and no grant or approval stands in for it).
 */
export async function listVariablesFor(
  scope: AccessScope,
  environmentId: string,
  { reveal = false }: { reveal?: boolean } = {}
): Promise<{
  envFileManaged: boolean;
  /** Whether it deploys a service (Fill from template has templates to read). */
  hasServices: boolean;
  variables: VariableView[];
}> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { variable: ["read"] }
  );
  // No `via`: only the session's own sign-in counts for a reveal.
  if (reveal) await requireStrongSignInIn(scope, undefined, "read");
  const env = await requireEnvironment(environmentId);
  const [rows, serviceKeys] = await Promise.all([
    listVariableRows(environmentId),
    listEnvironmentServiceKeys(environmentId),
  ]);
  if (reveal) {
    await recordActivity({
      actorId: scope.userId,
      action: "variables.revealed",
      entityType: "environment",
      entityId: environmentId,
      data: {
        environment: env.name,
        names: rows
          .filter((row) => !isPlain(row.kind))
          .map((row) => row.name)
          .join(", "),
      },
    });
  }
  return {
    envFileManaged: env.envFileManaged,
    hasServices: serviceKeys.length > 0,
    variables: rows.map((row) => view(row, reveal)),
  };
}

/**
 * Creates or updates a variable. Without a value an existing variable keeps
 * its own, and a new generated one is generated now (the template's length,
 * else 32); a new plain or secret one needs a value. Turning a secret or
 * generated variable into a plain one needs an explicit value: keeping the
 * stored one would store and answer the secret in clear without a reveal.
 */
export async function putVariableFor(
  scope: AccessScope,
  environmentId: string,
  name: string,
  input: z.infer<typeof variableInputSchema>,
  via?: WriteVia
): Promise<VariableView> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { variable: ["write"] }
  );
  const env = await requireEnvironment(environmentId);
  parseOr400(variableNameSchema(await listTagVariableNames(env.id)), name);
  if (input.value !== undefined) parseOr400(variableValueSchema, input.value);

  const existing = await getVariable(env.id, name);
  const template = await templateFor(env, name);

  let escrow = input.escrow ?? existing?.escrow ?? template?.escrow ?? false;
  let escrowRemoved = false;
  if (existing?.escrow) {
    if (input.escrow === false) {
      if (!input.confirmEscrowRemoval) fail(409, ESCROW_REMOVAL_MESSAGE);
      await requireStrongOrgPermissionIn(
        scope,
        INTEGRATION_MANAGE,
        via,
        "write"
      );
      escrow = false;
      escrowRemoved = true;
    } else if (via) {
      // An agent gets one answer whatever value it gives: comparing the
      // value with the stored one would let it test guesses (Ruling 10).
      throw new CodedHTTPException(
        409,
        "variableEscrowedForAgents",
        "This variable is escrowed: agents cannot change it",
        { name }
      );
    } else if (
      input.kind !== existing.kind ||
      (input.value !== undefined &&
        input.value !== decodeVariableValue(existing))
    ) {
      fail(409, ESCROWED_MESSAGE);
    }
  }

  if (
    existing &&
    !isPlain(existing.kind) &&
    isPlain(input.kind) &&
    input.value === undefined
  ) {
    badRequest(SECRET_TO_PLAIN_MESSAGE);
  }

  let value: string;
  if (input.value !== undefined) value = input.value;
  else if (existing) value = decodeVariableValue(existing);
  else if (input.kind === "generated") {
    value = generateValue(
      template?.generatedLength ?? DEFAULT_GENERATED_LENGTH
    );
  } else return badRequest("Value is required");

  // An escrowed row is only overwritten when it was escrowed when checked
  // above (and the checks passed); one escrowed since then is left alone.
  const written = await saveVariable(
    {
      environmentId: env.id,
      name,
      kind: input.kind,
      value: encode(input.kind, value),
      escrow,
      updatedBy: scope.userId,
    },
    { overwriteEscrowed: existing?.escrow === true }
  );
  if (!written) fail(409, ESCROWED_MESSAGE);
  await audit(
    scope.userId,
    env,
    escrowRemoved
      ? "variable.escrowRemoved"
      : existing
        ? "variable.updated"
        : "variable.created",
    { name },
    via
  );
  return {
    name,
    kind: input.kind,
    value: isPlain(input.kind) ? value : null,
    hasValue: true,
    escrow,
    updatedByName: await userNameOf(scope.userId),
    updatedAt: new Date(),
  };
}

async function requireMutableVariable(
  env: EnvironmentContext,
  name: string
): Promise<EnvironmentVariable> {
  const existing = (await getVariable(env.id, name)) ?? notFound();
  if (existing.escrow) fail(409, ESCROWED_MESSAGE);
  return existing;
}

export async function deleteVariableFor(
  scope: AccessScope,
  environmentId: string,
  name: string,
  via?: WriteVia
): Promise<void> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { variable: ["write"] }
  );
  const env = await requireEnvironment(environmentId);
  await requireMutableVariable(env, name);
  // The delete re-checks escrow itself: one set since the read is kept.
  if (!(await deleteVariableRow(env.id, name))) fail(409, ESCROWED_MESSAGE);
  await audit(scope.userId, env, "variable.deleted", { name }, via);
}

/** A new random value for a generated variable; the response stays masked. */
export async function regenerateVariableFor(
  scope: AccessScope,
  environmentId: string,
  name: string,
  via?: WriteVia
): Promise<VariableView> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { variable: ["write"] }
  );
  const env = await requireEnvironment(environmentId);
  const existing = await requireMutableVariable(env, name);
  if (existing.kind !== "generated") fail(409, NOT_GENERATED_MESSAGE);
  const template = await templateFor(env, name);
  const value = generateValue(
    template?.generatedLength ?? DEFAULT_GENERATED_LENGTH
  );
  // Never an upsert: the update re-checks escrow and kind itself, so it can
  // neither recreate a deleted variable nor touch one escrowed since the read.
  const written = await replaceGeneratedValue({
    environmentId: env.id,
    name,
    value: encryptSecret(value),
    updatedBy: scope.userId,
  });
  if (!written) fail(409, ESCROWED_MESSAGE);
  await audit(scope.userId, env, "variable.regenerated", { name }, via);
  return {
    name,
    kind: "generated",
    value: null,
    hasValue: true,
    escrow: false,
    updatedByName: await userNameOf(scope.userId),
    updatedAt: new Date(),
  };
}

export const applyTemplateInputSchema = z
  .object({
    // Conflicting names: the service whose definition to fill from.
    choices: z
      .record(z.string().min(1).max(128), componentKeySchema)
      .refine((choices) => Object.keys(choices).length <= 200)
      .optional(),
  })
  .strict();

/** A name whose services define it differently, still to be picked. */
export type TemplateConflict = {
  name: string;
  required: boolean;
  options: TemplateOption[];
};

/**
 * Adds the variables the templates of the environment's services give that
 * it lacks: plain defaults with their placeholders resolved, generated values
 * generated now. Existing variables are never touched. A name the services
 * define differently (kind or default) is filled only from the service picked
 * in `choices`; otherwise it is listed in `conflicts` and left out. `missing`
 * lists the required template variables still absent afterwards (no default,
 * a secret, an unresolved conflict, or a placeholder the environment has no
 * value for).
 */
export async function applyTemplateFor(
  scope: AccessScope,
  environmentId: string,
  { choices = {} }: z.infer<typeof applyTemplateInputSchema> = {},
  via?: WriteVia
): Promise<{
  added: string[];
  missing: string[];
  conflicts: TemplateConflict[];
}> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { variable: ["write"] }
  );
  const env = await requireEnvironment(environmentId);
  // `{envSlug}` is the slug the environment was created with: a value
  // filled in after a rename must match the ones filled in at creation.
  const envSlug = env.createdSlug ?? env.slug;
  const [serviceKeys, rows, tagNames] = await Promise.all([
    listEnvironmentServiceKeys(env.id),
    listVariableRows(env.id),
    listTagVariableNames(env.id),
  ]);
  if (serviceKeys.length === 0) return fail(409, NO_SERVICES_MESSAGE);
  const templates = mergeTemplates(
    await listServiceTemplates(serviceKeys),
    choices
  );
  const present = new Set(rows.map((row) => row.name));

  const writes: VariableWrite[] = [];
  const conflicts: TemplateConflict[] = [];
  for (const template of templates) {
    if (present.has(template.name) || tagNames.includes(template.name)) {
      continue;
    }
    if (template.conflict) {
      conflicts.push({
        name: template.name,
        required: template.required,
        options: template.conflict,
      });
      continue;
    }
    const value = templateValue(template, {
      url: env.url,
      envSlug,
    });
    if (value === null) continue;
    writes.push({
      environmentId: env.id,
      name: template.name,
      kind: template.kind,
      value: encode(template.kind, value),
      escrow: template.escrow,
      updatedBy: scope.userId,
    });
  }

  const added = await insertVariablesIfMissing(writes);
  for (const name of added) present.add(name);
  if (added.length > 0) {
    await audit(
      scope.userId,
      env,
      "variables.templateApplied",
      { names: [...added].sort().join(", ") },
      via
    );
  }
  return {
    added: added.sort(),
    missing: missingRequired(templates, present, tagNames),
    conflicts,
  };
}

/**
 * The value a template gives a new variable, or null when it gives none (or
 * its services disagree and nobody picked one).
 */
function templateValue(
  template: MergedTemplate,
  placeholders: PlaceholderContext
): string | null {
  if (template.conflict) return null;
  if (template.kind === "generated") {
    return generateValue(template.generatedLength ?? DEFAULT_GENERATED_LENGTH);
  }
  if (template.kind !== "plain" || template.defaultValue === null) return null;
  try {
    const value = resolvePlaceholders(template.defaultValue, placeholders);
    return variableValueSchema.safeParse(value).success ? value : null;
  } catch {
    // A placeholder the environment has no value for.
    return null;
  }
}

/**
 * Switches whether deploys render this environment's `.env`. Turning it on
 * needs the deploy dirs to itself (a rendered `.env` replaces the whole file;
 * 409 when another environment deploys into one) and every variable any of
 * its services' templates requires to exist (409 listing them). Deploys check the dir again.
 * `acknowledgedChanges` is the client's count of preview changes the user
 * confirmed when turning it on, recorded as is (the preview is not re-run).
 */
export async function setEnvFileManagedFor(
  scope: AccessScope,
  environmentId: string,
  enabled: boolean,
  { acknowledgedChanges }: { acknowledgedChanges?: number } = {},
  via?: WriteVia
): Promise<{ envFileManaged: boolean }> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { variable: ["write"], deploy: ["configure"] }
  );
  const env = await requireEnvironment(environmentId);
  if (enabled && (await hasSharedDeployDir(env.id))) {
    fail(409, SHARED_DEPLOY_DIR_MESSAGE);
  }
  if (enabled) {
    const [templates, rows, tagNames] = await Promise.all([
      environmentTemplates(env.id),
      listVariableRows(env.id),
      listTagVariableNames(env.id),
    ]);
    const missing = missingRequired(
      templates,
      new Set(rows.map((row) => row.name)),
      tagNames
    );
    if (missing.length > 0) {
      fail(409, `${MISSING_REQUIRED_PREFIX}${missing.join(", ")}`);
    }
  }
  await setEnvFileManagedRow(env.id, enabled);
  await audit(
    scope.userId,
    env,
    enabled ? "variables.envFileManagedOn" : "variables.envFileManagedOff",
    enabled && acknowledgedChanges !== undefined ? { acknowledgedChanges } : {},
    via
  );
  return { envFileManaged: enabled };
}

/** One deploy dir of the managed `.env` preview. */
export type EnvFilePreviewDir = {
  serverName: string;
  deployDir: string;
  /** notCompared: unreachable, host key mismatch, unparsable or too large. */
  status: "compared" | "fileMissing" | "notCompared";
  /** Another environment deploys into the dir (the switch refuses). */
  sharedDir?: true;
  changes: EnvFileChange[];
  unchangedCount: number;
};

/**
 * Per deploy dir, how the `.env` the next deploy would install differs from
 * the live one (B§4): rendered from the stored variables with the deploy's
 * own inputs (managedEnvFileInputs, renderManagedEnvFile) and the live file's
 * tag values, then diffed per key. Works whether or not Menara manages
 * the file. Secret values never leave the server (`masked`); reading the
 * live file is as good as a reveal, so a strong sign-in is required, as for
 * the reveal. Records nothing.
 */
export async function previewEnvFile(
  environmentId: string
): Promise<{ dirs: EnvFilePreviewDir[] }> {
  const { session } = await requireProjectPermission(
    { environmentId },
    { variable: ["read"], deploy: ["configure"] }
  );
  assertStrongSession(session);
  const env = await requireEnvironment(environmentId);
  const registry = process.env.DEPLOY_REGISTRY;
  if (!registry) {
    throw new CodedHTTPException(503, "deployDisabled", "Deploy disabled");
  }
  const [reads, vars] = await Promise.all([
    readEnvironmentEnvFiles(env.id),
    loadEnvFileVariables(env.id),
  ]);
  const kinds = new Map(vars.map((v) => [v.name, v.kind]));
  const sorted = [...reads].sort((a, b) => {
    const left = `${a.serverName}\0${a.deployDir}`;
    const right = `${b.serverName}\0${b.deployDir}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return {
    dirs: await Promise.all(
      sorted.map((read) => previewDir(env.id, read, vars, kinds, registry))
    ),
  };
}

async function previewDir(
  environmentId: string,
  read: ServerEnvFile,
  vars: { name: string; value: string }[],
  kinds: ReadonlyMap<string, VariableKind>,
  registry: string
): Promise<EnvFilePreviewDir> {
  const shared = await deployDirSharedWithOtherEnvironment(
    read.serverId,
    read.deployDir,
    environmentId
  );
  const head = {
    serverName: read.serverName,
    deployDir: read.deployDir,
    ...(shared ? { sharedDir: true as const } : {}),
  };
  // A missing dir has no file to lose either: a fresh dir.
  const missing = read.status === "fileMissing" || read.status === "dirMissing";
  const live = read.status === "ok" ? (read.text ?? null) : null;
  if (!missing && live === null) {
    return { ...head, status: "notCompared", changes: [], unchangedCount: 0 };
  }

  const inputs = await managedEnvFileInputs(
    environmentId,
    read.serverId,
    read.deployDir
  );
  // The tags are the live file's own: the next deploy changes only its own.
  const liveValues =
    live === null ? new Map<string, string>() : envFileValues(live);
  const tags: Record<string, string> = {};
  const pendingTags: string[] = [];
  for (const name of inputs.tagVariables) {
    const value = liveValues.get(name);
    if (value !== undefined && deployTagSchema.safeParse(value).success) {
      tags[name] = value;
    } else {
      pendingTags.push(name);
    }
  }
  let rendered: string;
  try {
    rendered = renderManagedEnvFile(vars, tags, registry, inputs, {
      overridePresent: read.overridePresent === true,
    });
  } catch {
    // Its detail could quote a variable; the deploy refuses the same way.
    throw new CodedHTTPException(
      409,
      "envFileInvalid",
      "The environment's variables cannot be written to .env — check them in Menara"
    );
  }
  return {
    ...head,
    status: missing ? "fileMissing" : "compared",
    ...diffEnvFile({
      rendered,
      live,
      kinds,
      tagNames: inputs.tagVariables,
      pendingTags,
    }),
  };
}

async function requireService(componentKey: string): Promise<string> {
  return (await serviceKeyExists(componentKey)) ? componentKey : notFound();
}

/** A strong read: an agent reads it under its strong-read grant. */
export async function listVariableTemplatesFor(
  scope: AccessScope,
  componentKey: string,
  via?: WriteVia
): Promise<ServiceVariableTemplate[]> {
  await requireStrongOrgPermissionIn(scope, INTEGRATION_MANAGE, via, "read");
  return listServiceTemplates([await requireService(componentKey)]);
}

/**
 * A default only on plain templates, a length (16-128) only on generated
 * ones, neither on secrets.
 */
function checkTemplateKind(input: z.infer<typeof templateInputSchema>) {
  const defaultValue = input.defaultValue ?? null;
  const generatedLength = input.generatedLength ?? null;
  if (defaultValue !== null) {
    if (input.kind !== "plain") {
      badRequest("Only plain variables can have a default value");
    }
    parseOr400(variableValueSchema, defaultValue);
    // {host} was retired with the environment host column; the URL carries it.
    if (defaultValue.includes("{host}")) {
      badRequest("Unknown placeholder {host}", "unknownPlaceholder");
    }
  }
  if (generatedLength !== null) {
    if (input.kind !== "generated") {
      badRequest("Only generated variables can have a length");
    }
    if (
      generatedLength < GENERATED_LENGTH_MIN ||
      generatedLength > GENERATED_LENGTH_MAX
    ) {
      badRequest(
        `Length must be from ${GENERATED_LENGTH_MIN} to ${GENERATED_LENGTH_MAX}`
      );
    }
  }
  return { defaultValue, generatedLength };
}

/** Creates the template `name` of the service, or replaces it. */
export async function putVariableTemplateFor(
  scope: AccessScope,
  componentKey: string,
  name: string,
  input: z.infer<typeof templateInputSchema>,
  via?: WriteVia
): Promise<ServiceVariableTemplate> {
  await requireStrongOrgPermissionIn(scope, INTEGRATION_MANAGE, via, "write");
  await requireService(componentKey);
  parseOr400(variableNameSchema(), name);
  const { defaultValue, generatedLength } = checkTemplateKind(input);
  const saved = await saveTemplate(componentKey, {
    name,
    kind: input.kind,
    required: input.required,
    defaultValue,
    generatedLength,
    escrow: input.escrow,
    description: input.description || null,
  });
  await auditTemplate(
    scope.userId,
    "variableTemplate.saved",
    componentKey,
    name,
    via
  );
  return saved;
}

// The service key is not a uuid: the entry names it in its data only.
async function auditTemplate(
  actorId: string,
  action: string,
  componentKey: string,
  name: string,
  via: WriteVia | undefined
): Promise<void> {
  await recordActivity({
    actorId,
    action,
    entityType: "service",
    data: { service: componentKey, name, ...viaActivityData(via) },
  });
}

export async function deleteVariableTemplateFor(
  scope: AccessScope,
  componentKey: string,
  name: string,
  via?: WriteVia
): Promise<void> {
  await requireStrongOrgPermissionIn(scope, INTEGRATION_MANAGE, via, "write");
  await requireService(componentKey);
  if (!(await deleteTemplateRow(componentKey, name))) notFound();
  await auditTemplate(
    scope.userId,
    "variableTemplate.deleted",
    componentKey,
    name,
    via
  );
}

// --- A new environment's variables (the setup wizard) ---

/** One variable the setup wizard asks for. */
export type VariableEntry = {
  name: string;
  kind: VariableKind;
  /** Plain or secret value; a generated one without a value is generated. */
  value?: string;
  /** Take the copy source's value, server-side. */
  copy?: boolean;
};

/** A variable of the environment the setup copies from, as stored. */
export type CopySourceVariable = Pick<
  EnvironmentVariable,
  "name" | "kind" | "value" | "escrow"
>;

/** A variable to insert, its value already in stored form. */
export type PlannedVariable = {
  name: string;
  kind: VariableKind;
  /** Plain text for `plain`, else encrypted (lib/secrets). */
  value: string;
  escrow: boolean;
  origin: "entered" | "generated" | "copied" | "template";
};

/**
 * The refusals of a new environment's variables, by code: the putVariableFor
 * rules (name, value, a value required), the template's required variables
 * (setEnvFileManagedFor's 409), and the copy rules. Copied values never leave
 * the server: generated and escrowed ones are never copied, and a secret or
 * plain one only for a caller who may read the source's variables.
 */
export const VARIABLE_ERRORS = {
  variableNameInvalid: [
    400,
    "Variable name must be uppercase letters, digits or '_', not starting with a digit",
  ],
  reservedPrefix: [400, RESERVED_PREFIX_MESSAGE],
  tagVariableName: [400, "Variable name is reserved for the image tag"],
  variableDuplicate: [400, "Variable is listed twice"],
  valueInvalid: [
    400,
    "Value must be a single line, without line breaks or NUL",
  ],
  valueRequired: [400, "Value is required"],
  variableRequired: [409, MISSING_REQUIRED_PREFIX],
  copySourceRequired: [400, "Choose an environment to copy from"],
  copySourceMissing: [400, "The source environment has no such variable"],
  copyKindMismatch: [400, "The source variable is of another kind"],
  escrowCopyForbidden: [
    400,
    "Escrowed variables are never copied: enter a value",
  ],
  secretCopyForbidden: [
    400,
    "You may not read the source's secrets: enter a value",
  ],
  copyForbidden: [
    400,
    "You may not read the source's variables: enter a value",
  ],
} as const satisfies Record<string, readonly [400 | 409, string]>;

export type VariableErrorCode = keyof typeof VARIABLE_ERRORS;

/** The refusal of one variable issue, as a coded HTTP error. */
export function variableIssueError(issue: {
  name: string;
  code: VariableErrorCode;
}): CodedHTTPException {
  const [status, message] = VARIABLE_ERRORS[issue.code];
  return new CodedHTTPException(
    status,
    issue.code,
    issue.code === "variableRequired" ? `${message}${issue.name}` : message,
    { name: issue.name }
  );
}

function nameIssue(
  name: string,
  tagNames: readonly string[]
): VariableErrorCode | null {
  if (isReservedVariableName(name)) return "reservedPrefix";
  if (tagNames.includes(name)) return "tagVariableName";
  return variableNameSchema(tagNames).safeParse(name).success
    ? null
    : "variableNameInvalid";
}

/**
 * The variables a new environment starts with: the entries, then the merged
 * templates' variables of its services they leave out (applyTemplateFor's rule:
 * plain defaults with placeholders resolved, generated values generated now;
 * a name the services define differently is not filled and, when required,
 * must be entered). Generated
 * values are always new (the template's length, else 32), also for an entry
 * asking to copy one. An escrowed variable (by the template or in the source)
 * stays escrowed and is never copied. Pure apart from encryption and
 * randomness; `issues` holds one entry per refused name, in input order.
 */
export function planEnvironmentVariables({
  entries,
  templates,
  source,
  canReadSource,
  tagNames,
  placeholders,
}: {
  entries: readonly VariableEntry[];
  templates: readonly MergedTemplate[];
  /** The copy source's variables; null without a copy source. */
  source: readonly CopySourceVariable[] | null;
  /** Whether the caller may read the source's variables (variable:read). */
  canReadSource: boolean;
  tagNames: readonly string[];
  placeholders: PlaceholderContext;
}): {
  variables: PlannedVariable[];
  issues: { name: string; code: VariableErrorCode }[];
} {
  const variables: PlannedVariable[] = [];
  const issues: { name: string; code: VariableErrorCode }[] = [];
  const seen = new Set<string>();
  const templateOf = (name: string) => templates.find((t) => t.name === name);
  const generatedLength = (name: string) =>
    templateOf(name)?.generatedLength ?? DEFAULT_GENERATED_LENGTH;

  for (const entry of entries) {
    const refuse = (code: VariableErrorCode) =>
      issues.push({ name: entry.name, code });
    const badName = nameIssue(entry.name, tagNames);
    if (badName) {
      refuse(badName);
      continue;
    }
    if (seen.has(entry.name)) {
      refuse("variableDuplicate");
      continue;
    }
    seen.add(entry.name);
    const sourceVariable = source?.find((v) => v.name === entry.name);
    const escrow =
      (templateOf(entry.name)?.escrow ?? false) ||
      (sourceVariable?.escrow ?? false);
    const planned = (value: string, origin: PlannedVariable["origin"]) =>
      variables.push({
        name: entry.name,
        kind: entry.kind,
        value,
        escrow,
        origin,
      });

    if (entry.value !== undefined) {
      if (!variableValueSchema.safeParse(entry.value).success) {
        refuse("valueInvalid");
        continue;
      }
      planned(encode(entry.kind, entry.value), "entered");
    } else if (entry.kind === "generated") {
      planned(
        encryptSecret(generateValue(generatedLength(entry.name))),
        "generated"
      );
    } else if (!entry.copy) {
      refuse("valueRequired");
    } else if (source === null) {
      refuse("copySourceRequired");
    } else if (!sourceVariable) {
      refuse("copySourceMissing");
    } else if (sourceVariable.kind !== entry.kind) {
      // A secret copied as plain would be stored and answered in clear.
      refuse("copyKindMismatch");
    } else if (escrow) {
      refuse("escrowCopyForbidden");
    } else if (!canReadSource) {
      refuse(entry.kind === "secret" ? "secretCopyForbidden" : "copyForbidden");
    } else {
      // Stored form as is: a secret's ciphertext, a plain value's text.
      planned(sourceVariable.value, "copied");
    }
  }

  const named = new Set(entries.map((entry) => entry.name));
  for (const template of templates) {
    if (named.has(template.name) || tagNames.includes(template.name)) continue;
    const value = templateValue(template, placeholders);
    if (value === null) {
      if (template.required) {
        issues.push({ name: template.name, code: "variableRequired" });
      }
      continue;
    }
    variables.push({
      name: template.name,
      kind: template.kind,
      value: encode(template.kind, value),
      escrow: template.escrow,
      origin: "template",
    });
  }
  return { variables, issues };
}

/** Inserts a new environment's planned variables inside the transaction. */
export async function insertVariablesIn(
  tx: DbTransaction,
  environmentId: string,
  variables: readonly PlannedVariable[],
  updatedBy: string
): Promise<void> {
  await insertVariablesIfMissing(
    variables.map((v) => ({
      environmentId,
      name: v.name,
      kind: v.kind,
      value: v.value,
      escrow: v.escrow,
      updatedBy,
    })),
    tx
  );
}
