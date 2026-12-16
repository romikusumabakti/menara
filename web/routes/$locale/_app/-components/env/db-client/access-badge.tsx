import * as React from "react";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { EnvironmentKind } from "@/lib/actions/types";
import { isDisposableKind } from "@/lib/db-client/access";
import type { getDbClientAccess } from "@/web/api/db-client";

export type DbClientAccessView = Awaited<ReturnType<typeof getDbClientAccess>>;

/**
 * The caller's access on the environment's database (ruling 9): the login
 * the session uses (Full, Data or Read-only) and why — the role, the
 * environment's kind, the admin/infra elevation on release/prod (read-only
 * while the full login is off), or a shared host's missing data login.
 * Compact: the badge alone, the reason in a tooltip (and as its accessible
 * description) so it fits a toolbar row.
 */
export function AccessBadge({
  access,
  environmentKind,
}: {
  access: DbClientAccessView;
  environmentKind: EnvironmentKind | null;
}) {
  const t = useTranslations("databases.sql");
  const kind = environmentKind ?? "unset";
  const reason =
    access.login === "full"
      ? access.elevated
        ? t("reasonFullElevated", { kind })
        : t("reasonFull")
      : access.login === "data"
        ? t("reasonData")
        : // Admin/infra on release/prod while the full login is off (or a
          // shared binding's password variable is missing).
          access.level === "full"
          ? t("reasonReadFullOff")
          : // A data-level role on a shared host, which has no data login.
            access.level === "data" || isDisposableKind(environmentKind)
            ? t("reasonReadShared")
            : t("reasonRead", { kind });
  const reasonId = React.useId();
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Badge
              data-slot="db-access-badge"
              tabIndex={0}
              aria-describedby={reasonId}
              variant={
                access.login === "full"
                  ? "default"
                  : access.login === "data"
                    ? "secondary"
                    : "outline"
              }
            />
          }
        >
          {t(
            access.login === "full"
              ? "accessFull"
              : access.login === "data"
                ? "accessData"
                : "accessRead"
          )}
        </TooltipTrigger>
        <TooltipContent>{reason}</TooltipContent>
      </Tooltip>
      <span id={reasonId} hidden>
        {reason}
      </span>
    </>
  );
}
