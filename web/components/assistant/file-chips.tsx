import { FileText, ImageIcon, X } from "lucide-react";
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
import { MAX_UPLOADS_PER_QUESTION } from "@/lib/assistant/upload-types";
import { formatBytes } from "@/lib/utils";
import {
  composerDrafts,
  type DraftKey,
  type PendingFile,
  useComposerDraft,
} from "./composer-drafts";
import { useAssistantErrorText } from "./error-text";
import { fileUrl } from "./image-attachment";

/**
 * Files for the next question, shared by the chat's question box and the
 * Home box: each file uploads as soon as it is added (📎, a drop or a
 * paste) and shows as a chip with its name, size and progress. A file the
 * server (or the size and type check here, which mirrors it) refuses stays
 * as a chip with the reason until removed; it is never sent.
 */

export type { PendingFile };

export function useFileUploads(userId: string | null, key: DraftKey) {
  const tErrors = useTranslations("assistantErrors");
  const { errorText } = useAssistantErrorText();
  const [draft] = useComposerDraft(userId, key);
  const { files, notice } = draft;

  const add = React.useCallback(
    (list: readonly File[]) =>
      userId &&
      composerDrafts.addFiles(key, list, {
        tooMany: tErrors("tooManyFiles", { max: MAX_UPLOADS_PER_QUESTION }),
        unsupported: tErrors("fileTypeUnsupported"),
        tooLarge: (limitMb) => tErrors("fileTooLarge", { limitMb }),
        failed: errorText,
      }),
    [userId, key, tErrors, errorText]
  );

  const remove = React.useCallback(
    (fileKey: string) => userId && composerDrafts.removeFile(key, fileKey),
    [userId, key]
  );

  /**
   * After a send: the files now belong to the question. Empties only the
   * files and notice (`composerDrafts.clear` resets the whole draft).
   */
  const clear = React.useCallback(
    () =>
      userId &&
      composerDrafts.update(key, (d) => ({ ...d, notice: null, files: [] })),
    [userId, key]
  );

  const ready = files.flatMap((f) =>
    f.status === "ready" && f.id ? [f.id] : []
  );
  return {
    files,
    notice,
    add,
    remove,
    clear,
    /** The ids to send with the question. */
    fileIds: ready,
    uploading: files.some((f) => f.status === "uploading"),
    full:
      files.filter((f) => f.status !== "failed").length >=
      MAX_UPLOADS_PER_QUESTION,
  };
}

export type FileUploads = ReturnType<typeof useFileUploads>;

/** The image itself once uploaded; an icon until then and for other files. */
function FileMedia({ file }: { file: PendingFile }) {
  const [unreadable, setUnreadable] = React.useState(false);
  if (file.image && file.status === "ready" && file.id && !unreadable) {
    return (
      <AttachmentMedia variant="image">
        <img
          src={fileUrl(file.id)}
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

/** The chips of the files for the next question, with any notice. */
export function FileChips({
  uploads,
  readsImages,
}: {
  uploads: FileUploads;
  /** False: the model cannot view images (said under an image's chip). */
  readsImages: boolean;
}) {
  const t = useTranslations("assistant");
  const { files, notice } = uploads;
  if (files.length === 0 && !notice) return null;
  const kept = files.filter((f) => f.status !== "failed");
  const imageUnreadable = !readsImages && kept.some((f) => f.image);
  return (
    <div className="flex flex-col gap-1.5">
      {files.length > 0 && (
        <ul
          className="flex flex-wrap items-start gap-1.5"
          aria-label={t("attachedFiles")}
        >
          {files.map((f) => (
            <li key={f.key} data-file-chip className="max-w-72 min-w-0">
              <Attachment
                size="sm"
                state={
                  f.status === "failed"
                    ? "error"
                    : f.status === "uploading"
                      ? "uploading"
                      : "done"
                }
              >
                <FileMedia file={f} />
                <AttachmentContent>
                  <AttachmentTitle>
                    <bdi>{f.name}</bdi>
                  </AttachmentTitle>
                  <AttachmentDescription>
                    <bdi>{formatBytes(f.size)}</bdi>
                  </AttachmentDescription>
                  {f.status === "uploading" && (
                    <Progress
                      value={Math.round(f.progress * 100)}
                      aria-label={t("uploading", { name: f.name })}
                      className="mt-1 w-full"
                    />
                  )}
                  {f.status === "failed" && f.error && (
                    <span
                      role="alert"
                      className="mt-0.5 block text-destructive"
                    >
                      {f.error}
                    </span>
                  )}
                </AttachmentContent>
                <AttachmentActions className="pe-1.5">
                  <AttachmentAction
                    onClick={() => uploads.remove(f.key)}
                    aria-label={t("removeFile", { name: f.name })}
                  >
                    <X />
                  </AttachmentAction>
                </AttachmentActions>
              </Attachment>
            </li>
          ))}
        </ul>
      )}
      {notice && (
        <p role="alert" className="text-xs text-destructive">
          {notice}
        </p>
      )}
      {kept.length > 0 && (
        <p className="text-xs text-amber-600 dark:text-amber-500">
          {t("fileWarning")}
        </p>
      )}
      {imageUnreadable && (
        <p className="text-xs text-amber-600 dark:text-amber-500">
          {t("modelNoImages")}
        </p>
      )}
    </div>
  );
}

/**
 * Drop and paste of files onto a question box: `dropProps` go on the box,
 * `onPaste` on its textarea. A paste that also carries text (copied from a
 * document, which some systems put on the clipboard as an image too) pastes
 * the text, not a file.
 */
export function useFileDrop(add: (files: File[]) => void, disabled: boolean) {
  const [dragging, setDragging] = React.useState(false);
  const depth = React.useRef(0);
  const hasFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types ?? []).includes("Files");

  const dropProps = {
    onDragEnter: (e: React.DragEvent) => {
      if (disabled || !hasFiles(e)) return;
      e.preventDefault();
      depth.current += 1;
      setDragging(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (disabled || !hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setDragging(false);
      if (!disabled) add(Array.from(e.dataTransfer.files));
    },
  };

  const onPaste = (e: React.ClipboardEvent) => {
    if (disabled) return;
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length === 0 || e.clipboardData.getData("text/plain")) return;
    e.preventDefault();
    add(files);
  };

  return { dragging, dropProps, onPaste };
}

/** Shown over a question box while files are dragged onto it. */
export function DropOverlay({ show }: { show: boolean }) {
  const t = useTranslations("assistant");
  if (!show) return null;
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[inherit] border-2 border-dashed border-primary bg-background/80 text-sm font-medium text-primary"
    >
      {t("dropFiles")}
    </div>
  );
}
