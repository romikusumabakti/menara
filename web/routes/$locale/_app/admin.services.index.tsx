import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Boxes, Plus, Search } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { PageHeader } from "@/components/page-header";
import { RelativeTime } from "@/components/relative-time";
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
import { FacetedFilter } from "@/components/ui/faceted-filter";
import { Input } from "@/components/ui/input";
import { Link } from "@/i18n/navigation";
import {
  listServicesOverviewQuery,
  type ServiceOverviewRow,
} from "@/web/api/service-catalog";
import { requireOrgRole } from "@/web/project-guard";
import { loaderQuery } from "@/web/query-client";
import { ListPending } from "./-components/list-pending";
import { RegisterServicesDialog } from "./-components/services/register-services-dialog";

/** `?repo=` once or repeated: the repositories the list is filtered to. */
export function servicesSearch(search: Record<string, unknown>): {
  repo?: string[];
} {
  const raw = search.repo;
  const repos = (Array.isArray(raw) ? raw : [raw]).filter(
    (r): r is string => typeof r === "string" && r !== ""
  );
  return repos.length > 0 ? { repo: repos } : {};
}

/** The rows matching the search text (key or repository) and repositories. */
export function filterServices<S extends { key: string; repoFullName: string }>(
  services: readonly S[],
  query: string,
  repos: readonly string[]
): S[] {
  const q = query.trim().toLowerCase();
  return services.filter(
    (s) =>
      (repos.length === 0 || repos.includes(s.repoFullName)) &&
      (q === "" ||
        s.key.toLowerCase().includes(q) ||
        s.repoFullName.toLowerCase().includes(q))
  );
}

// The services Menara builds and deploys (Stage 8: a service is one
// buildable unit of a repository), under admin: org integration:manage, like
// the pipeline actions and variable templates on a service's page.
export const Route = createFileRoute("/$locale/_app/admin/services/")({
  validateSearch: servicesSearch,
  beforeLoad: async ({ context: { queryClient } }) => {
    await requireOrgRole(queryClient, { integration: ["manage"] });
  },
  loader: async ({ context: { queryClient } }) => {
    await loaderQuery(queryClient, listServicesOverviewQuery());
  },
  pendingComponent: () => <ListPending columns={5} />,
  component: ServicesPage,
});

const NO_REPOS: string[] = [];

function ServicesPage() {
  const t = useTranslations("serviceCatalog");
  const services = useSuspenseQuery(listServicesOverviewQuery()).data;
  const { repo = NO_REPOS } = Route.useSearch();
  const navigate = Route.useNavigate();
  const [query, setQuery] = React.useState("");
  const [registering, setRegistering] = React.useState(false);
  const visible = React.useMemo(
    () => filterServices(services, query, repo),
    [services, query, repo]
  );
  const columns = React.useMemo(() => serviceColumns(t), [t]);
  const repoOptions = [
    ...new Set([...services.map((s) => s.repoFullName), ...repo]),
  ]
    .sort()
    .map((r) => ({ value: r, label: r }));

  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        action={
          <Button onClick={() => setRegistering(true)}>
            <Plus data-icon="inline-start" />
            {t("register")}
          </Button>
        }
      />
      {services.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Boxes />
            </EmptyMedia>
            <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
            <EmptyDescription>{t("empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <DataTable
          fillHeight
          columns={columns}
          data={visible}
          getRowId={(service) => service.key}
          label={t("title")}
          countLabel={(count) => t("count", { count })}
          emptyMessage={t("noMatches")}
          resetKey={JSON.stringify([query, repo])}
          toolbar={
            <>
              <div className="relative w-full max-w-sm">
                <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("search")}
                  aria-label={t("search")}
                  className="ps-8"
                />
              </div>
              <FacetedFilter
                title={t("colRepo")}
                options={repoOptions}
                selected={repo}
                onChange={(next) =>
                  void navigate({
                    search: next.length > 0 ? { repo: next } : {},
                    replace: true,
                  })
                }
              />
            </>
          }
        />
      )}
      <RegisterServicesDialog
        open={registering}
        onOpenChange={setRegistering}
      />
    </>
  );
}

function serviceColumns(
  t: ReturnType<typeof useTranslations<"serviceCatalog">>
): DataTableColumnDef<ServiceOverviewRow>[] {
  return [
    {
      accessorKey: "key",
      meta: { label: t("colService") },
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title={t("colService")} />
      ),
      cell: ({ row: { original: service } }) => (
        <div className="flex items-center gap-2">
          <Link
            href={`/admin/services/${encodeURIComponent(service.key)}`}
            className="font-mono font-medium hover:underline"
          >
            {service.key}
          </Link>
          <Badge variant="outline">
            {service.pipelineMode === "generated"
              ? t("modeGenerated")
              : t("modeCustom")}
          </Badge>
        </div>
      ),
    },
    {
      accessorKey: "repoFullName",
      meta: { label: t("colRepo") },
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title={t("colRepo")} />
      ),
      cell: ({ row }) => (
        <span className="font-mono text-sm">{row.original.repoFullName}</span>
      ),
    },
    {
      id: "ci",
      meta: { label: t("colCi") },
      header: t("colCi"),
      cell: ({ row }) => row.original.ciConnectionName ?? "—",
    },
    {
      id: "lastBuild",
      meta: { label: t("colLastBuild") },
      header: t("colLastBuild"),
      cell: ({ row }) => {
        const build = row.original.lastBuild;
        return build ? (
          <div className="flex flex-col">
            <span className="font-mono">{build.tag}</span>
            <span className="text-xs text-muted-foreground">
              {build.branch} · <RelativeTime date={build.receivedAt} />
            </span>
          </div>
        ) : (
          <span className="text-muted-foreground">{t("noBuild")}</span>
        );
      },
    },
    {
      id: "usedBy",
      meta: { label: t("colUsedBy") },
      header: t("colUsedBy"),
      cell: ({ row }) =>
        t("usedBy", {
          projects: row.original.projectCount,
          environments: row.original.environmentCount,
        }),
    },
  ];
}
