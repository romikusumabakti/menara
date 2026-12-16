import { useQueryClient } from "@tanstack/react-query";
import type { RowSelectionState } from "@tanstack/react-table";
import {
  ArchiveArrowUp,
  DatabaseBackup,
  Ellipsis,
  HardDrive,
  ListChecks,
  Rocket,
  Trash,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { CopyButton } from "@/components/copy-button";
import { useDialog } from "@/components/dialog-provider";
import { useRelativeTimeText } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DataTable,
  type DataTableColumnDef,
  DataTableColumnHeader,
  type DataTableFacet,
} from "@/components/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { RowActions } from "@/components/ui/row-actions";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UserName } from "@/components/user/user-name";
import { useMediaQuery } from "@/hooks/use-media-query";
import { matchBackupDatabase } from "@/lib/backups/match-database";
import { backupFolderMount, mountStatus } from "@/lib/disk/status";
import { facetFilterFn } from "@/lib/facet-filter";
import { DATE_TIME } from "@/lib/format-date";
import { findService } from "@/lib/services";
import type { BackupEntry } from "@/lib/types";
import { formatBytes } from "@/lib/utils";
import { BACKUP_DELETE_MAX } from "@/lib/validation";
import { deleteBackups } from "@/web/api/backups";
import type { DatabaseEntry } from "@/web/api/databases";
import type {
  EnvironmentListItem,
  EnvironmentWithServers,
} from "@/web/api/environments";
import { BackupDatabase } from "../backup-database";
import { BackupNoteCell, ROW_TOOL_CLASS } from "./backup-note-cell";
import { olderBackupNames } from "./older-backups";
import { RestoreDialog } from "./restore-dialog";

const UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

// Locale-aware size: the largest unit that keeps the value at or above 1.
function sizeParts(bytes: number) {
  const i = Math.min(
    bytes > 0 ? Math.floor(Math.log(bytes) / Math.log(1024)) : 0,
    UNITS.length - 1
  );
  return { value: bytes / 1024 ** i, unit: UNITS[i] ?? "byte" };
}

// A backup file name on one line, cut at the end (the Modified column tells
// rows apart), the full name in a tooltip, with a copy button (QA pastes
// names into restore requests and bug reports).
function BackupName({ name }: { name: string }) {
  const t = useTranslations("databases");
  return (
    <span className="flex min-w-0 items-center gap-1">
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              dir="ltr"
              data-backup-name
              className="min-w-0 flex-1 truncate font-mono text-sm"
            />
          }
        >
          {name}
        </TooltipTrigger>
        <TooltipContent className="max-w-md break-all font-mono">
          {name}
        </TooltipContent>
      </Tooltip>
      <CopyButton
        value={name}
        label={t("copyBackupName", { file: name })}
        size="icon-xs"
        className={ROW_TOOL_CLASS}
      />
    </span>
  );
}

// When a backup was written: the absolute time is the data here (which
// restore point), the relative one rides in the tooltip. Its own component so
// the relative clock's ticks re-render only these cells, not the whole table.
function ModifiedTime({ date }: { date: string }) {
  const format = useFormatter();
  const relativeTime = useRelativeTimeText();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <time
            dateTime={date}
            data-backup-modified
            className="whitespace-nowrap tabular-nums text-muted-foreground"
          />
        }
      >
        {format.dateTime(new Date(date), DATE_TIME)}
      </TooltipTrigger>
      <TooltipContent>{relativeTime(date)}</TooltipContent>
    </Tooltip>
  );
}

// A creator that is not a person (a deploy, a file made outside Menara): an
// avatar-sized icon so the label lines up with the user names around it.
function SourceLabel({
  icon: Icon,
  label,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
      <span
        data-source-icon
        className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted"
      >
        <Icon className="size-3" />
      </span>
      <span className="truncate">{label}</span>
    </span>
  );
}

