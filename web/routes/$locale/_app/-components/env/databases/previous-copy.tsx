import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  ChevronDown,
  History,
  RotateCcw,
  Trash2,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useNow, useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import { LiveRunDialog } from "@/components/live-run-dialog";
import { useProjectCan } from "@/components/project-role";
import { Button } from "@/components/ui/button";
import { useRouter } from "@/i18n/navigation";
import { dbService } from "@/lib/services";
import { formatBytes } from "@/lib/utils";
import {
  adoptPreviousCopy,
  deletePreviousCopy,
  getPreviousCopyQuery,
  type PreviousCopyView,
  undoRestore,
} from "@/web/api/databases";
import type { EnvironmentWithServers } from "@/web/api/environments";

type Run = { runId: string; title: string; target: string };

// "3 hours ago", or "unknown time" for a copy whose creation time the server
// could not tell.
function useWhen() {
  const t = useTranslations("databases");
  const format = useFormatter();
  const now = useNow();
  return (iso: string | null) =>
    iso ? format.relativeTime(new Date(iso), now) : t("previousTimeUnknown");
}

// The run a previous-copy action started, shown in the usual live dialog; when
// it closes the page re-reads the database list and the copy (a remote probe).
function useRunDialog() {
  const router = useRouter();
  const [run, setRun] = React.useState<Run | null>(null);
  const dialog = (
    <LiveRunDialog
      runId={run?.runId ?? null}
      onOpenChange={(open) => {
        if (open) return;
        setRun(null);
        router.refresh({ includeRemote: true });
      }}
      title={run?.title ?? ""}
      description={<code className="font-mono text-sm">{run?.target}</code>}
    />
  );
  return { start: setRun, dialog };
}

const fail = (error: unknown, fallback: string) =>
  toast.error(error instanceof Error ? error.message : fallback);

/**
 * The previous version a restore kept of `database`: what it is, Undo restore,
 * Delete, and the states that need care. Mounted (and so fetched) only while
 * its row is expanded.
 */
