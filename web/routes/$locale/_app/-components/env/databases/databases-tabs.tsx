import {
  ArchiveArrowUp,
  CircleExclamationPoint,
  DatabaseBackup,
  DatabaseZap,
  SquareTerminal,
  Table2,
  TriangleExclamationPoint,
} from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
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
import { RestoreDatabase } from "../restore-database";
import { BackupList } from "./backup-list";
import type { DatabasesTab } from "./databases-tab-order";
import { ManageDatabases } from "./manage-databases";
import { PreviousVersionNote } from "./previous-copy";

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
  // database:backup and the Restore tab / row action database:restore.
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
  const tRestore = useTranslations("restoreDb");

  // Other projects of the same DB engine — the valid sources for a cross-environment
  // restore (the worker reads them in place when on the same server, otherwise
  // stages the file across hosts). When any exist, the restore tab stays
  // reachable even with no local backups (a source may have some). `dbType` is
  // joined into the environment list query, so this needs no per-row lookup.
  const dbType = dbService(environment).dbType;
  const sourceEnvironments = allProjects.filter(
    (p) => p.id !== environment.id && p.dbType === dbType
  );

  // Set by a backup row's Restore action; the Restore tab opens with that file
  // selected. Cleared when the user picks a tab themselves.
  const [restoreBackup, setRestoreBackup] = React.useState<string>();

  function onRestoreRow(name: string) {
    setRestoreBackup(name);
    onTabChange("restore");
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
      onValueChange={(next) => {
        setRestoreBackup(undefined);
        onTabChange(next as DatabasesTab);
      }}
      className="flex flex-1 min-h-0 flex-col gap-4"
    >
      <TabsList variant="line" className="w-full shrink-0">
        {canListBackups ? (
          <TabsTrigger value="backup">
            <DatabaseBackup className="size-4" />
            {t("backupTab")}
          </TabsTrigger>
        ) : null}
        {canRestore ? (
          <TabsTrigger value="restore">
            <ArchiveArrowUp className="size-4" />
            {t("restoreTab")}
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
        </TabsContent>
      ) : null}

      {canRestore ? (
        <TabsContent
          value="restore"
          className="flex flex-1 min-h-0 flex-col gap-4"
        >
          <p className="text-sm text-muted-foreground">
            {tRestore("pickerDescription")}
          </p>
          {backupListError ? (
            <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
              <CircleExclamationPoint className="size-4 shrink-0 mt-0.5" />
              <p>{backupListError}</p>
            </div>
          ) : backups.length === 0 && sourceEnvironments.length === 0 ? (
            <Empty className="border border-dashed">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <DatabaseBackup />
                </EmptyMedia>
                <EmptyTitle>{tRestore("backupsNotFound")}</EmptyTitle>
                <EmptyDescription>
                  {tRestore("backupsNotFoundDescription")}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <>
              <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
                <TriangleExclamationPoint className="size-4 shrink-0 mt-0.5" />
                <p>{tRestore("dangerNote")}</p>
              </div>
              <PreviousVersionNote environment={environment} />
              <RestoreDatabase
                environment={environment}
                backups={backups}
                databases={databases}
                key={restoreBackup}
                initialBackup={restoreBackup}
                sourceEnvironments={sourceEnvironments}
              />
            </>
          )}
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