// This environment's backup files, newest first. The table toolbar ends with
// "Run backup" (backup permission) and a ⋯ menu holding "Restore from another
// environment…" (restore permission, when another environment shares this
// one's DB engine). Each row offers "Restore" (restore permission), which opens the
// same restore dialog with that file, and "Delete" (backup permission), which
// also works on a selection.
export function BackupList({
  environment,
  databases,
  backups,
  sourceEnvironments,
  canBackup,
  canRestore,
}: {
  environment: EnvironmentWithServers;
  databases: DatabaseEntry[];
  backups: BackupEntry[];
  // Other environments with this one's DB engine: the sources of the
  // "another environment" restore.
  sourceEnvironments: EnvironmentListItem[];
  canBackup: boolean;
  canRestore: boolean;
}) {
  const t = useTranslations("databases");
  const tCommon = useTranslations("common");
  const tRestore = useTranslations("restoreDb");
  // The `md` breakpoint: from there the page column is bounded (see the section).
  const bounded = useMediaQuery("(min-width: 48rem)");
  const dialog = useDialog();
  const queryClient = useQueryClient();
  const [deleting, setDeleting] = React.useState(false);
  const format = useFormatter();
  const totalBytes = backups.reduce((sum, b) => sum + b.size, 0);
  const db = findService(environment, "db");
  const folderMount = backupFolderMount(db?.server.disk, db?.dbBackupPath);

  // "Select older backups" answers the low-disk alert: it shows while the
  // backup folder's mount is low and picks every file but each database's
  // newest. It only selects; deleting stays the bulk Delete with its confirm.
  // A file Menara has no database for (made outside it) is labeled by its
  // name against this environment's databases, as the restore dialog
  // targets it; the page already holds that list, so no extra server call.
  const labeled = React.useMemo(() => {
    const names = databases.map((d) => d.name);
    // The server reads an unrecorded file against the configured and
    // recorded databases only; the full list may hold a longer match.
    return backups.map((b) =>
      b.recorded
        ? b
        : { ...b, database: matchBackupDatabase(b.name, names) ?? b.database }
    );
  }, [backups, databases]);

  const [rowSelection, setRowSelection] = React.useState<RowSelectionState>({});
  const older = React.useMemo(() => olderBackupNames(labeled), [labeled]);
  const showSelectOlder =
    canBackup &&
    folderMount != null &&
    mountStatus(folderMount) !== "ok" &&
    older.length > 0;

  // The restore dialog: opened by a row's Restore with that file, or by the
  // toolbar's "another environment" entry without one. The backup stays set
  // while the dialog closes, so its content does not change during the exit
  // animation.
  const [restoreOpen, setRestoreOpen] = React.useState(false);
  const [restoreBackup, setRestoreBackup] = React.useState<BackupEntry>();
  const openRestore = React.useCallback((backup?: BackupEntry) => {
    setRestoreBackup(backup);
    setRestoreOpen(true);
  }, []);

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
        // The search box: a name pasted from someone's notes often carries
        // stray spaces around it.
        filterFn: (row, columnId, value: string) =>
          row
            .getValue<string>(columnId)
            .toLowerCase()
            .includes(value.trim().toLowerCase()),
        // No width of its own: the name takes what the sized columns leave.
        meta: { label: t("colBackupName"), cellClassName: "overflow-hidden" },
      },
      {
        accessorKey: "database",
        filterFn: facetFilterFn,
        meta: {
          label: t("colDatabase"),
          // Fits a 15-character name like "acme_membership" without truncating.
          headClassName: "w-40",
          cellClassName: "w-40",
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
        // Sorts by the label the cell shows.
        accessorFn: (b) =>
          b.source === "pre-deploy"
            ? t("sourcePreDeploy")
            : b.source === "external"
              ? t("sourceExternal")
              : (b.createdBy?.name ?? ""),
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
            return <SourceLabel icon={Rocket} label={t("sourcePreDeploy")} />;
          }
          if (source === "external") {
            return <SourceLabel icon={HardDrive} label={t("sourceExternal")} />;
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
          // Fits the longest absolute date ("Dec 10, 2026, 15:24").
          headClassName: "w-44",
          cellClassName: "w-44",
        },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colModified")} />
        ),
        cell: ({ row }) => <ModifiedTime date={row.original.modifiedAt} />,
      },
      {
        accessorKey: "size",
        meta: {
          label: t("colSize"),
          // "98.5 kB" at most; its 16px went to Database.
          headClassName: "w-24",
          cellClassName: "w-24",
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
                          onSelect: () => openRestore(row.original),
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
      openRestore,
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
    <section
      aria-label={t("backupListTitle")}
      className="flex flex-col gap-3 md:min-h-0 md:flex-1"
    >
      <DataTable
        // From md up the section is bounded: the toolbar and header stay put
        // and the rows scroll. Below md the page scrolls and the table grows.
        fillHeight={bounded}
        rowSelection={rowSelection}
        onRowSelectionChange={setRowSelection}
        // The whole list: count, total size and the backup folder's free
        // space; a filtered list shows only its count.
        countLabel={(count) =>
          count !== backups.length
            ? t("backupsCount", { count })
            : folderMount
              ? t("backupsSummary", {
                  count,
                  total: formatBytes(totalBytes),
                  free: formatBytes(folderMount.freeBytes),
                })
              : t("backupsSummaryNoFree", {
                  count,
                  total: formatBytes(totalBytes),
                })
        }
        label={t("backupListTitle")}
        // Fixed layout: the sized columns hold and the name gets the rest
        // instead of every column growing with its widest cell; below 68rem
        // the table scrolls sideways so the name keeps ~200px.
        tableClassName="table-fixed min-w-[68rem]"
        countAtStart
        filterColumn="name"
        filterPlaceholder={t("searchBackups")}
        toolbarEnd={
          <>
            {showSelectOlder ? (
              <Button
                variant="outline"
                title={t("selectOlderBackupsHint")}
                onClick={() =>
                  setRowSelection(
                    Object.fromEntries(older.map((name) => [name, true]))
                  )
                }
              >
                <ListChecks className="size-4" />
                {t("selectOlderBackups")}
              </Button>
            ) : null}
            {canBackup ? (
              <BackupDatabase environment={environment} databases={databases} />
            ) : null}
            {canRestore && sourceEnvironments.length > 0 ? (
              // Rarely used, and the widest label: in an overflow menu, so
              // the search box, filter, count and buttons keep one row.
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="outline"
                      size="icon"
                      aria-label={t("moreBackupActions")}
                    />
                  }
                >
                  <Ellipsis className="size-4" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => openRestore()}>
                    <ArchiveArrowUp />
                    {tRestore("restoreFromOther")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </>
        }
        columns={columns}
        facets={facets}
        data={labeled}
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
      {canRestore ? (
        <RestoreDialog
          environment={environment}
          databases={databases}
          sourceEnvironments={sourceEnvironments}
          open={restoreOpen}
          onOpenChange={setRestoreOpen}
          backup={restoreBackup}
        />
      ) : null}
    </section>
  );
}
