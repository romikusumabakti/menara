import { Plus } from "lucide-react";
import { useState } from "react";
import { Controller, useWatch } from "react-hook-form";
import { useTranslations } from "use-intl";
import { AdvancedOptions } from "@/components/advanced-options";
import { BranchCombobox } from "@/components/branch-combobox";
import { useProjectCan } from "@/components/project-role";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  deployDirCopy,
  kindLabelKey,
  TargetFormDialog,
} from "../deploys/target-form-dialog";
import { EnvFileManagedSwitch } from "./env-file-managed-switch";
import { EnumSelect, Hint, SaveButton, ServerSelect } from "./fields";
import {
  ownsContainerDb,
  SERVICE_TYPES,
  type ServerOption,
  type SettingsEnvironment,
  type SettingsTarget,
  useSettingsFormContext,
} from "./settings-form";

type TextField =
  | "deployDir"
  | "jarName"
  | "systemdUnit"
  | "services"
  | "tagVariable"
  | "preStartCommand"
  | "healthUrl"
  | "healthTimeoutSeconds";

/**
 * Per repo its branch and auto-deploy, Add target, and the environment's one
 * server. Advanced options hold the rest of each deploy target, the services'
 * own servers, types and names, and the managed `.env` switch. The add-target
 * dialog is controlled by the caller when `adding` is given (`?add=target`).
 *
 * The server can be changed by an engineer only before the first deploy
 * (server/services/environments#updateEnvironment); org server:manage may
 * always change it and is the only one to edit the services themselves.
 */
