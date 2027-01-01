import * as React from "react";
import { useTranslations } from "use-intl";
import { FileLink } from "@/components/files/file-link";
import type { UploadedFile } from "@/web/api/assistant";
import { useFileUrl } from "./file-url";
import { ImageAttachment } from "./image-attachment";

/** A stored file: an image as a thumbnail, anything else as a link. */
function StoredFile({ file, size }: { file: UploadedFile; size: "xs" | "sm" }) {
  const [unreadable, setUnreadable] = React.useState(false);
  const fileUrl = useFileUrl();
  const isImage = file.mediaType.startsWith("image/");
  return isImage && !unreadable ? (
    <ImageAttachment file={file} onError={() => setUnreadable(true)} />
  ) : (
    <FileLink
      name={file.filename}
      bytes={file.size}
      href={fileUrl(file.id)}
      image={isImage}
      size={size}
    />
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
