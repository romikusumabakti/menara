import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { Controller, type Resolver, useForm } from "react-hook-form";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { z } from "zod";
import { BranchCombobox } from "@/components/branch-combobox";
import { SearchSelect } from "@/components/search-select";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { TAG_VARIABLE_IS_VARIABLE_MESSAGE } from "@/lib/deploy/errors";
import {
  branchSchema,
  componentKeySchema,
  deployDirSchema,
  envVarNameSchema,
  healthTimeoutSchema,
  healthUrlSchema,
  jarNameSchema,
  preStartCommandSchema,
  servicesSchema,
  systemdUnitSchema,
} from "@/lib/deploy/validation";
import { hasReservedPrefix } from "@/lib/variables/validation";
import { ApiError } from "@/web/api/client";
import {
  createDeployTarget,
  type DeployTargetState,
  getImportOptionsQuery,
} from "@/web/api/deploys";
import type { EnvironmentWithServers } from "@/web/api/environments";
import { listProjectSourcesQuery } from "@/web/api/project-sources";
import { listServicesQuery } from "@/web/api/service-catalog";
import {
  type ImportedRepository,
  ImportRepositoryStep,
} from "./import-repository-step";

/**
 * The servers an environment's services run on, once each. A deploy target
 * must use one of them (the API rejects any other).
 */
export function environmentServers(
  environment: EnvironmentWithServers
): { id: string; name: string }[] {
  const byId = new Map<string, string>();
  for (const service of environment.services) {
    byId.set(service.server.id, service.server.name);
  }
  return [...byId].map(([id, name]) => ({ id, name }));
}

export const splitServices = (value: string) =>
  value.split(/[\s,]+/).filter((s) => s.length > 0);

