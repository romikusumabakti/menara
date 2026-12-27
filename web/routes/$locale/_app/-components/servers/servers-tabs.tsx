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

/**
 * The Servers page's search params: every key passes through (the tables keep
 * their state in `srv_*` / `disc_*`), `tab` is kept only when valid and the
 * discovered list's connection filter `conn` only when it is an id.
 */
export function serversSearch(
  search: Record<string, unknown>
): Record<string, unknown> & { tab?: ServersTab; conn?: string } {
  const { tab, conn, ...rest } = search;
  return {
    ...rest,
    ...(tab === "discovered" ? { tab } : {}),
    ...(typeof conn === "string" && conn !== "" ? { conn } : {}),
  };
}

/** The search after a tab switch: table state stays, `tab` only for Discovered. */
export function searchWithTab(
  prev: Record<string, unknown>,
  next: ServersTab
): Record<string, unknown> {
  const { tab: _tab, ...rest } = prev;
  return next === "servers" ? rest : { ...rest, tab: next };
}

/** The search with the discovered list's connection filter set or cleared. */
export function searchWithConnection(
  prev: Record<string, unknown>,
  connectionId: string | undefined
): Record<string, unknown> {
  const { conn: _conn, ...rest } = prev;
  return connectionId ? { ...rest, conn: connectionId } : rest;
}

/**
 * The server list, plus (org server:manage only) the guests Proxmox reports
 * that no server is linked to. The open tab and the discovered list's
 * connection filter live in the URL.
 */
export function ServersTabs({
  servers,
  can,
  tab,
  onTabChange,
  connectionId,
  onConnectionChange,
}: {
  servers: ServerRow[];
  can: ServerCapabilities;
  tab: ServersTab | undefined;
  onTabChange: (tab: ServersTab) => void;
  /** The discovered list's connection filter (`conn` in the URL). */
  connectionId: string | undefined;
  onConnectionChange: (connectionId: string | undefined) => void;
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
      <TabsContent value="discovered" className="flex min-h-0 flex-1 flex-col">
        <DiscoveredTab
          connectionId={connectionId}
          onConnectionChange={onConnectionChange}
        />
      </TabsContent>
    </Tabs>
  );
}
