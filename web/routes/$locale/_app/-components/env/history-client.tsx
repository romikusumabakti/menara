import {
  useQueryClient,
  useSuspenseInfiniteQuery,
} from "@tanstack/react-query";
import {
  CircleCheck,
  CircleExclamationPoint,
  RotateCcwClock as HistoryIcon,
  Zap,
} from "lucide-react";
import * as React from "react";
import { useFormatter, useTranslations } from "use-intl";
import { useActiveRuns } from "@/components/active-runs-provider";
import { Badge } from "@/components/ui/badge";
import {
  DataTable,
  type DataTableColumnDef,
  type DataTableFacet,
} from "@/components/ui/data-table";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { TooltipHint } from "@/components/ui/tooltip";
import { UserName } from "@/components/user/user-name";
import { useRunErrorText } from "@/hooks/use-run-error-text";
import { useRouter } from "@/i18n/navigation";
import { runActorLabel } from "@/lib/deploy/run-actor";
import { DATE_TIME } from "@/lib/format-date";
import { runHref } from "@/lib/nav-path";
import { USER_UNKNOWN } from "@/lib/runs-facets";
import {
  listEnvironmentRunsInfiniteQuery,
  type RunPageRow,
  type RunsPageFacets,
  runsFiltersFromSearch,
} from "@/web/api/runs";

const STATUSES = ["success", "failed", "started"] as const;
const STATUS_LABEL_KEY = {
  success: "statusSuccess",
  failed: "statusFailed",
  started: "statusRunning",
} as const;
// A kind the server reports that has no label here falls back to its raw value.
const KIND_LABEL_KEY: Record<string, string> = {
  backup: "kindBackup",
  restore: "kindRestore",
  mock_time: "kindMockTime",
  test: "kindTest",
  deploy: "kindDeploy",
  provision: "kindProvision",
  teardown: "kindTeardown",
  release: "kindRelease",
  other: "kindOther",
};

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  return `${m}m ${rs}s`;
}

/**
 * The facet options. Users and kinds come from the server's facets (the whole
 * environment, so a user whose runs sit on a page not loaded yet is still
 * offered); statuses are fixed.
 */
export function historyFacets(
  facets: RunsPageFacets | null,
  t: (key: string) => string
): DataTableFacet[] {
  const userOptions = (facets?.users ?? []).map((u) => ({
    value: u.id,
    label: u.name,
  }));
  if (facets?.hasUnknownUser) {
    userOptions.push({ value: USER_UNKNOWN, label: t("userUnknown") });
  }
  return [
    {
      columnId: "kind",
      title: t("colKind"),
      options: (facets?.kinds ?? []).map((kind) => ({
        value: kind,
        label: KIND_LABEL_KEY[kind] ? t(KIND_LABEL_KEY[kind]) : kind,
      })),
    },
    {
      columnId: "status",
      title: t("colStatus"),
      options: STATUSES.map((s) => ({
        value: s,
        label: t(STATUS_LABEL_KEY[s]),
      })),
    },
    { columnId: "user", title: t("colUser"), options: userOptions },
  ];
}

/**
 * Refetch the history when a run of this environment starts or finishes. The
 * shell's running-runs stream (a snapshot of every project's started runs) is
 * the signal: this environment's set of running ids changing means a run
 * started or ended. Other environments never move it.
 */
function useRunEventsRefresh(environmentId: string) {
  const queryClient = useQueryClient();
  const active = useActiveRuns();
  const signature = active
    .filter((run) => run.environmentId === environmentId)
    .map((run) => run.id)
    .sort()
    .join(",");
  const seen = React.useRef(signature);
  React.useEffect(() => {
    if (seen.current === signature) return;
    seen.current = signature;
    void queryClient.invalidateQueries({
      queryKey: ["runs", "listEnvironmentRunsPage", environmentId],
    });
  }, [signature, environmentId, queryClient]);
}

