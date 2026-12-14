import { ArchiveArrowUp, TriangleExclamationPoint } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { DatabasePicker } from "@/components/database-picker";
import { useProjectCan } from "@/components/project-role";
import { useEnvPath, useRunToast } from "@/components/run-toasts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  ComboboxValue,
} from "@/components/ui/combobox";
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
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { matchBackupDatabase } from "@/lib/backups/match-database";
import { dbService, findService } from "@/lib/services";
import type { BackupEntry } from "@/lib/types";
import { getBackupList, restoreDatabaseBackup } from "@/web/api/backups";
import type { DatabaseEntry } from "@/web/api/databases";
import type {
  EnvironmentListItem,
  EnvironmentWithServers,
} from "@/web/api/environments";
import { keepsPreviousAsDump } from "./previous-copy";

/**
 * The database one of this environment's backups restores into by default:
 * the one it was taken from (recorded, else read from the file name) when this
 * environment has it; none (the operator picks) when it names a database this
 * environment lacks, or names none and there are several to choose from; the
 * only database when there is one; else the environment's default.
 */
export function restoreTarget(
  backup: Pick<BackupEntry, "name" | "database"> | undefined,
  databases: DatabaseEntry[],
  fallback: string
): string {
  if (!backup) return fallback;
  const name =
    backup.database ??
    matchBackupDatabase(
      backup.name,
      databases.map((d) => d.name)
    );
  if (name === null) {
    if (databases.length > 1) return "";
    return databases[0]?.name ?? fallback;
  }
  return databases.some((d) => d.name === name) ? name : "";
}

/**
 * The default target for a backup from another environment: its database
 * when this environment has one of that name, else this environment's
 * default (the other environment's database names rarely exist here).
 */
function crossEnvironmentTarget(
  backup: Pick<BackupEntry, "database">,
  databases: DatabaseEntry[],
  fallback: string
): string {
  return databases.some((d) => d.name === backup.database)
    ? (backup.database ?? fallback)
    : fallback;
}

/**
 * Restore a backup into one of the environment's databases. The dialog is the
 * confirmation: its Restore button queues the run. Opened from a backup row
 * (`backup` set) it restores that file; without `backup` it is the "another
 * environment" entry and picks the source and the backup first.
 */