export const TARGET_KINDS = ["compose", "jar", "static"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

const KIND_LABELS = {
  compose: "kindCompose",
  jar: "kindJar",
  static: "kindStatic",
} as const;

/** The `deploys.form` message key of a kind's name. */
export const kindLabelKey = (kind: TargetKind) => KIND_LABELS[kind];

/**
 * The kind a component deploys as: its build spec's artifact kind, compose
 * for a container component (the API refuses any other).
 */
export function componentTargetKind(component: {
  buildSpec?: { artifact?: { kind: "jar" | "static" } } | null;
}): TargetKind {
  return component.buildSpec?.artifact?.kind ?? "compose";
}

/** The `deploys.form` message prefix of the directory field of a kind. */
export const deployDirCopy = (kind: TargetKind) =>
  kind === "jar" ? "jarDeployDir" : kind === "static" ? "webRoot" : "deployDir";

/**
 * Shows the pipeline-file failures a saved target returned, as the same
 * warning the new-environment form uses.
 */
export function usePipelineFailureNotice() {
  const t = useTranslations("newEnvironment");
  return (failures: { branch: string; componentKey: string }[]) => {
    for (const failure of failures) {
      toast.warning(
        t("pipelineFileNotCommitted", {
          branch: failure.branch,
          component: failure.componentKey,
        })
      );
    }
  };
}

/** A deploy target's settings as form strings and switches. */
export type TargetValues = {
  kind: TargetKind;
  serverId: string;
  sourceBranch: string;
  deployDir: string;
  jarName: string;
  systemdUnit: string;
  services: string;
  tagVariable: string;
  preStartCommand: string;
  healthUrl: string;
  healthTimeoutSeconds: string;
  autoDeploy: boolean;
  backupBeforeDeploy: boolean;
};

type Values = TargetValues & { componentKey: string };

/** The form values of a stored target, or of a new one (`target` null). */
export function targetFormValues(
  target: DeployTargetState | null,
  servers: { id: string }[]
): TargetValues {
  return {
    kind: target?.kind ?? "compose",
    // One server is the common case; preselect it.
    serverId:
      target?.serverId ?? (servers.length === 1 ? (servers[0]?.id ?? "") : ""),
    sourceBranch: target?.sourceBranch ?? "",
    deployDir: target?.deployDir ?? "",
    jarName: target?.jarName ?? "",
    systemdUnit: target?.systemdUnit ?? "",
    services: target?.services.join(", ") ?? "",
    tagVariable: target?.tagVariable ?? "IMAGE_TAG",
    preStartCommand: target?.preStartCommand ?? "",
    healthUrl: target?.healthUrl ?? "",
    healthTimeoutSeconds: String(target?.healthTimeoutSeconds ?? 180),
    autoDeploy: target?.autoDeploy ?? false,
    backupBeforeDeploy: target?.backupBeforeDeploy ?? false,
  };
}

function commonSettings(values: TargetValues) {
  return {
    serverId: values.serverId,
    sourceBranch: values.sourceBranch.trim(),
    deployDir: values.deployDir.trim(),
    healthTimeoutSeconds: Number(values.healthTimeoutSeconds),
    autoDeploy: values.autoDeploy,
  };
}

function composeSettings(values: TargetValues) {
  return {
    ...commonSettings(values),
    services: splitServices(values.services),
    tagVariable: values.tagVariable.trim(),
    preStartCommand: values.preStartCommand.trim() || null,
    healthUrl: values.healthUrl.trim() || null,
    backupBeforeDeploy: values.backupBeforeDeploy,
  };
}

function jarSettings(values: TargetValues) {
  return {
    ...commonSettings(values),
    jarName: values.jarName.trim(),
    systemdUnit: values.systemdUnit.trim(),
    healthUrl: values.healthUrl.trim() || null,
  };
}

/**
 * The API payload of a target's form values to update it: only the fields of
 * its kind (the API rejects the others), and never the kind itself.
 */
export function targetSettings(values: TargetValues) {
  if (values.kind === "static") return commonSettings(values);
  return values.kind === "jar" ? jarSettings(values) : composeSettings(values);
}

/** The API payload to create a target: its settings and its kind. */
export function newTargetInput(
  values: TargetValues,
  target: { environmentId: string; componentKey: string }
) {
  switch (values.kind) {
    case "jar":
      return { ...jarSettings(values), kind: "jar", ...target } as const;
    case "static":
      return { ...commonSettings(values), kind: "static", ...target } as const;
    default:
      return {
        ...composeSettings(values),
        kind: "compose",
        ...target,
      } as const;
  }
}

/**
 * The API's own target field schemas per kind, with the form's localized
 * messages. `extra` fields join every kind.
 */
export function useTargetSchema<S extends z.ZodRawShape>(extra?: S) {
  const t = useTranslations("deploys.form");
  const tCommon = useTranslations("common");
  const required = tCommon("required");
  const invalid = t("invalid");
  const matches = (schema: z.ZodType) => (value: string) =>
    schema.safeParse(value.trim()).success;
  const optional = (schema: z.ZodType) => (value: string) =>
    value.trim() === "" || schema.safeParse(value.trim()).success;
  const requiredText = (schema: z.ZodType) =>
    z.string().trim().min(1, required).refine(matches(schema), invalid);
  const common = {
    serverId: z.string().min(1, required),
    sourceBranch: requiredText(branchSchema),
    deployDir: requiredText(deployDirSchema),
    healthTimeoutSeconds: z
      .string()
      .trim()
      .refine(
        (value) =>
          /^\d+$/.test(value) &&
          healthTimeoutSchema.safeParse(Number(value)).success,
        invalid
      ),
    autoDeploy: z.boolean(),
    ...(extra ?? ({} as S)),
  };
  const healthUrl = z.string().refine(optional(healthUrlSchema), invalid);
  return z.discriminatedUnion("kind", [
    z.object({
      ...common,
      kind: z.literal("compose"),
      services: z
        .string()
        .trim()
        .min(1, required)
        .refine(
          (value) => servicesSchema.safeParse(splitServices(value)).success,
          invalid
        ),
      tagVariable: z
        .string()
        .trim()
        .min(1, required)
        .refine(matches(envVarNameSchema), invalid)
        .refine((value) => !hasReservedPrefix(value), t("tagVariableReserved")),
      preStartCommand: z
        .string()
        .refine(optional(preStartCommandSchema), invalid),
      healthUrl,
      backupBeforeDeploy: z.boolean(),
    }),
    z.object({
      ...common,
      kind: z.literal("jar"),
      jarName: requiredText(jarNameSchema),
      systemdUnit: requiredText(systemdUnitSchema),
      healthUrl,
    }),
    z.object({ ...common, kind: z.literal("static") }),
  ]);
}

// The import step sits beside the form, not in it, so Enter in its search box
// cannot submit the target form; the footer button reaches it by id.
const FORM_ID = "deploy-target-form";

/**
 * Adds a deploy target. Existing targets are edited on the environment's
 * Settings → Source & Deploy tab. The service is any of the project's
 * services (its Sources) that has no target here yet: the one left
 * preselected when it is the only one, a hint when none is left, an error
 * with Retry when the list fails to load.
 */
export function TargetFormDialog({
  open,
  onOpenChange,
  environment,
  servers,
  targetedKeys = [],
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environment: Pick<EnvironmentWithServers, "id" | "projectId">;
  // The servers the environment's services run on (environmentServers).
  servers: { id: string; name: string }[];
  // The service keys that already have a target in this environment.
  targetedKeys?: string[];
}) {
  const t = useTranslations("deploys.form");
  const tImport = useTranslations("deploys.import");
  const tCommon = useTranslations("common");
  const noticePipelineFailures = usePipelineFailureNotice();
  const sources = useQuery({
    ...listProjectSourcesQuery(environment.projectId),
    enabled: open,
  });
  // The build spec decides a service's kind (jar, static or Compose).
  const catalog = useQuery({ ...listServicesQuery(), enabled: open });
  const components = React.useMemo(
    () =>
      sources.data && catalog.data
        ? sources.data.map((source) => ({
            componentKey: source.componentKey,
            repoFullName: source.repoFullName,
            ciConnectionId: source.ciConnectionId,
            buildSpec:
              catalog.data.find((s) => s.key === source.componentKey)
                ?.buildSpec ?? null,
          }))
        : undefined,
    [sources.data, catalog.data]
  );
  const taken = new Set(targetedKeys);
  const free = components?.filter((c) => !taken.has(c.componentKey)) ?? [];
  // Still loading, failed, or nothing left to pick.
  const failed =
    components === undefined && (sources.isError || catalog.isError);
  const loading = components === undefined && !failed;
  const nothingToPick = components
    ? components.length === 0
      ? t("noComponents")
      : free.length === 0
        ? t("allComponentsTargeted")
        : null
    : null;
  const importOptions = useQuery({
    ...getImportOptionsQuery(environment.id),
    enabled: open,
  });
  const importConnections = importOptions.data?.connections ?? [];
  const canImport =
    importOptions.data?.canImport === true && importConnections.length > 0;
  const importBlocked =
    importOptions.data?.canImport === true && importConnections.length === 0;
  const [source, setSource] = React.useState<"project" | "import">("project");
  const importing = canImport && source === "import";
  const cannotAdd = loading || failed || nothingToPick !== null;

  const invalid = t("invalid");
  const schema = useTargetSchema({
    componentKey: z
      .string()
      .trim()
      .min(1, tCommon("required"))
      .refine((value) => componentKeySchema.safeParse(value).success, invalid),
  });
  const only = free.length === 1 ? free[0] : undefined;
  const defaults = (): Values => ({
    componentKey: only?.componentKey ?? "",
    ...targetFormValues(null, servers),
    ...(only && { kind: componentTargetKind(only) }),
  });

  const form = useForm<Values>({
    // The schema is one object per kind; the form values hold every field.
    resolver: zodResolver(schema) as unknown as Resolver<Values>,
    defaultValues: defaults(),
  });

  // Start from a blank form on every open (and once the app's components
  // arrive, to preselect).
  const loaded = components !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on open only
  React.useEffect(() => {
    if (open) {
      setSource("project");
      form.reset(defaults());
    }
  }, [open, loaded]);

  // The imported service joins the project's sources (refetched so it is
  // selectable), then the usual form continues with its kind and branch.
  async function continueWith(imported: ImportedRepository, repo: string) {
    await Promise.all([sources.refetch(), catalog.refetch()]);
    if (imported.registered) {
      toast.success(
        tImport("registeredToast", { key: imported.componentKey, repo })
      );
    }
    noticePipelineFailures(imported.pipelineFileFailures ?? []);
    form.setValue("componentKey", imported.componentKey);
    form.setValue("kind", imported.kindHint);
    form.setValue("sourceBranch", imported.defaultBranch);
    setSource("project");
  }

  async function onSubmit(values: Values) {
    try {
      const created = await createDeployTarget(
        newTargetInput(values, {
          environmentId: environment.id,
          componentKey: values.componentKey.trim(),
        })
      );
      toast.success(t("created"));
      noticePipelineFailures(created.pipelineFileFailures);
      onOpenChange(false);
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.message === TAG_VARIABLE_IS_VARIABLE_MESSAGE
      ) {
        form.setError("tagVariable", { message: t("tagVariableIsVariable") });
      } else if (error instanceof ApiError && error.status === 404) {
        form.setError("componentKey", { message: t("componentNotFound") });
      } else if (
        error instanceof ApiError &&
        error.code === "targetKindMismatch"
      ) {
        form.setError("kind", { message: t("kindMismatch") });
      } else if (
        error instanceof ApiError &&
        (error.code === "staticRootContainsTarget" ||
          error.code === "targetInsideStaticRoot")
      ) {
        form.setError("deployDir", { message: t(error.code) });
      } else if (error instanceof ApiError && error.status === 409) {
        form.setError("componentKey", { message: t("duplicateComponent") });
      } else {
        toast.error(
          error instanceof Error ? error.message : tCommon("errorGeneric")
        );
      }
    }
  }

  const kind = form.watch("kind");
  const pickedKey = form.watch("componentKey");
  const pickedComponent = components?.find((c) => c.componentKey === pickedKey);
  const kebab = (name: string) =>
    name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

  // `copy` is the message prefix of the label and hint, for a field whose
  // wording depends on the kind (the directory).
  const text = (
    name: Exclude<
      keyof Values,
      "serverId" | "kind" | "autoDeploy" | "backupBeforeDeploy"
    >,
    props: React.ComponentProps<typeof Input> = {},
    copy: string = name
  ) => (
    <Controller
      name={name}
      control={form.control}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid}>
          <FieldLabel htmlFor={`target-${kebab(name)}`}>
            {t(copy as "deployDir")}
          </FieldLabel>
          <Input
            autoComplete="off"
            spellCheck={false}
            {...field}
            id={`target-${kebab(name)}`}
            aria-invalid={fieldState.invalid}
            {...props}
          />
          <FieldDescription>
            {t(`${copy}Hint` as "deployDirHint")}
          </FieldDescription>
          <FieldError errors={[fieldState.error]} />
        </Field>
      )}
    />
  );

  const toggle = (name: "autoDeploy" | "backupBeforeDeploy") => (
    <Controller
      name={name}
      control={form.control}
      render={({ field, fieldState }) => (
        <Field orientation="horizontal" data-invalid={fieldState.invalid}>
          <Switch
            id={`target-${kebab(name)}`}
            aria-invalid={fieldState.invalid}
            checked={field.value}
            onCheckedChange={field.onChange}
          />
          <FieldLabel htmlFor={`target-${kebab(name)}`} className="font-normal">
            {t(name)}
          </FieldLabel>
        </Field>
      )}
    />
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("createTitle")}</DialogTitle>
          <DialogDescription>{t("createDescription")}</DialogDescription>
        </DialogHeader>
        <div className="-mx-6 min-h-0 overflow-y-auto px-6 flex flex-col gap-4">
          {canImport && (
            <div
              role="group"
              aria-label={tImport("sourceLabel")}
              className="flex gap-2"
            >
              {(["project", "import"] as const).map((option) => (
                <Button
                  key={option}
                  type="button"
                  size="sm"
                  variant={source === option ? "default" : "outline"}
                  aria-pressed={source === option}
                  onClick={() => setSource(option)}
                >
                  {tImport(
                    option === "project" ? "sourceProjects" : "sourceImport"
                  )}
                </Button>
              ))}
            </div>
          )}
          {importBlocked && (
            <p className="text-sm text-muted-foreground">
              {tImport("noConnections")}
            </p>
          )}
          {importing && (
            <ImportRepositoryStep
              environmentId={environment.id}
              connections={importConnections}
              targetedKeys={targetedKeys}
              onImported={continueWith}
            />
          )}
          <form
            id={FORM_ID}
            onSubmit={form.handleSubmit(onSubmit)}
            className={importing ? "hidden" : undefined}
          >
            <FieldGroup>
              {failed ? (
                <div className="flex flex-col items-start gap-2">
                  <p role="alert" className="text-sm text-destructive">
                    {t("componentsLoadFailed")}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      void sources.refetch();
                      void catalog.refetch();
                    }}
                  >
                    {t("componentsRetry")}
                  </Button>
                </div>
              ) : nothingToPick ? (
                <p className="text-sm text-muted-foreground">{nothingToPick}</p>
              ) : (
                <Controller
                  name="componentKey"
                  control={form.control}
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor="target-component">
                        {t("component")}
                      </FieldLabel>
                      <SearchSelect
                        id="target-component"
                        invalid={fieldState.invalid}
                        value={field.value || null}
                        disabled={loading}
                        options={(components ?? []).map((c) => ({
                          value: c.componentKey,
                          label: c.componentKey,
                          hint: c.repoFullName,
                          disabled: taken.has(c.componentKey),
                        }))}
                        onChange={(value) => {
                          // The branch was picked from the previous
                          // service's repository.
                          if ((value ?? "") !== field.value) {
                            form.setValue("sourceBranch", "");
                          }
                          field.onChange(value ?? "");
                          const picked = components?.find(
                            (c) => c.componentKey === value
                          );
                          if (picked) {
                            form.setValue("kind", componentTargetKind(picked));
                          }
                        }}
                        placeholder={t("componentPlaceholder")}
                      />
                      <FieldDescription>{t("componentHint")}</FieldDescription>
                      <FieldError errors={[fieldState.error]} />
                    </Field>
                  )}
                />
              )}
              <Controller
                name="kind"
                control={form.control}
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel>{t("kind")}</FieldLabel>
                    <RadioGroup
                      aria-label={t("kind")}
                      className="flex flex-wrap gap-4"
                      value={field.value}
                      onValueChange={(value) => {
                        field.onChange(value);
                        form.clearErrors();
                      }}
                    >
                      {TARGET_KINDS.map((option) => (
                        <label
                          key={option}
                          htmlFor={`target-kind-${option}`}
                          className="flex items-center gap-2 text-sm"
                        >
                          <RadioGroupItem
                            value={option}
                            id={`target-kind-${option}`}
                          />
                          {t(kindLabelKey(option))}
                        </label>
                      ))}
                    </RadioGroup>
                    <FieldError errors={[fieldState.error]} />
                  </Field>
                )}
              />
              <Controller
                name="serverId"
                control={form.control}
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor="target-server">
                      {t("server")}
                    </FieldLabel>
                    <SearchSelect
                      id="target-server"
                      invalid={fieldState.invalid}
                      value={field.value || null}
                      onChange={(value) => field.onChange(value ?? "")}
                      options={servers.map((server) => ({
                        value: server.id,
                        label: server.name,
                      }))}
                      placeholder={t("serverPlaceholder")}
                    />
                    <FieldDescription>{t("serverHint")}</FieldDescription>
                    <FieldError errors={[fieldState.error]} />
                  </Field>
                )}
              />
              <Controller
                name="sourceBranch"
                control={form.control}
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor="target-source-branch">
                      {t("sourceBranch")}
                    </FieldLabel>
                    <BranchCombobox
                      id="target-source-branch"
                      invalid={fieldState.invalid}
                      source={
                        pickedComponent
                          ? {
                              connectionId: pickedComponent.ciConnectionId,
                              repoFullName: pickedComponent.repoFullName,
                              projectId: environment.projectId,
                            }
                          : null
                      }
                      value={field.value}
                      onChange={field.onChange}
                    />
                    <FieldDescription>{t("sourceBranchHint")}</FieldDescription>
                    <FieldError errors={[fieldState.error]} />
                  </Field>
                )}
              />
              {text(
                "deployDir",
                {
                  placeholder:
                    kind === "static" ? "/var/www/app" : "/opt/acme-accounting",
                },
                deployDirCopy(kind)
              )}
              {kind === "compose" && (
                <>
                  {text("services", { placeholder: "backend, frontend" })}
                  {text("tagVariable")}
                  {text("preStartCommand")}
                </>
              )}
              {kind === "jar" && (
                <>
                  {text("jarName", { placeholder: "core-web-service.jar" })}
                  {text("systemdUnit", { placeholder: "core-web" })}
                </>
              )}
              {kind !== "static" &&
                text("healthUrl", {
                  inputMode: "url",
                  placeholder: "http://localhost:8080/health",
                })}
              {text("healthTimeoutSeconds", { inputMode: "numeric" })}
              {toggle("autoDeploy")}
              {kind === "compose" && toggle("backupBeforeDeploy")}
            </FieldGroup>
          </form>
        </div>
        <DialogFooter className={importing ? "hidden" : undefined}>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            {tCommon("cancel")}
          </Button>
          <Button
            type="submit"
            form={FORM_ID}
            disabled={cannotAdd || form.formState.isSubmitting}
          >
            {t("create")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
