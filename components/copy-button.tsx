import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { TooltipHint } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export function CopyButton({
  value,
  label,
  variant = "ghost",
  size = "icon-sm",
  className,
}: {
  value: string;
  label?: string;
  variant?: "ghost" | "outline";
  size?: "icon-sm" | "icon-xs";
  className?: string;
}) {
  const t = useTranslations("common");
  const [copied, setCopied] = useState(false);

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast.success(t("copied"));
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error(t("copyFailed"));
    }
  }

  return (
    <TooltipHint label={label ?? t("copy")}>
      <Button
        type="button"
        variant={variant}
        size={size}
        onClick={onCopy}
        aria-label={label ?? t("copy")}
        className={cn(
          variant === "ghost" && "text-muted-foreground hover:text-foreground",
          className
        )}
      >
        {copied ? (
          <Check className="size-3.5" />
        ) : (
          <Copy className="size-3.5" />
        )}
      </Button>
    </TooltipHint>
  );
}
