import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldContent, FieldLabel } from "@/components/ui/field";
import {
  type ConnectionRow,
  previewConnection,
  trustCertificate,
} from "@/web/api/proxmox";
import { apiErrorText } from "./error-text";
import { FingerprintBlock } from "./fingerprint-block";

/** Compare the pinned and the presented fingerprint, then pin the new one. */
export function TrustCertificateDialog({
  connection,
  onOpenChange,
}: {
  connection: ConnectionRow;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("proxmoxAdmin");
  const tErrors = useTranslations("proxmox.errors");
  const tCommon = useTranslations("common");
  const [presented, setPresented] = React.useState<string | null>(null);
  const [confirmed, setConfirmed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    previewConnection(connection.apiUrl).then(
      (result) => !cancelled && setPresented(result.fingerprint),
      (e) => !cancelled && setError(apiErrorText(tErrors, e))
    );
    return () => {
      cancelled = true;
    };
  }, [connection.apiUrl, tErrors]);

  async function trust() {
    if (!presented) return;
    setBusy(true);
    setError(null);
    try {
      await trustCertificate(connection.id, presented);
      toast.success(t("trusted"));
      onOpenChange(false);
    } catch (e) {
      setError(apiErrorText(tErrors, e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("trustTitle")}</DialogTitle>
          <DialogDescription>
            {t("trustDescription", { name: connection.name })}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <FingerprintBlock
              label={t("oldFingerprint")}
              value={connection.fingerprint}
            />
            {presented ? (
              <FingerprintBlock label={t("newFingerprint")} value={presented} />
            ) : (
              !error && (
                <p className="text-sm text-muted-foreground">{t("fetching")}</p>
              )
            )}
          </div>
          {presented && (
            <Field orientation="horizontal">
              <Checkbox
                id="proxmox-trust-confirm"
                checked={confirmed}
                onCheckedChange={(checked) => setConfirmed(checked === true)}
              />
              <FieldContent>
                <FieldLabel htmlFor="proxmox-trust-confirm">
                  {t("fingerprintConfirm")}
                </FieldLabel>
              </FieldContent>
            </Field>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            {tCommon("cancel")}
          </Button>
          <Button
            type="button"
            onClick={trust}
            disabled={!(presented && confirmed) || busy}
          >
            {t("trustAction")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
