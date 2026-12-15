import { useEffect, useRef } from "react";
import {
  type FieldPath,
  type UseFormReturn,
  useForm,
  useFormContext,
} from "react-hook-form";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { z } from "zod";
import { useUnsavedChanges } from "@/hooks/use-unsaved-changes";
import type {
  Project as ProjectRow,
  SafeEnvironmentWithServers,
} from "@/lib/db/schema";
import { TAG_VARIABLE_IS_VARIABLE_MESSAGE } from "@/lib/deploy/errors";
import type { DB_KINDS } from "@/lib/environment-database-binding";
import { buildEnvironmentPayload } from "@/lib/environment-submit-payload";
import { findService } from "@/lib/services";
import { envSlugProblem } from "@/lib/setup/slug";
import { sharedDatabaseNameSchema } from "@/lib/validation";
import { ApiError, type Serialized } from "@/web/api/client";
import { type DeployTargetState, updateDeployTarget } from "@/web/api/deploys";
import { updateEnvironment } from "@/web/api/environments";
import {
  type TargetValues,
  targetFormValues,
  targetSettings,
  usePipelineFailureNotice,
  useTargetSchema,
} from "../deploys/target-form-dialog";

export const SERVICE_TYPES = ["docker", "systemd", "kubernetes"] as const;
export const DB_TYPES = ["postgres", "mssql", "mysql"] as const;
// Engines Menara logs into over TCP, so they need a user + password.
const TCP_AUTH_DB_TYPES = new Set<string>(["mssql", "mysql"]);
export const ENV_KINDS = ["dev", "release", "prod", "demo"] as const;
const HTTP_URL = z.url({ protocol: /^https?$/ });

type ServiceType = (typeof SERVICE_TYPES)[number];

// `host` is present only for callers allowed to read servers.
export type ServerOption = { id: string; name: string; host?: string };
export type SettingsEnvironment = Serialized<SafeEnvironmentWithServers>;
export type SettingsProject = Serialized<ProjectRow>;

export type SettingsTarget = TargetValues & {
  id: string;
  componentKey: string;
  repoFullName: string | null;
  ciConnectionId: string | null;
};

/**
 * The whole page's state: every environment field the update payload carries
 * ("" = unset), plus the deploy targets. Each tab validates and saves its own
 * fields; the rest of the payload comes from the last saved values, so a save
 * never sends another tab's unsaved edits.
 */
export type SettingsValues = {
  projectId: string;
  name: string;
  // The URL name (`/<KEY>/<slug>`); sent only when changed.
  slug: string;
  kind: (typeof ENV_KINDS)[number] | "";
  ownerId: string;
  url: string;
  hasDatabase: boolean;
  hasFrontend: boolean;
  dbServerId: string;
  dbServiceType: ServiceType;
  dbServiceName: string;
  dbType: (typeof DB_TYPES)[number];
  dbName: string;
  dbUser: string;
  // Blank = keep the stored password.
  dbPassword: string;
  dbBackupPath: string;
  dbKind: (typeof DB_KINDS)[number] | "";
  databaseHostId: string;
  dbRole: string;
  dbPasswordVariable: string;
  backendServerId: string;
  backendServiceType: ServiceType;
  backendServiceName: string;
  backendMockTimeApiUrl: string;
  // Blank = keep the stored key.
  backendMockTimeApiKey: string;
  frontendServerId: string;
  frontendServiceType: ServiceType;
  frontendServiceName: string;
  targets: SettingsTarget[];
};

export type SettingsTab = "general" | "source" | "database" | "mail";

type FieldName = Exclude<keyof SettingsValues, "targets">;

