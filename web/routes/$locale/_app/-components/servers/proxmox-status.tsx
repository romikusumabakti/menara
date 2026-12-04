import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";

const VARIANT = {
  running: "secondary",
  stopped: "outline",
  unknown: "outline",
  missing: "destructive",
} as const;

type KnownStatus = keyof typeof VARIANT;

const isKnown = (status: string): status is KnownStatus => status in VARIANT;

/** A guest's state as Proxmox reports it, or `missing` once it is gone. */
export function ProxmoxStatusBadge({ status }: { status: string }) {
  const t = useTranslations("serversProxmox");
  const known = isKnown(status) ? status : "unknown";
  const label = {
    running: t("statusRunning"),
    stopped: t("statusStopped"),
    unknown: t("statusUnknown"),
    missing: t("statusMissing"),
  }[known];
  return (
    <Badge variant={VARIANT[known]} data-proxmox-status={known}>
      {label}
    </Badge>
  );
}

/** Proxmox reports CPU as a 0-1 fraction of the guest's cores. */
export const cpuPercent = (fraction: number): number =>
  Math.min(100, Math.max(0, Math.round(fraction * 100)));
