import { CircleExclamationPoint, Plus, Rocket, Settings } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { PageHeader } from "@/components/page-header";
import { useProjectCan } from "@/components/project-role";
import { useEnvPath, useRunToast } from "@/components/run-toasts";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Link, useRouter } from "@/i18n/navigation";
import { lockHoldText } from "@/lib/deploy/lock";
import { targetStatus } from "@/lib/deploy/target-status";
import { runHref } from "@/lib/nav-path";
import type { DeployTargetState } from "@/web/api/deploys";
import type { EnvironmentWithServers } from "@/web/api/environments";
import { ProvisioningPanel } from "../provisioning-panel";
import { DeployLockControl, useDeployLock } from "./deploy-lock";
import { type ActiveRun, isActive, TargetCard } from "./target-card";
import { environmentServers } from "./target-form-dialog";
import { TargetStatusBadge } from "./target-status-badge";

// The list crosses the wire as JSON, so timestamps arrive as ISO strings.
function statusOf(target: DeployTargetState) {
  return targetStatus({
    ...target,
    recentDeployments: target.recentDeployments.map((d) => ({
      status: d.status,
      tag: d.tag,
      createdAt: new Date(d.createdAt),
      finishedAt: d.finishedAt ? new Date(d.finishedAt) : null,
    })),
  });
}

/**
 * Deploy history, deploys and rollbacks. Deploy targets are edited in
 * Settings → Source & Deploy (`settingsHref`); with none yet, the empty state
 * leads there with the add-target dialog open (`addTargetHref`).
 */
export function DeploysClient({
  environment,
  targets,
  configComponentKeys = [],
  settingsHref,
  addTargetHref,
  refreshFailed = false,
  onRetry,
  retrying = false,
  service,
  onServiceChange,
  onOpenPipeline,
}: {
  environment: EnvironmentWithServers;
  targets: DeployTargetState[];
  // Components a config-only environment holds runtime config for.
  configComponentKeys?: string[];
  settingsHref: string;
  addTargetHref: string;
  // A background refetch failed: the list on screen may be out of date.
  refreshFailed?: boolean;
  onRetry?: () => void;
  // The retried refetch is in flight.
  retrying?: boolean;
  // The service tab named in the URL; an unknown one opens the first tab.
  service?: string;
  // Called with the clicked tab's component key. Without it the client keeps
  // the selection itself.
  onServiceChange?: (service: string) => void;
  // A CI pipeline row was clicked, with its `ci` search value.
  onOpenPipeline?: (ci: string) => void;
}) {
  const t = useTranslations("deploys");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const runToast = useRunToast();
  const envPath = useEnvPath();
  const canConfigure = useProjectCan({ deploy: ["configure"] });
  const lock = useDeployLock(environment.id).data?.lock ?? null;
  const tLock = useTranslations("deploys.lock");
  // With a reason: "Deploys are locked: <reason>"; without one the helper
  // already says who locked and until when.
  const lockedReason = lock
    ? lock.reason === null
      ? lockHoldText(
          {
            reason: null,
            lockedByName: lock.lockedBy?.name || tLock("holderUnknown"),
            expiresAt: new Date(lock.expiresAt),
          },
          tLock
        )
      : t("lock.disabledHint", { reason: lock.reason })
    : null;
  // Deploys in one environment run one at a time: a new one waits for this.
  const environmentBusy = targets.some((target) =>
    target.recentDeployments.some(isActive)
  );
  const [localService, setLocalService] = React.useState<string>();
  const sortedTargets = React.useMemo(
    () =>
      [...targets].sort((a, b) => a.componentKey.localeCompare(b.componentKey)),
    [targets]
  );
  const requested = service ?? localService;
  const activeTarget =
    sortedTargets.find((target) => target.componentKey === requested) ??
    sortedTargets[0];
  const serverNames = React.useMemo(
    () => new Map(environmentServers(environment).map((s) => [s.id, s.name])),
    [environment]
  );

  // A deploy or rollback just started: its toast follows the run, and when
  // it ends the deploy list and the dashboard's Running card (what the
  // deployment left running) are read again.
  function onRun(run: ActiveRun) {
    runToast({
      id: run.runId,
      title: t("runTitle", { tag: run.tag }),
      envPath,
      invalidate: [["deploys"], ["environments", "getEnvironmentRunning"]],
    });
  }

  // A past deploy's log: its run page.
  function onViewLog(runId: string) {
    router.push(runHref(envPath, runId));
  }

  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <DeployLockControl
              environmentId={environment.id}
              ownerId={environment.ownerId ?? null}
            />
            {canConfigure && (
              <Button
                variant="outline"
                render={<Link href={settingsHref} />}
                nativeButton={false}
                title={t("settingsHint")}
              >
                <Settings data-icon="inline-start" />
                {t("settingsLink")}
              </Button>
            )}
          </div>
        }
      />

      {refreshFailed && (
        <Alert variant="destructive">
          <CircleExclamationPoint aria-hidden />
          <AlertDescription>{t("loadFailed")}</AlertDescription>
          {onRetry && (
            <AlertAction>
              <Button
                variant="outline"
                size="sm"
                disabled={retrying}
                onClick={onRetry}
              >
                {retrying && <Spinner data-icon="inline-start" aria-hidden />}
                {tCommon("tryAgain")}
              </Button>
            </AlertAction>
          )}
        </Alert>
      )}

      <ProvisioningPanel environment={environment} targets={targets} />

      {targets.length === 0 && configComponentKeys.length > 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Rocket />
            </EmptyMedia>
            <EmptyTitle>{t("configOnlyTitle")}</EmptyTitle>
            <EmptyDescription>
              {t("configOnlyDescription", {
                components: configComponentKeys.join(", "),
              })}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : targets.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Rocket />
            </EmptyMedia>
            <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
            <EmptyDescription>
              {t(
                canConfigure ? "emptyDescription" : "emptyDescriptionReadOnly"
              )}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="empty:hidden">
            {canConfigure && (
              <Button
                render={<Link href={addTargetHref} />}
                nativeButton={false}
              >
                <Plus data-icon="inline-start" />
                {t("addTarget")}
              </Button>
            )}
          </EmptyContent>
        </Empty>
      ) : (
        <Tabs
          value={activeTarget?.componentKey}
          onValueChange={(next) =>
            onServiceChange
              ? onServiceChange(String(next))
              : setLocalService(String(next))
          }
        >
          {sortedTargets.length > 1 && (
            <TabsList variant="line">
              {sortedTargets.map((target) => (
                <TabsTrigger key={target.id} value={target.componentKey}>
                  {target.componentKey}
                  <TargetStatusBadge status={statusOf(target)} />
                </TabsTrigger>
              ))}
            </TabsList>
          )}
          {sortedTargets.map((target) => (
            <TabsContent key={target.id} value={target.componentKey}>
              <TargetCard
                target={target}
                serverName={serverNames.get(target.serverId) ?? ""}
                lockedReason={lockedReason}
                environmentBusy={environmentBusy}
                environmentId={environment.id}
                projectId={environment.projectId}
                onRun={onRun}
                onViewLog={onViewLog}
                onOpenPipeline={onOpenPipeline}
              />
            </TabsContent>
          ))}
        </Tabs>
      )}
    </>
  );
}