// The fields each tab edits; each field belongs to one tab. The database's
// server and service live on the Database tab.
const TAB_FIELDS: Record<SettingsTab, FieldName[]> = {
  general: ["projectId", "name", "slug", "kind", "ownerId", "url"],
  source: [
    "backendServerId",
    "backendServiceType",
    "backendServiceName",
    "hasFrontend",
    "frontendServerId",
    "frontendServiceType",
    "frontendServiceName",
  ],
  database: [
    "hasDatabase",
    "dbKind",
    "dbName",
    "dbServerId",
    "dbServiceType",
    "dbServiceName",
    "dbType",
    "dbUser",
    "dbPassword",
    "dbBackupPath",
    "databaseHostId",
    "dbRole",
    "dbPasswordVariable",
  ],
  mail: ["backendMockTimeApiUrl", "backendMockTimeApiKey"],
};

/** An own-container database bound to the server the picker set. */
export function ownsContainerDb(values: {
  hasDatabase: boolean;
  dbKind: SettingsValues["dbKind"];
}): boolean {
  return values.hasDatabase && values.dbKind === "container";
}

// The picker moved the database: it is an own container now on the app's
// (backend) server, and that differs from its saved server.
function pickerMovedDatabase(values: SettingsValues, saved: SettingsValues) {
  return (
    ownsContainerDb(values) &&
    values.dbServerId === values.backendServerId &&
    values.dbServerId !== saved.dbServerId
  );
}

export function settingsValues(
  environment: SettingsEnvironment,
  targets: DeployTargetState[]
): SettingsValues {
  const db = findService(environment, "db");
  const backend = findService(environment, "backend");
  const frontend = findService(environment, "frontend");
  return {
    projectId: environment.projectId,
    name: environment.name,
    slug: environment.slug,
    kind: environment.kind ?? "",
    ownerId: environment.ownerId ?? "",
    url: environment.url ?? "",
    // The stored services: a missing row is a switched-off service.
    hasDatabase: !!db,
    hasFrontend: !!frontend,
    dbServerId: db?.serverId ?? "",
    dbServiceType: db?.serviceType ?? "docker",
    dbServiceName: db?.serviceName ?? "",
    dbType: db?.dbType ?? "postgres",
    dbName: db?.dbName ?? "",
    dbUser: db?.dbUser ?? "",
    dbPassword: "",
    dbBackupPath: db?.dbBackupPath ?? "",
    dbKind: db?.dbKind ?? "",
    databaseHostId: db?.databaseHostId ?? "",
    dbRole: db?.dbRole ?? "",
    dbPasswordVariable: db?.dbPasswordVariable ?? "",
    backendServerId: backend?.serverId ?? "",
    backendServiceType: backend?.serviceType ?? "docker",
    backendServiceName: backend?.serviceName ?? "",
    backendMockTimeApiUrl: backend?.mockTimeApiUrl ?? "",
    backendMockTimeApiKey: "",
    frontendServerId: frontend?.serverId ?? "",
    frontendServiceType: frontend?.serviceType ?? "docker",
    frontendServiceName: frontend?.serviceName ?? "",
    targets: targets.map((target) => ({
      id: target.id,
      componentKey: target.componentKey,
      repoFullName: target.repoFullName,
      ciConnectionId: target.ciConnectionId,
      ...targetFormValues(target, []),
    })),
  };
}

const INFO_FIELDS = [
  "projectId",
  "name",
  "slug",
  "kind",
  "ownerId",
  "url",
] as const;
const SERVER_FIELDS = [
  "backendServerId",
  "frontendServerId",
  "dbServerId",
] as const;

/**
 * The update payload. With org server:manage it is the full payload (secrets
 * only when typed). Without it, the info fields plus the server ids that
 * changed: the only bindings such a caller may rebind (before the first
 * deploy), and re-sent stored bindings must not count as edits. With a domain
 * the URL is left out: the server derives it from the domain. The slug is
 * sent only when it changed (a rename), so an older slug longer than today's
 * limit never fails another edit.
 */
