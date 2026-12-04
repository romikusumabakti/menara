import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { useTranslations } from "use-intl";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import { canOrg } from "@/lib/permissions";
import { getServersQuery } from "@/web/api/servers";
import { useCanOrg, useMe } from "@/web/api/session";
import { requireOrgRole } from "@/web/project-guard";
import { loaderQuery } from "@/web/query-client";
import { ListPending } from "./-components/list-pending";
import {
  ServersTabs,
  searchWithConnection,
  searchWithTab,
  serversSearch,
} from "./-components/servers/servers-tabs";

export const Route = createFileRoute("/$locale/_app/servers/")({
  validateSearch: serversSearch,
  beforeLoad: ({ context: { queryClient } }) =>
    requireOrgRole(queryClient, { server: ["read"] }),
  loader: async ({ context: { queryClient } }) => {
    await loaderQuery(queryClient, getServersQuery());
  },
  pendingComponent: () => <ListPending />,
  component: ServersPage,
});

function ServersPage() {
  const t = useTranslations("servers");
  const { tab, conn } = Route.useSearch();
  const navigate = Route.useNavigate();
  const me = useMe();
  const canAccess = useCanOrg();
  const servers = useSuspenseQuery(getServersQuery()).data;
  // server:read (observers) lists servers; managing, the terminal and the file
  // browser each need their own statement, so their controls are hidden too.
  const can = {
    manage: canOrg(me?.orgRole, { server: ["manage"] }),
    terminal: (infraOnly: boolean) =>
      canAccess({ server: ["terminal"] }, infraOnly),
    files: (infraOnly: boolean) => canAccess({ server: ["files"] }, infraOnly),
  };

  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        action={
          can.manage ? (
            <Button nativeButton={false} render={<Link href="/servers/new" />}>
              <Plus className="size-4" />
              {t("addServer")}
            </Button>
          ) : undefined
        }
      />
      <ServersTabs
        servers={servers}
        can={can}
        tab={tab}
        onTabChange={(next) =>
          navigate({
            search: (prev) => searchWithTab(prev, next),
            replace: true,
          })
        }
        connectionId={conn}
        onConnectionChange={(next) =>
          navigate({
            search: (prev) => searchWithConnection(prev, next),
            replace: true,
          })
        }
      />
    </>
  );
}
