import { useFormatter, useTranslations } from "use-intl";
import { CheckDiskButton } from "@/components/check-disk-button";
import { useMountLabel } from "@/components/disk-banner";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { mountStatus } from "@/lib/disk/status";
import type { ServerDisk } from "@/lib/disk/types";
import { DATE_TIME } from "@/lib/format-date";
import { formatBytes } from "@/lib/utils";

const STATUS_VARIANT = {
  ok: "secondary",
  warning: "outline",
  critical: "destructive",
} as const;

const ERROR_CODES = new Set([
  "authFailed",
  "hostKeyMismatch",
  "unreachable",
  "timeout",
  "probeFailed",
]);
type ErrorCode =
  | "authFailed"
  | "hostKeyMismatch"
  | "unreachable"
  | "timeout"
  | "probeFailed";

/**
 * The server's last disk check: every measured mount with the paths on it.
 * "Check now" measures again (server:manage); the page refetches by itself
 * after the request.
 */
export function DiskCard({
  serverId,
  disk,
  canCheck,
}: {
  serverId: string;
  disk: ServerDisk | null;
  canCheck: boolean;
}) {
  const t = useTranslations("disk");
  const format = useFormatter();
  const label = useMountLabel();

  const errorText =
    disk?.error && ERROR_CODES.has(disk.error)
      ? t(`errors.${disk.error as ErrorCode}`)
      : null;

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <CardTitle className="text-base">{t("cardTitle")}</CardTitle>
          <CardDescription>{t("cardDescription")}</CardDescription>
          <p className="text-sm text-muted-foreground">
            {disk
              ? t("lastCheck", {
                  time: format.dateTime(new Date(disk.checkedAt), DATE_TIME),
                })
              : t("never")}
          </p>
        </div>
        {canCheck ? <CheckDiskButton serverId={serverId} /> : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {errorText ? (
          <p className="text-destructive" data-disk-error={disk?.error}>
            {errorText}
          </p>
        ) : null}
        {disk && disk.mounts.length > 0 ? (
          <ul className="divide-y rounded-md border">
            {disk.mounts.map((m) => {
              const status = mountStatus(m);
              return (
                <li
                  key={m.mount}
                  className="grid gap-1 px-3 py-2 sm:grid-cols-[1fr_auto]"
                >
                  <div className="min-w-0">
                    <div className="font-mono">{label(m.mount)}</div>
                    <div className="truncate font-mono text-xs text-muted-foreground">
                      {m.paths.join(", ")}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 tabular-nums">
                    <span>
                      {t("free", { free: formatBytes(m.freeBytes) })} /{" "}
                      {formatBytes(m.totalBytes)}
                    </span>
                    <Badge variant={STATUS_VARIANT[status]}>
                      {t(`status.${status}`)}
                    </Badge>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : disk ? (
          <p className="text-muted-foreground">{t("noMounts")}</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
