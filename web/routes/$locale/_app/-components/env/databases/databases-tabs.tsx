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
  // The Backups tab (the list) shows for either permission; "Run backup"
  // needs database:backup and the restore entries database:restore.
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
      // Except on phones the tabs fill the page column and each tab scrolls
      // its own region (the page does not); on a phone they are as tall as
      // their content and the page (main) scrolls.
      className="flex flex-col gap-4 md:@lg/page:min-h-0 md:@lg/page:flex-1"
    >
      {/* Page navigation: as wide as its tabs, at the start of the page. */}
      <TabsList variant="line" className="shrink-0">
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
          className="flex flex-col gap-4 md:@lg/page:min-h-0 md:@lg/page:flex-1"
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
            sourceEnvironments={sourceEnvironments}
            canBackup={canBackup}
            canRestore={canRestore}
          />
        </TabsContent>
      ) : null}

      <TabsContent
        value="manage"
        className="flex flex-col gap-4 md:@lg/page:min-h-0 md:@lg/page:flex-1 md:@lg/page:overflow-y-auto"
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
          className="flex flex-col gap-4 md:@lg/page:min-h-0 md:@lg/page:flex-1"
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
          className="flex flex-col gap-4 md:@lg/page:min-h-0 md:@lg/page:flex-1"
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
