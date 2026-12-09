import { TriangleExclamationPoint } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Field, FieldLabel } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { dbClientUnavailableReason } from "@/lib/db-client/availability";
import { findService } from "@/lib/services";
import { ApiError } from "@/web/api/client";
import { setDbClientAccess } from "@/web/api/environments";
import { useTeardownErrorText } from "../use-teardown-error-text";
import { Hint } from "./fields";
import type { SettingsEnvironment } from "./settings-form";

/**
 * "Let engineers and QA browse and edit this database" (DB client, spec
 * Goal 2), next to the Assistant's toggle. Saves on its own: switching it
 * creates (and proves) or drops the full login and the data (DML only)
 * login on the database server. Only admin and infra (org server:manage) may switch it; a
 * database the DB client can't serve shows the switch off and disabled with
 * the reason. A shared binding provisions nothing: its own role is used.
 */
export function DbClientAccess({
  environment,
  canManageServers,
}: {
  environment: SettingsEnvironment;
  canManageServers: boolean;
}) {
  const t = useTranslations("environmentSettings.dbClient");
  const teardownErrorText = useTeardownErrorText();
  const [busy, setBusy] = useState(false);
  const service = findService(environment, "db");
  if (!service) return null;
  const reason = dbClientUnavailableReason({
    dbKind: service.dbKind,
    serviceType: service.serviceType,
    dbType: service.dbType,
    dbName: service.dbName,
    dbRole: service.dbRole,
    dbPasswordVariable: service.dbPasswordVariable,
    hasAdminPassword: service.hasDbPassword,
  });
  const enabled = service.dbClientEnabled;
  // A login a failed disable left on the server (full first, then data).
  const leftover = service.dbClientLogin ?? service.dbClientDataLogin;
  const blocked = reason !== null && !enabled;

  async function onChange(next: boolean) {
    setBusy(true);
    try {
      await setDbClientAccess(environment.id, next);
      toast.success(t(next ? "enabled" : "disabled"));
    } catch (error) {
      // The server words its own refusals; a teardown's uses its catalog.
      toast.error(
        error instanceof ApiError && error.code === "teardownRunning"
          ? teardownErrorText(error.code)
          : error instanceof Error
            ? error.message
            : String(error)
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Alert>
          <TriangleExclamationPoint />
          <AlertDescription>{t("warning")}</AlertDescription>
        </Alert>
        <Field orientation="horizontal">
          <Switch
            id="env-db-client"
            checked={enabled}
            disabled={!canManageServers || blocked || busy}
            onCheckedChange={(checked) => void onChange(checked)}
          />
          <FieldLabel htmlFor="env-db-client">{t("toggle")}</FieldLabel>
        </Field>
        {service.dbKind === "shared" && <Hint>{t("sharedNote")}</Hint>}
        {enabled && service.dbClientLogin && (
          <Hint>
            {t("enabledAs", {
              login: service.dbClientLogin,
              dataLogin: service.dbClientDataLogin ?? "—",
            })}
          </Hint>
        )}
        {!enabled && leftover && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Hint>{t("leftover", { login: leftover })}</Hint>
            {canManageServers && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void onChange(false)}
              >
                {t("retryRemove")}
              </Button>
            )}
          </div>
        )}
        {blocked && <Hint>{t(`unavailable.${reason}`)}</Hint>}
        {!canManageServers && <Hint>{t("adminOnly")}</Hint>}
      </CardContent>
    </Card>
  );
}
