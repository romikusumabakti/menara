import { Ellipsis, Play, RotateCw, ScrollText, Square } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import { useProjectCan } from "@/components/project-role";
import { useEnvPath, useRunToast } from "@/components/run-toasts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Link } from "@/i18n/navigation";
import type { ServiceAction, ServiceRole } from "@/lib/services";
import {
  controlService,
  getAllServiceStatusesQuery,
  type ServiceStatusResult,
} from "@/web/api/services";

// The action in flight on the Stack card. Owned by the card so one action
// disables the buttons of every row.
export type PendingServiceAction = {
  role: ServiceRole;
  action: ServiceAction;
} | null;

export function ServiceActions({
  environmentId,
  role,
  title,
  serviceName,
  serverName,
  status,
  loading,
  logsHref,
  pending,
  onPendingChange,
}: {
  environmentId: string;
  role: ServiceRole;
  // The row's translated title (database, backend or frontend).
  title: string;
  serviceName: string;
  serverName: string;
  status: ServiceStatusResult | null;
  // A status fetch is in flight.
  loading: boolean;
  logsHref: string;
  pending: PendingServiceAction;
  onPendingChange: (next: PendingServiceAction) => void;
}) {
  const t = useTranslations("services");
  const tCommon = useTranslations("common");
  const tDash = useTranslations("dashboard");
  const dialog = useDialog();
  const canControl = useProjectCan({ service: ["control"] });
  const canRestart = useProjectCan({ service: ["restart"] }) || canControl;
  const canLogs = useProjectCan({ service: ["logs"] });

  const runToast = useRunToast();
  const envPath = useEnvPath();

  async function onAction(action: ServiceAction) {
    const ok = await dialog.confirm({
      title: t(`confirmTitle.${action}`),
      description: t("confirmDescription", {
        action: t(`actions.${action}`),
        target: title,
        serviceName,
      }),
      confirmText: t(`actions.${action}`),
      cancelText: tCommon("cancel"),
    });
    if (!ok) return;

    onPendingChange({ role, action });
    try {
      const { runId } = await controlService(environmentId, role, action);
      runToast({
        id: runId,
        title: `${t(`confirmTitle.${action}`)} · ${serviceName} · ${serverName}`,
        envPath,
        // The status probe shows what the action left running.
        invalidate: [getAllServiceStatusesQuery(environmentId).queryKey],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : tCommon("errorGeneric"));
    } finally {
      onPendingChange(null);
    }
  }

  const state = status?.state ?? "unknown";
  const busy = loading || pending !== null;
  const toggle: ServiceAction | null =
    canControl && state === "running"
      ? "stop"
      : canControl && state === "stopped"
        ? "start"
        : null;
  // No tooltip while the first status is still loading.
  const restartUnavailable =
    state === "not-found" || (state === "unknown" && !(loading && !status));

  function icon(action: ServiceAction, Icon: typeof Play) {
    return pending?.role === role && pending.action === action ? (
      <Spinner aria-hidden />
    ) : (
      <Icon />
    );
  }

  return (
    <>
      {canRestart &&
        (restartUnavailable ? (
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <Button size="sm" variant="outline" disabled>
                <RotateCw />
                {t("actions.restart")}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("unknownState")}</TooltipContent>
          </Tooltip>
        ) : (
          <Button
            size="sm"
            variant="outline"
            onClick={() => onAction("restart")}
            disabled={busy}
          >
            {icon("restart", RotateCw)}
            {t("actions.restart")}
          </Button>
        ))}
      {canLogs &&
        (state === "not-found" ? (
          <Button size="sm" variant="outline" disabled>
            <ScrollText />
            {t("actions.logs")}
          </Button>
        ) : (
          <Button
            render={<Link href={logsHref} />}
            nativeButton={false}
            size="sm"
            variant="outline"
          >
            <ScrollText />
            {t("actions.logs")}
          </Button>
        ))}
      {/* Start / Stop: rarer and disruptive, so one step away in a menu. */}
      {toggle && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={tDash("moreActions")}
                disabled={busy}
              />
            }
          >
            {icon(toggle, Ellipsis)}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => onAction(toggle)}>
              {toggle === "stop" ? <Square /> : <Play />}
              {t(`actions.${toggle}`)}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
}
