import { queryOptions, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Suspense } from "react";
import { useTranslations } from "use-intl";
import { DiskBanner } from "@/components/disk-banner";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { canAnyProject, canOrg, canProject } from "@/lib/permissions";
import { dbService, hasService } from "@/lib/services";
import { type getBackupList, getBackupListQuery } from "@/web/api/backups";
import { getDatabaseListQuery } from "@/web/api/databases";
import {
  type EnvironmentWithServers,
  getEnvironmentByIdQuery,
  listEnvironmentsQuery,
} from "@/web/api/environments";
import { useMe } from "@/web/api/session";
import { loaderQuery } from "@/web/query-client";
import { DatabasesTabs } from "./-components/env/databases/databases-tabs";
import { DatabasesTabsSkeleton } from "./-components/env/databases/databases-tabs-skeleton";
import { DatabasesPending } from "./-components/env/skeletons";

// Stands in for the backup list when the role can neither back up nor restore:
// nothing to fetch.
const NO_BACKUPS = queryOptions({
  queryKey: ["backups", "getBackupList", ["none"] as [string]],
  queryFn: (): ReturnType<typeof getBackupList> =>
    Promise.resolve({ success: true, data: [] }),
  staleTime: Number.POSITIVE_INFINITY,
});

// The DB client's tabs (Data and SQL) take the database from `db`; the
// others ignore it.
type Tab = "manage" | "backup" | "restore" | "data" | "sql";
const TABS: readonly Tab[] = ["manage", "backup", "restore", "data", "sql"];

type DatabasesSearch = { tab?: Tab; db?: string };

export const Route = createFileRoute(
  "/$locale/_app/$projectKey/$envSlug/databases"
)({
  validateSearch: (search: Record<string, unknown>): DatabasesSearch => ({
    tab: TABS.includes(search.tab as Tab) ? (search.tab as Tab) : undefined,
    ...(typeof search.db === "string" && search.db ? { db: search.db } : {}),
  }),
  // Any project role may open the page (the Manage tab lists databases on
  // project:read); Backup (the list) and Restore only render for roles that may
  // use them.
  loader: async ({ context: { queryClient, environmentId, role } }) => {
    // The DB/backup lists are synchronous SSH probes to the remote DB host;
    // they stream behind Suspense so the tab shell paints instantly instead
    // of blocking the page on remote latency. Start them, don't await.
    void queryClient.prefetchQuery(getDatabaseListQuery(environmentId));
    if (
      canAnyProject(role, [{ database: ["backup"] }, { database: ["restore"] }])
    ) {
      void queryClient.prefetchQuery(getBackupListQuery(environmentId));
    }
    void queryClient.prefetchQuery(listEnvironmentsQuery());
    await loaderQuery(queryClient, getEnvironmentByIdQuery(environmentId));
  },
  pendingComponent: DatabasesPending,
  component: DatabasesPage,
});

