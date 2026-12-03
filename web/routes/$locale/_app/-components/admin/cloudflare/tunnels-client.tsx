import { Cloud, Pencil, Plus, Trash2 } from "lucide-react";
import * as React from "react";
import { useOptimistic, useTransition } from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import { Button } from "@/components/ui/button";
import {
  DataTable,
  type DataTableColumnDef,
  DataTableColumnHeader,
} from "@/components/ui/data-table";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { RowActions } from "@/components/ui/row-actions";
import { Link } from "@/i18n/navigation";
import {
  deleteTunnel,
  type TunnelRow as TunnelWithContext,
} from "@/web/api/tunnels";

export function TunnelsClient({
  tunnels,
  hasZones,
  canManage,
}: {
  tunnels: TunnelWithContext[];
  hasZones: boolean;
  canManage: boolean;
}) {
  const t = useTranslations("tunnels");
  const tCommon = useTranslations("common");
  const dialog = useDialog();
  const [isPending, startTransition] = useTransition();

  const [optimistic, removeOptimistic] = useOptimistic<
    TunnelWithContext[],
    string[]
  >(tunnels, (state, ids) => state.filter((row) => !ids.includes(row.id)));

  const onDelete = React.useCallback(
    async (tunnel: TunnelWithContext) => {
      const ok = await dialog.confirmTyping({
        title: t("deleteTitle"),
        // Spelled out because the wording matters: this removes Menara's
        // record, not the tunnel. Every hostname keeps working afterwards.
        description: t("deleteDescription", { name: tunnel.name }),
        phrase: tunnel.name,
        phraseLabel: tCommon("confirmTypingLabel"),
        placeholder: tCommon("confirmTypingPlaceholder"),
        confirmText: tCommon("delete"),
        cancelText: tCommon("cancel"),
      });
      if (!ok) return;
      startTransition(async () => {
        removeOptimistic([tunnel.id]);
        const result = await deleteTunnel(tunnel.id);
        if (!result.success) {
          toast.error(result.message);
          return;
        }
        toast.success(result.message ?? "");
      });
    },
    [dialog, t, tCommon, removeOptimistic]
  );

  const columns = React.useMemo<DataTableColumnDef<TunnelWithContext>[]>(
    () => [
      {
        accessorKey: "name",
        meta: { label: t("colName") },
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("colName")} />
        ),
        cell: ({ row }) => (
          <Link
            href={`/admin/cloudflare/local-tunnels/${row.original.id}`}
            className="font-medium hover:underline"
          >
            {row.getValue("name")}
          </Link>
        ),
      },
      {
        id: "server",
        meta: { label: t("colServer") },
        header: t("colServer"),
        cell: ({ row }) => (
          <span className="text-sm">
            {row.original.server.name}
            <span className="text-muted-foreground font-mono text-sm ml-2">
              {row.original.server.host}
            </span>
          </span>
        ),
      },
      {
        id: "zone",
        meta: { label: t("colZone") },
        header: t("colZone"),
        cell: ({ row }) => (
          <span className="font-mono text-sm">{row.original.zone.name}</span>
        ),
      },
      {
        accessorKey: "stackDir",
        meta: { label: t("colStackDir") },
        header: t("colStackDir"),
        cell: ({ row }) => (
          <span className="font-mono text-sm text-muted-foreground">
            {row.getValue("stackDir")}
          </span>
        ),
      },
      {
        id: "actions",
        enableHiding: false,
        meta: { headClassName: "w-24", cellClassName: "w-24" },
        cell: ({ row }) => (
          <RowActions
            label={tCommon("openMenu")}
            disabled={isPending}
            primary={{
              label: tCommon("edit"),
              icon: Pencil,
              href: `/admin/cloudflare/local-tunnels/${row.original.id}/edit`,
            }}
            items={[
              {
                label: tCommon("delete"),
                icon: Trash2,
                destructive: true,
                onSelect: () => onDelete(row.original),
              },
            ]}
          />
        ),
      },
    ],
    [t, tCommon, isPending, onDelete]
  );
  const visibleColumns = canManage
    ? columns
    : columns.filter((c) => c.id !== "actions");

  if (optimistic.length === 0) {
    return (
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Cloud />
          </EmptyMedia>
          <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
          <EmptyDescription>
            {hasZones ? t("empty") : t("emptyNoZone")}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="empty:hidden">
          {!canManage ? undefined : hasZones ? (
            <Button
              nativeButton={false}
              render={<Link href="/admin/cloudflare/local-tunnels/new" />}
            >
              <Plus className="size-4" />
              {t("addTunnel")}
            </Button>
          ) : (
            <Button
              nativeButton={false}
              render={<Link href="/admin/cloudflare/zones/new" />}
            >
              <Plus className="size-4" />
              {t("addZone")}
            </Button>
          )}
        </EmptyContent>
      </Empty>
    );
  }

  return (
    <DataTable
      countLabel={(count) => t("count", { count })}
      columns={visibleColumns}
      data={optimistic}
      filterColumn="name"
      filterPlaceholder={t("searchPlaceholder")}
      getRowId={(row) => row.id}
      urlKey="tunnels"
    />
  );
}
