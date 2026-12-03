import { useTranslations } from "use-intl";
import { mountStatus, worstMount } from "@/lib/disk/status";
import type { ServerDisk } from "@/lib/disk/types";
import { cn, formatBytes } from "@/lib/utils";

const BAR_COLOR = {
  ok: "bg-emerald-500",
  warning: "bg-amber-500",
  critical: "bg-destructive",
} as const;

const TEXT_COLOR = {
  ok: "text-muted-foreground",
  warning: "text-amber-600 dark:text-amber-400",
  critical: "text-destructive",
} as const;

/**
 * A server's fullest mount: a used-space bar, "12 GB free" and the status
 * colour. "—" until the server has been measured (or while it cannot be).
 */
export function DiskUsage({ disk }: { disk: ServerDisk | null | undefined }) {
  const t = useTranslations("disk");
  const mount =
    disk && disk.status !== "unknown" ? worstMount(disk.mounts) : null;
  if (!mount) {
    return (
      <span className="text-muted-foreground">
        <span aria-hidden="true">—</span>
        <span className="sr-only">{t(disk ? "unknown" : "notChecked")}</span>
      </span>
    );
  }

  const status = mountStatus(mount);
  const used =
    mount.totalBytes > 0
      ? Math.min(
          100,
          Math.max(0, 100 - (mount.freeBytes / mount.totalBytes) * 100)
        )
      : 100;
  const percent = Math.round(used);
  return (
    <span
      className="flex min-w-32 flex-col gap-1"
      data-disk-status={status}
      title={t("status." + status)}
    >
      <span
        role="meter"
        aria-label={t("usedBar", { percent, status: t(`status.${status}`) })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <span
          className={cn("block h-full", BAR_COLOR[status])}
          style={{ width: `${percent}%` }}
        />
      </span>
      <span className={cn("text-xs tabular-nums", TEXT_COLOR[status])}>
        {t("free", { free: formatBytes(mount.freeBytes) })}
      </span>
    </span>
  );
}
