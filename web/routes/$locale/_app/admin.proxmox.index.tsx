import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { PageHeader } from "@/components/page-header";
import { UPSTREAM_REPO_URL } from "@/lib/upstream";
import { listConnectionsQuery } from "@/web/api/proxmox";
import { requireOrgRole } from "@/web/project-guard";
import { loaderQuery } from "@/web/query-client";
import { ConnectionsClient } from "./-components/admin/proxmox/connections-client";
import { ListPending } from "./-components/list-pending";

const DOCS_URL = `${UPSTREAM_REPO_URL}/blob/main/docs/proxmox.md`;

// Proxmox nodes or clusters whose guests Menara reads (read-only token).
export const Route = createFileRoute("/$locale/_app/admin/proxmox/")({
  beforeLoad: async ({ context: { queryClient } }) => {
    await requireOrgRole(queryClient, { server: ["manage"] });
  },
  loader: async ({ context: { queryClient } }) => {
    await loaderQuery(queryClient, listConnectionsQuery());
  },
  pendingComponent: () => <ListPending />,
  component: ProxmoxPage,
});

function ProxmoxPage() {
  const t = useTranslations("proxmoxAdmin");
  const connections = useSuspenseQuery(listConnectionsQuery()).data;

  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={
          <>
            {t("subtitle")}{" "}
            <a
              href={DOCS_URL}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-4"
            >
              {t("docsLink")}
            </a>
          </>
        }
      />
      <div className="flex min-h-0 w-full max-w-5xl flex-1 flex-col">
        <ConnectionsClient connections={connections} />
      </div>
    </>
  );
}
