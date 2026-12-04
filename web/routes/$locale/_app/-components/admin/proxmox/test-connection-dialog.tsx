import * as React from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { type ConnectionRow, testConnection } from "@/web/api/proxmox";
import { apiErrorText } from "./error-text";

type Result = Awaited<ReturnType<typeof testConnection>>;

/** What the stored token can see, and the privileges it lacks. */
export function TestConnectionDialog({
  connection,
  onOpenChange,
}: {
  connection: ConnectionRow;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("proxmoxAdmin");
  const tErrors = useTranslations("proxmox.errors");
  const tCommon = useTranslations("common");
  const [result, setResult] = React.useState<Result | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    testConnection(connection.id).then(
      (r) => !cancelled && setResult(r),
      (e) => !cancelled && setError(apiErrorText(tErrors, e))
    );
    return () => {
      cancelled = true;
    };
  }, [connection.id, tErrors]);

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("testTitle", { name: connection.name })}</DialogTitle>
          <DialogDescription>{t("testDescription")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-sm">
          {!(result || error) && (
            <p className="text-muted-foreground">{t("testing")}</p>
          )}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {result && (
            <>
              <p>
                {t("testNodes", {
                  count: result.nodes.length,
                  nodes: result.nodes.join(", "),
                })}
              </p>
              <p>{t("testGuests", { count: result.guestCount })}</p>
              {result.missingPrivileges.length > 0 ? (
                <p role="alert" className="text-destructive">
                  {t("testMissing", {
                    privileges: result.missingPrivileges.join(", "),
                  })}
                </p>
              ) : (
                <p className="text-muted-foreground">{t("testComplete")}</p>
              )}
            </>
          )}
        </div>
        <DialogFooter>
          <Button type="button" onClick={() => onOpenChange(false)}>
            {tCommon("close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
