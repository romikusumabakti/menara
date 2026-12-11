import { useQueryClient } from "@tanstack/react-query";
import { ArchiveArrowUp, DatabaseBackup, Trash } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { CopyButton } from "@/components/copy-button";
import { useDialog } from "@/components/dialog-provider";
import { useMountLabel } from "@/components/disk-banner";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DataTable,
  type DataTableColumnDef,
  DataTableColumnHeader,
  type DataTableFacet,
} from "@/components/ui/data-table";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { RowActions } from "@/components/ui/row-actions";
import { UserName } from "@/components/user/user-name";
import { backupFolderMount } from "@/lib/disk/status";
import { facetFilterFn } from "@/lib/facet-filter";
import { findService } from "@/lib/services";
import type { BackupEntry } from "@/lib/types";
import { formatBytes } from "@/lib/utils";
import { BACKUP_DELETE_MAX } from "@/lib/validation";
import { deleteBackups } from "@/web/api/backups";
import type { DatabaseEntry } from "@/web/api/databases";
import type { EnvironmentWithServers } from "@/web/api/environments";
import { BackupDatabase } from "../backup-database";
import { BackupNoteCell, ROW_TOOL_CLASS } from "./backup-note-cell";

const UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

// Locale-aware size: the largest unit that keeps the value at or above 1.
function sizeParts(bytes: number) {
  const i = Math.min(
    bytes > 0 ? Math.floor(Math.log(bytes) / Math.log(1024)) : 0,
    UNITS.length - 1
  );
  return { value: bytes / 1024 ** i, unit: UNITS[i] ?? "byte" };
}

// A backup file name, wrapping (up to three lines) rather than cutting off the
// timestamp that tells rows of one database apart, with a copy button (QA
// pastes names into restore requests and bug reports).
function BackupName({ name }: { name: string }) {
  const t = useTranslations("databases");
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span
        dir="ltr"
        data-backup-name
        className="line-clamp-3 min-w-0 flex-1 whitespace-normal font-mono text-sm [overflow-wrap:anywhere]"
        title={name}
      >
        {name}
      </span>
      <CopyButton
        value={name}
        label={t("copyBackupName", { file: name })}
        size="icon-xs"
        className={ROW_TOOL_CLASS}
      />
    </span>
  );
}