function DatabasesPage() {
  const { tab, db } = Route.useSearch();
  const navigate = Route.useNavigate();
  const { projectKey, envSlug } = Route.useParams();
  const { environmentId, role } = Route.useRouteContext();
  const me = useMe();
  const t = useTranslations("databases");
  const tCommon = useTranslations("common");
  const environment = useSuspenseQuery(
    getEnvironmentByIdQuery(environmentId)
  ).data;
  const canBackup = canProject(role, { database: ["backup"] });
  const canRestore = canProject(role, { database: ["restore"] });
  const canListBackups = canBackup || canRestore;
  // The DB client's Data and SQL tabs: database:query (engineers and the
  // qa set).
  const canQuery = canProject(role, { database: ["query"] });
  // Turning its logins on takes org server:manage, on the Settings page
  // (environment:update).
  const settingsHref =
    canOrg(me?.orgRole, { server: ["manage"] }) &&
    canProject(role, { environment: ["update"] })
      ? `/${projectKey}/${envSlug}/settings?tab=database`
      : null;

  if (!environment) {
    return <p>{tCommon("environmentNotFound")}</p>;
  }

  if (!hasService(environment, "db")) {
    return <p className="text-muted-foreground">{t("noDatabase")}</p>;
  }

  const allowedTabs = [
    ...(canListBackups ? (["backup"] as const) : []),
    ...(canRestore ? (["restore"] as const) : []),
    "manage" as const,
    ...(canQuery ? (["data", "sql"] as const) : []),
  ];
  const currentTab =
    allowedTabs.find((allowed) => allowed === tab) ??
    allowedTabs[0] ??
    "manage";
  const wide = currentTab === "sql" || currentTab === "data";

  return (
    <>
      <PageHeader
        className="shrink-0"
        title={t("title")}
        subtitle={t("subtitle")}
      />
      <DiskBanner servers={environment.services.map((s) => s.server)} />

      {/* No `flex-1`: the card hugs its content, so the short Backup/Restore
          tabs stay compact. It still carries `min-h-0` + `overflow-hidden` so
          the tall Manage tab shrinks to the available height and scrolls its
          list internally instead of pushing the page into a scroll. */}
      {/* The Data and SQL tabs take the page's width: grids and an editor. */}
      <Card
        className="w-full max-w-4xl flex min-h-0 flex-col overflow-hidden data-wide:max-w-none"
        data-wide={wide || undefined}
      >
        <CardContent className="flex flex-1 min-h-0 flex-col">
          <Suspense fallback={<DatabasesTabsSkeleton />}>
            <DatabasesContent
              environment={environment}
              tab={currentTab}
              onTabChange={(next) =>
                navigate({
                  search: (prev) => ({ ...prev, tab: next }),
                  replace: true,
                })
              }
              database={db}
              onDatabaseChange={(next) =>
                navigate({
                  search: (prev) => ({ ...prev, db: next }),
                  replace: true,
                })
              }
              canBackup={canBackup}
              canRestore={canRestore}
              canListBackups={canListBackups}
              canQuery={canQuery}
              settingsHref={settingsHref}
            />
          </Suspense>
        </CardContent>
      </Card>
    </>
  );
}

// Everything that awaits a remote SSH probe lives here so the page shell above
// can render before any of it resolves.
function DatabasesContent({
  environment,
  tab,
  onTabChange,
  database,
  onDatabaseChange,
  canBackup,
  canRestore,
  canListBackups,
  canQuery,
  settingsHref,
}: {
  environment: EnvironmentWithServers;
  tab: Tab;
  onTabChange: (tab: Tab) => void;
  database: string | undefined;
  onDatabaseChange: (database: string) => void;
  canBackup: boolean;
  canRestore: boolean;
  canListBackups: boolean;
  canQuery: boolean;
  settingsHref: string | null;
}) {
  // Best-effort enumeration; both lists degrade gracefully so a single failing
  // probe never blocks the page from rendering the other tabs. `allProjects`
  // feeds the restore tab's "source environment" picker (filtered client-side
  // to ones sharing this environment's DB location).
  const dbResult = useSuspenseQuery(getDatabaseListQuery(environment.id)).data;
  // getBackupList needs database:backup or database:restore and fails without.
  const backupResult = useSuspenseQuery(
    canListBackups ? getBackupListQuery(environment.id) : NO_BACKUPS
  ).data;
  const allProjects = useSuspenseQuery(listEnvironmentsQuery()).data;
  const databases = dbResult.success
    ? dbResult.data
    : [
        {
          name: dbService(environment).dbName ?? "",
          isDefault: true,
          hasPreviousCopy: false,
          hasUnrecordedPreviousCopy: false,
        },
      ];
  const orphanedCopies = dbResult.success ? dbResult.orphanedCopies : [];
  const listError = dbResult.success ? null : dbResult.error;
  const backups = backupResult.success ? backupResult.data : [];
  const backupListError = backupResult.success ? null : backupResult.error;

  return (
    <DatabasesTabs
      environment={environment}
      databases={databases}
      orphanedCopies={orphanedCopies}
      backups={backups}
      allProjects={allProjects}
      listError={listError}
      backupListError={backupListError}
      tab={tab}
      onTabChange={onTabChange}
      database={database}
      onDatabaseChange={onDatabaseChange}
      canBackup={canBackup}
      canRestore={canRestore}
      canQuery={canQuery}
      settingsHref={settingsHref}
    />
  );
}