export function RestoreDialog({
  open,
  onOpenChange,
  backup,
  ...props
}: {
  environment: EnvironmentWithServers;
  databases: DatabaseEntry[];
  // Other projects sharing this environment's DB engine: the backup sources
  // of the "another environment" entry, the first one preselected.
  sourceEnvironments: EnvironmentListItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  // Row entry: this environment's backup, picker hidden. Absent: the
  // "another environment" entry, source + backup comboboxes shown.
  backup?: BackupEntry;
}) {
  const t = useTranslations("restoreDb");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("dialogTitle")}</DialogTitle>
        </DialogHeader>
        {/* Mounted only while open, so every opening starts from the entry's
            own backup and target; keyed per backup, so reopening with
            another one before the closing dialog unmounts starts afresh. */}
        <RestoreForm
          key={backup?.name ?? "other"}
          {...props}
          backup={backup}
          onDone={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

function RestoreForm({
  environment,
  databases,
  sourceEnvironments,
  backup: rowBackup,
  onDone,
}: {
  environment: EnvironmentWithServers;
  databases: DatabaseEntry[];
  sourceEnvironments: EnvironmentListItem[];
  backup?: BackupEntry;
  onDone: () => void;
}) {
  const t = useTranslations("restoreDb");
  const tCommon = useTranslations("common");
  const canRunOps = useProjectCan({ database: ["restore"] });
  const fallbackDatabase = dbService(environment).dbName ?? "";
  const [value, setValue] = React.useState(rowBackup?.name ?? "");
  const [database, setDatabase] = React.useState(() =>
    restoreTarget(rowBackup, databases, fallbackDatabase)
  );
  const [restartBackend, setRestartBackend] = React.useState(false);
  const runToast = useRunToast();
  const envPath = useEnvPath();
  const [submitting, startTransition] = React.useTransition();

  // Backup source (the "another environment" entry only): the other
  // environments, the first one preselected. Each source's backup list is
  // fetched when it is chosen; switching clears the selected file and target.
  const [sourceEnvironmentId, setSourceEnvironmentId] = React.useState(
    rowBackup ? undefined : sourceEnvironments[0]?.id
  );
  const [sourceBackups, setSourceBackups] = React.useState<BackupEntry[]>([]);
  const [loadingBackups, setLoadingBackups] = React.useState(
    sourceEnvironmentId !== undefined
  );
  const sourceEnvironment =
    sourceEnvironments.find((p) => p.id === sourceEnvironmentId) ?? null;

  React.useEffect(() => {
    if (!sourceEnvironmentId) return;
    let current = true;
    setLoadingBackups(true);
    setSourceBackups([]);
    void (async () => {
      try {
        const res = await getBackupList(sourceEnvironmentId);
        if (!current) return;
        setSourceBackups(res.success ? res.data : []);
        if (!res.success) toast.error(res.error);
      } catch {
        if (!current) return;
        toast.error(tCommon("errorGeneric"));
      } finally {
        if (current) setLoadingBackups(false);
      }
    })();
    return () => {
      current = false;
    };
  }, [sourceEnvironmentId, tCommon]);

  function onSourceChange(nextId: string) {
    if (nextId === sourceEnvironmentId) return;
    setSourceEnvironmentId(nextId);
    setValue("");
    setDatabase("");
    setRestartBackend(false);
  }

  const backup = rowBackup ?? sourceBackups.find((b) => b.name === value);
  // An environment may have no backend service: then there is nothing to
  // restart and the option is not offered.
  const backend = findService(environment, "backend");
  // The database the backend is wired to: restarting it only helps a
  // restore into that one.
  const backendDatabase =
    databases.find((d) => d.isDefault)?.name ?? fallbackDatabase;
  const isDefaultDatabase =
    databases.find((d) => d.name === database)?.isDefault ?? false;
  // Without a known backend database there is nothing to point at: the
  // option keeps its plain hint.
  const restartUnavailable = !isDefaultDatabase && backendDatabase !== "";

  // Restarting the backend only makes sense when restoring the default
  // database (the one the backend is wired to). Drop a stale checked state
  // when the operator switches to a non-default target.
  function onDatabaseChange(next: string) {
    setDatabase(next);
    const nextIsDefault =
      databases.find((d) => d.name === next)?.isDefault ?? false;
    if (!nextIsDefault) setRestartBackend(false);
  }

  function onBackupChange(next: BackupEntry) {
    setValue(next.name);
    onDatabaseChange(crossEnvironmentTarget(next, databases, fallbackDatabase));
  }

  function onRestore() {
    if (!backup || !database) return;
    startTransition(async () => {
      try {
        const { runId } = await restoreDatabaseBackup(environment.id, {
          filename: backup.name,
          restartBackend,
          database,
          sourceEnvironmentId,
        });
        onDone();
        runToast({
          id: runId,
          title: `${t("title")} · ${database}`,
          envPath,
          // The databases (and their previous copies) changed, and with a
          // restart so did the backend's status.
          invalidate: restartBackend
            ? [["databases"], ["services"]]
            : [["databases"]],
        });
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : tCommon("errorGeneric")
        );
      }
    });
  }

  return (
    <>
      <div className="-mx-6 flex min-h-0 flex-col gap-4 overflow-y-auto px-6">
        {backup && database ? (
          <DialogDescription className="font-mono wrap-anywhere">
            {t("dialogSummary", {
              filename: backup.name,
              database,
              environment: environment.name,
            })}
          </DialogDescription>
        ) : null}
        {backup?.note ? (
          <p data-restore-note className="text-sm text-muted-foreground">
            {t.rich("backupNote", {
              note: backup.note,
              label: (chunks) => (
                <span className="font-medium text-foreground">{chunks}</span>
              ),
            })}
          </p>
        ) : null}
        <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          <TriangleExclamationPoint className="size-4 shrink-0 mt-0.5" />
          <p>
            {keepsPreviousAsDump(environment)
              ? t("dangerNoteDump")
              : t("dangerNote")}
          </p>
        </div>
        <FieldGroup>
          {rowBackup ? null : (
            <>
              <Field>
                <FieldLabel htmlFor="restore-source-picker">
                  {t("sourceEnvironmentLabel")}
                </FieldLabel>
                <Combobox
                  autoHighlight
                  items={sourceEnvironments}
                  value={sourceEnvironment}
                  onValueChange={(option) => {
                    if (option) onSourceChange(option.id);
                  }}
                  itemToStringLabel={(option) => option.name}
                  itemToStringValue={(option) => option.id}
                  disabled={submitting}
                >
                  <ComboboxTrigger
                    render={
                      <Button
                        id="restore-source-picker"
                        variant="outline"
                        className="w-full justify-between font-normal"
                      />
                    }
                  >
                    <span className="truncate">{sourceEnvironment?.name}</span>
                  </ComboboxTrigger>
                  <ComboboxContent>
                    <ComboboxInput
                      showTrigger={false}
                      placeholder={t("searchEnvironment")}
                    />
                    <ComboboxEmpty>{t("noEnvironment")}</ComboboxEmpty>
                    <ComboboxList>
                      {(option: EnvironmentListItem) => (
                        <ComboboxItem key={option.id} value={option}>
                          <span className="truncate">{option.name}</span>
                        </ComboboxItem>
                      )}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
                <FieldDescription>
                  {t("sourceEnvironmentHint")}
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="restore-backup-picker">
                  {t("selectBackupLabel")}
                </FieldLabel>
                <Combobox
                  autoHighlight
                  items={sourceBackups}
                  value={backup ?? null}
                  onValueChange={(b) => {
                    if (b) onBackupChange(b);
                  }}
                  itemToStringLabel={(b) => b.name}
                  itemToStringValue={(b) => b.name}
                  disabled={submitting || loadingBackups}
                >
                  <ComboboxTrigger
                    render={
                      <Button
                        id="restore-backup-picker"
                        variant="outline"
                        className="w-full justify-between font-normal"
                      />
                    }
                  >
                    <ComboboxValue>
                      {(b: BackupEntry | null) =>
                        loadingBackups ? (
                          <span className="text-muted-foreground">
                            {t("loadingBackups")}
                          </span>
                        ) : b ? (
                          <span className="truncate font-mono text-sm">
                            {b.name}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">
                            {t("selectBackup")}
                          </span>
                        )
                      }
                    </ComboboxValue>
                  </ComboboxTrigger>
                  <ComboboxContent>
                    <ComboboxInput
                      showTrigger={false}
                      placeholder={t("searchBackup")}
                    />
                    <ComboboxEmpty>{t("noBackup")}</ComboboxEmpty>
                    <ComboboxList>
                      {(b: BackupEntry) => (
                        <ComboboxItem key={b.name} value={b}>
                          <span className="truncate font-mono text-sm">
                            {b.name}
                          </span>
                        </ComboboxItem>
                      )}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
                {backup && (
                  <FieldDescription>
                    {t("backupSize", {
                      sizeMb: (backup.size / 1_024 / 1_024).toFixed(2),
                      sizeBytes: backup.size.toLocaleString(),
                    })}
                  </FieldDescription>
                )}
              </Field>
            </>
          )}
          <Field>
            <FieldLabel htmlFor="restore-database-picker">
              {t("targetDatabaseLabel")}
            </FieldLabel>
            <DatabasePicker
              id="restore-database-picker"
              databases={databases}
              value={database}
              onChange={onDatabaseChange}
              disabled={submitting}
              defaultSuffix={t("defaultSuffix")}
              placeholder={t("selectDatabase")}
              searchPlaceholder={t("searchDatabase")}
              emptyText={t("noDatabase")}
            />
            <FieldDescription>{t("targetDatabaseHint")}</FieldDescription>
          </Field>
          {backend && (
            // Shown for every target so the option does not come and go;
            // only a restore into the backend's own database can use it.
            // When none is known as the backend's, the operator decides.
            <Field
              orientation="horizontal"
              data-disabled={restartUnavailable || undefined}
            >
              <Checkbox
                id="restore-restart-backend"
                checked={restartBackend}
                onCheckedChange={(checked) =>
                  setRestartBackend(checked === true)
                }
                disabled={submitting || restartUnavailable}
                aria-describedby="restore-restart-backend-hint"
              />
              <FieldContent>
                <FieldLabel htmlFor="restore-restart-backend">
                  {t("restartBackendLabel")}
                </FieldLabel>
                <FieldDescription id="restore-restart-backend-hint">
                  {restartUnavailable
                    ? t("restartBackendUnavailable", {
                        database: backendDatabase,
                      })
                    : t("restartBackendHint", {
                        backendName: backend.serviceName,
                      })}
                </FieldDescription>
              </FieldContent>
            </Field>
          )}
        </FieldGroup>
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onDone} disabled={submitting}>
          {tCommon("cancel")}
        </Button>
        <Button
          variant="destructive"
          disabled={!backup || !database || submitting || !canRunOps}
          onClick={onRestore}
        >
          <ArchiveArrowUp data-icon="inline-start" />
          {submitting ? t("queuing") : t("restore")}
        </Button>
      </DialogFooter>
    </>
  );
}
