import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { ServerForm } from "@/components/server-form";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useRouter } from "@/i18n/navigation";
import { adoptDefaultsQuery, type DiscoveredGuestRow } from "@/web/api/proxmox";
import { apiErrorText } from "../admin/proxmox/error-text";

/**
 * The server form for one discovered guest, prefilled with what Proxmox
 * knows (name, best address, the connection's last username). Saving creates
 * the server linked to the guest and opens its page.
 */
export function AdoptDialog({
  guest,
  onOpenChange,
}: {
  guest: DiscoveredGuestRow;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("serversProxmox");
  const tErrors = useTranslations("proxmox.errors");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const defaults = useQuery(adoptDefaultsQuery(guest.id));

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("adoptTitle", { name: guest.name })}</DialogTitle>
          <DialogDescription>{t("adoptDescription")}</DialogDescription>
        </DialogHeader>
        {defaults.data ? (
          <ServerForm
            inDialog
            mode={{ type: "create" }}
            adopt={{
              guestId: guest.id,
              defaults: {
                name: defaults.data.name,
                host: defaults.data.host ?? "",
                username: defaults.data.username ?? "",
              },
              hostGuessed: defaults.data.hostSource === "name",
            }}
            onCancel={() => onOpenChange(false)}
            onSuccess={(server) => {
              onOpenChange(false);
              router.push(`/servers/${server.id}`);
            }}
          />
        ) : defaults.isError ? (
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm text-destructive" role="alert">
              {apiErrorText(tErrors, defaults.error)}
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={defaults.isFetching}
              onClick={() => defaults.refetch()}
            >
              {tCommon("tryAgain")}
            </Button>
          </div>
        ) : (
          <Spinner className="size-5 text-muted-foreground" />
        )}
      </DialogContent>
    </Dialog>
  );
}
