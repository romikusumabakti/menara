import { Download } from "lucide-react";
import { useTranslations } from "use-intl";
import { buttonVariants } from "@/components/ui/button";
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn, formatBytes } from "@/lib/utils";

/**
 * A stored image large, with its name, size and download: the content of the
 * `Dialog` its thumbnail opens. `children` is the image (`DIALOG_IMAGE`).
 */
export function ImageDialogContent({
  name,
  bytes,
  href,
  children,
}: {
  name: string;
  bytes: number;
  /** Where it is downloaded. */
  href: string;
  children: React.ReactNode;
}) {
  const t = useTranslations("files");
  return (
    <DialogContent className="sm:w-max sm:max-w-[min(64rem,calc(100%-2rem))] sm:min-w-md">
      <DialogHeader className="min-w-0 pe-8">
        <DialogTitle className="leading-snug wrap-anywhere">
          <bdi>{name}</bdi>
        </DialogTitle>
        <DialogDescription>
          <bdi>{formatBytes(bytes)}</bdi>
        </DialogDescription>
      </DialogHeader>
      {children}
      <DialogFooter>
        <a
          href={href}
          download
          aria-label={t("downloadFile", { name })}
          className={cn(buttonVariants({ variant: "outline" }))}
        >
          <Download aria-hidden />
          {t("download")}
        </a>
      </DialogFooter>
    </DialogContent>
  );
}

/** As large as the dialog and the screen let it be. */
export const DIALOG_IMAGE =
  "mx-auto max-h-[calc(100dvh-14rem)] max-w-full rounded-md object-contain";
