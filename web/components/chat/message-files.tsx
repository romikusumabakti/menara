import * as React from "react";
import { useTranslations } from "use-intl";
import { FileChip } from "@/components/files/file-chip";
import { FileLink, FileOnItsWay } from "@/components/files/file-link";
import {
  DIALOG_IMAGE,
  ImageDialogContent,
} from "@/components/files/image-dialog";
import { AttachmentTrigger } from "@/components/ui/attachment";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { TooltipHint } from "@/components/ui/tooltip";
import type { ChatFile } from "@/lib/chat/types";
import { isInlineImageMime } from "@/lib/inline-image";
import { cn } from "@/lib/utils";
import { chatFilePreviewUrl, chatFileUrl } from "@/web/api/chat";
import {
  type Dimensions,
  type UnsentFile,
  type UploadFailure,
  useMessageFiles,
  useOwnPreview,
} from "./chat-files";

/** Names a message's files where they are not shown: one by its name. */
export function useFilesText(): (files: readonly ChatFile[]) => string {
  const t = useTranslations("chat");
  return (files) =>
    files.length > 1
      ? t("fileCount", { count: files.length })
      : (files[0]?.name ?? "");
}

/** The refusals of an upload that have words of their own. */
const WORDED = [
  "attachmentTooLarge",
  "attachmentUploadFailed",
  "chatImpersonation",
  "chatNoOneLeft",
  "chatTooManyFiles",
  "chatTooManyUploads",
  "chatUploadRateLimited",
] as const;

function useUploadErrorText() {
  const t = useTranslations("chat");
  const tErrors = useTranslations("actionErrors");
  return ({ code, params }: UploadFailure): string | undefined => {
    // The message it is in says so, for all of them.
    if (code === "expired") return undefined;
    const known = WORDED.find((worded) => worded === code);
    return known ? tErrors(known, params) : t("uploadFailed");
  };
}

/** A file in the box, or in a message while it is not uploaded. */
export function UnsentChip({
  unsent: { file, status, progress, stored, failure },
  onRemove,
  onRetry,
}: {
  unsent: UnsentFile;
  onRemove?: () => void;
  onRetry?: () => void;
}) {
  const errorText = useUploadErrorText();
  const preview = useOwnPreview(stored?.id ?? "");
  return (
    <FileChip
      file={{
        name: stored?.name ?? file.name,
        size: file.size,
        image: isInlineImageMime(stored?.contentType ?? file.type),
        status,
        progress,
        error: failure ? errorText(failure) : undefined,
      }}
      src={preview ?? null}
      onRemove={onRemove}
      onRetry={failure?.canRetry ? onRetry : undefined}
    />
  );
}

const ITEM = "max-w-full min-w-0";

function FileList({ children }: { children: React.ReactNode }) {
  const t = useTranslations("chat");
  return (
    <ul
      aria-label={t("messageFiles")}
      className="flex flex-wrap items-start gap-2 py-1"
    >
      {children}
    </ul>
  );
}

/** The files of a stored message. */
export function MessageFiles({ files }: { files: readonly ChatFile[] }) {
  if (files.length === 0) return null;
  return (
    <FileList>
      {files.map((file) => (
        <FileItem key={file.id} file={file} isAlone={files.length === 1} />
      ))}
    </FileList>
  );
}

/**
 * The files of a message on its way or not sent: each as it will be in the
 * stored one once it is uploaded, and as large from the start. Only one that
 * failed is shown as in the box, with the reason.
 */
export function UnsentFiles({ nonce }: { nonce: string }) {
  const files = useMessageFiles(nonce);
  if (files.length === 0) return null;
  return (
    <FileList>
      {files.map((unsent) =>
        unsent.stored ? (
          <FileItem
            key={unsent.key}
            file={unsent.stored}
            isAlone={files.length === 1}
            isUnsent
          />
        ) : unsent.failure ? (
          <li key={unsent.key} data-file={unsent.key} className={ITEM}>
            <UnsentChip unsent={unsent} />
          </li>
        ) : (
          <ItemOnItsWay
            key={unsent.key}
            unsent={unsent}
            isAlone={files.length === 1}
          />
        )
      )}
    </FileList>
  );
}

function ItemOnItsWay({
  unsent: { key, file, progress, dimensions },
  isAlone,
}: {
  unsent: UnsentFile;
  isAlone: boolean;
}) {
  const t = useTranslations("files");
  if (!isInlineImageMime(file.type)) {
    return (
      <li data-file={key} className={ITEM}>
        <FileOnItsWay name={file.name} bytes={file.size} progress={progress} />
      </li>
    );
  }
  return (
    <PictureSpace id={key} dimensions={dimensions} isAlone={isAlone}>
      <div className="absolute inset-0 flex flex-col justify-center gap-1.5 overflow-hidden px-2 text-xs text-muted-foreground">
        <bdi className="truncate text-center">{file.name}</bdi>
        <Progress
          value={Math.round(progress * 100)}
          aria-label={t("uploading", { name: file.name })}
          className="*:bg-background"
        />
      </div>
    </PictureSpace>
  );
}