export function environmentPayload(
  values: SettingsValues,
  saved: SettingsValues,
  { canManageServers, hasDomain }: PayloadOptions
) {
  const { targets: _targets, slug, ...environment } = values;
  const { url, ...built } = buildEnvironmentPayload(environment, "edit");
  const payload = slug !== saved.slug ? { ...built, slug } : built;
  // An environment without a backend service has blank backend fields, which
  // the update schema rejects; leave them out so the other tabs still save.
  const {
    backendServerId: _serverId,
    backendServiceType: _serviceType,
    backendServiceName: _serviceName,
    ...withoutBackend
  } = payload;
  const full = values.backendServerId ? payload : withoutBackend;
  const withUrl = hasDomain ? full : { ...full, url };
  if (canManageServers) return withUrl;
  const info = Object.fromEntries(
    INFO_FIELDS.filter((f) => f in withUrl).map((f) => [
      f,
      withUrl[f as keyof typeof withUrl],
    ])
  );
  const servers = Object.fromEntries(
    SERVER_FIELDS.filter((f) => f in full && values[f] !== saved[f]).map(
      (f) => [f, values[f]]
    )
  );
  return { ...info, ...servers } as Partial<typeof withUrl>;
}

export type PayloadOptions = { canManageServers: boolean; hasDomain: boolean };

// The settings each changed target sends: only the fields that differ.
function targetChanges(next: SettingsTarget, saved: SettingsTarget) {
  const after = targetSettings(next);
  const before = targetSettings(saved);
  return Object.fromEntries(
    Object.entries(after).filter(
      ([key, value]) =>
        JSON.stringify(value) !==
        JSON.stringify(before[key as keyof typeof before])
    )
  ) as Partial<typeof after>;
}

/** The refusal codes of a URL name, each worded in `actionErrors`. */
const SLUG_CODES = new Set([
  "environmentSlugInvalid",
  "environmentSlugReserved",
  "environmentSlugTaken",
  "environmentSlugAliasTaken",
]);

function useTabSchemas(environment: SettingsEnvironment) {
  const t = useTranslations("environmentForm");
  const tErrors = useTranslations("actionErrors");
  const tCommon = useTranslations("common");
  const required = tCommon("required");
  const targetSchema = useTargetSchema();
  const requireFields = (
    data: Record<string, unknown>,
    ctx: z.RefinementCtx,
    fields: string[],
    message: string
  ) => {
    for (const field of fields) {
      if (!data[field])
        ctx.addIssue({ code: "custom", message, path: [field] });
    }
  };
  return {
    general: z.object({
      projectId: z.string().min(1, t("projectRequired")),
      name: z.string().trim().min(1, required),
      // The shared rules (lib/setup/slug) for a new slug; the stored one
      // stays valid even when older than the length limit.
      slug: z.string().superRefine((slug, ctx) => {
        const problem = slug === environment.slug ? null : envSlugProblem(slug);
        if (problem)
          ctx.addIssue({ code: "custom", message: tErrors(problem) });
      }),
      url: z
        .string()
        .trim()
        .max(2048)
        .refine((v) => !v || HTTP_URL.safeParse(v).success, t("urlInvalid")),
    }),
    source: z
      .object({
        backendServerId: z.string().min(1, t("pickServerRequired")),
        backendServiceName: z.string().trim().min(1, required),
        hasFrontend: z.boolean(),
        frontendServerId: z.string(),
        frontendServiceName: z.string(),
        targets: z.array(targetSchema),
      })
      .superRefine((data, ctx) => {
        if (!data.hasFrontend) return;
        requireFields(data, ctx, ["frontendServerId"], t("pickServerRequired"));
        requireFields(data, ctx, ["frontendServiceName"], required);
      }),
    database: z
      .object({
        hasDatabase: z.boolean(),
        dbKind: z.string(),
        dbServerId: z.string(),
        dbServiceName: z.string(),
        dbType: z.string(),
        dbName: z.string(),
        dbPassword: z.string(),
        dbBackupPath: z.string(),
        databaseHostId: z.string(),
        dbRole: z.string(),
        dbPasswordVariable: z.string(),
      })
      .superRefine((data, ctx) => {
        if (!data.hasDatabase) return;
        if (data.dbKind === "shared") {
          // The host supplies server, container, engine and backup path.
          requireFields(
            data,
            ctx,
            ["databaseHostId"],
            t("pickDatabaseHostRequired")
          );
          requireFields(
            data,
            ctx,
            ["dbName", "dbRole", "dbPasswordVariable"],
            required
          );
          for (const field of ["dbName", "dbRole"] as const) {
            if (
              data[field] &&
              !sharedDatabaseNameSchema.safeParse(data[field]).success
            ) {
              ctx.addIssue({
                code: "custom",
                message: t("sharedNameInvalid"),
                path: [field],
              });
            }
          }
          return;
        }
        requireFields(data, ctx, ["dbServerId"], t("pickServerRequired"));
        requireFields(
          data,
          ctx,
          ["dbServiceName", "dbName", "dbBackupPath"],
          required
        );
        // The TCP-auth engines need a password; blank keeps the stored one.
        const hasStored = !!findService(environment, "db")?.hasDbPassword;
        if (
          TCP_AUTH_DB_TYPES.has(data.dbType) &&
          !data.dbPassword &&
          !hasStored
        )
          ctx.addIssue({
            code: "custom",
            message: t("dbPasswordRequired"),
            path: ["dbPassword"],
          });
      }),
    mail: z.object({
      backendMockTimeApiUrl: z.union([
        z.string().trim().url(tCommon("urlInvalid")),
        z.literal(""),
      ]),
    }),
  } satisfies Record<SettingsTab, z.ZodType>;
}

