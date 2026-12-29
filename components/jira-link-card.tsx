import { zodResolver } from "@hookform/resolvers/zod";
import {
  CircleCheck,
  CircleExclamationPoint,
  LinkBroken,
  RefreshCw,
} from "lucide-react";
import { useEffect, useState, useTransition } from "react";
import { Controller, useForm } from "react-hook-form";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { z } from "zod";
import { AdvancedOptions } from "@/components/advanced-options";
import { useDialog } from "@/components/dialog-provider";
import { SearchSelect } from "@/components/search-select";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import type {
  IssueStatus,
  JiraStatusMapEntry,
  SafeJiraConnection as SafeJiraConnectionRow,
} from "@/lib/db/schema";
import { DATE_TIME } from "@/lib/format-date";
import type { Serialized } from "@/web/api/client";
import {
  type getJiraAttachmentCopy,
  type getJiraLink,
  importJiraHistory,
  refreshJiraStatusMap,
  saveJiraLink,
  syncJiraProjectNow,
  unlinkJiraProject,
} from "@/web/api/jira";

// The API's wire shapes: dates arrive as ISO strings.
type SafeJiraConnection = Serialized<SafeJiraConnectionRow>;
type JiraLinkWithConnection = NonNullable<
  Awaited<ReturnType<typeof getJiraLink>>
>;
type JiraAttachmentCopy = Awaited<ReturnType<typeof getJiraAttachmentCopy>>;

// Save and Unlink stay focusable while loading, so closing the dialog they
// open gives the focus back. That sets aria-disabled, not disabled, which the
// button's own disabled styles don't cover. The button ignores clicks itself:
// with pointer-events-none a double click's second press would reach the page
// behind it and take the focus away.
const LOADING_CLASS = "aria-disabled:opacity-50";

/**
 * The Jira tab of project settings: bind this project to a Jira project, and
 * drive the sweep from there.
 *
 * Every button here only *queues* work — the sweep runs on the worker, so the
 * card reports the last recorded outcome rather than pretending to be live.
 */
