import { useQuery } from "@tanstack/react-query";
import { Eye, EyeOff, Server as ServerIcon } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DataTable,
  type DataTableColumnDef,
  DataTableColumnHeader,
} from "@/components/ui/data-table";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { TooltipHint } from "@/components/ui/tooltip";
import { formatBytes } from "@/lib/utils";
import {
  type DiscoveredGuestRow,
  hideGuest,
  listDiscoveredQuery,
  unhideGuest,
} from "@/web/api/proxmox";
import { apiErrorText } from "../admin/proxmox/error-text";
import { AdoptDialog } from "./adopt-dialog";
import { cpuPercent, ProxmoxStatusBadge } from "./proxmox-status";

/**
 * Guests Proxmox reports that no server is linked to: adopt one into a
 * server, or hide the ones Menara will never manage (for everyone).
 */
export function DiscoveredTab() {
  const t = useTranslations("serversProxmox");
  const tErrors = useTranslations("proxmox.errors");
  const [showHidden, setShowHidden] = React.useState(false);
  const [adopting, setAdopting] = React.useState<DiscoveredGuestRow | null>(
    null
  );
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const list = useQuery(
    listDiscoveredQuery(showHidden ? { includeHidden: true } : {})
  );

  const setHidden = React.useCallback(
    async (guest: DiscoveredGuestRow, hidden: boolean) => {
      setBusyId(guest.id);
      try {
        await (hidden ? hideGuest(guest.id) : unhideGuest(guest.id));
      } catch (error) {
        toast.error(apiErrorText(tErrors, error) || t("hideFailed"));
      } finally {
        setBusyId(null);
      }
    },
    [t, tErrors]
  );

  const columns = React.useMemo<DataTableColumnDef<DiscoveredGuestRow>[]>(
    () => [
      {
        accessorKey: "name",
        meta: { label: t("colName") },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colName")} />
        ),
        cell: ({ row }) => (
          <span className="flex items-center gap-2">
            <span className="font-medium">{row.original.name}</span>
            {row.original.hiddenAt ? (
              <Badge variant="outline">{t("hiddenBadge")}</Badge>
            ) : null}
          </span>
        ),
      },
      {
        id: "location",
        meta: { label: t("colLocation") },
        header: t("colLocation"),
        cell: ({ row }) => (
          <span className="text-sm text-muted-foreground">
            {t("location", {
              connection: row.original.connectionName,
              node: row.original.node,
              vmid: row.original.vmid,
            })}
          </span>
        ),
      },
      {
        id: "type",
        meta: { label: t("colType") },
        header: t("colType"),
        cell: ({ row }) => (
          <Badge variant="outline">
            {row.original.type === "lxc" ? t("typeLxc") : t("typeQemu")}
          </Badge>
        ),
      },
      {
        id: "status",
        meta: { label: t("colStatus") },
        header: t("colStatus"),
        cell: ({ row }) => <ProxmoxStatusBadge status={row.original.status} />,
      },
      {
        id: "address",
        meta: { label: t("colAddress") },
        header: t("colAddress"),
        cell: ({ row }) => <Addresses guest={row.original} />,
      },
      {
        id: "usage",
        meta: { label: t("colUsage") },
        header: t("colUsage"),
        cell: ({ row }) => <Usage guest={row.original} />,
      },
      {
        id: "actions",
        enableHiding: false,
        meta: { headClassName: "w-48", cellClassName: "w-48" },
        cell: ({ row }) => (
          <span className="flex justify-end gap-2">
            <Button
              size="sm"
              disabled={busyId === row.original.id}
              onClick={() => setAdopting(row.original)}
            >
              {t("adopt")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busyId === row.original.id}
              onClick={() => setHidden(row.original, !row.original.hiddenAt)}
            >
              {row.original.hiddenAt ? (
                <Eye className="size-4" />
              ) : (
                <EyeOff className="size-4" />
              )}
              {row.original.hiddenAt ? t("unhide") : t("hide")}
            </Button>
          </span>
        ),
      },
    ],
    [t, busyId, setHidden]
  );

  const guests = list.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {t("discoveredDescription")}
        </p>
        <div className="flex items-center gap-2">
          <Switch
            id="discovered-show-hidden"
            checked={showHidden}
            onCheckedChange={setShowHidden}
          />
          <Label htmlFor="discovered-show-hidden">{t("showHidden")}</Label>
        </div>
      </div>
      {list.isSuccess && guests.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
            <EmptyDescription>{t("empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <DataTable
          countLabel={(count) => t("count", { count })}
          columns={columns}
          data={guests}
          filterColumn="name"
          filterPlaceholder={t("searchPlaceholder")}
          getRowId={(row) => row.id}
          urlKey="disc"
        />
      )}
      {adopting ? (
        <AdoptDialog
          guest={adopting}
          onOpenChange={(open) => {
            if (!open) setAdopting(null);
          }}
        />
      ) : null}
    </div>
  );
}

/** Each address with where it came from; a guess is labelled as one. */
function Addresses({ guest }: { guest: DiscoveredGuestRow }) {
  const t = useTranslations("serversProxmox");
  if (guest.addresses.length === 0) {
    return (
      <span className="text-sm text-muted-foreground">{t("noAddress")}</span>
    );
  }
  return (
    <span className="flex flex-col gap-1">
      {guest.addresses.map((a) => (
        <span
          key={`${a.source}:${a.address}`}
          className="flex items-center gap-2"
        >
          <span className="font-mono text-sm">{a.address}</span>
          {a.source === "name" ? (
            <TooltipHint label={t("sourceGuessedHint")}>
              <Badge variant="outline" tabIndex={0}>
                {t("sourceGuessed")}
              </Badge>
            </TooltipHint>
          ) : (
            <Badge variant="secondary">{t("sourceConfig")}</Badge>
          )}
        </span>
      ))}
    </span>
  );
}

function Usage({ guest }: { guest: DiscoveredGuestRow }) {
  if (guest.status !== "running") {
    return <span className="text-sm text-muted-foreground">-</span>;
  }
  return (
    <span className="text-sm tabular-nums text-muted-foreground">
      {cpuPercent(guest.cpu)}% · {formatBytes(guest.mem)} /{" "}
      {formatBytes(guest.maxmem)}
    </span>
  );
}
