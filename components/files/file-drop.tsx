import * as React from "react";
import { useTranslations } from "use-intl";

/**
 * Drop and paste of files onto a box they are attached in: `dropProps` go on
 * the box, `onPaste` on what the text is typed in. A paste that also carries
 * text (copied from a document, which some systems put on the clipboard as an
 * image too) pastes the text, not a file.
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

/** Shown over the box while files are dragged onto it. */
export function DropOverlay({ show }: { show: boolean }) {
  const t = useTranslations("files");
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
