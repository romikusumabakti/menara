import { Download, FileText, ImageIcon } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { buttonVariants } from "@/components/ui/button";
import { TooltipHint } from "@/components/ui/tooltip";
import { cn, formatBytes } from "@/lib/utils";

/**
 * A stored file: its name and size, as a link that downloads it. A long name
 * is cut; the tooltip (hover and focus) shows all of it. Names and sizes are
 * isolated, so they read the same in a right-to-left page.
 */
export function FileLink({
  name,
  bytes,
  href,
  image,
  size,
}: {
  name: string;
  bytes: number;
  href: string;
  image: boolean;
  size: "xs" | "sm";
}) {
  const t = useTranslations("files");
  const sizeId = React.useId();
  const Icon = image ? ImageIcon : FileText;
  return (
    <TooltipHint label={<bdi className="min-w-0 wrap-anywhere">{name}</bdi>}>
      <a
        href={href}
        download
        aria-label={t("downloadFile", { name })}
        aria-describedby={sizeId}
        className={cn(
          buttonVariants({ variant: "outline", size }),
          // Inside a scroll area, which would cut an outer ring.
          "max-w-full min-w-0 gap-1.5 focus-visible:ring-inset dark:focus-visible:border-ring"
        )}
      >
        <Icon aria-hidden />
        <bdi className="truncate">{name}</bdi>
        <bdi id={sizeId} className="font-normal text-muted-foreground">
          {formatBytes(bytes)}
        </bdi>
        <Download className="text-muted-foreground" aria-hidden />
      </a>
    </TooltipHint>
  );
}
