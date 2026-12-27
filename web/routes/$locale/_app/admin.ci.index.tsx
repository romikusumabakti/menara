import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Pencil, Workflow } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { CiConnectionCard } from "@/components/ci-connection-form";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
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
import { Link } from "@/i18n/navigation";
import { listCiConnectionsQuery } from "@/web/api/ci-connections";
import { requireOrgRole } from "@/web/project-guard";
import { loaderQuery } from "@/web/query-client";
import { ListPending } from "./-components/list-pending";

export const Route = createFileRoute("/$locale/_app/admin/ci/")({
  beforeLoad: async ({ context: { queryClient } }) => {
    await requireOrgRole(queryClient, { integration: ["manage"] });
  },
  loader: async ({ context: { queryClient } }) => {
    await loaderQuery(queryClient, listCiConnectionsQuery());
  },
  pendingComponent: () => <ListPending />,
  component: CiPage,
});

// Today there is one CI connection, so the page is its settings card; the
// table appears only once there are more.
function CiPage() {
  const t = useTranslations("ci");
  const tCommon = useTranslations("common");
  const connections = useSuspenseQuery(listCiConnectionsQuery()).data;
  const columns = React.useMemo<
    DataTableColumnDef<(typeof connections)[number]>[]
  >(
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
        id: "baseUrl",
        meta: { label: t("colBaseUrl") },
        header: t("colBaseUrl"),
        cell: ({ row }) => (
          <span className="font-mono text-sm">{row.original.baseUrl}</span>
        ),
      },
      {
        id: "credentials",
        meta: { label: t("colCredentials") },
        header: t("colCredentials"),
        cell: ({ row }) => (
          <Badge variant={row.original.hasApiToken ? "secondary" : "outline"}>
            {row.original.hasApiToken ? t("apiTokenSet") : t("apiTokenNotSet")}
          </Badge>
        ),
      },
      {
        id: "actions",
        enableHiding: false,
        meta: { headClassName: "w-24", cellClassName: "w-24 text-end" },
        cell: ({ row }) => (
          <Link
            href={`/admin/ci/${row.original.id}`}
            className="inline-flex items-center gap-1 text-sm hover:underline"
          >
            <Pencil className="size-3.5" />
            {tCommon("edit")}
          </Link>
        ),
      },
    ],
    [t, tCommon]
  );

  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />
      {connections.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Workflow />
            </EmptyMedia>
            <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
            <EmptyDescription>{t("empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : connections.length === 1 && connections[0] ? (
        <div className="flex flex-col gap-4 max-w-2xl w-full">
          <CiConnectionCard connection={connections[0]} />
        </div>
      ) : (
        <DataTable
          fillHeight
          columns={columns}
          columnPinning={{ end: ["actions"] }}
          data={connections}
          getRowId={(c) => c.id}
          label={t("title")}
          countLabel={(count) => t("count", { count })}
        />
      )}
    </>
  );
}
