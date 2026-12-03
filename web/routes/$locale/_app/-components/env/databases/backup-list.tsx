import { DatabaseBackup, RotateCcw } from "lucide-react";
import * as React from "react";
import { useFormatter, useTranslations } from "use-intl";
import { useMountLabel } from "@/components/disk-banner";
import { RelativeTime } from "@/components/relative-time";
import {
  DataTable,
  type DataTableColumnDef,
  DataTableColumnHeader,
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
import { findService } from "@/lib/services";
import type { BackupEntry } from "@/lib/types";
import { formatBytes } from "@/lib/utils";
import type { DatabaseEntry } from "@/web/api/databases";
import type { EnvironmentWithServers } from "@/web/api/environments";
import { BackupDatabase } from "../backup-database";
import { BackupNoteCell } from "./backup-note-cell";

const UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

// Locale-aware size: the largest unit that keeps the value at or above 1.
function sizeParts(bytes: number) {
  const i = Math.min(
    bytes > 0 ? Math.floor(Math.log(bytes) / Math.log(1024)) : 0,
    UNITS.length - 1
  );
  return { value: bytes / 1024 ** i, unit: UNITS[i] ?? "byte" };
}

// This environment's backup files, newest first. "Run backup" sits in the
// header (backup permission only); each row offers "Restore" (restore
// permission only), which hands the file name to the Restore tab.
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
  const tRestore = useTranslations("restoreDb");
  const format = useFormatter();
  const tDisk = useTranslations("disk");
  const mountLabel = useMountLabel();
  const totalBytes = backups.reduce((sum, b) => sum + b.size, 0);
  const db = findService(environment, "db");
  const folderMount = backupFolderMount(db?.server.disk, db?.dbBackupPath);

  const columns = React.useMemo<DataTableColumnDef<BackupEntry>[]>(
    () => [
      {
        accessorKey: "name",
        meta: { label: t("colBackupName") },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colBackupName")} />
        ),
        cell: ({ row }) => (
          <span className="font-mono text-sm">{row.original.name}</span>
        ),
      },
      {
        accessorKey: "note",
        meta: { label: t("colNote") },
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
        meta: { label: t("colBy") },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colBy")} />
        ),
        cell: ({ row }) =>
          row.original.createdBy ? (
            <UserName
              user={row.original.createdBy}
              avatar
              className="text-sm text-muted-foreground"
            />
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        accessorKey: "modifiedAt",
        meta: { label: t("colModified") },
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
        meta: { label: t("colSize") },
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
      ...(canRestore
        ? [
            {
              id: "actions",
              enableHiding: false,
              meta: { headClassName: "w-16", cellClassName: "w-16" },
              cell: ({ row }) => (
                <RowActions
                  label={tRestore("restore")}
                  items={[]}
                  primary={{
                    label: tRestore("restore"),
                    icon: RotateCcw,
                    onSelect: () => onRestore(row.original.name),
                  }}
                />
              ),
            } satisfies DataTableColumnDef<BackupEntry>,
          ]
        : []),
    ],
    [t, tRestore, format, canRestore, canBackup, environment.id, onRestore]
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium">{t("backupListTitle")}</h2>
        {canBackup ? (
          <BackupDatabase environment={environment} databases={databases} />
        ) : null}
      </div>
      <DataTable
        countLabel={(count) => t("backupsCount", { count })}
        label={t("backupListTitle")}
        columns={columns}
        data={backups}
        getRowId={(row) => row.name}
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
    </div>
  );
}
