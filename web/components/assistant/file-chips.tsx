import * as React from "react";
import { useTranslations } from "use-intl";
import { FileChip } from "@/components/files/file-chip";
import { MAX_UPLOADS_PER_QUESTION } from "@/lib/assistant/upload-types";
import {
  composerDrafts,
  type DraftKey,
  type PendingFile,
  useComposerDraft,
} from "./composer-drafts";
import { useAssistantErrorText } from "./error-text";
import { fileUrl } from "./file-url";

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
              <FileChip
                file={f}
                src={f.status === "ready" && f.id ? fileUrl(f.id) : null}
                onRemove={() => uploads.remove(f.key)}
              />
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
