import {
  Cpu,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Stethoscope,
  Trash,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import { RelativeTime } from "@/components/relative-time";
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
import { RowActions } from "@/components/ui/row-actions";
import {
  type ConnectionRow,
  deleteConnection,
  syncNow,
} from "@/web/api/proxmox";
import { ConnectionDialog } from "./connection-dialog";
import { apiErrorText, proxmoxErrorText } from "./error-text";
import { TestConnectionDialog } from "./test-connection-dialog";
import { TrustCertificateDialog } from "./trust-certificate-dialog";

type Active =
  | { type: "add" }
  | { type: "edit" | "trust" | "test"; connection: ConnectionRow };

export function ConnectionsClient({
  connections,
}: {
  connections: ConnectionRow[];
}) {
  const t = useTranslations("proxmoxAdmin");
  const tErrors = useTranslations("proxmox.errors");
  const tCommon = useTranslations("common");
  const dialog = useDialog();
  const [active, setActive] = React.useState<Active | null>(null);
  const [syncing, setSyncing] = React.useState(false);

  async function onSync() {
    setSyncing(true);
    try {
      const result = await syncNow();
      if (result.running) toast.info(t("syncRunning"));
      else toast.success(t("syncDone"));
    } catch (error) {
      toast.error(apiErrorText(tErrors, error));
    } finally {
      setSyncing(false);
    }
  }

  const onDelete = React.useCallback(
    async (connection: ConnectionRow) => {
      const ok = await dialog.confirm({
        title: t("deleteTitle"),
        description: t("deleteDescription", { name: connection.name }),
        confirmText: tCommon("delete"),
        cancelText: tCommon("cancel"),
        destructive: true,
      });
      if (!ok) return;
      try {
        await deleteConnection(connection.id);
        toast.success(t("deleted"));
      } catch (error) {
        toast.error(apiErrorText(tErrors, error));
      }
    },
    [dialog, t, tCommon, tErrors]
  );

  const columns = React.useMemo<DataTableColumnDef<ConnectionRow>[]>(
    () => [
      {
        accessorKey: "name",
        meta: { label: t("colName") },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colName")} />
        ),
        cell: ({ row }) => (
          <span className="font-medium">{row.original.name}</span>
        ),
      },
      {
        accessorKey: "apiUrl",
        meta: { label: t("colApiUrl") },
        header: t("colApiUrl"),
        cell: ({ row }) => (
          <span className="font-mono text-sm text-muted-foreground">
            {row.original.apiUrl}
          </span>
        ),
      },
      {
        id: "lastSync",
        meta: { label: t("colLastSync") },
        header: t("colLastSync"),
        cell: ({ row }) => {
          const { lastSyncAt, lastErrorCode, lastErrorParams } = row.original;
          return (
            <div className="flex flex-col gap-0.5">
              {lastSyncAt ? (
                <RelativeTime date={lastSyncAt} />
              ) : (
                <span className="text-muted-foreground">
                  {t("neverSynced")}
                </span>
              )}
              {lastErrorCode && (
                <span className="text-sm text-destructive">
                  {proxmoxErrorText(tErrors, lastErrorCode, lastErrorParams)}
                </span>
              )}
            </div>
          );
        },
      },
      {
        accessorKey: "guestCount",
        meta: { label: t("colGuests") },
        header: t("colGuests"),
        cell: ({ row }) => row.original.guestCount,
      },
      {
        id: "actions",
        enableHiding: false,
        meta: { headClassName: "w-24", cellClassName: "w-24" },
        cell: ({ row }) => {
          const connection = row.original;
          return (
            <RowActions
              label={tCommon("openMenu")}
              primary={{
                label: t("test"),
                icon: Stethoscope,
                onSelect: () => setActive({ type: "test", connection }),
              }}
              items={[
                {
                  label: tCommon("edit"),
                  icon: Pencil,
                  onSelect: () => setActive({ type: "edit", connection }),
                },
                ...(connection.lastErrorCode === "proxmoxCertificateChanged"
                  ? [
                      {
                        label: t("trust"),
                        icon: ShieldCheck,
                        onSelect: () =>
                          setActive({ type: "trust", connection }),
                      },
                    ]
                  : []),
                {
                  label: tCommon("delete"),
                  icon: Trash,
                  destructive: true,
                  onSelect: () => onDelete(connection),
                },
              ]}
            />
          );
        },
      },
    ],
    [t, tCommon, tErrors, onDelete]
  );

  const close = (open: boolean) => !open && setActive(null);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Button onClick={() => setActive({ type: "add" })}>
          <Plus className="size-4" />
          {t("addConnection")}
        </Button>
        <Button
          variant="outline"
          onClick={onSync}
          disabled={syncing || connections.length === 0}
        >
          <RefreshCw className="size-4" />
          {t("syncNow")}
        </Button>
      </div>
      {connections.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Cpu />
            </EmptyMedia>
            <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
            <EmptyDescription>{t("empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <DataTable
          fillHeight
          columnPinning={{ end: ["actions"] }}
          countLabel={(count) => t("count", { count })}
          columns={columns}
          data={connections}
          filterColumn="name"
          filterPlaceholder={t("searchPlaceholder")}
          getRowId={(row) => row.id}
          urlKey="proxmox"
        />
      )}
      {active?.type === "add" && (
        <ConnectionDialog connection={null} onOpenChange={close} />
      )}
      {active?.type === "edit" && (
        <ConnectionDialog connection={active.connection} onOpenChange={close} />
      )}
      {active?.type === "trust" && (
        <TrustCertificateDialog
          connection={active.connection}
          onOpenChange={close}
        />
      )}
      {active?.type === "test" && (
        <TestConnectionDialog
          connection={active.connection}
          onOpenChange={close}
        />
      )}
    </div>
  );
}