function FileItem({
  file,
  isAlone,
  isUnsent = false,
}: {
  file: ChatFile;
  isAlone: boolean;
  isUnsent?: boolean;
}) {
  const [isUnreadable, setIsUnreadable] = React.useState(false);
  const isImage = isInlineImageMime(file.contentType);
  if (isImage && !isUnreadable) {
    return (
      <Picture
        file={file}
        isAlone={isAlone}
        isUnsent={isUnsent}
        onError={() => setIsUnreadable(true)}
      />
    );
  }
  return (
    <li data-file={file.id} className={ITEM}>
      <FileLink
        name={file.name}
        bytes={file.size}
        href={chatFileUrl(file.id)}
        image={isImage}
        size="sm"
      />
    </li>
  );
}

/** Of an image whose own size is not known. */
const UNKNOWN_SIZE: Dimensions = { width: 320, height: 240 };

const dimensionsOf = ({ width, height }: ChatFile): Dimensions =>
  width && height ? { width, height } : UNKNOWN_SIZE;

/** The space of an image in the message, whatever is in it. */
function PictureSpace({
  id,
  dimensions,
  isAlone,
  children,
}: {
  id: string;
  dimensions: Dimensions | null;
  isAlone: boolean;
  children: React.ReactNode;
}) {
  const { width, height } = dimensions ?? UNKNOWN_SIZE;
  const [maxWidth, maxHeight] = isAlone ? [24, 20] : [15, 11];
  const widest = (maxHeight * width) / height;
  return (
    <li
      data-file={id}
      className={cn(
        ITEM,
        "relative min-h-10 min-w-10 overflow-hidden rounded-lg border bg-muted"
      )}
      style={{
        aspectRatio: `${width} / ${height}`,
        width: `min(${width}px, ${maxWidth}rem, ${widest.toFixed(3)}rem)`,
      }}
    >
      {children}
    </li>
  );
}

/**
 * An image in the message, which opens it large. Its space is taken before it
 * is loaded and does not change then: what is read below stays in place.
 */
function Picture({
  file,
  isAlone,
  isUnsent,
  onError,
}: {
  file: ChatFile;
  isAlone: boolean;
  isUnsent: boolean;
  onError: () => void;
}) {
  const t = useTranslations("files");
  const { id, name } = file;
  const preview = chatFilePreviewUrl(id);
  const own = useOwnPreview(id);
  // A stored one keeps the address it came with: another one would flash. One
  // that is not sent waits for its own, which the stored one then has too.
  const [ownAtFirst] = React.useState(own);
  const waits = isUnsent && own === undefined;
  const src = (isUnsent ? own : ownAtFirst) ?? preview;
  const dimensions = dimensionsOf(file);
  return (
    <PictureSpace id={id} dimensions={dimensions} isAlone={isAlone}>
      <Dialog>
        {!waits && (
          // `loading` before `src`, or Firefox starts the download anyway.
          <img
            loading={src === preview ? "lazy" : "eager"}
            decoding={src === preview ? "async" : "sync"}
            src={src}
            alt=""
            draggable={false}
            onError={onError}
            className="absolute inset-0 size-full object-scale-down"
          />
        )}
        <TooltipHint
          label={<bdi className="min-w-0 wrap-anywhere">{name}</bdi>}
        >
          <DialogTrigger
            render={
              <AttachmentTrigger
                aria-label={t("viewImage", { name })}
                className="cursor-zoom-in focus-visible:ring-3 focus-visible:ring-ring focus-visible:ring-inset"
              />
            }
          />
        </TooltipHint>
        <ImageDialogContent
          name={name}
          bytes={file.size}
          href={chatFileUrl(id)}
        >
          <FullImage
            src={chatFileUrl(id)}
            // By its address: one's own may be given up by now.
            preview={preview}
            name={name}
            {...dimensions}
          />
        </ImageDialogContent>
      </Dialog>
    </PictureSpace>
  );
}

/** The image itself; what is there of it already when it cannot be loaded. */
function FullImage({
  src,
  preview,
  name,
  width,
  height,
}: {
  src: string;
  preview: string;
  name: string;
  width: number;
  height: number;
}) {
  const [isUnreadable, setIsUnreadable] = React.useState(false);
  return (
    <img
      src={isUnreadable ? preview : src}
      alt={name}
      width={width}
      height={height}
      draggable={false}
      onError={() => setIsUnreadable(true)}
      className={cn(DIALOG_IMAGE, "h-auto bg-muted")}
      style={{
        width: `min(${width}px, (100dvh - 14rem) * ${(width / height).toFixed(4)})`,
      }}
    />
  );
}
