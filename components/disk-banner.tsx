import { TriangleExclamationPoint } from "lucide-react";
import { useTranslations } from "use-intl";
import { CheckDiskButton } from "@/components/check-disk-button";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import {
  type DiskStatus,
  mountStatus,
  splitMountName,
  worstMount,
} from "@/lib/disk/status";
import type { ServerDisk } from "@/lib/disk/types";
import { formatBytes } from "@/lib/utils";

type BannerServer = { id: string; name: string; disk: ServerDisk | null };

/** "<mount>" on the host, "<mount> (in <container>)" when measured in a container. */
export function useMountLabel() {
  const t = useTranslations("disk");
  return (name: string) => {
    const { container, mount } = splitMountName(name);
    return container ? t("inContainer", { mount, container }) : mount;
  };
}

/**
 * Shown on an environment's pages when a server it uses is running low on
 * disk: names the server, the mount and what is left. Nothing when every
 * server is fine or has not been measured.
 */
export function DiskBanner({ servers }: { servers: BannerServer[] }) {
  const t = useTranslations("disk");
  const label = useMountLabel();

  const lines: {
    id: string;
    name: string;
    mount: string;
    status: DiskStatus;
    free: number;
    total: number;
  }[] = [];
  const seen = new Set<string>();
  for (const server of servers) {
    if (seen.has(server.id) || !server.disk) continue;
    seen.add(server.id);
    if (server.disk.status === "unknown") continue;
    const mount = worstMount(server.disk.mounts);
    if (!mount) continue;
    const status = mountStatus(mount);
    if (status === "ok") continue;
    lines.push({
      id: server.id,
      name: server.name,
      mount: mount.mount,
      status,
      free: mount.freeBytes,
      total: mount.totalBytes,
    });
  }
  if (lines.length === 0) return null;

  const critical = lines.some((l) => l.status === "critical");
  // One affected server: its check sits top-right in the alert action. Several
  // servers each need their own check, so those stay on their line.
  const single = lines.length === 1 ? lines[0] : undefined;
  return (
    <Alert
      variant={critical ? "destructive" : "default"}
      data-disk-banner={critical ? "critical" : "warning"}
      // The title and icon carry the alarm; the explanation stays readable
      // body text instead of a wall of red.
      className="*:data-[slot=alert-description]:text-muted-foreground"
    >
      <TriangleExclamationPoint />
      <AlertTitle>
        {t(critical ? "bannerTitleCritical" : "bannerTitleWarning")}
      </AlertTitle>
      <AlertDescription>
        <ul className="flex flex-col gap-1">
          {lines.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-3">
              <span>
                {t("bannerLine", {
                  server: l.name,
                  mount: label(l.mount),
                  free: formatBytes(l.free),
                  total: formatBytes(l.total),
                })}
              </span>
              {single ? null : <CheckDiskButton serverId={l.id} size="sm" />}
            </li>
          ))}
        </ul>
      </AlertDescription>
      {single ? (
        <AlertAction>
          <CheckDiskButton serverId={single.id} size="sm" />
        </AlertAction>
      ) : null}
    </Alert>
  );
}
