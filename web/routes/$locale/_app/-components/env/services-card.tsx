import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Atom,
  Boxes,
  CircleAlert,
  Database,
  GitCommitHorizontal,
  Package,
  Plug,
  RefreshCw,
  Tag,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { CopyButton } from "@/components/copy-button";
import { RelativeTime } from "@/components/relative-time";
import { ServiceStatusBadge } from "@/components/service-status-badge";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Link } from "@/i18n/navigation";
import { matchServicesToTargets } from "@/lib/env/match-services";
import type { ServiceRole } from "@/lib/services";
import { cn } from "@/lib/utils";
import {
  type EnvironmentRunningItem,
  type EnvironmentWithServers,
  getEnvironmentRunningQuery,
} from "@/web/api/environments";
import {
  getAllServiceStatusesQuery,
  type ServiceStatusResult,
} from "@/web/api/services";
import { TargetStatusBadge } from "./deploys/target-status-badge";
import { type PendingServiceAction, ServiceActions } from "./service-actions";

// Only the roles Menara manages today (lib/services ServiceRole); the enum's
// seeded extra roles have no actions yet.
type EnvService = EnvironmentWithServers["services"][number] & {
  role: ServiceRole;
};

const SHORT_SHA = 7;
const ROLE_ORDER: Record<ServiceRole, number> = {
  db: 0,
  backend: 1,
  frontend: 2,
};
const isManagedRole = (
  s: EnvironmentWithServers["services"][number]
): s is EnvService => Object.hasOwn(ROLE_ORDER, s.role);
const ROLE_META = {
  db: { icon: Database, titleKey: "database" },
  backend: { icon: Plug, titleKey: "backend" },
  frontend: { icon: Atom, titleKey: "frontend" },
} as const;

const deploysHref = (envPath: string, componentKey: string) =>
  `${envPath}/deploys?service=${encodeURIComponent(componentKey)}`;

/**
 * What runs in the environment, in one card: a row per service (db, backend,
 * frontend) with its runtime status, actions and the deploy that supplies it,
 * then a row for every deploy target no service row claims
 * (lib/env/match-services). Rows paint from the environment at once; the
 * status probe and the deploy info fill in.
 */
