import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, RotateCw, Table2 } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { DatabasePicker } from "@/components/database-picker";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import type { EnvironmentKind } from "@/lib/actions/types";
import { dbClientOffersDatabase } from "@/lib/db-client/access";
import type { DbObject } from "@/lib/db-client/catalog";
import { TX_IDLE_MS } from "@/lib/db-client/limits";
import type { DatabaseType } from "@/lib/services";
import type { DatabaseEntry } from "@/web/api/databases";
import {
  commitDbEdits,
  dbClientAccessQuery,
  dbObjectsQuery,
  rollbackDbEdits,
} from "@/web/api/db-client";
import {
  recordDbSessionActivity,
  useDbSessionActivity,
} from "@/web/api/db-client-activity";
import { AccessBadge, type DbClientAccessView } from "./access-badge";
import { DataGrid, dbTableKey } from "./data-grid";
import { DbClientAlert } from "./db-client-alert";
import { DbClientUnavailable } from "./db-client-unavailable";
import { failureOf, useDbClientErrorText } from "./use-db-client-error-text";

// The Data tab of an environment's Databases page (DB client, spec Goals
// 6-7): the database picker and the caller's access (as in the SQL tab),
// the object tree (schemas, tables and views with row estimates) and the
// picked object's rows (data-grid.tsx). Grid edits applied there keep a
// transaction open on the session; the banner here shows it with Commit /
// Rollback and the time left before the server rolls it back (5 minutes
// without activity, restarted by every call that reaches the session).

type Target = { environmentId: string; database: string };
type Picked = { schema: string; object: DbObject };

export function DataTab({
  environmentId,
  environmentKind,
  databases,
  database,
  onDatabaseChange,
  settingsHref,
}: {
  environmentId: string;
  environmentKind: EnvironmentKind | null;
  databases: DatabaseEntry[];
  database: string;
  onDatabaseChange: (database: string) => void;
  settingsHref: string | null;
}) {
  const t = useTranslations("databases.data");
  const access = useQuery(dbClientAccessQuery(environmentId));
  if (access.isPending) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-9 w-72" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }
  if (access.isError) {
    return (
      <DbClientUnavailable
        title={t("unavailableTitle")}
        failure={failureOf(access.error)}
        settingsHref={settingsHref}
      />
    );
  }
  return (
    // A different database: its own objects, rows, staged changes and
    // session (remounted, so nothing of the last one carries over).
    <DataWorkspace
      key={database}
      environmentId={environmentId}
      environmentKind={environmentKind}
      databases={databases}
      database={database}
      onDatabaseChange={onDatabaseChange}
      access={access.data}
    />
  );
}

