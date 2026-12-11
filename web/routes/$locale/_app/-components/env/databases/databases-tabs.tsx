import {
  CircleExclamationPoint,
  DatabaseBackup,
  DatabaseZap,
  SquareTerminal,
  Table2,
} from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { dbService } from "@/lib/services";
import type { BackupEntry } from "@/lib/types";
import type { DatabaseEntry } from "@/web/api/databases";
import type {
  EnvironmentListItem,
  EnvironmentWithServers,
} from "@/web/api/environments";
import { DataTab } from "../db-client/data-tab";
import { SqlTab } from "../db-client/sql-tab";
import { BackupList } from "./backup-list";
import type { DatabasesTab } from "./databases-tab-order";
import { ManageDatabases } from "./manage-databases";
import { RestoreDialog } from "./restore-dialog";

export type { DatabasesTab };

export function DatabasesTabs({
  environment,
  databases,
  orphanedCopies = [],
  backups,
  allProjects,
  listError,
  backupListError,
  tab,
  onTabChange,
  database,
  onDatabaseChange,
  canBackup,
  canRestore,
  canQuery,
  settingsHref,
}: {
  environment: EnvironmentWithServers;
  databases: DatabaseEntry[];
  orphanedCopies?: { database: string; mechanism: "swap" | "dump" }[];
  backups: BackupEntry[];
  allProjects: EnvironmentListItem[];
  listError: string | null;
  backupListError: string | null;
  // The open tab lives in the URL (`?tab=`), as does the DB client's
  // database (`?db=`, the environment's default database when unset).
  tab: DatabasesTab;
  onTabChange: (tab: DatabasesTab) => void;
  database: string | undefined;
  onDatabaseChange: (database: string) => void;
  // The Backup tab (the list) shows for either permission; "Run backup" needs
  // database:backup and the row's Restore action database:restore.
  canBackup: boolean;
  canRestore: boolean;
  // The Data and SQL tabs: database:query.
  canQuery: boolean;
  // The environment's Database settings, for users who may turn the DB
  // client's logins on; null hides the link.
  settingsHref: string | null;
}) {
  const canListBackups = canBackup || canRestore;
  const t = useTranslations("databases");

  // Other projects of the same DB engine — the valid sources for a cross-environment
  // restore (the worker reads them in place when on the same server, otherwise
  // stages the file across hosts). `dbType` is joined into the environment
  // list query, so this needs no per-row lookup.
  const dbType = dbService(environment).dbType;
  const sourceEnvironments = allProjects.filter(
    (p) => p.id !== environment.id && p.dbType === dbType
  );

  // Set by a backup row's Restore action, which opens the restore dialog with
  // that file. The backup stays set while the dialog closes, so its content
  // does not change during the exit animation.
  const [restoreBackup, setRestoreBackup] = React.useState<BackupEntry>();
  const [restoreOpen, setRestoreOpen] = React.useState(false);

  function onRestoreRow(name: string) {
    const backup = backups.find((b) => b.name === name);
    if (!backup) return;
    setRestoreBackup(backup);
    setRestoreOpen(true);
  }

  // The Data and SQL tabs mount the first time they open (their access
  // and object reads open a database session over SSH), then stay mounted.
  const [sqlOpened, setSqlOpened] = React.useState(tab === "sql");
  if (tab === "sql" && !sqlOpened) setSqlOpened(true);
  const [dataOpened, setDataOpened] = React.useState(tab === "data");
  if (tab === "data" && !dataOpened) setDataOpened(true);

  // The DB client opens the database the URL names when it is one of the
  // environment's, else the environment's default one.
  const dbClientDatabase =
    databases.find((entry) => entry.name === database)?.name ??
    databases.find((entry) => entry.isDefault)?.name ??
    dbService(environment).dbName ??
    "";

  return (
    <Tabs
      value={tab}
      onValueChange={(next) => onTabChange(next as DatabasesTab)}
      className="flex flex-1 min-h-0 flex-col gap-4"
    >
      <TabsList variant="line" className="w-full shrink-0">
        {canListBackups ? (
          <TabsTrigger value="backup">
            <DatabaseBackup className="size-4" />
            {t("backupTab")}
          </TabsTrigger>
        ) : null}
        {canQuery ? (
          <TabsTrigger value="data">
            <Table2 className="size-4" />
            {t("dataTab")}
          </TabsTrigger>
        ) : null}
        {canQuery ? (
          <TabsTrigger value="sql">
            <SquareTerminal className="size-4" />
            {t("sqlTab")}
          </TabsTrigger>
        ) : null}
        <TabsTrigger value="manage">
          <DatabaseZap className="size-4" />
          {t("manageTab")}
        </TabsTrigger>
      </TabsList>

      {canListBackups ? (
        <TabsContent
          value="backup"
          className="flex flex-1 min-h-0 flex-col gap-4"
        >
          {backupListError ? (
            <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
              <CircleExclamationPoint className="size-4 shrink-0 mt-0.5" />
              <p>{backupListError}</p>
            </div>
          ) : null}
          <BackupList
            environment={environment}
            databases={databases}
            backups={backups}
            canBackup={canBackup}
            canRestore={canRestore}
            onRestore={onRestoreRow}
          />
          {canRestore && restoreBackup ? (
            <RestoreDialog
              environment={environment}
              backups={backups}
              databases={databases}
              sourceEnvironments={sourceEnvironments}
              open={restoreOpen}
              onOpenChange={setRestoreOpen}
              backup={restoreBackup}
            />
          ) : null}
        </TabsContent>
      ) : null}

      <TabsContent
        value="manage"
        className="flex flex-1 min-h-0 flex-col gap-4"
      >
        {listError && (
          <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
            <CircleExclamationPoint className="size-4 shrink-0 mt-0.5" />
            <p>{listError}</p>
          </div>
        )}
        <ManageDatabases
          environment={environment}
          databases={databases}
          orphanedCopies={orphanedCopies}
        />
      </TabsContent>

      {canQuery && dataOpened ? (
        // Kept mounted: switching tabs keeps the picked table, its staged
        // changes and the transaction banner.
        <TabsContent
          value="data"
          keepMounted
          className="flex flex-1 min-h-0 flex-col gap-4 overflow-y-auto"
        >
          <DataTab
            environmentId={environment.id}
            environmentKind={environment.kind ?? null}
            databases={databases}
            database={dbClientDatabase}
            onDatabaseChange={onDatabaseChange}
            settingsHref={settingsHref}
          />
        </TabsContent>
      ) : null}

      {canQuery && sqlOpened ? (
        // Kept mounted: switching tabs keeps the editor's text and results.
        <TabsContent
          value="sql"
          keepMounted
          className="flex flex-1 min-h-0 flex-col gap-4 overflow-y-auto"
        >
          <SqlTab
            environmentId={environment.id}
            environmentKind={environment.kind ?? null}
            databases={databases}
            database={dbClientDatabase}
            onDatabaseChange={onDatabaseChange}
            settingsHref={settingsHref}
          />
        </TabsContent>
      ) : null}
    </Tabs>
  );
}
