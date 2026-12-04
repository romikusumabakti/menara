import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { ServerForm } from "@/components/server-form";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useRouter } from "@/i18n/navigation";
import { adoptDefaultsQuery, type DiscoveredGuestRow } from "@/web/api/proxmox";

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
  const router = useRouter();
  const defaults = useQuery(adoptDefaultsQuery(guest.id));

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("adoptTitle", { name: guest.name })}</DialogTitle>
          <DialogDescription>{t("adoptDescription")}</DialogDescription>
        </DialogHeader>
        {defaults.data ? (
          <ServerForm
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
        ) : (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        )}
      </DialogContent>
    </Dialog>
  );
}
