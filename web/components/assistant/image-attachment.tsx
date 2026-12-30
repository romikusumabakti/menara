import { Download } from "lucide-react";
import { useTranslations } from "use-intl";
import {
  Attachment,
  AttachmentMedia,
  AttachmentTrigger,
} from "@/components/ui/attachment";
import { buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { TooltipHint } from "@/components/ui/tooltip";
import { cn, formatBytes } from "@/lib/utils";
import type { UploadedFile } from "@/web/api/assistant";

/** Where a stored chat file is read; only its owner can. */
export const fileUrl = (id: string) => `/api/assistant/files/${id}`;

/**
 * A stored image of a chat as a thumbnail that opens it large, with its
 * download there. `onError` when the image does not load, for the caller to
 * show the plain file link instead.
 */
export function ImageAttachment({
  file,
  onError,
}: {
  file: UploadedFile;
  onError: () => void;
}) {
  const t = useTranslations("assistant");
  const src = fileUrl(file.id);
  return (
    <Dialog>
      <Attachment orientation="vertical">
        <AttachmentMedia variant="image">
          {/* `loading` before `src`, or Firefox starts the download anyway. */}
          <img
            loading="lazy"
            src={src}
            alt=""
            decoding="async"
            onError={onError}
          />
        </AttachmentMedia>
        <TooltipHint
          label={<bdi className="min-w-0 wrap-anywhere">{file.filename}</bdi>}
        >
          <DialogTrigger
            render={
              <AttachmentTrigger
                aria-label={t("viewImage", { name: file.filename })}
              />
            }
          />
        </TooltipHint>
      </Attachment>
      <DialogContent className="sm:w-max sm:max-w-[min(64rem,calc(100%-2rem))] sm:min-w-md">
        <DialogHeader className="min-w-0 pe-8">
          <DialogTitle className="leading-snug wrap-anywhere">
            <bdi>{file.filename}</bdi>
          </DialogTitle>
          <DialogDescription>
            <bdi>{formatBytes(file.size)}</bdi>
          </DialogDescription>
        </DialogHeader>
        <img
          src={src}
          alt={file.filename}
          className="mx-auto max-h-[calc(100dvh-14rem)] max-w-full rounded-md object-contain"
        />
        <DialogFooter>
          <a
            href={src}
            download
            aria-label={t("downloadFile", { name: file.filename })}
            className={cn(buttonVariants({ variant: "outline" }))}
          >
            <Download aria-hidden />
            {t("download")}
          </a>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