export function JiraLinkCard({
  projectId,
  connections,
  link,
  attachments,
  onReloadAttachments,
}: {
  projectId: string;
  connections: SafeJiraConnection[];
  link: JiraLinkWithConnection | null;
  attachments: JiraAttachmentCopy;
  /** Read the attachment counts again, past the cache. */
  onReloadAttachments: () => Promise<JiraAttachmentCopy>;
}) {
  const t = useTranslations("jiraLink");
  const tCommon = useTranslations("common");
  const dialog = useDialog();
  const format = useFormatter();
  const [isPending, startTransition] = useTransition();
  // From the click on Unlink until its dialog is answered.
  const [isUnlinkAsked, setIsUnlinkAsked] = useState(false);
  const [statusMap, setStatusMap] = useState<JiraStatusMapEntry[]>(
    link?.statusMap ?? []
  );
  // A saved or re-fetched link carries the server's normalized map.
  useEffect(() => {
    setStatusMap(link?.statusMap ?? []);
  }, [link?.statusMap]);

  const schema = z.object({
    connectionId: z.string().min(1, tCommon("required")),
    jiraProjectKey: z
      .string()
      .trim()
      .min(2, tCommon("required"))
      .regex(/^[A-Za-z][A-Za-z0-9_]{1,50}$/, t("keyInvalid")),
    jqlFilter: z.string(),
    enabled: z.boolean(),
    pushEnabled: z.boolean(),
  });

  const form = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: {
      connectionId: link?.connectionId ?? connections[0]?.id ?? "",
      jiraProjectKey: link?.jiraProjectKey ?? "",
      jqlFilter: link?.jqlFilter ?? "",
      enabled: link?.enabled ?? true,
      pushEnabled: link?.pushEnabled ?? false,
    },
  });

  /**
   * The warnings to show before sync stops, or null when every file is known
   * to be stored: none missing, nothing running that could bring in more, and
   * a last sync that saw them all. Syncs and copies run in the background, so
   * this is read again first; when that fails, the dialog says so next to what
   * is known from the screen.
   */
  async function stopWarnings() {
    const fresh = await onReloadAttachments().catch(() => null);
    const { total, stored, running, lastSyncStatus } = fresh ?? attachments;
    const warnings: string[] = [];
    if (total > stored) {
      warnings.push(t("attachmentsWarning", { count: total - stored }));
    }
    if (running) warnings.push(t("runningWarning"));
    if (lastSyncStatus !== "ok") warnings.push(t("lastSyncWarning"));
    if (!fresh || running === null) warnings.push(t("uncheckedWarning"));
    return warnings.length > 0 ? <Paragraphs lines={warnings} /> : null;
  }

  async function onSubmit(values: z.infer<typeof schema>) {
    if (link?.enabled && !values.enabled) {
      const warnings = await stopWarnings();
      if (
        warnings &&
        !(await dialog.confirm({
          title: t("disableTitle"),
          description: warnings,
          confirmText: t("save"),
          cancelText: tCommon("cancel"),
        }))
      ) {
        return;
      }
    }
    const result = await saveJiraLink({
      projectId,
      connectionId: values.connectionId,
      jiraProjectKey: values.jiraProjectKey.trim().toUpperCase(),
      jqlFilter:
        values.jqlFilter.trim().length > 0 ? values.jqlFilter.trim() : null,
      enabled: values.enabled,
      pushEnabled: values.pushEnabled,
      statusMap: statusMap.map(({ id, status, isDefault }) => ({
        id,
        status,
        isDefault,
      })),
    });
    if (!result.success) {
      toast.error(result.message);
      return;
    }
    toast.success(result.message ?? "");
  }

  function onSync(full: boolean) {
    startTransition(async () => {
      const result = await syncJiraProjectNow(projectId, full);
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      toast.success(result.message ?? "");
    });
  }

  function onImportHistory() {
    startTransition(async () => {
      const result = await importJiraHistory(projectId);
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      toast.success(result.message ?? "");
    });
  }

  function onRefreshStatusMap() {
    startTransition(async () => {
      const result = await refreshJiraStatusMap(projectId);
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      setStatusMap(result.data);
    });
  }

  async function onUnlink() {
    setIsUnlinkAsked(true);
    const warnings = await stopWarnings();
    const ok = await dialog.confirm({
      title: t("unlinkTitle"),
      description: (
        <>
          {t("unlinkDescription")}
          {warnings && <span className="mt-2 block">{warnings}</span>}
        </>
      ),
      confirmText: t("unlink"),
      cancelText: tCommon("cancel"),
    });
    setIsUnlinkAsked(false);
    if (!ok) return;
    startTransition(async () => {
      const result = await unlinkJiraProject(projectId);
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      toast.success(result.message ?? "");
    });
  }

  if (connections.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">{t("noConnections")}</p>
    );
  }

  const loading = form.formState.isSubmitting || isPending || isUnlinkAsked;

  return (
    <div className="flex flex-col gap-6">
      {link && (
        <SyncStatus
          link={link}
          attachments={attachments}
          t={t}
          format={format}
        />
      )}

      <form onSubmit={form.handleSubmit(onSubmit)}>
        <FieldGroup>
          <Controller
            name="connectionId"
            control={form.control}
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid}>
                <FieldLabel htmlFor="jira-link-connection-id">
                  {t("connection")}
                </FieldLabel>
                <SearchSelect
                  id="jira-link-connection-id"
                  invalid={fieldState.invalid}
                  value={field.value || null}
                  onChange={(v) => field.onChange(v ?? "")}
                  options={connections.map((connection) => ({
                    value: connection.id,
                    label: connection.name,
                  }))}
                  placeholder={t("connectionPlaceholder")}
                />
                <FieldError errors={[fieldState.error]} />
              </Field>
            )}
          />
          <Controller
            name="jiraProjectKey"
            control={form.control}
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid}>
                <FieldLabel htmlFor="jira-link-jira-project-key">
                  {t("projectKey")}
                </FieldLabel>
                <Input
                  placeholder="CMEM"
                  className="font-mono"
                  {...field}
                  id="jira-link-jira-project-key"
                  aria-invalid={fieldState.invalid}
                />
                <FieldDescription>
                  {t("projectKeyDescription")}
                </FieldDescription>
                <FieldError errors={[fieldState.error]} />
              </Field>
            )}
          />
          <Controller
            name="jqlFilter"
            control={form.control}
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid}>
                <FieldLabel htmlFor="jira-link-jql-filter">
                  {t("jqlFilter")}
                </FieldLabel>
                <Input
                  placeholder="labels = menara"
                  className="font-mono"
                  {...field}
                  id="jira-link-jql-filter"
                  aria-invalid={fieldState.invalid}
                />
                <FieldDescription>{t("jqlFilterDescription")}</FieldDescription>
                <FieldError errors={[fieldState.error]} />
              </Field>
            )}
          />
          <Controller
            name="enabled"
            control={form.control}
            render={({ field, fieldState }) => (
              <Field
                orientation="horizontal"
                data-invalid={fieldState.invalid}
                className="items-center justify-between gap-4"
              >
                <FieldContent>
                  <FieldLabel htmlFor="jira-link-enabled">
                    {t("enabled")}
                  </FieldLabel>
                  <FieldDescription>{t("enabledDescription")}</FieldDescription>
                </FieldContent>
                <Switch
                  id="jira-link-enabled"
                  aria-invalid={fieldState.invalid}
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </Field>
            )}
          />
          <Controller
            name="pushEnabled"
            control={form.control}
            render={({ field, fieldState }) => (
              <Field
                orientation="horizontal"
                data-invalid={fieldState.invalid}
                className="items-center justify-between gap-4"
              >
                <FieldContent>
                  <FieldLabel htmlFor="jira-link-push-enabled">
                    {t("pushEnabled")}
                  </FieldLabel>
                  <FieldDescription>
                    {t("pushEnabledDescription")}
                  </FieldDescription>
                </FieldContent>
                <Switch
                  id="jira-link-push-enabled"
                  aria-invalid={fieldState.invalid}
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </Field>
            )}
          />

          {link && (
            <StatusMapEditor
              rows={statusMap}
              onChange={setStatusMap}
              onRefresh={onRefreshStatusMap}
              disabled={loading}
            />
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <div className="flex flex-wrap gap-2">
              {link && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onSync(false)}
                    disabled={loading}
                  >
                    <RefreshCw className="size-4" />
                    {t("syncNow")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onSync(true)}
                    disabled={loading}
                  >
                    {t("fullResync")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onImportHistory}
                    disabled={loading}
                  >
                    {t("importHistory")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={onUnlink}
                    disabled={loading}
                    focusableWhenDisabled
                    className={`text-destructive ${LOADING_CLASS}`}
                  >
                    <LinkBroken className="size-4" />
                    {t("unlink")}
                  </Button>
                </>
              )}
            </div>
            <Button
              type="submit"
              disabled={loading}
              focusableWhenDisabled
              className={LOADING_CLASS}
            >
              {loading ? <Spinner aria-hidden /> : null}
              {link ? t("save") : t("link")}
            </Button>
          </div>
        </FieldGroup>
      </form>
    </div>
  );
}

