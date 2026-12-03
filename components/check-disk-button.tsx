import { useMutation } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { checkServerDisk } from "@/web/api/servers";

/**
 * Measures a server's disks now. The route decides who may (server:manage, or
 * a project role on an environment using the server); a refusal, including the
 * strong sign-in one, shows as its message. The page refetches after the call.
 */
export function CheckDiskButton({
  serverId,
  size,
}: {
  serverId: string;
  size?: "sm";
}) {
  const t = useTranslations("disk");
  const check = useMutation({
    mutationFn: () => checkServerDisk(serverId),
    onSuccess: () => toast.success(t("checked")),
    onError: (error) => toast.error(error.message || t("checkFailed")),
  });
  return (
    <Button
      type="button"
      variant="outline"
      size={size}
      disabled={check.isPending}
      onClick={() => check.mutate()}
    >
      <RefreshCw className="size-4" />
      {check.isPending ? t("checking") : t("checkNow")}
    </Button>
  );
}
