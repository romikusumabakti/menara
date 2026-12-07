import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { isDisposableKind } from "@/lib/db-client/access";
import type { EnvironmentKind } from "@/lib/mcp/environment-rule";
import type { getDbClientAccess } from "@/web/api/db-client";

export type DbClientAccessView = Awaited<ReturnType<typeof getDbClientAccess>>;

/**
 * The caller's access on the environment's database (ruling 9): the login
 * the session uses (Full, Data or Read-only) and why — the role, the
 * environment's kind, the admin/infra elevation on release/prod (read-only
 * while the full login is off), or a shared host's missing data login.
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
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Badge
        data-slot="db-access-badge"
        variant={
          access.login === "full"
            ? "default"
            : access.login === "data"
              ? "secondary"
              : "outline"
        }
      >
        {t(
          access.login === "full"
            ? "accessFull"
            : access.login === "data"
              ? "accessData"
              : "accessRead"
        )}
      </Badge>
      <span className="min-w-0 text-xs text-muted-foreground">{reason}</span>
    </div>
  );
}
