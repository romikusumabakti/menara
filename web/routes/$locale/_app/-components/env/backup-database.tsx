import { Database } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { DatabasePicker } from "@/components/database-picker";
import { useProjectCan } from "@/components/project-role";
import { useEnvPath, useRunToast } from "@/components/run-toasts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { dbService } from "@/lib/services";
import { BACKUP_NOTE_MAX } from "@/lib/validation";
import { createDatabaseBackup, getBackupListQuery } from "@/web/api/backups";
import type { DatabaseEntry } from "@/web/api/databases";
import type { EnvironmentWithServers } from "@/web/api/environments";

// The "Run backup" button. It opens a small dialog for the target database and
// compression (defaults: the environment's database, compressed); confirming
// there queues the backup, whose toast follows the run.
export function BackupDatabase({
  environment,
  databases,
}: {
  environment: EnvironmentWithServers;
  databases: DatabaseEntry[];
}) {
  const t = useTranslations("backupDb");
  const tCommon = useTranslations("common");
  const canRunOps = useProjectCan({ database: ["backup"] });
  const runToast = useRunToast();
  const envPath = useEnvPath();
  const dbSvc = dbService(environment);
  const [optionsOpen, setOptionsOpen] = React.useState(false);
  const [compress, setCompress] = React.useState(true);
  const [note, setNote] = React.useState("");
  const [database, setDatabase] = React.useState(dbSvc.dbName ?? "");
  const [submitting, startTransition] = React.useTransition();

  const runBackup = React.useCallback(() => {
    startTransition(async () => {
      try {
        const { runId } = await createDatabaseBackup(environment.id, {
          compress,
          database,
          ...(note.trim() && { note }),
        });
        setOptionsOpen(false);
        setNote("");
        runToast({
          id: runId,
          title: `${t("title")} · ${database}`,
          envPath,
          // The run finished out of band, so no mutation response refetched
          // the backup listing (a remote probe with a 30s staleTime).
          invalidate: [getBackupListQuery(environment.id).queryKey],
        });
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : tCommon("errorGeneric")
        );
      }
    });
  }, [environment, compress, database, note, t, tCommon, runToast, envPath]);

  return (
    <>
      <Button onClick={() => setOptionsOpen(true)} disabled={!canRunOps}>
        <Database className="size-4" />
        {t("runBackup")}
      </Button>
      <Dialog open={optionsOpen} onOpenChange={setOptionsOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("confirmTitle")}</DialogTitle>
            <DialogDescription>{t("targetDescription")}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor="backup-database-picker">{t("databaseLabel")}</Label>
            <DatabasePicker
              id="backup-database-picker"
              databases={databases}
              value={database}
              onChange={setDatabase}
              disabled={submitting}
              defaultSuffix={t("defaultSuffix")}
              placeholder={t("selectDatabase")}
              searchPlaceholder={t("searchDatabase")}
              emptyText={t("noDatabase")}
            />
            <p className="text-xs text-muted-foreground">{t("databaseHint")}</p>
          </div>
          <div className="flex items-start gap-2">
            <Checkbox
              id="backup-compress"
              checked={compress}
              onCheckedChange={(checked) => setCompress(checked === true)}
              disabled={submitting}
              className="mt-0.5"
            />
            <Label
              htmlFor="backup-compress"
              className="text-sm font-normal cursor-pointer"
            >
              <span className="flex flex-col gap-0.5">
                <span>{t("compressLabel")}</span>
                <span className="text-xs text-muted-foreground">
                  {t("compressHint")}
                </span>
              </span>
            </Label>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="backup-note">{t("noteLabel")}</Label>
            <Textarea
              id="backup-note"
              value={note}
              maxLength={BACKUP_NOTE_MAX}
              placeholder={t("notePlaceholder")}
              disabled={submitting}
              onChange={(e) => setNote(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">{t("noteHint")}</p>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setOptionsOpen(false)}
              disabled={submitting}
            >
              {tCommon("cancel")}
            </Button>
            <Button onClick={runBackup} disabled={submitting || !database}>
              <Database className="size-4" />
              {submitting ? t("queuing") : t("confirmButton")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
