import { CatchBoundary } from "@tanstack/react-router";
import { type Ref, useImperativeHandle, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import type { MentionPerson } from "@/components/editor/mention-menu";
import {
  type EditorHandle,
  KnowledgeEditor,
  type LinkableDoc,
  type UploadFile,
} from "@/components/knowledge-editor";
import { Textarea } from "@/components/ui/textarea";
import { isTooNested } from "@/lib/markdown-nesting";
import { cn } from "@/lib/utils";
import { shouldSend } from "@/web/components/assistant/composer-keys";

type MarkdownEditorProps = {
  value: string;
  onChange: (markdown: string) => void;
  placeholder?: string;
  linkableDocs?: LinkableDoc[];
  contentClassName?: string;
  /** Grow to fill a flex-column parent (see KnowledgeEditor). */
  fill?: boolean;
  borderless?: boolean;
  /** A short form (a comment box): no block handle, and files only with
   *  `onUpload`. */
  compact?: boolean;
  /** People offered after `@`; the mention is stored as plain `@Name`. */
  mentionPeople?: readonly MentionPerson[];
  /** Ctrl/⌘+Enter. */
  onSubmit?: () => void;
  /** Enter submits too, Shift+Enter breaks the line (see KnowledgeEditor). */
  submitOnEnter?: boolean;
  /** Takes the focus once it is there. */
  autoFocus?: boolean;
  /** Focus left the editor; gets the (flushed) markdown. */
  onBlur?: (markdown: string) => void;
  /** The editing surface's accessible name. */
  ariaLabel?: string;
  /** Where pasted, dropped and attached files go: images are shown, other
   *  files linked as a chip (`attachFiles()` on the ref opens the picker). */
  onUpload?: UploadFile;
  /** `flush()` returns the current markdown, a pending change included. */
  ref?: Ref<EditorHandle>;
};

/**
 * KnowledgeEditor with the toolbar/link/upload labels wired to the shared
 * `knowledge` message namespace. Every markdown field in the app (knowledge
 * documents, issue descriptions) renders through this so the editing surface
 * and its translations stay in one place instead of being re-declared per call
 * site.
 *
 * The placeholder defaults to the `/` command hint (callers that pass their
 * own keep the hint in it; an empty line of a written document always shows
 * the plain hint); `borderless` drops the
 * frame for surfaces that sit directly in a page (issue descriptions).
 *
 * A text nested too deep for the editor, or that it gives up on, is edited as
 * it was written. It stays so until `clear()` or the field closes.
 */
export function MarkdownEditor(props: MarkdownEditorProps) {
  const { value } = props;
  const [isPlain, setPlain] = useState(false);
  if (!isPlain && isTooNested(value)) setPlain(true);
  if (isPlain) {
    return <PlainEditor {...props} onCleared={() => setPlain(false)} />;
  }
  return (
    <CatchBoundary
      getResetKey={() => "editor"}
      onCatch={() => setPlain(true)}
      errorComponent={Nothing}
    >
      <RichEditor {...props} />
    </CatchBoundary>
  );
}

const Nothing = () => null;

/**
 * The Markdown itself in a text box. Like the editor, it keeps what is typed
 * by itself: `value` counts when it changes to something else.
 */
function PlainEditor({
  value,
  onChange,
  placeholder,
  contentClassName,
  onSubmit,
  submitOnEnter,
  autoFocus,
  onBlur,
  ariaLabel,
  onCleared,
  ref,
}: MarkdownEditorProps & { onCleared: () => void }) {
  const [given, setGiven] = useState(value);
  const [text, setText] = useState(value);
  if (value !== given) {
    setGiven(value);
    setText(value);
  }
  const box = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => ({
    flush: () => box.current?.value ?? text,
    attachFiles: () => {},
    focus: (at = "end") => {
      const end = at === "end" ? (box.current?.value.length ?? 0) : 0;
      box.current?.focus({ preventScroll: true });
      box.current?.setSelectionRange(end, end);
      return box.current !== null;
    },
    clear: () => {
      setText("");
      onCleared();
    },
  }));
  return (
    <Textarea
      ref={box}
      dir="auto"
      autoFocus={autoFocus}
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        onChange(event.target.value);
      }}
      onBlur={(event) => onBlur?.(event.target.value)}
      onKeyDown={(event) => {
        if (!(onSubmit && shouldSend(event.nativeEvent))) return;
        const touch = window.matchMedia("(pointer: coarse)").matches;
        const withKey = event.ctrlKey || event.metaKey;
        if (!(withKey || (submitOnEnter && !touch))) return;
        event.preventDefault();
        onSubmit();
      }}
      className={cn("max-h-96 wrap-anywhere", contentClassName)}
    />
  );
}

