import { useQuery } from "@tanstack/react-query";
import { ExternalLink, TriangleExclamationPoint } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { DATE_TIME } from "@/lib/format-date";
import { formatBytes } from "@/lib/utils";
import {
  type LinkSuggestionRow,
  linkServer,
  linkSuggestionsQuery,
  unlinkServer,
  updateServerAddressFromGuest,
} from "@/web/api/proxmox";
import type { ServerRow } from "@/web/api/servers";
import { apiErrorText, proxmoxErrorText } from "../admin/proxmox/error-text";
import { cpuPercent, ProxmoxStatusBadge } from "./proxmox-status";

type ServerProxmox = NonNullable<ServerRow["proxmox"]>;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const isIpv4 = (host: string) =>
  IPV4.exec(host)
    ?.slice(1)
    .every((octet) => Number(octet) <= 255) ?? false;

/**
 * The server page's Proxmox card: the linked guest's state as of the last
 * sync, address drift, and the guests Menara suggests linking. Shown only when
 * the server is linked or has suggestions; Link, Unlink and Update address
 * need server:manage.
 */
export function ProxmoxCard({
  serverId,
  serverName,
  host,
  proxmox,
  canManage,
}: {
  serverId: string;
  serverName: string;
  host: string;
  proxmox: ServerProxmox | null;
  canManage: boolean;
}) {
  const t = useTranslations("serversProxmox");
  const suggestions = useQuery({
    ...linkSuggestionsQuery(serverId),
    enabled: canManage,
  });
  const offered = suggestions.data ?? [];
  if (!proxmox && offered.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("cardTitle")}</CardTitle>
        <CardDescription>{t("cardDescription")}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        {proxmox ? (
          <LinkedGuest
            serverId={serverId}
            serverName={serverName}
            host={host}
            proxmox={proxmox}
            canManage={canManage}
          />
        ) : null}
        {offered.length > 0 ? (
          <Suggestions
            serverId={serverId}
            current={proxmox}
            suggestions={offered}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

function LinkedGuest({
  serverId,
  serverName,
  host,
  proxmox,
  canManage,
}: {
  serverId: string;
  serverName: string;
  host: string;
  proxmox: ServerProxmox;
  canManage: boolean;
}) {
  const t = useTranslations("serversProxmox");
  const tErrors = useTranslations("proxmox.errors");
  const tCommon = useTranslations("common");
  const format = useFormatter();
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);
  const missing = proxmox.status === "missing";
  const cpu = cpuPercent(proxmox.cpu);
  const ramPercent =
    proxmox.maxmem > 0
      ? Math.min(100, Math.round((proxmox.mem / proxmox.maxmem) * 100))
      : 0;

  async function updateAddress(address: string) {
    const ok = await dialog.confirm({
      title: t("updateAddressTitle"),
      description: t("updateAddressDescription", { address }),
      confirmText: t("updateAddress"),
      cancelText: tCommon("cancel"),
    });
    if (!ok) return;
    setBusy(true);
    try {
      const result = await updateServerAddressFromGuest(serverId);
      if (result.success) toast.success(result.message ?? t("addressUpdated"));
      else
        toast.error(
          proxmoxErrorText(
            tErrors,
            "code" in result ? result.code : undefined,
            undefined,
            result.message
          )
        );
    } catch (error) {
      toast.error(apiErrorText(tErrors, error));
    } finally {
      setBusy(false);
    }
  }

  async function unlink() {
    const ok = await dialog.confirm({
      title: t("unlinkTitle"),
      description: t("unlinkDescription", { name: serverName }),
      confirmText: t("unlink"),
      cancelText: tCommon("cancel"),
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await unlinkServer(serverId);
      toast.success(t("unlinked"));
    } catch (error) {
      toast.error(apiErrorText(tErrors, error));
    } finally {
      setBusy(false);
    }
  }

  const drift = proxmox.drift;
  const addresses = drift?.configAddresses ?? [];

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <ProxmoxStatusBadge status={proxmox.status} />
        <span className="text-muted-foreground">
          {t("location", {
            connection: proxmox.connectionName,
            node: proxmox.node,
            vmid: proxmox.vmid,
          })}
        </span>
        <span className="text-muted-foreground">
          {t("asOf", {
            time: format.dateTime(new Date(proxmox.lastSeenAt), DATE_TIME),
          })}
        </span>
      </div>
      {missing ? (
        <p className="text-muted-foreground">{t("missingNote")}</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <Meter
            label={t("cpu")}
            value={cpu}
            detail={`${cpu}% · ${proxmox.maxcpu}`}
          />
          <Meter
            label={t("ram")}
            value={ramPercent}
            detail={`${formatBytes(proxmox.mem)} / ${formatBytes(proxmox.maxmem)}`}
          />
        </div>
      )}
      {drift ? (
        <Alert>
          <TriangleExclamationPoint />
          <AlertTitle>{t("driftTitle")}</AlertTitle>
          <AlertDescription>
            <p>
              {t(isIpv4(host) ? "driftDescription" : "driftDnsDescription", {
                addresses: addresses.join(", "),
              })}
            </p>
            <p className="text-muted-foreground">{t("driftHelp")}</p>
            {canManage && isIpv4(host) && addresses.length === 1 ? (
              <Button
                size="sm"
                variant="outline"
                className="mt-2"
                disabled={busy}
                onClick={() => updateAddress(addresses[0] ?? "")}
              >
                {t("updateAddress")}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          nativeButton={false}
          size="sm"
          variant="outline"
          render={
            <a
              href={proxmox.webUrl}
              target="_blank"
              rel="noreferrer noopener"
            />
          }
        >
          <ExternalLink className="size-4" />
          {t("openInProxmox")}
        </Button>
        {canManage ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={unlink}>
            {t("unlink")}
          </Button>
        ) : null}
      </div>
    </>
  );
}

function Meter({
  label,
  value,
  detail,
}: {
  label: string;
  value: number;
  detail: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex justify-between gap-2">
        <span className="font-medium">{label}</span>
        <span className="tabular-nums text-muted-foreground">{detail}</span>
      </div>
      <Progress value={value} aria-label={label} />
    </div>
  );
}

function Suggestions({
  serverId,
  current,
  suggestions,
}: {
  serverId: string;
  current: ServerProxmox | null;
  suggestions: LinkSuggestionRow[];
}) {
  const t = useTranslations("serversProxmox");
  const { busy, link } = useLinkGuest();

  return (
    <div className="flex flex-col gap-2">
      <span className="font-medium">{t("suggestionsTitle")}</span>
      {suggestions.map((s) => (
        <div key={s.serverId} className="flex flex-col gap-2">
          <SuggestionKind kind={s.kind} />
          <SuggestedGuests
            guests={s.guests}
            busy={busy}
            onLink={(guestId) => link(serverId, guestId, current)}
          />
        </div>
      ))}
    </div>
  );
}

/** Why a guest is suggested rather than linked by itself. */
export function SuggestionKind({ kind }: { kind: LinkSuggestionRow["kind"] }) {
  const t = useTranslations("serversProxmox");
  return (
    <Badge variant="outline" className="w-fit">
      {
        {
          guessed: t("suggestionGuessed"),
          ambiguous: t("suggestionAmbiguous"),
          moved: t("suggestionMoved"),
        }[kind]
      }
    </Badge>
  );
}

/** A suggestion's guests, each with where it runs and a Link button. */
export function SuggestedGuests({
  guests,
  busy,
  onLink,
}: {
  guests: LinkSuggestionRow["guests"];
  busy: boolean;
  onLink: (guestId: string) => void;
}) {
  const t = useTranslations("serversProxmox");
  return (
    <ul className="divide-y rounded-md border">
      {guests.map((g) => (
        <li
          key={g.id}
          className="flex items-center justify-between gap-3 px-3 py-2"
        >
          <div className="min-w-0">
            <div className="font-medium truncate">{g.name}</div>
            <div className="truncate text-xs text-muted-foreground">
              {t("location", {
                connection: g.connectionName,
                node: g.node,
                vmid: g.vmid,
              })}
              {g.addresses.length > 0
                ? ` · ${g.addresses.map((a) => a.address).join(", ")}`
                : ""}
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onLink(g.id)}
          >
            {t("link")}
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** Where a server is linked now, as a link confirm names it. */
export type CurrentGuest = {
  connectionName: string;
  node: string;
  vmid: number;
};

/**
 * Link a server to a suggested guest; when the server is linked already, ask
 * first, since linking replaces that link.
 */
export function useLinkGuest() {
  const t = useTranslations("serversProxmox");
  const tErrors = useTranslations("proxmox.errors");
  const tCommon = useTranslations("common");
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);

  async function link(
    serverId: string,
    guestId: string,
    current: CurrentGuest | null
  ) {
    if (current) {
      const ok = await dialog.confirm({
        title: t("linkTitle"),
        description: t("linkDescription", {
          current: t("location", {
            connection: current.connectionName,
            node: current.node,
            vmid: current.vmid,
          }),
        }),
        confirmText: t("link"),
        cancelText: tCommon("cancel"),
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      await linkServer(serverId, guestId);
      toast.success(t("linked"));
    } catch (error) {
      toast.error(apiErrorText(tErrors, error));
    } finally {
      setBusy(false);
    }
  }

  return { busy, link };
}
