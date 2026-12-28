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
import { Field, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { TooltipHint } from "@/components/ui/tooltip";
import { Link } from "@/i18n/navigation";
import { formatBytes } from "@/lib/utils";
import {
  type DiscoveredGuestRow,
  hideGuest,
  type LinkSuggestionRow,
  linkSuggestionsQuery,
  listConnectionsQuery,
  listDiscoveredQuery,
  unhideGuest,
} from "@/web/api/proxmox";
import { apiErrorText } from "../admin/proxmox/error-text";
import { AdoptDialog } from "./adopt-dialog";
import { SuggestedGuests, SuggestionKind, useLinkGuest } from "./proxmox-card";
import { cpuPercent, ProxmoxStatusBadge } from "./proxmox-status";

// The connection select's value for "every connection".
const ALL_CONNECTIONS = "all";

/**
 * Guests Proxmox reports that no server is linked to: adopt one into a
 * server, or hide the ones Menara will never manage (for everyone). Above
 * them, the servers the sync could not link by itself, each with its
 * suggested guests. Rendered for org server:manage only (ServersTabs).
 */
export function DiscoveredTab({
  connectionId,
  onConnectionChange,
}: {
  /** Only this connection's guests; from the URL (`conn`). */
  connectionId?: string;
  onConnectionChange: (connectionId: string | undefined) => void;
}) {
  const t = useTranslations("serversProxmox");
  const tErrors = useTranslations("proxmox.errors");
  const [showHidden, setShowHidden] = React.useState(false);
  const [adopting, setAdopting] = React.useState<DiscoveredGuestRow | null>(
    null
  );
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const connections = useQuery(listConnectionsQuery());
  const connectionList = connections.data ?? [];
  // A stale id (a deleted connection) in the URL falls back to every one.
  const filter =
    connections.data && !connectionList.some((c) => c.id === connectionId)
      ? undefined
      : connectionId;
  const list = useQuery(
    listDiscoveredQuery({
      ...(filter ? { connectionId: filter } : {}),
      ...(showHidden ? { includeHidden: true } : {}),
    })
  );
  const suggestions = useQuery(linkSuggestionsQuery());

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
          // Two lines, so every column fits a laptop screen.
          <span className="flex flex-col whitespace-normal">
            <span>{row.original.connectionName}</span>
            <span className="text-xs text-muted-foreground">
              {t("guestPlace", {
                node: row.original.node,
                vmid: row.original.vmid,
              })}
            </span>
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
        meta: { headClassName: "w-px", cellClassName: "w-px" },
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
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {suggestions.data && suggestions.data.length > 0 ? (
        <LinkSuggestions suggestions={suggestions.data} />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {t("discoveredDescription")}
        </p>
        <div className="flex items-center gap-4">
          {connectionList.length > 1 ? (
            <Select
              value={filter ?? ALL_CONNECTIONS}
              onValueChange={(value) =>
                onConnectionChange(
                  value && value !== ALL_CONNECTIONS ? value : undefined
                )
              }
            >
              <SelectTrigger
                className="w-48"
                aria-label={t("filterConnection")}
              >
                <SelectValue>
                  {(value: string) =>
                    connectionList.find((c) => c.id === value)?.name ??
                    t("allConnections")
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_CONNECTIONS}>
                  {t("allConnections")}
                </SelectItem>
                {connectionList.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <Field orientation="horizontal" className="w-auto">
            <Switch
              id="discovered-show-hidden"
              checked={showHidden}
              onCheckedChange={setShowHidden}
            />
            <FieldLabel htmlFor="discovered-show-hidden">
              {t("showHidden")}
            </FieldLabel>
          </Field>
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
        // The table keeps at least a few rows; when the window is too short
        // for that under the suggestions, the page scrolls too.
        <div className="flex min-h-60 flex-1 flex-col">
          <DataTable
            fillHeight
            countLabel={(count) => t("count", { count })}
            columns={columns}
            columnPinning={{ end: ["actions"] }}
            data={guests}
            filterColumn="name"
            filterPlaceholder={t("searchPlaceholder")}
            getRowId={(row) => row.id}
            urlKey="disc"
          />
        </div>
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

/**
 * The servers the sync did not link by itself (a guessed or ambiguous match,
 * or a linked guest that moved), with their suggested guests and Link.
 */
function LinkSuggestions({
  suggestions,
}: {
  suggestions: LinkSuggestionRow[];
}) {
  const t = useTranslations("serversProxmox");
  const { busy, link } = useLinkGuest();
  return (
    <section className="flex max-h-64 shrink-0 flex-col gap-3 overflow-y-auto rounded-lg border p-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-sm font-medium">
          {t("suggestionsCount", { count: suggestions.length })}
        </h2>
        <p className="text-sm text-muted-foreground">{t("suggestionsHint")}</p>
      </div>
      {suggestions.map((s) => (
        <div key={s.serverId} className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/servers/${s.serverId}`}
              className="font-medium underline-offset-4 hover:underline"
            >
              {s.serverName}
            </Link>
            <SuggestionKind kind={s.kind} />
          </div>
          <SuggestedGuests
            guests={s.guests}
            busy={busy}
            onLink={(guestId) => link(s.serverId, guestId, s.current)}
          />
        </div>
      ))}
    </section>
  );
}

/** Each address with where it came from; a guess is labeled as one. */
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
          // The label drops under its address before the table scrolls sideways.
          className="flex flex-wrap items-center gap-x-2 gap-y-1 whitespace-normal"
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