function RichEditor({
  value,
  onChange,
  placeholder,
  linkableDocs = [],
  contentClassName,
  fill,
  borderless = false,
  compact = false,
  mentionPeople,
  onSubmit,
  submitOnEnter,
  autoFocus,
  onBlur,
  ariaLabel,
  onUpload,
  ref,
}: MarkdownEditorProps) {
  const t = useTranslations("knowledge");

  return (
    <KnowledgeEditor
      value={value}
      onChange={onChange}
      placeholder={placeholder ?? t("editorPlaceholder")}
      lineHint={t("editorPlaceholder")}
      linkableDocs={linkableDocs}
      contentClassName={contentClassName}
      fill={fill}
      borderless={borderless}
      compact={compact}
      mentionPeople={mentionPeople}
      mentionLabel={t("mentionPeople")}
      onSubmit={onSubmit}
      submitOnEnter={submitOnEnter}
      autoFocus={autoFocus}
      onBlur={onBlur}
      ariaLabel={ariaLabel}
      onUpload={onUpload}
      fileUploadLabels={{
        uploading: t("fileUploading"),
        tooLarge: t("fileTooLarge"),
        failed: t("fileUploadFailed"),
      }}
      ref={ref}
      linkLabels={{
        title: t("linkDocument"),
        search: t("searchPlaceholder"),
        empty: t("searchNoResults"),
      }}
      linkInputLabels={{
        label: t("linkUrl"),
        placeholder: t("linkUrlPlaceholder"),
        apply: t("linkApply"),
        remove: t("linkRemove"),
      }}
      uploadLabels={{
        uploading: t("imageUploading"),
        tooLarge: t("imageTooLarge"),
        failed: t("imageUploadFailed"),
      }}
      tableLabels={{
        addRow: t("tableAddRow"),
        deleteRow: t("tableDeleteRow"),
        addColumn: t("tableAddColumn"),
        deleteColumn: t("tableDeleteColumn"),
        deleteTable: t("tableDelete"),
      }}
      imageAltLabels={{
        edit: t("imageAltEdit"),
        placeholder: t("imageAltPlaceholder"),
        apply: t("linkApply"),
        remove: t("imageRemove"),
      }}
      toolbarLabels={{
        toolbar: t("editorToolbar"),
        tableMenu: t("editorTableMenu"),
        imageMenu: t("editorImageMenu"),
        bold: t("editorBold"),
        italic: t("editorItalic"),
        strikethrough: t("editorStrikethrough"),
        heading2: t("editorHeading2"),
        heading3: t("editorHeading3"),
        bulletList: t("editorBulletList"),
        orderedList: t("editorOrderedList"),
        taskList: t("editorTaskList"),
        code: t("editorInlineCode"),
        quote: t("editorQuote"),
      }}
      blockHandleLabels={{
        insert: t("blockInsert"),
        drag: t("blockDrag"),
      }}
      slashLabels={{
        menu: t("slashMenu"),
        empty: t("slashEmpty"),
        heading2: t("editorHeading2"),
        heading3: t("editorHeading3"),
        bulletList: t("slashBulletList"),
        orderedList: t("slashNumberedList"),
        taskList: t("editorTaskList"),
        quote: t("editorQuote"),
        codeBlock: t("editorCodeBlock"),
        table: t("slashTable"),
        image: t("slashImage"),
        divider: t("slashDivider"),
        linkDocument: t("linkDocument"),
      }}
    />
  );
}