export function HistoryClient({
  environmentId,
  envPath,
  search,
}: {
  environmentId: string;
  /** `/KEY/slug`: each row opens its run's page under it. */
  envPath: string;
  /** The page's URL params; the `hist_*` ones become the server filters. */
  search: Record<string, string | undefined>;
}) {
  const t = useTranslations("history");
  const router = useRouter();
  const runErrorText = useRunErrorText();
  const format = useFormatter();
  const filters = React.useMemo(() => runsFiltersFromSearch(search), [search]);
  const list = useSuspenseInfiniteQuery(
    listEnvironmentRunsInfiniteQuery(environmentId, filters)
  );
  useRunEventsRefresh(environmentId);
  const runs = React.useMemo(
    () => list.data.pages.flatMap((page) => page.rows),
    [list.data.pages]
  );
  const first = list.data.pages[0];

  // Tick every second so the duration column for in-progress runs updates
  // live. Cheap because only the loaded rows' cells re-render.
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!runs.some((run) => run.status === "started")) return;
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [runs]);

  const columns = React.useMemo<DataTableColumnDef<RunPageRow>[]>(
    () => [
      {
        id: "status",
        accessorKey: "status",
        header: t("colStatus"),
        enableSorting: false,
        cell: ({ row }) => (
          <StatusBadge
            status={row.original.status}
            errorText={runErrorText(row.original)}
            t={t}
          />
        ),
        meta: { headClassName: "w-32", label: t("colStatus") },
      },
      {
        accessorKey: "description",
        enableSorting: false,
        meta: { label: t("colDescription"), cellClassName: "max-w-[28rem]" },
        header: t("colDescription"),
        cell: ({ row }) => {
          const description = row.getValue("description") as string;
          return (
            <span className="font-medium block truncate" title={description}>
              {description}
            </span>
          );
        },
      },
      {
        // Filter-only: `kind` has no column of its own, but the facet needs a
        // column to hang on, and a hidden column still takes part in filtering.
        id: "kind",
        accessorFn: (row) => row.kind ?? "other",
        enableSorting: false,
        enableHiding: false,
        meta: { label: t("colKind") },
      },
      {
        id: "user",
        // An auto run resolved to a Menara user filters under that user.
        accessorFn: (row) => row.user?.id ?? row.autoUser?.id ?? USER_UNKNOWN,
        enableSorting: false,
        meta: { label: t("colUser") },
        header: t("colUser"),
        cell: ({ row }) => <RunActorCell run={row.original} />,
      },
      {
        // The server's order is fixed (newest first), so no column sorts.
        accessorKey: "runAt",
        enableSorting: false,
        meta: { label: t("colRunAt") },
        header: t("colRunAt"),
        cell: ({ row }) => (
          <span className="text-sm text-muted-foreground">
            {format.dateTime(
              new Date(row.getValue("runAt") as Date),
              DATE_TIME
            )}
          </span>
        ),
      },
      {
        id: "duration",
        enableSorting: false,
        meta: { label: t("colDuration") },
        header: t("colDuration"),
        cell: ({ row }) => {
          const run = row.original;
          // Tasks still running have no completedAt; show live elapsed time
          // so the user sees the operation hasn't stalled.
          const endMs = run.completedAt
            ? new Date(run.completedAt).getTime()
            : Date.now();
          const ms = endMs - new Date(run.runAt).getTime();
          return (
            <span className="font-mono text-sm text-muted-foreground tabular-nums">
              {formatDuration(ms)}
            </span>
          );
        },
      },
    ],
    [t, format, runErrorText]
  );

  const facets = React.useMemo(
    () => historyFacets(first?.facets ?? null, t),
    [first?.facets, t]
  );

  if (runs.length === 0 && Object.keys(filters).length === 0) {
    return (
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <HistoryIcon />
          </EmptyMedia>
          <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
          <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <DataTable
      countLabel={(count) => t("count", { count })}
      fillHeight
      columns={columns}
      data={runs}
      getRowId={(run) => run.id}
      onRowClick={(run) => router.push(runHref(envPath, run.id))}
      filterColumn="description"
      filterPlaceholder={t("searchPlaceholder")}
      urlKey="hist"
      facets={facets}
      initialColumnVisibility={{ kind: false }}
      infinite={{
        total: first?.total ?? null,
        hasNextPage: list.hasNextPage,
        isFetchingNextPage: list.isFetchingNextPage,
        isError: list.isFetchNextPageError,
        fetchNextPage: () => {
          void list.fetchNextPage();
        },
      }}
    />
  );
}

/** Who ran it; History's "By" cell and the run page's actor. */
export function RunActorCell({
  run,
}: {
  run: Pick<RunPageRow, "user" | "autoUser" | "triggeredBy">;
}) {
  const t = useTranslations("history");
  const actor = runActorLabel({
    userName: run.user?.name,
    autoUserName: run.autoUser?.name,
    triggeredBy: run.triggeredBy,
  });
  switch (actor.kind) {
    case "user":
      return (
        <UserName
          user={run.user}
          avatar
          className="text-sm text-muted-foreground"
        />
      );
    case "autoUser":
      return (
        <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <Zap className="size-3.5 shrink-0" aria-hidden />
          {t.rich("byAutoAppUser", {
            name: actor.name,
            user: () => <UserName user={run.autoUser} avatar />,
          })}
        </span>
      );
    case "auto":
      return (
        <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <Zap className="size-3.5 shrink-0" aria-hidden />
          {t("byAutoUser", { user: actor.by ?? "" })}
        </span>
      );
    default:
      return (
        <span className="text-sm italic text-muted-foreground">
          {t("userUnknown")}
        </span>
      );
  }
}

export function StatusBadge({
  status,
  errorText,
  t,
}: {
  status: RunPageRow["status"];
  errorText: string;
  t: (key: string) => string;
}) {
  if (status === "success") {
    return (
      <Badge className="bg-success/15 text-success hover:bg-success/15 border-transparent gap-1">
        <CircleCheck className="size-3" />
        {t("statusSuccess")}
      </Badge>
    );
  }
  if (status === "failed") {
    const badge = (
      <Badge variant="destructive" className="gap-1">
        <CircleExclamationPoint className="size-3" />
        {t("statusFailed")}
      </Badge>
    );
    // Why it failed, on hover or focus of the badge.
    return errorText ? (
      <TooltipHint label={errorText}>
        <button type="button" className="rounded-full">
          {badge}
        </button>
      </TooltipHint>
    ) : (
      badge
    );
  }
  return (
    <Badge variant="secondary" className="gap-1">
      <Spinner className="size-3" aria-hidden />
      {t("statusRunning")}
    </Badge>
  );
}
