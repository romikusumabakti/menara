import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { listDiscoveredQuery } from "@/web/api/proxmox";
import type { ServerRow } from "@/web/api/servers";
import { DiscoveredTab } from "./discovered-tab";
import { type ServerCapabilities, ServersClient } from "./servers-client";

export const SERVERS_TABS = ["servers", "discovered"] as const;
export type ServersTab = (typeof SERVERS_TABS)[number];

/** The Servers page's search params: the open tab. */
export function serversSearch(search: Record<string, unknown>): {
  tab?: ServersTab;
} {
  return search.tab === "discovered" ? { tab: "discovered" } : {};
}

/**
 * The server list, plus (org server:manage only) the guests Proxmox reports
 * that no server is linked to. The open tab lives in the URL.
 */
export function ServersTabs({
  servers,
  can,
  tab,
  onTabChange,
}: {
  servers: ServerRow[];
  can: ServerCapabilities;
  tab: ServersTab | undefined;
  onTabChange: (tab: ServersTab) => void;
}) {
  const t = useTranslations("serversProxmox");
  const discovered = useQuery({
    ...listDiscoveredQuery(),
    enabled: can.manage,
  });
  const active = can.manage && tab === "discovered" ? "discovered" : "servers";

  if (!can.manage) return <ServersClient servers={servers} can={can} />;

  return (
    <Tabs
      value={active}
      onValueChange={(next) => onTabChange(next as ServersTab)}
      className="min-h-0 flex-1"
    >
      <TabsList variant="line">
        <TabsTrigger value="servers">{t("tabServers")}</TabsTrigger>
        <TabsTrigger value="discovered">
          {t("tabDiscovered")}
          {discovered.data ? (
            <Badge variant="secondary">{discovered.data.length}</Badge>
          ) : null}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="servers" className="flex min-h-0 flex-1 flex-col">
        <ServersClient servers={servers} can={can} />
      </TabsContent>
      <TabsContent value="discovered">
        <DiscoveredTab />
      </TabsContent>
    </Tabs>
  );
}