// This environment's backup files, newest first. "Run backup" sits at the end
// of the table toolbar (backup permission only); each row offers "Restore" (restore
// permission only), which opens the restore dialog with that file, and
// "Delete" (backup permission only), which also works on a selection.
export function BackupList({
  environment,
  databases,
  backups,
  canBackup,
  canRestore,
  onRestore,
}: {
  environment: EnvironmentWithServers;
  databases: DatabaseEntry[];
  backups: BackupEntry[];
  canBackup: boolean;
  canRestore: boolean;
  onRestore: (name: string) => void;
}) {
  const t = useTranslations("databases");
  const tCommon = useTranslations("common");
  const tRestore = useTranslations("restoreDb");
  const dialog = useDialog();
  const queryClient = useQueryClient();
  const [deleting, setDeleting] = React.useState(false);
  const format = useFormatter();
  const tDisk = useTranslations("disk");
  const mountLabel = useMountLabel();
  const totalBytes = backups.reduce((sum, b) => sum + b.size, 0);
  const db = findService(environment, "db");
  const folderMount = backupFolderMount(db?.server.disk, db?.dbBackupPath);

  // Confirm with every name listed, delete exactly those, then refetch the
  // folder (a partial delete names the files that stayed).
  const removeBackups = React.useCallback(
    async (names: string[], onDone?: () => void) => {
      const ok = await dialog.confirm({
        title: t("deleteBackupsTitle", { count: names.length }),
        description: (
          <>
            {t("deleteBackupsDescription", { count: names.length })}
            <span
              role="list"
              className="mt-2 block max-h-48 overflow-y-auto rounded-md border bg-muted/40 px-3 py-2 text-left font-mono text-xs text-foreground"
            >
              {names.map((name) => (
                <span key={name} role="listitem" className="block break-all">
                  {name}
                </span>
              ))}
            </span>
          </>
        ),
        confirmText: tCommon("delete"),
        cancelText: tCommon("cancel"),
        destructive: true,
      });
      if (!ok) return;
      setDeleting(true);
      try {
        const { deleted, failed } = await deleteBackups(environment.id, names);
        if (failed.length > 0) {
          toast.warning(
            t("backupsDeletePartial", {
              deleted: deleted.length,
              failed: failed.length,
              files: failed.join(", "),
            })
          );
        } else {
          toast.success(t("backupsDeleted", { count: deleted.length }));
        }
        onDone?.();
        await queryClient.invalidateQueries({
          queryKey: ["backups", "getBackupList", [environment.id]],
        });
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : tCommon("errorGeneric")
        );
      } finally {
        setDeleting(false);
      }
    },
    [dialog, t, tCommon, environment.id, queryClient]
  );

  const columns = React.useMemo<DataTableColumnDef<BackupEntry>[]>(
    () => [
      {
        accessorKey: "name",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colBackupName")} />
        ),
        cell: ({ row }) => <BackupName name={row.original.name} />,
        // No width of its own: the name takes what the sized columns leave.
        meta: { label: t("colBackupName"), cellClassName: "overflow-hidden" },
      },
      {
        accessorKey: "database",
        filterFn: facetFilterFn,
        meta: {
          label: t("colDatabase"),
          headClassName: "w-36",
          cellClassName: "w-36",
        },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colDatabase")} />
        ),
        cell: ({ row }) =>
          row.original.database ? (
            <Badge variant="outline" className="max-w-full font-mono">
              <span className="truncate">{row.original.database}</span>
            </Badge>
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        accessorKey: "note",
        meta: {
          label: t("colNote"),
          headClassName: "w-[16%]",
          cellClassName: "w-[16%]",
        },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colNote")} />
        ),
        cell: ({ row }) => (
          <BackupNoteCell
            environmentId={environment.id}
            file={row.original.name}
            note={row.original.note ?? null}
            canEdit={canBackup}
          />
        ),
      },
      {
        id: "createdBy",
        accessorFn: (b) => b.createdBy?.name ?? "",
        meta: {
          label: t("colBy"),
          headClassName: "w-36",
          cellClassName: "w-36",
        },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colBy")} />
        ),
        cell: ({ row }) => {
          const { source, createdBy } = row.original;
          if (source === "pre-deploy") {
            return (
              <span className="text-sm text-muted-foreground">
                {t("sourcePreDeploy")}
              </span>
            );
          }
          if (source === "external") {
            return (
              <span className="text-sm text-muted-foreground">
                {t("sourceExternal")}
              </span>
            );
          }
          return createdBy ? (
            <UserName
              user={createdBy}
              avatar
              className="text-sm text-muted-foreground"
            />
          ) : (
            <span className="text-muted-foreground">—</span>
          );
        },
      },
      {
        accessorKey: "modifiedAt",
        meta: {
          label: t("colModified"),
          headClassName: "w-36",
          cellClassName: "w-36",
        },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colModified")} />
        ),
        cell: ({ row }) => (
          <RelativeTime
            date={row.original.modifiedAt}
            className="text-muted-foreground"
          />
        ),
      },
      {
        accessorKey: "size",
        meta: {
          label: t("colSize"),
          headClassName: "w-28",
          cellClassName: "w-28",
        },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colSize")} />
        ),
        cell: ({ row }) => (
          <span className="tabular-nums text-muted-foreground">
            {(({ value, unit }) =>
              format.number(value, {
                style: "unit",
                unit,
                unitDisplay: "short",
                maximumFractionDigits: 1,
              }))(sizeParts(row.original.size))}
          </span>
        ),
      },
      ...(canRestore || canBackup
        ? [
            {
              id: "actions",
              enableHiding: false,
              meta: { headClassName: "w-20", cellClassName: "w-20" },
              cell: ({ row }) => (
                <RowActions
                  label={t("backupActions")}
                  disabled={deleting}
                  items={
                    canBackup
                      ? [
                          {
                            label: tCommon("delete"),
                            icon: Trash,
                            destructive: true,
                            onSelect: () =>
                              void removeBackups([row.original.name]),
                          },
                        ]
                      : []
                  }
                  primary={
                    canRestore
                      ? {
                          label: tRestore("restore"),
                          icon: ArchiveArrowUp,
                          onSelect: () => onRestore(row.original.name),
                        }
                      : undefined
                  }
                />
              ),
            } satisfies DataTableColumnDef<BackupEntry>,
          ]
        : []),
    ],
    [
      t,
      tCommon,
      tRestore,
      format,
      canRestore,
      canBackup,
      environment.id,
      onRestore,
      removeBackups,
      deleting,
    ]
  );

  // The filter only helps when there is more than one database to tell apart.
  const facets = React.useMemo<DataTableFacet[] | undefined>(
    () =>
      databases.length > 1
        ? [
            {
              columnId: "database",
              title: t("colDatabase"),
              options: databases.map((d) => ({
                value: d.name,
                label: d.name,
              })),
            },
          ]
        : undefined,
    [databases, t]
  );

  return (
    <section aria-label={t("backupListTitle")} className="flex flex-col gap-3">
      <DataTable
        countLabel={(count) => t("backupsCount", { count })}
        label={t("backupListTitle")}
        // Fixed layout: the sized columns hold and the name gets the rest
        // instead of every column growing with its widest cell.
        tableClassName="table-fixed min-w-[56rem]"
        countAtStart
        toolbarEnd={
          canBackup ? (
            <BackupDatabase environment={environment} databases={databases} />
          ) : null
        }
        columns={columns}
        facets={facets}
        data={backups}
        getRowId={(row) => row.name}
        bulkActions={
          canBackup
            ? (ids, clearSelection) => {
                // One request deletes at most BACKUP_DELETE_MAX files; say
                // so instead of letting the server refuse after the confirm.
                const tooMany = ids.length > BACKUP_DELETE_MAX;
                return (
                  <>
                    {tooMany ? (
                      <span className="text-sm text-muted-foreground">
                        {t("deleteTooMany", { max: BACKUP_DELETE_MAX })}
                      </span>
                    ) : null}
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={deleting || tooMany}
                      onClick={() => void removeBackups(ids, clearSelection)}
                    >
                      <Trash className="size-4" />
                      {tCommon("delete")}
                    </Button>
                  </>
                );
              }
            : undefined
        }
        initialSorting={[{ id: "modifiedAt", desc: true }]}
        emptyState={
          <Empty className="py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <DatabaseBackup />
              </EmptyMedia>
              <EmptyTitle>{t("noBackupsTitle")}</EmptyTitle>
              <EmptyDescription>{t("noBackupsDescription")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        }
      />
      {backups.length > 0 ? (
        <p className="text-sm text-muted-foreground" data-backup-footer>
          {folderMount && db
            ? tDisk("backupFooterFree", {
                count: backups.length,
                total: formatBytes(totalBytes),
                free: formatBytes(folderMount.freeBytes),
                mount: mountLabel(folderMount.mount),
                server: db.server.name,
              })
            : tDisk("backupFooter", {
                count: backups.length,
                total: formatBytes(totalBytes),
              })}
        </p>
      ) : null}
    </section>
  );
}
