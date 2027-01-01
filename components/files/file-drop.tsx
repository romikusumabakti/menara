import * as React from "react";
import { useTranslations } from "use-intl";

/**
 * Whether the drag under way started in the page: its own pictures travel as
 * files too, and dropping one must not attach it.
 */
function useOwnDrag() {
  const isOwn = React.useRef(false);
  React.useEffect(() => {
    const start = () => {
      isOwn.current = true;
    };
    const end = () => {
      isOwn.current = false;
    };
    window.addEventListener("dragstart", start, true);
    window.addEventListener("dragend", end, true);
    // No pointer moves during a drag. One whose element went away meanwhile
    // does not say that it ended.
    window.addEventListener("pointermove", end, true);
    return () => {
      window.removeEventListener("dragstart", start, true);
      window.removeEventListener("dragend", end, true);
      window.removeEventListener("pointermove", end, true);
    };
  }, []);
  return isOwn;
}

/**
 * Files dropped on the element that gets `dropProps`, but not in a dialog or
 * menu opened from it: React bubbles those here through the portal.
 */
export function useFileDrop(add: (files: File[]) => void, disabled: boolean) {
  const [dragging, setDragging] = React.useState(false);
  const isOwnDrag = useOwnDrag();
  const isOurs = (e: React.DragEvent) =>
    !isOwnDrag.current &&
    e.currentTarget.contains(e.target as Node) &&
    Array.from(e.dataTransfer?.types ?? []).includes("Files");

  const dropProps = {
    onDragEnter: (e: React.DragEvent) => {
      if (disabled || !isOurs(e)) return;
      e.preventDefault();
      setDragging(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (disabled || !isOurs(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      // Also where a browser does not say what the drag went on to.
      setDragging(true);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        setDragging(false);
      }
    },
    onDrop: (e: React.DragEvent) => {
      setDragging(false);
      if (!isOurs(e)) return;
      e.preventDefault();
      if (!disabled) add(Array.from(e.dataTransfer.files));
    },
  };
  return { dragging, dropProps };
}

/**
 * For `onPaste` of what the text is typed in. A paste that also carries text
 * (copied from a document, which some systems put on the clipboard as an image
 * too) pastes the text, not a file.
 */
export const pasteFiles =
  (add: (files: File[]) => void) => (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length === 0 || e.clipboardData.getData("text/plain")) return;
    e.preventDefault();
    add(files);
  };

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
