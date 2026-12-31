import { Download, FileText, ImageIcon } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { buttonVariants } from "@/components/ui/button";
import { TooltipHint } from "@/components/ui/tooltip";
import { cn, formatBytes } from "@/lib/utils";
import type { UploadedFile } from "@/web/api/assistant";
import { useFileUrl } from "./file-url";
import { ImageAttachment } from "./image-attachment";

/**
 * A stored file of a chat: its name and size, as a link that downloads it.
 * A long name is cut; the tooltip (hover and focus) shows all of it. Names
 * and sizes are isolated, so they read the same in a right-to-left page.
 */
function FileLink({ file, size }: { file: UploadedFile; size: "xs" | "sm" }) {
  const t = useTranslations("assistant");
  const fileUrl = useFileUrl();
  const sizeId = React.useId();
  const Icon = file.mediaType.startsWith("image/") ? ImageIcon : FileText;
  return (
    <TooltipHint
      label={<bdi className="min-w-0 wrap-anywhere">{file.filename}</bdi>}
    >
      <a
        href={fileUrl(file.id)}
        download
        aria-label={t("downloadFile", { name: file.filename })}
        aria-describedby={sizeId}
        className={cn(
          buttonVariants({ variant: "outline", size }),
          // Inside the chat's scroll area, which would cut an outer ring.
          "max-w-full min-w-0 gap-1.5 focus-visible:ring-inset dark:focus-visible:border-ring"
        )}
      >
        <Icon aria-hidden />
        <bdi className="truncate">{file.filename}</bdi>
        <bdi id={sizeId} className="font-normal text-muted-foreground">
          {formatBytes(file.size)}
        </bdi>
        <Download className="text-muted-foreground" aria-hidden />
      </a>
    </TooltipHint>
  );
}

/** A stored file: an image as a thumbnail, anything else as a link. */
function StoredFile({ file, size }: { file: UploadedFile; size: "xs" | "sm" }) {
  const [unreadable, setUnreadable] = React.useState(false);
  return file.mediaType.startsWith("image/") && !unreadable ? (
    <ImageAttachment file={file} onError={() => setUnreadable(true)} />
  ) : (
    <FileLink file={file} size={size} />
  );
}

/** The files an answer made, under its text. */
export function MadeFiles({ files }: { files: UploadedFile[] }) {
  const t = useTranslations("assistant");
  if (files.length === 0) return null;
  return (
    <ul className="flex flex-wrap items-end gap-2" aria-label={t("madeFiles")}>
      {files.map((file) => (
        <li key={file.id} data-made-file className="max-w-full min-w-0">
          <StoredFile file={file} size="sm" />
        </li>
      ))}
    </ul>
  );
}

/** The files sent with a question, under its bubble. */
export function SentFiles({ files }: { files: UploadedFile[] }) {
  const t = useTranslations("assistant");
  if (files.length === 0) return null;
  return (
    <ul
      className="flex max-w-[85%] flex-wrap items-end justify-end gap-1.5"
      aria-label={t("attachedFiles")}
    >
      {files.map((file) => (
        <li key={file.id} data-sent-file className="max-w-full min-w-0">
          <StoredFile file={file} size="xs" />
        </li>
      ))}
    </ul>
  );
}