/**
 * One form for the whole Settings page; `saveTab` validates one tab's fields
 * and sends the full environment payload with every other field at its last
 * saved value. Source & Deploy then saves the deploy targets that changed.
 */
export function useSettingsForm(
  environment: SettingsEnvironment,
  targets: DeployTargetState[],
  options: PayloadOptions
) {
  const t = useTranslations("environmentForm");
  const tDeploys = useTranslations("deploys.form");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("actionErrors");
  const noticePipelineFailures = usePipelineFailureNotice();
  const schemas = useTabSchemas(environment);
  const initial = settingsValues(environment, targets);
  const saved = useRef<SettingsValues>(initial);
  const form = useForm<SettingsValues>({ defaultValues: initial });
  useUnsavedChanges(form.formState.isDirty && !form.formState.isSubmitting);

  // The server sets the URL from the domain; a URL left unedited follows the
  // stored one (e.g. after a domain change, or once the domain is removed).
  const storedUrl = environment.url ?? "";
  useEffect(() => {
    if (storedUrl === saved.current.url || form.getFieldState("url").isDirty)
      return;
    saved.current = { ...saved.current, url: storedUrl };
    form.resetField("url", { defaultValue: storedUrl });
  }, [storedUrl, form]);

  // A target added since (Add target) joins the form as saved, leaving every
  // unsaved edit of the page in place.
  useEffect(() => {
    const known = new Set(saved.current.targets.map((s) => s.id));
    const added = settingsValues(environment, targets).targets.filter(
      (s) => !known.has(s.id)
    );
    if (added.length === 0) return;
    saved.current = {
      ...saved.current,
      targets: [...saved.current.targets, ...added],
    };
    const start = form.getValues("targets").length;
    form.setValue("targets", [...form.getValues("targets"), ...added]);
    for (const [offset, target] of added.entries()) {
      form.resetField(`targets.${start + offset}`, { defaultValue: target });
    }
  }, [environment, targets, form]);

  // A failed target save keeps that target's edits dirty.
  async function saveTargets(values: SettingsValues): Promise<boolean> {
    let ok = true;
    for (const [index, target] of values.targets.entries()) {
      const before = saved.current.targets.find((s) => s.id === target.id);
      if (!before) continue;
      const changes = targetChanges(target, before);
      if (Object.keys(changes).length === 0) continue;
      try {
        const result = await updateDeployTarget(target.id, changes);
        noticePipelineFailures(result.pipelineFileFailures);
        saved.current = {
          ...saved.current,
          targets: saved.current.targets.map((s) =>
            s.id === target.id ? target : s
          ),
        };
        form.resetField(`targets.${index}`, { defaultValue: target });
      } catch (error) {
        ok = false;
        if (
          error instanceof ApiError &&
          error.message === TAG_VARIABLE_IS_VARIABLE_MESSAGE
        ) {
          form.setError(`targets.${index}.tagVariable`, {
            message: tDeploys("tagVariableIsVariable"),
          });
        } else if (
          error instanceof ApiError &&
          (error.code === "staticRootContainsTarget" ||
            error.code === "targetInsideStaticRoot")
        ) {
          form.setError(`targets.${index}.deployDir`, {
            message: tDeploys(error.code),
          });
        } else {
          toast.error(
            error instanceof Error ? error.message : tCommon("errorGeneric")
          );
        }
      }
    }
    return ok;
  }

  /**
   * Saves one tab; resolves with where the environment lives now (its
   * project and slug, which a General save may change), or null when
   * nothing was saved.
   */
  async function saveTab(tab: SettingsTab): Promise<SavedLocation | null> {
    const values = form.getValues();
    // The one server picker owns moving an own-container database with the
    // app; Source & Deploy saves that move.
    const fields =
      tab === "source" && pickerMovedDatabase(values, saved.current)
        ? [...TAB_FIELDS.source, "dbServerId" as const]
        : TAB_FIELDS[tab];
    form.clearErrors([
      ...fields,
      ...(tab === "source" ? (["targets"] as const) : []),
    ]);
    const parsed = schemas[tab].safeParse(values);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        form.setError(issue.path.join(".") as FieldPath<SettingsValues>, {
          message: issue.message,
        });
      }
      return null;
    }
    const tabValues = Object.fromEntries(
      fields.map((field) => [field, values[field]])
    ) as Partial<SettingsValues>;
    // The server must know a newly bound server before a target moves onto it,
    // so the environment is saved first.
    const result = await updateEnvironment(
      environment.id,
      environmentPayload(
        { ...saved.current, ...tabValues },
        saved.current,
        options
      )
    );
    if (!result.success || !result.data) {
      // A URL name refused (taken meanwhile, an old slug of another
      // environment): shown at the field, worded here.
      const code = "code" in result ? result.code : undefined;
      if (code && SLUG_CODES.has(code)) {
        form.setError("slug", { message: tErrors(code) });
        return null;
      }
      toast.error(result.message ?? t("submitFailed"));
      return null;
    }
    const location = {
      projectId: result.data.projectId,
      slug: result.data.slug,
    };
    // Re-baseline the saved fields; secrets go back to blank ("keep").
    saved.current = {
      ...saved.current,
      ...tabValues,
      dbPassword: "",
      backendMockTimeApiKey: "",
    };
    for (const field of fields) {
      form.resetField(field, { defaultValue: saved.current[field] });
    }
    if (tab === "source" && !(await saveTargets(values))) return location;
    toast.success(t("savedSuccess"));
    return location;
  }

  return { form, saveTab };
}

/** Where an environment lives after a save: its project and URL name. */
export type SavedLocation = { projectId: string; slug: string };

export function useSettingsFormContext() {
  return useFormContext<SettingsValues>();
}

export type SettingsForm = UseFormReturn<SettingsValues>;

/**
 * The servers a picker offers: the caller's options plus the servers the
 * environment is bound to now (which an engineer's options may lack).
 */
export function serverOptions(
  environment: SettingsEnvironment,
  servers: ServerOption[]
): ServerOption[] {
  const byId = new Map(servers.map((s) => [s.id, s]));
  for (const service of environment.services) {
    if (!byId.has(service.server.id)) {
      byId.set(service.server.id, {
        id: service.server.id,
        name: service.server.name,
      });
    }
  }
  return [...byId.values()];
}