export function ServicesCard({
  environment,
  envPath,
}: {
  environment: EnvironmentWithServers;
  // Readable base path of the environment (`/[projectKey]/[envSlug]`).
  envPath: string;
}) {
  const t = useTranslations("dashboard.services");
  const tCommon = useTranslations("common");
  const tServices = useTranslations("services");
  const tDash = useTranslations("dashboard");

  const services = React.useMemo(
    () =>
      environment.services
        .filter(isManagedRole)
        .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]),
    [environment.services]
  );
  const probe = useQuery({
    ...getAllServiceStatusesQuery(environment.id),
    enabled: services.length > 0,
  });
  const running = useQuery(getEnvironmentRunningQuery(environment.id));
  // One action at a time across the whole card.
  const [pending, setPending] = React.useState<PendingServiceAction>(null);

  // A failed probe toasts once per failure, not on every render.
  const toastedErrorAt = React.useRef(0);
  React.useEffect(() => {
    if (!probe.error || probe.errorUpdatedAt === toastedErrorAt.current) return;
    toastedErrorAt.current = probe.errorUpdatedAt;
    toast.error(
      probe.error instanceof Error
        ? probe.error.message
        : tCommon("errorGeneric")
    );
  });

  // Updates the rows in place: nothing unmounts while it runs, so an open run
  // dialog survives a refresh.
  const { refetch: refetchProbe } = probe;
  const { refetch: refetchRunning } = running;
  const hasServices = services.length > 0;
  // "Checking…" (and disabled actions) only on the first load and on a
  // refresh someone asked for; background refetches (window focus) update
  // the rows quietly.
  const [refreshing, setRefreshing] = React.useState(false);
  const refreshStatus = React.useCallback(async () => {
    if (!hasServices) return;
    setRefreshing(true);
    try {
      await refetchProbe();
    } finally {
      setRefreshing(false);
    }
  }, [hasServices, refetchProbe]);
  const refreshAll = React.useCallback(() => {
    void refreshStatus();
    void refetchRunning();
  }, [refreshStatus, refetchRunning]);

  const statuses = React.useMemo(() => {
    const map: Partial<Record<ServiceRole, ServiceStatusResult>> = {};
    for (const r of probe.data ?? []) map[r.role] = r;
    return map;
  }, [probe.data]);
  const statusLoading = refreshing || (probe.isFetching && !probe.data);

  const targets = running.data?.items ?? [];
  const { rows, unmatched } = React.useMemo(
    () => matchServicesToTargets(services, running.data?.items ?? []),
    [services, running.data]
  );
  // Pending without an error: a failed fetch shows its own error, never
  // skeletons or (with nothing else to list) the empty state.
  const deploysPending = running.isPending && !running.isError;
  const deploysFailed = running.isError;

  if (!hasServices && running.isSuccess && targets.length === 0) {
    return (
      <Card>
        <CardContent>
          <Empty className="p-6 md:p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Boxes />
              </EmptyMedia>
              <EmptyTitle>{t("empty")}</EmptyTitle>
              <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </CardContent>
      </Card>
    );
  }

  const busy = statusLoading || running.isFetching;
  const hasRows = rows.length + unmatched.length > 0 || deploysPending;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
        <div className="flex items-center gap-2">
          <Boxes className="size-4 text-muted-foreground" />
          <CardTitle className="text-base">{t("title")}</CardTitle>
        </div>
        <div className="flex items-center gap-1.5">
          {targets.length > 0 && (
            <Link
              href={`${envPath}/deploys`}
              className={buttonVariants({ variant: "ghost", size: "sm" })}
            >
              {t("deploys")}
              <ArrowUpRight data-icon="inline-end" />
            </Link>
          )}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={refreshAll}
                  disabled={busy}
                />
              }
            >
              <RefreshCw className={cn("size-4", busy && "animate-spin")} />
              {tServices("refresh")}
            </TooltipTrigger>
            <TooltipContent>{tServices("infoNote")}</TooltipContent>
          </Tooltip>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {deploysFailed && (
          <div
            role="alert"
            data-slot="deploys-error"
            className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            <CircleAlert className="size-4 shrink-0" />
            <span className="flex-1 min-w-0">{t("loadFailed")}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void refetchRunning()}
              disabled={running.isFetching}
            >
              {t("retry")}
            </Button>
          </div>
        )}
        {hasRows && (
          <ul className="flex flex-col divide-y divide-border/40">
            {rows.map(({ service, targets: supplied }) => (
              <li key={service.role} data-slot="service-row" className="py-3">
                <ServiceRow
                  service={service}
                  status={statuses[service.role] ?? null}
                  loading={statusLoading}
                  actions={
                    <ServiceActions
                      environmentId={environment.id}
                      role={service.role}
                      title={tDash(ROLE_META[service.role].titleKey)}
                      serviceName={service.serviceName}
                      serverName={service.server.name}
                      status={statuses[service.role] ?? null}
                      loading={statusLoading}
                      logsHref={`${envPath}/services/${service.role}/logs`}
                      pending={pending}
                      onPendingChange={setPending}
                      onRefresh={refreshStatus}
                    />
                  }
                />
                {deploysPending ? (
                  <Skeleton
                    data-slot="deploy-skeleton"
                    className="mt-2 ms-12 h-6 w-72 max-w-[calc(100%-3rem)]"
                  />
                ) : (
                  supplied.map((target) => (
                    <DeployLine
                      key={target.componentKey}
                      target={target}
                      envPath={envPath}
                      className="mt-2 ms-12"
                    />
                  ))
                )}
              </li>
            ))}
            {unmatched.map((target) => (
              <li
                key={target.componentKey}
                data-slot="target-row"
                className="py-3"
              >
                <TargetRow target={target} envPath={envPath} />
              </li>
            ))}
            {deploysPending && !hasServices && (
              <li className="py-3">
                <Skeleton data-slot="deploy-skeleton" className="h-9 w-full" />
              </li>
            )}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function ServiceRow({
  service,
  status,
  loading,
  actions,
}: {
  service: EnvService;
  status: ServiceStatusResult | null;
  loading: boolean;
  actions: React.ReactNode;
}) {
  const tDash = useTranslations("dashboard");
  const { icon: Icon } = ROLE_META[service.role];
  const state = status?.state ?? "unknown";
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0">
      <div className="flex flex-1 basis-64 items-center gap-3 min-w-0">
        <span className="size-9 rounded-md bg-muted/60 flex items-center justify-center shrink-0">
          <Icon className="size-4 text-muted-foreground" />
        </span>
        <div className="flex-1 min-w-0 flex flex-col gap-0.5">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm font-medium truncate">
              {tDash(ROLE_META[service.role].titleKey)}
            </span>
            <Badge
              variant="secondary"
              className="text-[10px] uppercase tracking-wide shrink-0"
            >
              {tDash(`serviceTypes.${service.serviceType}`)}
            </Badge>
          </div>
          <span className="text-xs text-muted-foreground truncate">
            <code className="font-mono">{service.serviceName}</code>
            <span> · {service.server.name}</span>
          </span>
          {service.role === "db" && (
            <span className="text-xs text-muted-foreground inline-flex items-center gap-1 truncate">
              <Tag className="size-3 shrink-0" />
              {tDash(`dbTypes.${service.dbType ?? ""}`)}
              <span aria-hidden="true">·</span>
              <code className="font-mono truncate">{service.dbName ?? ""}</code>
            </span>
          )}
          {status?.error && (
            <div className="text-xs text-destructive flex items-start gap-1.5">
              <CircleAlert className="size-3.5 shrink-0 mt-0.5" />
              <code className="font-mono break-all">{status.error}</code>
            </div>
          )}
        </div>
        <ServiceStatusBadge state={state} loading={loading} />
      </div>
      <div className="flex flex-wrap items-center gap-1.5 ps-12 sm:ps-0">
        {actions}
      </div>
    </div>
  );
}

/** A deploy target no service row claims: its own row, deploy info inline. */
function TargetRow({
  target,
  envPath,
}: {
  target: EnvironmentRunningItem;
  envPath: string;
}) {
  return (
    <div className="flex flex-col gap-2 min-w-0">
      <div className="flex items-center gap-3 min-w-0">
        <span className="size-9 rounded-md bg-muted/60 flex items-center justify-center shrink-0">
          <Package className="size-4 text-muted-foreground" />
        </span>
        <div className="flex-1 min-w-0 flex flex-col gap-0.5">
          <span className="text-sm font-medium truncate">
            {target.componentKey}
          </span>
          <span className="text-xs text-muted-foreground truncate">
            {target.repoFullName}
            <span> · {target.serverName}</span>
          </span>
        </div>
      </div>
      <DeployLine
        target={target}
        envPath={envPath}
        showKey={false}
        className="ms-12"
      />
    </div>
  );
}

/**
 * What a target runs: its status, tag, short commit (copyable) and when it
 * was deployed, whether it deploys on push, and a link to its Deploys tab.
 */
function DeployLine({
  target,
  envPath,
  showKey = true,
  className,
}: {
  target: EnvironmentRunningItem;
  envPath: string;
  showKey?: boolean;
  className?: string;
}) {
  const t = useTranslations("dashboard");
  const tDeploys = useTranslations("deploys");
  const shortSha = target.commitSha?.slice(0, SHORT_SHA) ?? null;
  return (
    <div
      data-slot="deploy-line"
      className={cn(
        "flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground min-w-0",
        className
      )}
    >
      {showKey && (
        <span className="inline-flex min-w-0 items-baseline gap-1.5">
          <code className="font-mono font-medium text-foreground">
            {target.componentKey}
          </code>
          <span className="truncate">{target.repoFullName}</span>
        </span>
      )}
      <TargetStatusBadge status={target.status} />
      {target.deployed && (
        <>
          {target.tag && (
            <span className="inline-flex min-w-0 items-center gap-1 text-foreground">
              <Tag className="size-3 shrink-0" />
              <span className="min-w-0 break-all">{target.tag}</span>
            </span>
          )}
          {shortSha && target.commitSha ? (
            <span className="inline-flex items-center gap-0.5">
              <GitCommitHorizontal className="size-3 shrink-0" />
              <code
                data-slot="commit"
                className="font-mono"
                title={target.commitSha}
              >
                {shortSha}
              </code>
              <CopyButton
                value={target.commitSha}
                label={t("services.copyCommit", { sha: shortSha })}
              />
            </span>
          ) : (
            <span>{t("unknownCommit")}</span>
          )}
          {target.deployedAt && <RelativeTime date={target.deployedAt} />}
        </>
      )}
      {target.autoDeploy && (
        <Badge variant="secondary">{tDeploys("autoDeploy")}</Badge>
      )}
      <Link
        href={deploysHref(envPath, target.componentKey)}
        aria-label={t("services.deploysOf", {
          component: target.componentKey,
        })}
        className="ms-auto inline-flex items-center gap-0.5 font-medium text-foreground underline-offset-4 hover:underline"
      >
        {t("services.deploys")}
        <ArrowUpRight className="size-3" />
      </Link>
    </div>
  );
}

export function ServicesCardSkeleton() {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center gap-2 space-y-0">
        <Skeleton className="size-4 rounded-sm" />
        <Skeleton className="h-5 w-24" />
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {Array.from({ length: 3 }, (_, i) => (
          <div key={i} className="flex flex-col gap-2 py-1">
            <div className="flex items-center gap-3">
              <Skeleton className="size-9 rounded-md shrink-0" />
              <div className="flex-1 flex flex-col gap-1.5">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-3 w-2/3" />
              </div>
              <Skeleton className="h-5 w-16" />
            </div>
            <Skeleton className="ms-12 h-6 w-72 max-w-[calc(100%-3rem)]" />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
