import {
  CircleCheck,
  CircleExclamationPoint,
  CircleX,
  Globe,
  Plus,
  Trash,
} from "lucide-react";
import * as React from "react";
import { useTransition } from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import { TunnelRouteDialog } from "@/components/tunnel-route-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { RowActions } from "@/components/ui/row-actions";
import { RowContextMenu } from "@/components/ui/row-context-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  tableWrapperClass,
} from "@/components/ui/table";
import {
  attachTunnelNetwork,
  deleteTunnelRoute,
  type OriginCandidate,
  type RouteRow,
  type TunnelRoutesView,
  type TunnelRow as TunnelWithContext,
} from "@/web/api/tunnels";

export function RoutesClient({
  tunnel,
  view,
  candidates,
  canManage,
}: {
  tunnel: TunnelWithContext;
  view: TunnelRoutesView;
  candidates: OriginCandidate[];
  // tunnel:manage: add/delete hostnames and attach networks.
  canManage: boolean;
}) {
  const t = useTranslations("tunnels");
  const tCommon = useTranslations("common");
  const dialog = useDialog();
  const [isPending, startTransition] = useTransition();
  const [addOpen, setAddOpen] = React.useState(false);

  const onDelete = React.useCallback(
    async (route: RouteRow) => {
      const ok = await dialog.confirmTyping({
        title: t("routeDeleteTitle"),
        description: t("routeDeleteDescription", { hostname: route.hostname }),
        phrase: route.hostname,
        phraseLabel: tCommon("confirmTypingLabel"),
        placeholder: tCommon("confirmTypingPlaceholder"),
        confirmText: tCommon("delete"),
        cancelText: tCommon("cancel"),
      });
      if (!ok) return;
      startTransition(async () => {
        const result = await deleteTunnelRoute({
          tunnelId: tunnel.id,
          hostname: route.hostname,
        });
        if (!result.success) {
          toast.error(result.message);
          return;
        }
        toast.success(result.message ?? "");
      });
    },
    [dialog, t, tCommon, tunnel.id]
  );

  const onAttachNetwork = React.useCallback(
    async (network: string) => {
      const ok = await dialog.confirm({
        title: t("attachNetworkTitle"),
        description: t("attachNetworkDescription", {
          network,
          container: tunnel.containerName,
        }),
        confirmText: t("attachNetworkConfirm"),
        cancelText: tCommon("cancel"),
      });
      if (!ok) return;
      startTransition(async () => {
        const result = await attachTunnelNetwork({
          tunnelId: tunnel.id,
          network,
        });
        if (!result.success) {
          toast.error(result.message);
          return;
        }
        toast.success(result.message ?? "");
      });
    },
    [dialog, t, tCommon, tunnel.id, tunnel.containerName]
  );

  if (view.error) {
    return (
      <Alert variant="destructive">
        <CircleExclamationPoint className="size-4" />
        <AlertTitle>{t("readFailedTitle")}</AlertTitle>
        <AlertDescription>{view.error}</AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <HealthBadge
            state={view.containerState}
            ready={view.ready}
            label={{
              running: t("tunnelHealthy"),
              degraded: t("tunnelDegraded"),
              stopped: t("tunnelStopped"),
              missing: t("tunnelMissing", { container: tunnel.containerName }),
            }}
          />
          <span className="text-sm text-muted-foreground font-mono">
            {tunnel.stackDir}/{tunnel.configPath}
          </span>
        </div>
        {canManage ? (
          <Button onClick={() => setAddOpen(true)} disabled={isPending}>
            {isPending ? <Spinner aria-hidden /> : <Plus className="size-4" />}
            {t("addHostname")}
          </Button>
        ) : null}
      </div>

      {view.routes.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Globe />
            </EmptyMedia>
            <EmptyTitle>{t("routesEmptyTitle")}</EmptyTitle>
            <EmptyDescription>{t("routesEmpty")}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="empty:hidden">
            {canManage ? (
              <Button onClick={() => setAddOpen(true)}>
                <Plus className="size-4" />
                {t("addHostname")}
              </Button>
            ) : undefined}
          </EmptyContent>
        </Empty>
      ) : (
        <div className={tableWrapperClass}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("colHostname")}</TableHead>
                <TableHead>{t("colOrigin")}</TableHead>
                <TableHead>{t("colDns")}</TableHead>
                <TableHead>{t("colReachable")}</TableHead>
                {canManage ? <TableHead className="w-12" /> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {view.routes.map((route) => (
                <RowContextMenu key={route.hostname} render={<TableRow />}>
                  <TableCell>
                    <a
                      href={`https://${route.hostname}/`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-medium hover:underline"
                    >
                      {route.hostname}
                    </a>
                  </TableCell>
                  <TableCell className="font-mono text-sm">
                    {route.service}
                    {route.originState === "not-found" && (
                      <Badge variant="destructive" className="ml-2">
                        {t("originMissing")}
                      </Badge>
                    )}
                    {route.originState === "stopped" && (
                      <Badge variant="secondary" className="ml-2">
                        {t("originStopped")}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <DnsBadge route={route} />
                  </TableCell>
                  <TableCell>
                    {route.reachable === null ? (
                      <span className="text-muted-foreground text-xs">—</span>
                    ) : route.reachable ? (
                      <Badge variant="secondary">
                        <CircleCheck className="size-3" />
                        {t("reachableYes")}
                      </Badge>
                    ) : !canManage ? (
                      <Badge variant="outline">
                        <CircleX className="size-3 text-destructive" />
                        {t("reachableNo")}
                      </Badge>
                    ) : (
                      // The 502-at-the-edge case. Offer the fix inline rather
                      // than only naming the problem.
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={isPending || !route.origin}
                        onClick={() => {
                          const container = candidates.find(
                            (c) => c.name === route.origin?.host
                          );
                          const network = container?.networks[0];
                          if (network) onAttachNetwork(network);
                        }}
                      >
                        <CircleX className="size-3 text-destructive" />
                        {t("reachableNo")}
                      </Button>
                    )}
                  </TableCell>
                  {canManage ? (
                    <TableCell>
                      <RowActions
                        label={tCommon("openMenu")}
                        disabled={isPending}
                        items={[
                          {
                            label: tCommon("delete"),
                            icon: Trash,
                            destructive: true,
                            onSelect: () => onDelete(route),
                          },
                        ]}
                      />
                    </TableCell>
                  ) : null}
                </RowContextMenu>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <TunnelRouteDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        tunnel={tunnel}
        candidates={candidates}
        existing={view.routes.map((r) => r.hostname)}
      />
    </div>
  );
}

function HealthBadge({
  state,
  ready,
  label,
}: {
  state: TunnelRoutesView["containerState"];
  ready: boolean | null;
  label: {
    running: string;
    degraded: string;
    stopped: string;
    missing: string;
  };
}) {
  if (state === "not-found") {
    return <Badge variant="destructive">{label.missing}</Badge>;
  }
  if (state === "stopped") {
    return <Badge variant="destructive">{label.stopped}</Badge>;
  }
  if (ready) {
    return (
      <Badge variant="secondary">
        <CircleCheck className="size-3" />
        {label.running}
      </Badge>
    );
  }
  return <Badge variant="destructive">{label.degraded}</Badge>;
}

function DnsBadge({ route }: { route: RouteRow }) {
  const t = useTranslations("tunnels");
  switch (route.dns.state) {
    case "ok":
      return <Badge variant="secondary">{t("dnsOk")}</Badge>;
    case "missing":
      // Ingress without DNS: the route serves nothing because nothing resolves.
      return <Badge variant="destructive">{t("dnsMissing")}</Badge>;
    case "mismatch":
      // The dangerous one — the hostname resolves somewhere this tunnel does
      // not serve, so what users reach is not what this table describes.
      return (
        <Badge variant="destructive" title={route.dns.record.content}>
          {t("dnsMismatch")}
        </Badge>
      );
    default:
      return (
        <Badge variant="outline" title={route.dns.message}>
          {t("dnsUnknown")}
        </Badge>
      );
  }
}