function DataWorkspace({
  environmentId,
  environmentKind,
  databases,
  database,
  onDatabaseChange,
  access,
}: {
  environmentId: string;
  environmentKind: EnvironmentKind | null;
  databases: DatabaseEntry[];
  database: string;
  onDatabaseChange: (database: string) => void;
  access: DbClientAccessView;
}) {
  const t = useTranslations("databases.data");
  const tSql = useTranslations("databases.sql");
  const tCommon = useTranslations("common");
  const errorText = useDbClientErrorText();
  const queryClient = useQueryClient();
  const target = React.useMemo<Target>(
    () => ({ environmentId, database }),
    [environmentId, database]
  );
  const [picked, setPicked] = React.useState<Picked | null>(null);
  const [staged, setStaged] = React.useState(0);
  // A switch (another object or database) waiting for "discard staged".
  const [pendingSwitch, setPendingSwitch] = React.useState<(() => void) | null>(
    null
  );
  // The session's transaction as the browser last heard of it (any tab:
  // web/api/db-client-activity), and the server's idle rollback counted
  // from that last activity.
  const activity = useDbSessionActivity(target);
  // Derived from this database's own record only: another database's
  // session never shows (or commits) here.
  const open = activity?.inTransaction === true;
  const [txNote, setTxNote] = React.useState<string | null>(null);
  const [ending, setEnding] = React.useState(false);
  const deadline = open && activity ? activity.at + TX_IDLE_MS : null;
  // The transaction ended without our Commit / Rollback.
  const closeHere = (note: string | null) => {
    recordDbSessionActivity(target, false);
    setTxNote(note);
  };

  const guard = (action: () => void) => {
    if (staged > 0) setPendingSwitch(() => action);
    else action();
  };

  const refreshRows = () =>
    queryClient.invalidateQueries({ queryKey: dbTableKey(target) });

  async function end(commit: boolean) {
    setEnding(true);
    try {
      await (commit ? commitDbEdits(target) : rollbackDbEdits(target));
      setTxNote(null);
      toast.success(commit ? t("committed") : t("rolledBack"));
    } catch (error) {
      const failure = failureOf(error);
      if (failure.code === "dbClientNoTransaction") {
        closeHere("ended");
      } else if (failure.code === "dbClientTransactionAborted") {
        closeHere(errorText(failure));
      } else {
        setTxNote(errorText(failure));
      }
    } finally {
      setEnding(false);
      void refreshRows();
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {deadline !== null ? (
        <TransactionBanner
          deadline={deadline}
          ending={ending}
          onCommit={() => void end(true)}
          onRollback={() => void end(false)}
          onExpire={() => {
            closeHere("idle");
            void refreshRows();
          }}
        />
      ) : null}
      {txNote && !open ? (
        <DbClientAlert>
          <p>
            {txNote === "idle"
              ? t("txEndedIdle")
              : txNote === "ended"
                ? t("txEnded")
                : txNote}
          </p>
        </DbClientAlert>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col items-stretch gap-3 md:@lg/page:flex-row">
        <ObjectTree
          head={
            <>
              <DatabasePicker
                id="db-client-data-database"
                // Never another environment's database on the same server.
                databases={databases.filter((entry) =>
                  dbClientOffersDatabase(
                    access.engine,
                    entry.name,
                    access.databaseScope
                  )
                )}
                value={database}
                onChange={(next) => guard(() => onDatabaseChange(next))}
                disabled={deadline !== null}
                defaultSuffix={tSql("defaultSuffix")}
                placeholder={tSql("pickDatabase")}
                searchPlaceholder={tSql("searchDatabases")}
                emptyText={tSql("noDatabaseMatch")}
              />
              {picked ? null : (
                <div>
                  <AccessBadge
                    access={access}
                    environmentKind={environmentKind}
                  />
                </div>
              )}
            </>
          }
          target={target}
          picked={picked}
          onPick={(next) => {
            // The open one again: nothing to switch, nothing to discard.
            if (
              picked?.schema === next.schema &&
              picked.object.name === next.object.name
            ) {
              return;
            }
            guard(() => setPicked(next));
          }}
        />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
          {picked ? (
            <DataGrid
              toolbarStart={
                <>
                  <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium">
                    {picked.object.type === "view" ? (
                      <Eye className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <Table2 className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate">
                      {picked.schema}.{picked.object.name}
                    </span>
                  </h3>
                  <AccessBadge
                    access={access}
                    environmentKind={environmentKind}
                  />
                </>
              }
              key={`${picked.schema}\u0000${picked.object.name}`}
              target={target}
              engine={access.engine as DatabaseType}
              schema={picked.schema}
              object={picked.object}
              canChange={access.login !== "read"}
              transactionOpen={open}
              onStagedChange={setStaged}
            />
          ) : (
            <Empty className="flex-1 border border-dashed">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Table2 />
                </EmptyMedia>
                <EmptyTitle>{t("pickTitle")}</EmptyTitle>
                <EmptyDescription>{t("pickDescription")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </div>
      </div>

      <AlertDialog
        open={pendingSwitch !== null}
        onOpenChange={(open) => {
          if (!open) setPendingSwitch(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("discardTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("discardDescription", { count: staged })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const action = pendingSwitch;
                setPendingSwitch(null);
                setStaged(0);
                action?.();
              }}
            >
              {t("discard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Schemas with their tables and views (row estimates), searchable. */
function ObjectTree({
  head,
  target,
  picked,
  onPick,
}: {
  // The database picker (and, with no table picked, the access badge).
  head: React.ReactNode;
  target: Target;
  picked: Picked | null;
  onPick: (picked: Picked) => void;
}) {
  const t = useTranslations("databases.data");
  const errorText = useDbClientErrorText();
  // Shared with the SQL tab's completion (same query): a run there holds
  // the session, so this can answer dbClientBusy; Retry reads it again.
  const objects = useQuery(dbObjectsQuery(target));
  const [search, setSearch] = React.useState("");
  const needle = search.trim().toLowerCase();
  const schemas = (objects.data?.schemas ?? [])
    .map((schema) => ({
      name: schema.name,
      objects: schema.objects.filter(
        (o) => needle === "" || o.name.toLowerCase().includes(needle)
      ),
    }))
    .filter((schema) => schema.objects.length > 0);

  return (
    <nav
      aria-label={t("objectsLabel")}
      className="flex h-[32rem] min-h-0 w-full shrink-0 flex-col gap-2 self-stretch overflow-hidden rounded-lg border p-2 md:@lg/page:h-auto md:@lg/page:w-64"
    >
      {head}
      <Input
        type="search"
        aria-label={t("searchObjects")}
        placeholder={t("searchObjects")}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {objects.isPending ? (
          <div className="flex flex-col gap-1.5 p-1">
            <Skeleton className="h-5 w-3/4" />
            <Skeleton className="h-5 w-2/3" />
            <Skeleton className="h-5 w-4/5" />
          </div>
        ) : objects.isError ? (
          <DbClientAlert>
            <p>{errorText(failureOf(objects.error))}</p>
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={objects.isFetching}
                onClick={() => void objects.refetch()}
              >
                <RotateCw data-icon="inline-start" />
                {t("retry")}
              </Button>
            </div>
          </DbClientAlert>
        ) : schemas.length === 0 ? (
          <p className="p-1 text-sm text-muted-foreground">
            {needle ? t("noObjectMatch") : t("noObjects")}
          </p>
        ) : (
          schemas.map((schema) => (
            <div key={schema.name} className="flex flex-col gap-0.5 pb-2">
              <p className="px-2 py-1 text-xs font-medium text-muted-foreground">
                {schema.name}
              </p>
              <ul className="flex flex-col gap-0.5">
                {schema.objects.map((object) => {
                  const current =
                    picked?.schema === schema.name &&
                    picked.object.name === object.name;
                  const Icon = object.type === "view" ? Eye : Table2;
                  return (
                    <li key={object.name}>
                      <button
                        type="button"
                        aria-current={current || undefined}
                        title={object.type === "view" ? t("view") : undefined}
                        className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-start text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-[current=true]:bg-muted aria-[current=true]:font-medium"
                        onClick={() => onPick({ schema: schema.name, object })}
                      >
                        <Icon className="size-4 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 truncate font-mono">
                          {object.name}
                        </span>
                        {object.rowEstimate !== null ? (
                          <span className="ms-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                            {t("rowEstimate", { count: object.rowEstimate })}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))
        )}
        {objects.data?.truncated ? (
          <p className="p-1 text-xs text-muted-foreground">
            {t("objectsTruncated")}
          </p>
        ) : null}
      </div>
    </nav>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The open transaction: Commit / Rollback, and the time left before the
 * server's idle rollback (from the last call that reached the session).
 */
function TransactionBanner({
  deadline,
  ending,
  onCommit,
  onRollback,
  onExpire,
}: {
  deadline: number;
  ending: boolean;
  onCommit: () => void;
  onRollback: () => void;
  onExpire: () => void;
}) {
  const t = useTranslations("databases.data");
  const [now, setNow] = React.useState(() => Date.now());
  const expire = React.useEffectEvent(onExpire);
  React.useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= deadline) {
        clearInterval(timer);
        expire();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [deadline]);
  const left = Math.max(0, Math.ceil((deadline - now) / 1000));
  return (
    <div
      role="status"
      data-slot="db-transaction-banner"
      className="flex flex-wrap items-center gap-3 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-sm"
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="font-medium">{t("txOpen")}</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {t("txCountdown", {
            time: `${Math.floor(left / 60)}:${pad(left % 60)}`,
          })}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={ending}
          onClick={onRollback}
        >
          {t("rollback")}
        </Button>
        <Button type="button" size="sm" disabled={ending} onClick={onCommit}>
          {t("commit")}
        </Button>
      </div>
    </div>
  );
}
