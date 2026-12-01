import { useQuery } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { Controller, useWatch } from "react-hook-form";
import { useTranslations } from "use-intl";
import { AdvancedOptions } from "@/components/advanced-options";
import { PersonPicker } from "@/components/person-picker";
import { SearchSelect } from "@/components/search-select";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Link } from "@/i18n/navigation";
import { listAssignableUsersQuery } from "@/web/api/users";
import { useEnvSlugCheck } from "../use-env-slug-check";
import { Hint, SaveButton } from "./fields";
import {
  ENV_KINDS,
  type SettingsEnvironment,
  type SettingsProject,
  useSettingsFormContext,
} from "./settings-form";

// Sentinels for the "unspecified" options (a Select can't hold "").
const KIND_NONE = "__none";

/**
 * Name, kind, owner and URL. With a domain the URL is derived from it and
 * read-only; without one it is editable under Advanced options, next to the
 * slug and the project.
 */
export function GeneralTab({
  environment,
  domainUrl,
  projects,
  projectKey,
  canDuplicate,
  onSave,
  dangerZone,
}: {
  environment: SettingsEnvironment;
  // The address of the environment's domain; null without one.
  domainUrl: string | null;
  projects: SettingsProject[];
  projectKey: string;
  canDuplicate: boolean;
  onSave: () => Promise<void>;
  // Rendered last: removing the environment ends the General settings, as
  // on GitHub or Vercel, instead of being a tab of its own.
  dangerZone?: ReactNode;
}) {
  const t = useTranslations("environmentForm");
  const tSettings = useTranslations("environmentSettings");
  const tKinds = useTranslations("environmentKinds");
  const tErrors = useTranslations("actionErrors");
  const form = useSettingsFormContext();
  const hasDomain = domainUrl !== null;
  const { errors } = form.formState;

  // Owner candidates: whoever can be assigned issues in the selected project.
  // The stored owner stays while the project is unchanged, even one
  // deactivated since (not in the list, so added here).
  const projectId = useWatch({ control: form.control, name: "projectId" });
  const ownerId = useWatch({ control: form.control, name: "ownerId" });
  const eligibleOwners = useQuery({
    ...listAssignableUsersQuery(projectId),
    enabled: !!projectId,
  }).data;
  const extraOwner =
    projectId === environment.projectId ? environment.owner : null;
  const ownerOptions = [
    ...(eligibleOwners ?? []).map((u) => ({ ...u, banned: false })),
    ...(extraOwner && !eligibleOwners?.some((u) => u.id === extraOwner.id)
      ? [extraOwner]
      : []),
  ];

  // Picking another project drops an owner who isn't eligible there, once
  // that project's list has loaded.
  useEffect(() => {
    if (!eligibleOwners || !ownerId || ownerId === extraOwner?.id) return;
    if (!eligibleOwners.some((u) => u.id === ownerId)) {
      form.setValue("ownerId", "", { shouldDirty: true });
    }
  }, [eligibleOwners, ownerId, extraOwner?.id, form]);

  // The URL name: checked live once changed, in the project it will be in.
  const slug = useWatch({ control: form.control, name: "slug" });
  const slugChanged = slug !== environment.slug;
  const slugProjectKey =
    projects.find((p) => p.id === projectId)?.key ?? projectKey;
  const slugCheck = useEnvSlugCheck(
    projectId,
    slugChanged || projectId !== environment.projectId ? slug : null,
    environment.id
  );

  // With a domain the server keeps the URL at the domain's address, so the
  // derived address is shown (also for a URL never stored).
  const derivedUrl = (
    <div className="flex flex-col gap-2">
      <Label htmlFor="env-url">{t("url")}</Label>
      <Input
        id="env-url"
        className="font-mono"
        value={domainUrl ?? ""}
        disabled
        readOnly
      />
      <Hint>{tSettings("urlFromDomain")}</Hint>
    </div>
  );
  const urlField = (
    <Controller
      name="url"
      control={form.control}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid}>
          <FieldLabel htmlFor="env-url">{t("url")}</FieldLabel>
          <Input
            type="url"
            inputMode="url"
            className="font-mono"
            placeholder="https://app.example.com"
            {...field}
            id="env-url"
            aria-invalid={fieldState.invalid}
          />
          <Hint>{t("urlHint")}</Hint>
          <FieldError errors={[fieldState.error]} />
        </Field>
      )}
    />
  );

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardContent>
          <form onSubmit={form.handleSubmit(onSave)}>
            <FieldGroup>
              <Controller
                name="name"
                control={form.control}
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor="env-name">{t("name")}</FieldLabel>
                    <Input
                      placeholder={t("namePlaceholder")}
                      {...field}
                      id="env-name"
                      aria-invalid={fieldState.invalid}
                    />
                    <FieldError errors={[fieldState.error]} />
                  </Field>
                )}
              />
              <div className="grid gap-4 sm:grid-cols-2">
                <Controller
                  name="kind"
                  control={form.control}
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor="env-kind">{t("kind")}</FieldLabel>
                      <Select
                        value={field.value || KIND_NONE}
                        onValueChange={(v) =>
                          field.onChange(!v || v === KIND_NONE ? "" : v)
                        }
                      >
                        <SelectTrigger
                          id="env-kind"
                          aria-invalid={fieldState.invalid}
                          className="w-full"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={KIND_NONE}>
                            {t("kindNone")}
                          </SelectItem>
                          {ENV_KINDS.map((k) => (
                            <SelectItem key={k} value={k}>
                              {tKinds(k)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Hint>{t("kindHint")}</Hint>
                      <FieldError errors={[fieldState.error]} />
                    </Field>
                  )}
                />
                <Controller
                  name="ownerId"
                  control={form.control}
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor="env-owner">{t("owner")}</FieldLabel>
                      <PersonPicker
                        id="env-owner"
                        aria-invalid={fieldState.invalid}
                        people={ownerOptions}
                        value={field.value || null}
                        onChange={(id) => field.onChange(id ?? "")}
                        noneLabel={t("ownerNone")}
                      />
                      <Hint>{t("ownerHint")}</Hint>
                      <FieldError errors={[fieldState.error]} />
                    </Field>
                  )}
                />
              </div>
              {hasDomain && derivedUrl}

              <AdvancedOptions
                attempt={form.formState.submitCount}
                invalid={
                  !!(
                    errors.projectId ||
                    errors.slug ||
                    (!hasDomain && errors.url)
                  )
                }
              >
                <Controller
                  name="slug"
                  control={form.control}
                  render={({ field, fieldState }) => {
                    const error =
                      fieldState.error ??
                      (slugCheck.code
                        ? { message: tErrors(slugCheck.code) }
                        : undefined);
                    return (
                      <Field data-invalid={!!error}>
                        <FieldLabel htmlFor="env-slug">
                          {tSettings("slug")}
                        </FieldLabel>
                        {/* A path reads left to right in every locale. */}
                        <InputGroup dir="ltr">
                          <InputGroupAddon>
                            <InputGroupText className="font-mono">
                              /{slugProjectKey}/
                            </InputGroupText>
                          </InputGroupAddon>
                          <InputGroupInput
                            {...field}
                            id="env-slug"
                            className="font-mono"
                            autoComplete="off"
                            spellCheck={false}
                            aria-invalid={!!error}
                            onChange={(e) =>
                              field.onChange(
                                e.target.value.trim().toLowerCase()
                              )
                            }
                          />
                        </InputGroup>
                        <Hint>
                          {slugChanged
                            ? tSettings.rich("slugPreview", {
                                path: `/${slugProjectKey}/${slug}`,
                                // Isolated, so Arabic doesn't reorder the path.
                                ltr: (chunks) => (
                                  <bdi dir="ltr" className="font-mono">
                                    {chunks}
                                  </bdi>
                                ),
                              })
                            : tSettings("slugHint")}
                        </Hint>
                        <FieldError errors={[error]} />
                      </Field>
                    );
                  }}
                />
                {!hasDomain && urlField}
                <Controller
                  name="projectId"
                  control={form.control}
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor="env-project">
                        {t("project")}
                      </FieldLabel>
                      <SearchSelect
                        id="env-project"
                        invalid={fieldState.invalid}
                        value={field.value || null}
                        onChange={(v) => field.onChange(v ?? "")}
                        options={projects.map((p) => ({
                          value: p.id,
                          label: p.name,
                          hint: p.key,
                        }))}
                        placeholder={t("pickProject")}
                      />
                      <FieldError errors={[fieldState.error]} />
                    </Field>
                  )}
                />
              </AdvancedOptions>

              <SaveButton />
            </FieldGroup>
          </form>
        </CardContent>
      </Card>

      {canDuplicate && (
        <Card>
          <CardHeader>
            <CardTitle>{tSettings("duplicateTitle")}</CardTitle>
            <CardDescription>
              {tSettings("duplicateDescription")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button
              render={
                <Link
                  href={`/${projectKey}/environments/new?from=${environment.id}`}
                />
              }
              nativeButton={false}
              variant="outline"
            >
              <Copy data-icon="inline-start" />
              {tSettings("duplicateButton")}
            </Button>
          </CardContent>
        </Card>
      )}

      {dangerZone}
    </div>
  );
}
