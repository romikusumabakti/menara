import { FileText, ImageIcon, RotateCw, X } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from "@/components/ui/attachment";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { formatBytes } from "@/lib/utils";

export type ChipFile = {
  name: string;
  size: number;
  image: boolean;
  /** `waiting`: for its turn to upload. */
  status: "waiting" | "uploading" | "ready" | "failed";
  /** 0..1 while uploading. */
  progress: number;
  /** Why it failed, for the user. */
  error?: string;
};

/** The image itself once there is one; an icon until then and for the rest. */
function FileMedia({ file, src }: { file: ChipFile; src: string | null }) {
  const [unreadable, setUnreadable] = React.useState(false);
  if (file.image && src && !unreadable) {
    return (
      <AttachmentMedia variant="image">
        <img
          src={src}
          alt=""
          decoding="async"
          onError={() => setUnreadable(true)}
        />
      </AttachmentMedia>
    );
  }
  return (
    <AttachmentMedia>
      {file.status === "uploading" ? (
        <Spinner aria-hidden />
      ) : file.image ? (
        <ImageIcon aria-hidden />
      ) : (
        <FileText aria-hidden />
      )}
    </AttachmentMedia>
  );
}

/**
 * A file that is being attached: its name and size, how far its upload is, or
 * why it failed.
 */
export function FileChip({
  file,
  src,
  onRemove,
  onRetry,
}: {
  file: ChipFile;
  /** Where its image is read, once it can be. */
  src: string | null;
  onRemove?: () => void;
  /** Uploads a failed one again; missing when that cannot help. */
  onRetry?: () => void;
}) {
  const t = useTranslations("files");
  return (
    <Attachment
      size="sm"
      state={
        file.status === "failed"
          ? "error"
          : file.status === "ready"
            ? "done"
            : "uploading"
      }
    >
      <FileMedia file={file} src={src} />
      <AttachmentContent>
        <AttachmentTitle>
          <bdi>{file.name}</bdi>
        </AttachmentTitle>
        <AttachmentDescription>
          <bdi>{formatBytes(file.size)}</bdi>
          {file.status === "waiting" && <> · {t("waiting")}</>}
        </AttachmentDescription>
        {file.status === "uploading" && (
          <Progress
            value={Math.round(file.progress * 100)}
            aria-label={t("uploading", { name: file.name })}
            className="mt-1 w-full"
          />
        )}
        {file.status === "failed" && file.error && (
          <span role="alert" className="mt-0.5 block text-destructive">
            {file.error}
          </span>
        )}
      </AttachmentContent>
      {(onRetry || onRemove) && (
        <AttachmentActions className="pe-1.5">
          {onRetry && (
            <AttachmentAction
              onClick={onRetry}
              aria-label={t("retryFile", { name: file.name })}
            >
              <RotateCw />
            </AttachmentAction>
          )}
          {onRemove && (
            <AttachmentAction
              onClick={onRemove}
              aria-label={t("removeFile", { name: file.name })}
            >
              <X />
            </AttachmentAction>
          )}
        </AttachmentActions>
      )}
    </Attachment>
  );
}