export function SourceDeployTab({
  environment,
  servers,
  canManageServers,
  deployed,
  adding: controlledAdding,
  onAddingChange,
  onSave,
}: {
  environment: SettingsEnvironment;
  servers: ServerOption[];
  canManageServers: boolean;
  // The environment has a deployment (any target, any status).
  deployed: boolean;
  adding?: boolean;
  onAddingChange?: (open: boolean) => void;
  onSave: () => Promise<void>;
}) {
  const t = useTranslations("environmentSettings");
  const tForm = useTranslations("environmentForm");
  const tTarget = useTranslations("deploys.form");
  const tDeploys = useTranslations("deploys");
  const tEnums = useTranslations("dashboard");
  const form = useSettingsFormContext();
  const { errors } = form.formState;
  const canConfigure = useProjectCan({ deploy: ["configure"] });
  const [ownAdding, setOwnAdding] = useState(false);
  const adding = canConfigure && (controlledAdding ?? ownAdding);
  function setAdding(open: boolean) {
    setOwnAdding(open);
    onAddingChange?.(open);
  }

  const targets = useWatch({ control: form.control, name: "targets" });
  const [backendServerId, frontendServerId, dbServerId] = useWatch({
    control: form.control,
    name: ["backendServerId", "frontendServerId", "dbServerId"],
  });
  const [hasFrontend, hasDatabase, dbKind] = useWatch({
    control: form.control,
    name: ["hasFrontend", "hasDatabase", "dbKind"],
  });
  // "This environment runs on this server": the picker binds the app's
  // services, the deploy targets and an own-container database. A shared
  // database stays with its host, so its server is never moved.
  const ownDb = ownsContainerDb({ hasDatabase, dbKind });
  const sharedDb = hasDatabase && dbKind === "shared";
  const appServers = [
    backendServerId,
    ...(hasFrontend ? [frontendServerId] : []),
    ...(ownDb ? [dbServerId] : []),
  ].filter((id) => id !== "");
  const mixed = new Set(appServers).size > 1;
  const locked = deployed && !canManageServers;
  const savedServerId = form.formState.defaultValues?.backendServerId ?? "";
  // Moving the app away from its shared database's host would break the
  // setup: the save is blocked until the server is put back.
  const sharedDbElsewhere =
    sharedDb &&
    backendServerId !== savedServerId &&
    backendServerId !== dbServerId;
  // Engineers are not offered that move at all.
  const pickerServers =
    sharedDb && !canManageServers
      ? servers.filter((s) => s.id === savedServerId || s.id === dbServerId)
      : servers;
  const names = new Map(servers.map((s) => [s.id, s.name]));
  // A target deploys to one of the servers the services run on (a shared
  // database's server comes from its host and is not one of them here).
  const ownsDbServer = hasDatabase && dbKind !== "shared";
  const targetServers = [
    ...new Set([
      ...appServers,
      ...(ownsDbServer && dbServerId ? [dbServerId] : []),
    ]),
  ].map((id) => ({ id, name: names.get(id) ?? id }));

  function onServer(serverId: string) {
    const opts = { shouldDirty: true } as const;
    form.setValue("backendServerId", serverId, opts);
    if (hasFrontend) form.setValue("frontendServerId", serverId, opts);
    if (ownDb) form.setValue("dbServerId", serverId, opts);
    for (const index of targets.keys()) {
      form.setValue(`targets.${index}.serverId`, serverId, opts);
    }
  }

  const kebab = (name: string) =>
    name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

  const targetText = (
    index: number,
    name: TextField,
    props: React.ComponentProps<typeof Input> = {},
    copy: string = name
  ) => (
    <Controller
      name={`targets.${index}.${name}`}
      control={form.control}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid}>
          <FieldLabel htmlFor={`env-target-${index}-${kebab(name)}`}>
            {tTarget(copy as "deployDir")}
          </FieldLabel>
          <Input
            autoComplete="off"
            spellCheck={false}
            disabled={!canConfigure}
            {...field}
            id={`env-target-${index}-${kebab(name)}`}
            aria-invalid={fieldState.invalid}
            {...props}
          />
          <Hint>{tTarget(`${copy}Hint` as "deployDirHint")}</Hint>
          <FieldError errors={[fieldState.error]} />
        </Field>
      )}
    />
  );

  // Picked from the target's repository, listed for this environment's project.
  const targetBranch = (index: number, target: SettingsTarget) => (
    <Controller
      name={`targets.${index}.sourceBranch`}
      control={form.control}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid}>
          <FieldLabel htmlFor={`env-target-${index}-source-branch`}>
            {tTarget("sourceBranch")}
          </FieldLabel>
          <BranchCombobox
            id={`env-target-${index}-source-branch`}
            invalid={fieldState.invalid}
            disabled={!canConfigure}
            source={
              target.ciConnectionId && target.repoFullName
                ? {
                    connectionId: target.ciConnectionId,
                    repoFullName: target.repoFullName,
                    projectId: environment.projectId,
                  }
                : null
            }
            value={field.value}
            onChange={field.onChange}
          />
          <Hint>{tTarget("sourceBranchHint")}</Hint>
          <FieldError errors={[fieldState.error]} />
        </Field>
      )}
    />
  );

  const targetSwitch = (
    index: number,
    name: "autoDeploy" | "backupBeforeDeploy"
  ) => (
    <Controller
      name={`targets.${index}.${name}`}
      control={form.control}
      render={({ field, fieldState }) => (
        <Field orientation="horizontal" data-invalid={fieldState.invalid}>
          <Switch
            id={`env-target-${index}-${kebab(name)}`}
            aria-invalid={fieldState.invalid}
            checked={field.value}
            onCheckedChange={field.onChange}
            disabled={!canConfigure}
          />
          <FieldLabel
            htmlFor={`env-target-${index}-${kebab(name)}`}
            className="font-normal"
          >
            {tTarget(name)}
          </FieldLabel>
        </Field>
      )}
    />
  );

  const service = (role: "backend" | "frontend") => (
    <FieldGroup className="grid gap-4 sm:grid-cols-2">
      <Controller
        name={`${role}ServerId`}
        control={form.control}
        render={({ field, fieldState }) => (
          <Field className="sm:col-span-2" data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={`server-${role}`}>
              {tForm("server")}
            </FieldLabel>
            <ServerSelect
              id={`server-${role}`}
              value={field.value}
              onChange={field.onChange}
              servers={servers}
              disabled={!canManageServers}
              invalid={fieldState.invalid}
            />
            <FieldError errors={[fieldState.error]} />
          </Field>
        )}
      />
      <Controller
        name={`${role}ServiceType`}
        control={form.control}
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={`env-${role}-service-type`}>
              {tForm("serviceType")}
            </FieldLabel>
            <EnumSelect
              id={`env-${role}-service-type`}
              invalid={fieldState.invalid}
              field={field}
              options={SERVICE_TYPES}
              getLabel={(v) => tEnums(`serviceTypes.${v}`)}
              disabled={!canManageServers}
            />
            <FieldError errors={[fieldState.error]} />
          </Field>
        )}
      />
      <Controller
        name={`${role}ServiceName`}
        control={form.control}
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={`env-${role}-service-name`}>
              {tForm("serviceName")}
            </FieldLabel>
            <Input
              disabled={!canManageServers}
              {...field}
              id={`env-${role}-service-name`}
              aria-invalid={fieldState.invalid}
            />
            <FieldError errors={[fieldState.error]} />
          </Field>
        )}
      />
    </FieldGroup>
  );

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardContent>
          <form
            onSubmit={form.handleSubmit(onSave)}
            className="flex flex-col gap-6"
          >
            {targets.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("noTargets")}</p>
            ) : (
              targets.map((target, index) => (
                <section key={target.id} className="flex flex-col gap-4">
                  <TargetHeading target={target} />
                  {targetBranch(index, target)}
                  {targetSwitch(index, "autoDeploy")}
                </section>
              ))
            )}

            {canConfigure && (
              <div className="flex flex-col items-start gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setAdding(true)}
                >
                  <Plus data-icon="inline-start" />
                  {tDeploys("addTarget")}
                </Button>
                {targets.length > 0 && (
                  <Hint>{tTarget("createDescription")}</Hint>
                )}
              </div>
            )}

            <Field data-invalid={sharedDbElsewhere}>
              <FieldLabel htmlFor="env-server">{tForm("server")}</FieldLabel>
              <ServerSelect
                id="env-server"
                value={mixed ? "" : backendServerId}
                onChange={onServer}
                servers={pickerServers}
                disabled={locked || mixed}
              />
              {sharedDbElsewhere ? (
                <FieldError>{t("serverSharedDbElsewhere")}</FieldError>
              ) : locked ? (
                <FieldDescription>{t("serverLocked")}</FieldDescription>
              ) : mixed ? (
                <FieldDescription>
                  {t(canManageServers ? "serverMixed" : "serverMixedAdminOnly")}
                </FieldDescription>
              ) : (
                <FieldDescription>{t("serverHint")}</FieldDescription>
              )}
            </Field>

            <AdvancedOptions
              attempt={form.formState.submitCount}
              invalid={
                !!(
                  errors.targets ||
                  errors.backendServerId ||
                  errors.backendServiceName ||
                  errors.frontendServerId ||
                  errors.frontendServiceName
                )
              }
            >
              {targets.map((target, index) => (
                <section key={target.id} className="flex flex-col gap-4">
                  <TargetHeading target={target} />
                  <Controller
                    name={`targets.${index}.serverId`}
                    control={form.control}
                    render={({ field, fieldState }) => (
                      <Field data-invalid={fieldState.invalid}>
                        <FieldLabel htmlFor={`target-server-${index}`}>
                          {tTarget("server")}
                        </FieldLabel>
                        <ServerSelect
                          id={`target-server-${index}`}
                          value={field.value}
                          onChange={field.onChange}
                          servers={targetServers}
                          disabled={!canConfigure}
                          invalid={fieldState.invalid}
                        />
                        <Hint>{tTarget("serverHint")}</Hint>
                        <FieldError errors={[fieldState.error]} />
                      </Field>
                    )}
                  />
                  {target.kind !== "compose" && (
                    <p className="flex flex-wrap gap-2 text-sm">
                      <span className="text-muted-foreground">
                        {tTarget("kind")}
                      </span>
                      <span>{tTarget(kindLabelKey(target.kind))}</span>
                    </p>
                  )}
                  {targetText(
                    index,
                    "deployDir",
                    {
                      placeholder:
                        target.kind === "static"
                          ? "/var/www/app"
                          : "/opt/acme-accounting",
                    },
                    deployDirCopy(target.kind)
                  )}
                  {target.kind === "compose" && (
                    <>
                      {targetText(index, "services", {
                        placeholder: "backend, frontend",
                      })}
                      {targetText(index, "tagVariable")}
                    </>
                  )}
                  {target.kind === "jar" && (
                    <>
                      {targetText(index, "jarName", {
                        placeholder: "core-web-service.jar",
                      })}
                      {targetText(index, "systemdUnit", {
                        placeholder: "core-web",
                      })}
                    </>
                  )}
                  {target.kind !== "static" &&
                    targetText(index, "healthUrl", {
                      inputMode: "url",
                      placeholder: "http://localhost:8080/health",
                    })}
                  {targetText(index, "healthTimeoutSeconds", {
                    inputMode: "numeric",
                  })}
                  {target.kind === "compose" && (
                    <>
                      {targetText(index, "preStartCommand")}
                      {targetSwitch(index, "backupBeforeDeploy")}
                    </>
                  )}
                </section>
              ))}

              <section className="flex flex-col gap-4">
                <h3 className="text-sm font-medium">{tForm("backend")}</h3>
                {!canManageServers && <Hint>{tForm("infraReadOnlyHint")}</Hint>}
                {service("backend")}
              </section>

              <section className="flex flex-col gap-4">
                <h3 className="text-sm font-medium">{tForm("frontend")}</h3>
                <Controller
                  name="hasFrontend"
                  control={form.control}
                  render={({ field, fieldState }) => (
                    <Field
                      orientation="horizontal"
                      data-invalid={fieldState.invalid}
                    >
                      <Switch
                        id="env-has-frontend"
                        aria-invalid={fieldState.invalid}
                        checked={field.value}
                        onCheckedChange={field.onChange}
                        disabled={!canManageServers}
                      />
                      <FieldContent>
                        <FieldLabel
                          htmlFor="env-has-frontend"
                          className="font-normal"
                        >
                          {tForm("hasFrontend")}
                        </FieldLabel>
                        <Hint>{tForm("hasFrontendHint")}</Hint>
                      </FieldContent>
                    </Field>
                  )}
                />
                {hasFrontend && service("frontend")}
              </section>

              <EnvFileManagedSwitch environment={environment} />
            </AdvancedOptions>

            <SaveButton disabled={sharedDbElsewhere} />
          </form>
        </CardContent>
      </Card>

      <TargetFormDialog
        open={adding}
        onOpenChange={setAdding}
        environment={environment}
        servers={targetServers}
        targetedKeys={targets.map((target) => target.componentKey)}
      />
    </div>
  );
}

// The repository a target deploys, with its component key beside it.
function TargetHeading({ target }: { target: SettingsTarget }) {
  return (
    <h3 className="flex flex-wrap items-baseline gap-2 text-sm font-medium">
      <span className="font-mono">
        {target.repoFullName ?? target.componentKey}
      </span>
      {target.repoFullName && (
        <span className="font-mono text-sm font-normal text-muted-foreground">
          {target.componentKey}
        </span>
      )}
    </h3>
  );
}