/** Lines of a dialog description, which is a paragraph itself. */
function Paragraphs({ lines }: { lines: string[] }) {
  return lines.map((line) => (
    <span key={line} className="block not-first:mt-2">
      {line}
    </span>
  ));
}

const MENARA_STATUSES: IssueStatus[] = [
  "open",
  "in_progress",
  "resolved",
  "closed",
];

const CATEGORY_DOT: Record<string, string> = {
  new: "bg-muted-foreground",
  indeterminate: "bg-amber-500",
  done: "bg-success",
};

/**
 * Per-link Jira status -> Menara status table. Each Menara status has exactly
 * one default row: the Jira status a push to that status transitions into.
 */
function StatusMapEditor({
  rows,
  onChange,
  onRefresh,
  disabled,
}: {
  rows: JiraStatusMapEntry[];
  onChange: (rows: JiraStatusMapEntry[]) => void;
  onRefresh: () => void;
  disabled: boolean;
}) {
  const t = useTranslations("jiraLink.statusMap");
  const tStatus = useTranslations("issues.status");

  function setStatus(id: string, status: IssueStatus) {
    const next = rows.map((row) =>
      row.id === id ? { ...row, status, isDefault: false } : { ...row }
    );
    // A status left without a default (or a moved row joining an empty one)
    // takes its first row; the server re-elects the same way.
    for (const s of new Set(next.map((row) => row.status))) {
      const group = next.filter((row) => row.status === s);
      if (!group.some((row) => row.isDefault) && group[0])
        group[0].isDefault = true;
    }
    onChange(next);
  }

  function setDefault(id: string) {
    const status = rows.find((row) => row.id === id)?.status;
    onChange(
      rows.map((row) =>
        row.status === status ? { ...row, isDefault: row.id === id } : row
      )
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t("title")}</h3>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRefresh}
          disabled={disabled}
        >
          <RefreshCw className="size-4" />
          {t("refresh")}
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-[1fr_9rem_4rem] items-center gap-2 text-xs text-muted-foreground">
            <span>{t("jiraStatus")}</span>
            <span>{t("menaraStatus")}</span>
            <span>{t("default")}</span>
          </div>
          {rows.map((row) => (
            <div
              key={row.id}
              data-slot="status-map-row"
              data-id={row.id}
              className="grid grid-cols-[1fr_9rem_4rem] items-center gap-2"
            >
              <span className="flex min-w-0 items-center gap-2 text-sm">
                <span
                  className={`size-2 shrink-0 rounded-full ${CATEGORY_DOT[row.category] ?? "bg-muted-foreground"}`}
                />
                <span className="truncate">{row.name}</span>
              </span>
              <Select
                value={row.status}
                onValueChange={(v) => v && setStatus(row.id, v as IssueStatus)}
                disabled={disabled}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={`${row.name}: ${t("menaraStatus")}`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MENARA_STATUSES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {tStatus(s)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <RadioGroup
                value={row.isDefault ? row.id : ""}
                onValueChange={() => setDefault(row.id)}
                disabled={disabled}
                className="w-auto"
              >
                <RadioGroupItem
                  value={row.id}
                  aria-label={`${row.name}: ${t("default")}`}
                />
              </RadioGroup>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Last recorded sweep outcome. `null` status = linked but never swept yet. */
function SyncStatus({
  link,
  attachments,
  t,
  format,
}: {
  link: JiraLinkWithConnection;
  attachments: JiraAttachmentCopy;
  t: (key: string, values?: Record<string, string>) => string;
  format: ReturnType<typeof useFormatter>;
}) {
  const failed = link.lastSyncStatus === "failed";
  const partial = link.lastSyncStatus === "partial";
  const remoteUrl = `${link.connection.baseUrl}/browse/${link.jiraProjectKey}`;

  return (
    <div className="rounded-lg border bg-muted/40 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {failed || partial ? (
          <CircleExclamationPoint
            className={
              failed
                ? "size-4 text-destructive"
                : "size-4 text-amber-600 dark:text-amber-500"
            }
          />
        ) : (
          <CircleCheck className="size-4 text-success" />
        )}
        <span className="font-medium">
          {t(`status_${link.lastSyncStatus ?? "pending"}`)}
        </span>
        {link.lastSyncAt && (
          <span className="text-muted-foreground">
            · {format.dateTime(new Date(link.lastSyncAt), DATE_TIME)}
          </span>
        )}
        <a
          className="ml-auto text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          href={remoteUrl}
          target="_blank"
          rel="noreferrer noopener"
        >
          {link.jiraProjectKey} ↗
        </a>
      </div>
      {link.lastSyncError && (
        <p className="mt-2 break-all font-mono text-sm text-destructive">
          {link.lastSyncError}
        </p>
      )}
      {attachments.total > 0 && <StoredAttachments {...attachments} />}
      {attachments.running && (
        <p className="mt-2 flex items-center gap-2 text-muted-foreground">
          <Spinner aria-hidden />
          {t("syncRunning")}
        </p>
      )}
    </div>
  );
}

/** How many mirrored files Menara stores, and which ones are missing. */
function StoredAttachments({ total, stored, missing }: JiraAttachmentCopy) {
  const t = useTranslations("jiraLink");
  const unlisted = total - stored - missing.length;
  return (
    <div className="mt-2 flex flex-col gap-2">
      <p className="text-muted-foreground">
        {t("attachmentsStored", { stored, total })}
      </p>
      {missing.length > 0 && (
        <AdvancedOptions label={t("attachmentsMissing")}>
          <ul className="flex max-h-60 flex-col gap-1 overflow-y-auto">
            {missing.map(({ issueKey, filename }, index) => (
              // One issue can hold two files of the same name.
              <li key={`${index}-${issueKey}`} className="flex gap-2">
                <span className="shrink-0 font-mono">{issueKey}</span>
                <bdi className="min-w-0 break-words">{filename}</bdi>
              </li>
            ))}
            {unlisted > 0 && (
              <li className="text-muted-foreground">
                {t("attachmentsMore", { count: unlisted })}
              </li>
            )}
          </ul>
        </AdvancedOptions>
      )}
    </div>
  );
}
