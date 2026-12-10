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
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  type ConnectionRow,
  createConnection,
  previewConnection,
  updateConnection,
} from "@/web/api/proxmox";
import { apiErrorText } from "./error-text";
import { FingerprintBlock } from "./fingerprint-block";

/**
 * Add (two steps: the API URL, then the fingerprint to confirm with the
 * token) or edit (name, token id, secret; an empty secret keeps the stored
 * one). The secret field is never prefilled.
 */
export function ConnectionDialog({
  connection,
  onOpenChange,
}: {
  /** The connection to edit; none adds one. */
  connection: ConnectionRow | null;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("proxmoxAdmin");
  const tErrors = useTranslations("proxmox.errors");
  const tCommon = useTranslations("common");
  const editing = connection !== null;

  const [apiUrl, setApiUrl] = React.useState("");
  const [fingerprint, setFingerprint] = React.useState<string | null>(null);
  const [confirmed, setConfirmed] = React.useState(false);
  const [name, setName] = React.useState(connection?.name ?? "");
  const [tokenId, setTokenId] = React.useState(connection?.tokenId ?? "");
  const [tokenSecret, setTokenSecret] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(apiErrorText(tErrors, e));
    } finally {
      setBusy(false);
    }
  }

  const fetchFingerprint = () =>
    run(async () => {
      const result = await previewConnection(apiUrl.trim());
      setFingerprint(result.fingerprint);
      setConfirmed(false);
    });

  const save = () =>
    run(async () => {
      if (connection) {
        await updateConnection(connection.id, {
          name: name.trim(),
          tokenId: tokenId.trim(),
          ...(tokenSecret ? { tokenSecret } : {}),
        });
        toast.success(t("updated"));
      } else if (fingerprint) {
        await createConnection({
          name: name.trim(),
          apiUrl: apiUrl.trim(),
          tokenId: tokenId.trim(),
          tokenSecret,
          fingerprint,
        });
        toast.success(t("saved"));
      }
      onOpenChange(false);
    });

  const showDetails = editing || fingerprint !== null;
  const canSave =
    !busy &&
    name.trim() !== "" &&
    tokenId.trim() !== "" &&
    (editing || (tokenSecret !== "" && confirmed));

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {editing ? t("editTitle") : t("addConnection")}
          </DialogTitle>
          <DialogDescription>
            {editing ? t("editDescription") : t("addDescription")}
          </DialogDescription>
        </DialogHeader>
        <FieldGroup className="-mx-6 min-h-0 w-auto overflow-y-auto px-6">
          {!editing && (
            <Field>
              <FieldLabel htmlFor="proxmox-api-url">{t("apiUrl")}</FieldLabel>
              <Input
                id="proxmox-api-url"
                name="apiUrl"
                className="font-mono"
                autoComplete="off"
                placeholder="https://10.0.0.5:8006"
                value={apiUrl}
                required
                disabled={fingerprint !== null}
                onChange={(e) => setApiUrl(e.target.value)}
              />
              <FieldDescription>{t("apiUrlHelp")}</FieldDescription>
            </Field>
          )}
          {!editing && fingerprint !== null && (
            <>
              <FingerprintBlock
                label={t("fingerprintLabel")}
                value={fingerprint}
              />
              <Field orientation="horizontal">
                <Checkbox
                  id="proxmox-fingerprint-confirm"
                  checked={confirmed}
                  onCheckedChange={(checked) => setConfirmed(checked === true)}
                />
                <FieldContent>
                  <FieldLabel htmlFor="proxmox-fingerprint-confirm">
                    {t("fingerprintConfirm")}
                  </FieldLabel>
                </FieldContent>
              </Field>
            </>
          )}
          {showDetails && (
            <>
              <Field>
                <FieldLabel htmlFor="proxmox-name">{t("name")}</FieldLabel>
                <Input
                  id="proxmox-name"
                  name="name"
                  autoComplete="off"
                  value={name}
                  required
                  onChange={(e) => setName(e.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="proxmox-token-id">
                  {t("tokenId")}
                </FieldLabel>
                <Input
                  id="proxmox-token-id"
                  name="tokenId"
                  className="font-mono"
                  autoComplete="off"
                  placeholder="menara@pve!menara"
                  value={tokenId}
                  required
                  onChange={(e) => setTokenId(e.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="proxmox-token-secret">
                  {t("tokenSecret")}
                </FieldLabel>
                <Input
                  id="proxmox-token-secret"
                  name="tokenSecret"
                  type="password"
                  className="font-mono"
                  autoComplete="new-password"
                  value={tokenSecret}
                  required={!editing}
                  onChange={(e) => setTokenSecret(e.target.value)}
                />
                <FieldDescription>
                  {editing ? t("secretKeepHelp") : t("tokenSecretHelp")}
                </FieldDescription>
              </Field>
            </>
          )}
          <FieldError>{error}</FieldError>
        </FieldGroup>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            {tCommon("cancel")}
          </Button>
          {showDetails ? (
            <Button type="button" onClick={save} disabled={!canSave}>
              {busy ? t("saving") : t("save")}
            </Button>
          ) : (
            <Button
              type="button"
              onClick={fetchFingerprint}
              disabled={busy || apiUrl.trim() === ""}
            >
              {busy ? t("fetching") : t("fetchFingerprint")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
