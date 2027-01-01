import { useTranslations } from "use-intl";
import {
  DIALOG_IMAGE,
  ImageDialogContent,
} from "@/components/files/image-dialog";
import {
  Attachment,
  AttachmentMedia,
  AttachmentTrigger,
} from "@/components/ui/attachment";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { TooltipHint } from "@/components/ui/tooltip";
import type { UploadedFile } from "@/web/api/assistant";
import { useFileUrl } from "./file-url";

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
  const tFiles = useTranslations("files");
  const src = useFileUrl()(file.id);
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
                aria-label={tFiles("viewImage", { name: file.filename })}
              />
            }
          />
        </TooltipHint>
      </Attachment>
      <ImageDialogContent name={file.filename} bytes={file.size} href={src}>
        <img
          src={src}
          alt={file.filename}
          draggable={false}
          className={DIALOG_IMAGE}
        />
      </ImageDialogContent>
    </Dialog>
  );
}