export function PreviousCopySection({
  environmentId,
  database,
}: {
  environmentId: string;
  database: string;
}) {
  const t = useTranslations("databases");
  const tCommon = useTranslations("common");
  const dialog = useDialog();
  const router = useRouter();
  const when = useWhen();
  const canRestore = useProjectCan({ database: ["restore"] });
  const canDrop = useProjectCan({ database: ["drop"] });
  const canBackup = useProjectCan({ database: ["backup"] });
  const runs = useRunDialog();
  const [busy, startTransition] = React.useTransition();
  const query = useQuery(getPreviousCopyQuery(environmentId, database));
  const view: PreviousCopyView | null | undefined = query.data;

  if (query.isPending) {
    return (
      <p className="text-xs text-muted-foreground">{t("previousLoading")}</p>
    );
  }
  if (query.isError) {
    return (
      <p className="text-xs text-destructive">{t("previousLoadFailed")}</p>
    );
  }
  if (!view) return null;

  const size =
    view.sizeBytes === null
      ? t("previousSizeUnknown")
      : formatBytes(view.sizeBytes);
  const age = when(view.createdAt);
  const needsReview = view.state === "needsReview";
  // The database was dropped: Undo is a restore of the previous version as it.
  const restoreAs = !view.liveExists;
  // A safety dump is a backup file, so it is deleted with the backup role.
  const canDelete = view.mechanism === "swap" ? canDrop : canBackup;
  const kind =
    view.sourceBackup === "undo"
      ? "undo"
      : view.sourceBackup && view.restoredBy
        ? "byFileAndPerson"
        : view.sourceBackup
          ? "byFile"
          : "other";

  // The confirm is awaited outside the transition: a dialog opened by a state
  // update inside an async transition is held back until the transition ends,
  // which it never does while it waits for the answer.
  async function onUndo() {
    const ok = await dialog.confirm(
      restoreAs
        ? {
            title: t("restoreAsConfirmTitle", { database }),
            description: t("restoreAsConfirmDescription", { database }),
            confirmText: t("restorePreviousAs", { database }),
            cancelText: tCommon("cancel"),
          }
        : {
            title: t("undoConfirmTitle", { database }),
            description: t("undoConfirmDescription", { database, time: age }),
            confirmText: t("undoRestore"),
            cancelText: tCommon("cancel"),
          }
    );
    if (!ok) return;
    startTransition(async () => {
      try {
        const { runId } = await undoRestore(environmentId, database);
        runs.start({
          runId,
          title: restoreAs
            ? t("restorePreviousAsTaskTitle")
            : t("undoTaskTitle"),
          target: database,
        });
      } catch (error) {
        fail(error, tCommon("errorGeneric"));
      }
    });
  }

  async function onDelete() {
    const ok = await dialog.confirm({
      title: t("deleteConfirmTitle", { database }),
      description: view?.serverMismatch
        ? t("deleteForgetDescription", { database })
        : t("deleteConfirmDescription"),
      confirmText: t("deletePrevious"),
      cancelText: tCommon("cancel"),
      destructive: true,
    });
    if (!ok) return;
    startTransition(async () => {
      try {
        const result = await deletePreviousCopy(environmentId, database);
        if (result?.runId) {
          runs.start({
            runId: result.runId,
            title: t("deleteTaskTitle"),
            target: database,
          });
        } else {
          toast.success(t("previousDeleted"));
          router.refresh({ includeRemote: true });
        }
      } catch (error) {
        fail(error, tCommon("errorGeneric"));
      }
    });
  }

  async function onAdopt() {
    const ok = await dialog.confirm({
      title: t("adoptConfirmTitle", { copy: view?.copyName ?? "" }),
      description: t("adoptConfirmDescription", {
        copy: view?.copyName ?? "",
        database,
        size,
        age,
      }),
      confirmText: t("adoptButton"),
      cancelText: tCommon("cancel"),
    });
    if (!ok) return;
    startTransition(async () => {
      try {
        await adoptPreviousCopy(environmentId, database);
        toast.success(t("adopted"));
        router.refresh({ includeRemote: true });
      } catch (error) {
        fail(error, tCommon("errorGeneric"));
      }
    });
  }

  const deleteButton = (
    <Button
      variant="outline"
      size="sm"
      className="text-destructive hover:text-destructive"
      disabled={busy || !canDelete}
      onClick={onDelete}
    >
      <Trash2 className="size-4" />
      {t("deletePrevious")}
    </Button>
  );

  return (
    <div className="flex flex-col gap-2 text-sm">
      {!view.verified && (
        <p className="text-xs text-muted-foreground">{t("notVerifiedNote")}</p>
      )}
      {needsReview ? (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-2">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />
          <p>
            {t("needsReviewWarning", {
              database,
              artifacts: view.artifacts.join(", "),
            })}
          </p>
        </div>
      ) : view.adoptable ? (
        <>
          <p>{t("adoptableNote", { copy: view.copyName, size, age })}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy || !canDrop}
              onClick={onAdopt}
            >
              <History className="size-4" />
              {t("adoptButton")}
            </Button>
          </div>
        </>
      ) : view.serverMismatch ? (
        <>
          <p>{t("serverMismatchNote")}</p>
          <div className="flex flex-wrap gap-2">{deleteButton}</div>
        </>
      ) : (
        <>
          <p>
            {t("previousSummary", {
              kind,
              time: age,
              size,
              file: view.sourceBackup ?? "",
              person: view.restoredBy?.name ?? "",
            })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy || !canRestore}
              onClick={onUndo}
            >
              <RotateCcw className="size-4" />
              {restoreAs
                ? t("restorePreviousAs", { database })
                : t("undoRestore")}
            </Button>
            {deleteButton}
          </div>
        </>
      )}
      {runs.dialog}
    </div>
  );
}

/**
 * A previous version whose database was dropped. Opening it reads the copy
 * (one GET) and offers what its state allows: restore it as that name, delete
 * it, or nothing while it needs an engineer.
 */
export function OrphanedCopyRow({
  environmentId,
  database,
  expanded,
  onToggle,
}: {
  environmentId: string;
  database: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations("databases");
  return (
    <li className="flex flex-col gap-2 px-3 py-2 text-sm">
      <div className="flex items-center gap-2">
        <History className="size-4 shrink-0 text-muted-foreground" />
        <code className="min-w-0 flex-1 truncate font-mono text-sm text-muted-foreground">
          {t("droppedName", { database })}
        </code>
        <Button
          variant="ghost"
          size="icon"
          className="shrink-0"
          data-previous-toggle={database}
          aria-expanded={expanded}
          aria-label={t("previousToggleLabel", { database })}
          onClick={onToggle}
        >
          <ChevronDown className="size-4" />
        </Button>
      </div>
      {expanded && (
        <PreviousCopySection
          environmentId={environmentId}
          database={database}
        />
      )}
    </li>
  );
}

/**
 * Where databases cannot be swapped (MySQL/MariaDB, shared PostgreSQL
 * bindings) the current one is saved as a backup file first; the restore
 * warning covers the swap case.
 */
export function PreviousVersionNote({
  environment,
}: {
  environment: EnvironmentWithServers;
}) {
  const t = useTranslations("restoreDb");
  const db = dbService(environment);
  const swaps =
    db.dbType === "mssql" ||
    (db.dbType === "postgres" && db.dbKind !== "shared");
  // The restore warning already says the current version is kept; where the
  // database cannot be swapped, say how.
  return swaps ? null : (
    <p className="text-sm text-muted-foreground">{t("keptNoteDump")}</p>
  );
}
