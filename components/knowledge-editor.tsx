import {
  chainCommands,
  liftEmptyBlock,
  newlineInCode,
} from "@tiptap/pm/commands";
import { Fragment } from "@tiptap/pm/model";
import { splitListItem } from "@tiptap/pm/schema-list";
import { type Command, EditorState, TextSelection } from "@tiptap/pm/state";
import { type Editor, EditorContent, useEditor } from "@tiptap/react";
import { FileText } from "lucide-react";
import {
  type Ref,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  BlockHandle,
  type BlockHandleLabels,
} from "@/components/editor/block-handle";
import {
  focusVisibleMenu,
  type ImageAltLabels,
  ImageMenu,
  isMenuShortcut,
  type LinkInputLabels,
  MENU_SHORTCUT,
  SelectionMenu,
  type TableLabels,
  TableMenu,
  type ToolbarLabels,
} from "@/components/editor/editor-menus";
import {
  MentionMenu,
  type MentionPerson,
} from "@/components/editor/mention-menu";
import {
  createSlashStore,
  SlashCommand,
  type SlashLabels,
  SlashMenu,
} from "@/components/editor/slash-menu";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { CaretSync } from "@/lib/knowledge-caret-sync";
import {
  buildEditorExtensions,
  editorMarkdown,
} from "@/lib/knowledge-editor-extensions";
import {
  addUploadPlaceholder,
  findUploadPlaceholder,
  removeUploadPlaceholder,
  UploadPlaceholder,
} from "@/lib/knowledge-upload-placeholder";
import { cn } from "@/lib/utils";
import {
  ISSUE_ATTACHMENT_MAX_BYTES,
  KNOWLEDGE_IMAGE_MAX_BYTES,
} from "@/lib/validation";
import { shouldSend } from "@/web/components/assistant/composer-keys";

export type { BlockHandleLabels } from "@/components/editor/block-handle";
export type {
  ImageAltLabels,
  LinkInputLabels,
  TableLabels,
  ToolbarLabels,
} from "@/components/editor/editor-menus";
export type { SlashLabels } from "@/components/editor/slash-menu";

export type LinkableDoc = { title: string; slug: string };

export type UploadLabels = {
  uploading: string;
  tooLarge: string;
  failed: string;
};

/** Labels for files other than images (an editor with `onUpload`). */
export type FileUploadLabels = UploadLabels;

/**
 * Stores one file for the document and answers where it is served from: an
 * image is inserted as an image, any other file as a `[📎 name](href)` link.
 */
export type UploadFile = (
  file: File
) => Promise<{ href: string; filename: string; mime: string }>;

// Image files out of a clipboard/drag FileList. The server re-validates by
// sniffing bytes — this is only a fast client-side filter.
function imageFiles(list: FileList | null | undefined): File[] {
  return Array.from(list ?? []).filter((f) => f.type.startsWith("image/"));
}

/** A body as it came in, and as the editor writes it back. */
type Baseline = { value: string; markdown: string };

/**
 * Puts in a body that is not the user's typing. It is a new baseline: the
 * ProseMirror state is rebuilt with the same doc + plugins so all plugin
 * state (undo history included) starts fresh. Otherwise Ctrl+Z after a
 * revision restore would step back across the restore into the pre-restore
 * document. Tiptap v3 exposes no clear-history command, so this state swap
 * is the canonical route.
 */
function replaceBody(into: Editor, markdown: string): Baseline {
  into.commands.setContent(markdown, {
    contentType: "markdown",
    emitUpdate: false,
  });
  into.view.updateState(
    EditorState.create({
      doc: into.state.doc,
      selection: into.state.selection,
      plugins: into.state.plugins,
    })
  );
  return { value: markdown, markdown: editorMarkdown(into) };
}

/**
 * Shift+Enter where Enter sends: what Enter does elsewhere inside a list or a
 * code block. In other text it stays the editor's own line break.
 */
const breakLine: Command = (state, dispatch, view) => {
  const { listItem, taskItem } = state.schema.nodes;
  const { $from } = state.selection;
  const inList = [listItem, taskItem].some(
    (type) => type && $from.node(-1)?.type === type
  );
  return chainCommands(
    newlineInCode,
    ...(listItem ? [splitListItem(listItem)] : []),
    ...(taskItem ? [splitListItem(taskItem, { checked: false })] : []),
    // An empty item ends the list.
    ...(inList ? [liftEmptyBlock] : [])
  )(state, dispatch, view);
};

const FENCE = /^```([\w+#.-]*)\s*$/;

/**
 * Enter where Enter sends, on a line that is only ``` and maybe a language:
 * opens the code block. The editor's own rule knows a whole paragraph only,
 * but there Shift+Enter breaks the lines within one. What is above and below
 * the line stays as paragraphs of its own.
 */
const openFence: Command = (state, dispatch) => {
  const { codeBlock, hardBreak, paragraph } = state.schema.nodes;
  const { $from, empty } = state.selection;
  const { parent } = $from;
  if (!(empty && codeBlock && parent.type === paragraph)) return false;
  // The line the caret is in, between two breaks.
  let start = 0;
  let end = parent.content.size;
  parent.forEach((node, offset) => {
    if (node.type !== hardBreak) return;
    if (offset < $from.parentOffset) start = offset + node.nodeSize;
    else end = Math.min(end, offset);
  });
  const line = parent.textBetween(start, end, null, "\ufffc");
  const language = FENCE.exec(line)?.[1];
  if (language === undefined) return false;
  const above = start > 0 && parent.cut(0, start - 1);
  const below = end < parent.content.size && parent.cut(end + 1);
  const code = codeBlock.create({ language: language || null });
  const blocks = Fragment.from([above, code, below].filter((node) => !!node));
  const index = $from.index(-1);
  // Not as the first thing in a list item, for one.
  if (!$from.node(-1).canReplace(index, index + 1, blocks)) return false;
  if (dispatch) {
    const from = $from.before();
    const { tr } = state;
    tr.replaceWith(from, $from.after(), blocks);
    const inside = from + (above ? above.nodeSize : 0) + 1;
    tr.setSelection(TextSelection.create(tr.doc, inside));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

/**
 * Enter where Enter sends, in a code block whose last line is only ```: takes
 * that line away and goes on below the block. One without code goes as well.
 */
const closeFence: Command = (state, dispatch) => {
  const { codeBlock, paragraph } = state.schema.nodes;
  const { $from, empty } = state.selection;
  const { parent } = $from;
  if (!(empty && codeBlock && paragraph && parent.type === codeBlock)) {
    return false;
  }
  const code = /^(?:([\s\S]*)\n)?```[^\S\n]*$/.exec(parent.textContent);
  // The caret is in the last line.
  if (!code || $from.parentOffset <= (code[1]?.length ?? -1)) return false;
  const index = $from.index(-1);
  const blocks = Fragment.from([
    ...(code[1] ? [parent.cut(0, code[1].length)] : []),
    paragraph.create(),
  ]);
  if (!$from.node(-1).canReplace(index, index + 1, blocks)) return false;
  if (dispatch) {
    const from = $from.before();
    const { tr } = state;
    tr.replaceWith(from, $from.after(), blocks);
    tr.setSelection(TextSelection.create(tr.doc, from + blocks.size - 1));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

/**
 * TipTap-based markdown editor. The source of truth is markdown: `value` is a
 * markdown string parsed on mount, and `onChange` emits markdown serialized
 * from the document. ProseMirror is only the editing surface — nothing
 * downstream depends on its JSON. Markdown is chosen for portability
 * (git-diffable, exportable) and because backlinks are extracted from its link
 * syntax — it is NOT a stepping stone to real-time collab. Yjs collab would
 * instead need the ProseMirror JSON doc as the shared CRDT type, so this is a
 * deliberate trade-off away from collab, not toward it.
 */
/** What a parent may ask of the editor (see the `ref` prop). */
export type EditorHandle = {
  flush: () => string;
  /** Opens the file picker of an editor with `onUpload` (no-op without). */
  attachFiles: () => void;
  /** Puts the caret at the end (or the start), without scrolling: the caller
   *  scrolls. False while the editor is not created yet. */
  focus: (at?: "start" | "end") => boolean;
  /** Empties it, a pending change included, without reporting a change. */
  clear: () => void;
};

export function KnowledgeEditor({
  value,
  onChange,
  placeholder,
  lineHint,
  linkableDocs = [],
  linkLabels,
  linkInputLabels,
  uploadLabels,
  tableLabels,
  imageAltLabels,
  toolbarLabels,
  slashLabels,
  blockHandleLabels,
  contentClassName,
  fill = false,
  borderless = false,
  compact = false,
  mentionPeople,
  mentionLabel = "People",
  onSubmit,
  submitOnEnter = false,
  autoFocus = false,
  onBlur,
  ariaLabel,
  onUpload,
  fileUploadLabels,
  ref,
}: {
  value: string;
  linkableDocs?: LinkableDoc[];
  linkLabels?: { title: string; search: string; empty: string };
  linkInputLabels?: LinkInputLabels;
  uploadLabels?: UploadLabels;
  tableLabels?: TableLabels;
  imageAltLabels?: ImageAltLabels;
  toolbarLabels?: ToolbarLabels;
  slashLabels?: SlashLabels;
  blockHandleLabels?: BlockHandleLabels;
  onChange: (markdown: string) => void;
  placeholder?: string;
  /** The hint on the caret's empty line in a written document (default:
   *  `placeholder`). */
  lineHint?: string;
  // Extra classes on the editing surface — merged last, so a min-h/height
  // utility here overrides the default (cn dedupes conflicting classes).
  contentClassName?: string;
  /** Grow to fill a flex-column parent; pair with a `flex-1` on
   *  `contentClassName` so the editing surface itself takes the room. */
  fill?: boolean;
  /** No frame (border, radius, background, inline padding) — for surfaces
   *  that sit directly in a page, like an issue description. */
  borderless?: boolean;
  /** A short form (a comment box): no block handle, no images, a small
   *  minimum height. */
  compact?: boolean;
  /** People offered after `@` (stored as plain `@Name`); fixed at mount. */
  mentionPeople?: readonly MentionPerson[];
  /** The `@` list's accessible name. */
  mentionLabel?: string;
  /** Ctrl/⌘+Enter: the surrounding form's submit. */
  onSubmit?: () => void;
  /**
   * Enter submits too, and Shift+Enter breaks the line (a chat box). Not
   * while an input method composes, not with an option highlighted in an open
   * `/` or `@` list, not on a line of ``` alone, where it opens or closes the
   * code block, and not on a touch screen, whose keyboard has no Shift+Enter.
   * Fixed at mount.
   */
  submitOnEnter?: boolean;
  /** Takes the focus, at the end of the text, once it is there. */
  autoFocus?: boolean;
  /** Focus left the editing surface; gets the markdown as last reported
   *  through `onChange` (already flushed), for save-on-blur surfaces. */
  onBlur?: (markdown: string) => void;
  /** The editing surface's accessible name (it has no visible label). */
  ariaLabel?: string;
  /** Where pasted, dropped and attached files go (any type, up to 25 MB),
   *  instead of the knowledge image store (images only). A compact editor
   *  takes files only with it. */
  onUpload?: UploadFile;
  fileUploadLabels?: FileUploadLabels;
  /** `flush()` reports a pending (debounced) change now and returns the
   *  current markdown — for a submit that may come mid-debounce. */
  ref?: Ref<EditorHandle>;
}) {
  // Paste/drop handlers live inside the editor config (set once on mount) but
  // need the latest upload closure — route through a ref reassigned each render.
  // `pos` is the document position to insert at (drop point); omitted means the
  // current selection (paste).
  const uploadRef = useRef<(file: File, pos?: number) => void>(() => {});
  // The three contextual menus' root elements, for the Alt+F10 handoff.
  const menusRef = useRef<(HTMLDivElement | null)[]>([null, null, null]);
  const setMenu = (i: number) => (el: HTMLDivElement | null) => {
    menusRef.current[i] = el;
  };
  // Marks the popovers and the dialog this editor opens (they portal out of
  // its DOM), so focus moving there is not "leaving the editor".
  const popupOwner = useId();
  // Focus went from the text into one of the editor's own menus, popovers or
  // dialog: the `onBlur` callback waits until focus leaves those too (or
  // comes back to the text, which cancels it).
  const blurPendingRef = useRef(false);
  const ownsFocus = (next: EventTarget | null) => {
    if (!(next instanceof Element)) return false;
    if (menusRef.current.some((m) => m?.contains(next))) return true;
    const popup = next.closest("[data-editor-owner]");
    return popup?.getAttribute("data-editor-owner") === popupOwner;
  };
  // Bridge between the `/` suggestion plugin and the React menu; created
  // once, before the editor that is configured with it.
  const [slashStore] = useState(createSlashStore);
  // The same bridge for the `@` people list (only with mentionPeople).
  const [mentionStore] = useState(createSlashStore);
  const [withMentions] = useState(() => mentionPeople !== undefined);
  // The hidden file input the `/` Image command opens.
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Fixed at mount like the paste/drop handlers that read it: files of any
  // type go to `onUpload`.
  const [anyFiles] = useState(() => onUpload !== undefined);
  // What paste, drop and the picker hand to the upload.
  const pickFiles = (list: FileList | null | undefined) =>
    anyFiles ? Array.from(list ?? []) : imageFiles(list);

  // onChange is debounced: serializing the whole doc to markdown on every
  // keystroke is O(doc) and re-renders the parent form each time. Coalesce to
  // one serialize per idle window; onBlur flushes immediately so a Save click
  // (which blurs the editor first) never reads stale content. Routed through a
  // ref so the latest onChange is always used without re-creating the editor.
  // The ref write happens in an effect (never during render, per the React
  // rules); events and the debounce timer only read it after effects ran.
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  const onSubmitRef = useRef(onSubmit);
  useEffect(() => {
    onChangeRef.current = onChange;
    onBlurRef.current = onBlur;
    onSubmitRef.current = onSubmit;
  });
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  // The last markdown string we emitted upward. Used to distinguish our own
  // change (which already updated `value`) from a genuine external reset, so
  // the sync effect below never clobbers in-flight typing — see there.
  const lastEmittedRef = useRef(value);

  // The body the editor was last given from outside (on mount or by a reset)
  // and the editor's own serialization of it, taken before any transaction.
  // The two differ for a body the serializer normalizes (`*` list markers,
  // compact tables, a TrailingNode paragraph after a final block); until the
  // user edits it, the editor keeps reporting the body it was given, so merely
  // opening such a body never marks a form dirty or saves it.
  const baselineRef = useRef<Baseline | null>(null);

  // Report a new markdown body upward — only when it differs from the last
  // one, so a transaction that leaves the markdown unchanged (a trailing-node
  // insert, a mark toggled and untoggled) never marks the form dirty. The
  // serialization of the baseline stands for the baseline itself, so undoing
  // back to it reports the original body. Stored bodies saved by the older
  // editor can end in "\n\n" after a final table/image/code block; a
  // difference made only of trailing newlines is ignored too.
  const emit = (serialized: string) => {
    const baseline = baselineRef.current;
    const md =
      baseline && serialized === baseline.markdown
        ? baseline.value
        : serialized;
    const last = lastEmittedRef.current;
    if (md === last || md === last.replace(/\n+$/, "")) return;
    lastEmittedRef.current = md;
    onChangeRef.current(md);
  };

  const editor = useEditor({
    immediatelyRender: false,
    autofocus: autoFocus ? "end" : false,
    // Extension set lives in lib/knowledge-editor-extensions so the markdown
    // round-trip test builds from the exact same config the editor runs.
    // UploadPlaceholder is appended here, outside that shared set: it is pure
    // view decoration (in-flight upload widgets) and never touches the
    // markdown contract the test pins.
    extensions: [
      ...buildEditorExtensions(
        placeholder ?? "",
        lineHint ?? placeholder,
        withMentions ? { mention: { store: mentionStore } } : {}
      ),
      UploadPlaceholder,
      // A key pressed right after a click acts at the clicked place.
      CaretSync,
      // The `/` command menu: like UploadPlaceholder, UI only — it adds no
      // node or mark, so the markdown contract is untouched.
      SlashCommand.configure({ store: slashStore }),
    ],
    content: value,
    // `content` is markdown, not HTML — without this it parses as HTML.
    contentType: "markdown",
    editorProps: {
      attributes: {
        // Screen readers announce how to reach the contextual menus.
        "aria-keyshortcuts": MENU_SHORTCUT,
        ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
        class: cn(
          compact ? "min-h-24" : "min-h-[24rem]",
          // The block handle (32px) hangs at the inline-start side of the
          // text column. Borderless surfaces keep the text on the same
          // column as what sits above them (an issue title), so the handle
          // sits in the container's margin: the page's px-8, the New issue
          // dialog's ps-8. A framed surface holds it in its own padding.
          borderless
            ? "py-1"
            : cn(
                "rounded-md border bg-background pe-4 py-3",
                // A compact editor has no handle to hold in the gutter.
                compact ? "ps-4" : "ps-9"
              ),
          "text-sm leading-relaxed focus:outline-none",
          // Inline structural styles — no typography plugin in this project.
          "[&_h1]:text-2xl [&_h1]:font-semibold [&_h1]:mt-6 [&_h1]:mb-2",
          "[&_h2]:text-xl [&_h2]:font-semibold [&_h2]:mt-5 [&_h2]:mb-2",
          "[&_h3]:text-base [&_h3]:font-semibold [&_h3]:mt-4 [&_h3]:mb-2",
          "[&_p]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5",
          "[&_ul]:my-2 [&_ol]:my-2 [&_li]:my-0.5",
          // The first block sits flush with the top, like the read-only Markdown.
          "[&>*:first-child]:mt-0",
          "[&_blockquote]:border-l-2 [&_blockquote]:pl-4 [&_blockquote]:italic [&_blockquote]:text-muted-foreground",
          "[&_pre]:bg-muted/50 [&_pre]:border [&_pre]:rounded-md [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-sm [&_pre]:my-3",
          "[&_code]:font-mono [&_code]:text-sm",
          "[&_a]:text-primary [&_a]:underline",
          "[&_img]:my-3 [&_img]:max-w-full [&_img]:rounded-md [&_img]:border",
          "[&_table]:my-3 [&_table]:w-full [&_table]:border-collapse [&_table]:text-sm",
          "[&_th]:border [&_th]:bg-muted/50 [&_th]:px-3 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-medium",
          "[&_td]:border [&_td]:px-3 [&_td]:py-1.5",
          // Task lists: hide the disc marker (the checkbox is the marker) and
          // lay each item out as checkbox + content.
          "[&_ul[data-type=taskList]]:list-none [&_ul[data-type=taskList]]:pl-1",
          "[&_ul[data-type=taskList]_li]:flex [&_ul[data-type=taskList]_li]:items-start [&_ul[data-type=taskList]_li]:gap-2",
          "[&_ul[data-type=taskList]_li_>_label]:mt-0.5 [&_ul[data-type=taskList]_li_>_div_>_p]:my-0",
          "[&_ul[data-type=taskList]_input]:accent-primary",
          contentClassName
        ),
      },
      // Alt+F10 or Ctrl/⌘+Shift+. moves focus into whichever contextual menu
      // is showing; with none up the key falls through to the browser.
      handleKeyDown: (view, event) => {
        if (
          event.key === "Enter" &&
          (event.ctrlKey || event.metaKey) &&
          onSubmitRef.current
        ) {
          event.preventDefault();
          onSubmitRef.current();
          return true;
        }
        if (submitOnEnter && event.key === "Enter") {
          if (event.shiftKey) {
            return breakLine(view.state, view.dispatch, view);
          }
          // This runs before the lists' own keys: an open one with something
          // to pick says so on the text.
          const picking = view.dom.hasAttribute("aria-activedescendant");
          const touch = window.matchMedia("(pointer: coarse)").matches;
          if (!shouldSend(event) || picking || touch) return false;
          event.preventDefault();
          const inFence = chainCommands(openFence, closeFence);
          if (!inFence(view.state, view.dispatch, view)) {
            onSubmitRef.current?.();
          }
          return true;
        }
        if (!isMenuShortcut(event)) return false;
        if (!focusVisibleMenu(menusRef.current)) return false;
        event.preventDefault();
        return true;
      },
      // Upload images pasted from the clipboard or dropped into the editor.
      handlePaste: (_view, event) => {
        if (compact && !anyFiles) return false;
        const files = pickFiles(event.clipboardData?.files);
        if (files.length === 0) return false;
        event.preventDefault();
        for (const f of files) uploadRef.current(f);
        return true;
      },
      handleDrop: (view, event) => {
        if (compact && !anyFiles) return false;
        const drag = event as DragEvent;
        const files = pickFiles(drag.dataTransfer?.files);
        if (files.length === 0) return false;
        event.preventDefault();
        // Insert at the drop point, not wherever the cursor happens to be.
        const pos = view.posAtCoords({
          left: drag.clientX,
          top: drag.clientY,
        })?.pos;
        for (const f of files) uploadRef.current(f, pos);
        return true;
      },
    },
    onUpdate: ({ editor: e }) => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        debounceRef.current = undefined;
        emit(editorMarkdown(e));
      }, 300);
    },
    onBlur: ({ editor: e, event }) => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = undefined;
        emit(editorMarkdown(e));
      }
      if (ownsFocus(event.relatedTarget)) {
        blurPendingRef.current = true;
        return;
      }
      onBlurRef.current?.(lastEmittedRef.current);
    },
    onFocus: () => {
      blurPendingRef.current = false;
    },
  });

  useImperativeHandle(ref, () => ({
    clear: () => {
      clearTimeout(debounceRef.current);
      debounceRef.current = undefined;
      if (!editor) return;
      lastEmittedRef.current = "";
      baselineRef.current = replaceBody(editor, "");
    },
    flush: () => {
      if (debounceRef.current && editor) {
        clearTimeout(debounceRef.current);
        debounceRef.current = undefined;
        emit(editorMarkdown(editor));
      }
      return lastEmittedRef.current;
    },
    focus: (at = "end") =>
      editor ? editor.commands.focus(at, { scrollIntoView: false }) : false,
    attachFiles: () => {
      if (anyFiles) fileInputRef.current?.click();
    },
  }));

  const [pickerOpen, setPickerOpen] = useState(false);

  // A file through `onUpload`: the placeholder (a preview for an image, the
  // label alone otherwise) marks the insert point until the server answers,
  // then an image, or a `📎 name` link to the file.
  const uploadAnyFile = async (
    upload: UploadFile,
    file: File,
    pos?: number
  ) => {
    if (!editor) return;
    const image = file.type.startsWith("image/");
    const labels = image ? uploadLabels : (fileUploadLabels ?? uploadLabels);
    if (file.size > ISSUE_ATTACHMENT_MAX_BYTES) {
      if (labels) toast.error(labels.tooLarge);
      return;
    }
    const id = {};
    const previewUrl = image ? URL.createObjectURL(file) : "";
    addUploadPlaceholder(editor.view, {
      id,
      pos: pos ?? editor.state.selection.from,
      previewUrl,
      label: labels?.uploading ?? "Uploading…",
    });
    try {
      const stored = await upload(file);
      if (editor.isDestroyed) return;
      const at = findUploadPlaceholder(editor.state, id);
      removeUploadPlaceholder(editor.view, id);
      if (at === null) return;
      editor
        .chain()
        .focus()
        .insertContentAt(
          at,
          stored.mime.startsWith("image/")
            ? {
                type: "image",
                attrs: { src: stored.href, alt: stored.filename },
              }
            : [
                {
                  type: "text",
                  text: `📎 ${stored.filename}`,
                  marks: [{ type: "link", attrs: { href: stored.href } }],
                },
                { type: "text", text: " " },
              ]
        )
        .run();
    } catch {
      if (!editor.isDestroyed) removeUploadPlaceholder(editor.view, id);
      if (labels) toast.error(labels.failed);
    } finally {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    }
  };

  // Reassigned after every render (in an effect — ref writes during render
  // break React's purity rules) so it always closes over the current editor.
  useEffect(() => {
    uploadRef.current = async (file: File, pos?: number) => {
      if (!editor) return;
      if (onUpload) {
        await uploadAnyFile(onUpload, file, pos);
        return;
      }
      if (file.size > KNOWLEDGE_IMAGE_MAX_BYTES) {
        if (uploadLabels) toast.error(uploadLabels.tooLarge);
        return;
      }
      // A widget decoration marks the insert point while the upload is in
      // flight: a dimmed blob-URL preview of the image. The document itself is
      // untouched until the server URL exists, so a save mid-upload can never
      // persist a blob: src; and because decorations map through edits, the
      // image lands where the placeholder is by then, not at a stale offset.
      const id = {};
      const previewUrl = URL.createObjectURL(file);
      addUploadPlaceholder(editor.view, {
        id,
        pos: pos ?? editor.state.selection.from,
        previewUrl,
        label: uploadLabels?.uploading ?? "Uploading…",
      });
      const form = new FormData();
      form.append("file", file);
      try {
        const res = await fetch("/api/knowledge/asset", {
          method: "POST",
          body: form,
        });
        if (!res.ok) throw new Error(String(res.status));
        const { url } = (await res.json()) as { url: string };
        if (editor.isDestroyed) return;
        const at = findUploadPlaceholder(editor.state, id);
        removeUploadPlaceholder(editor.view, id);
        // Placeholder gone means the user deleted that region mid-upload —
        // honor the deletion and drop the result.
        if (at === null) return;
        editor
          .chain()
          .focus()
          .insertContentAt(at, {
            type: "image",
            attrs: { src: url, alt: file.name },
          })
          .run();
      } catch {
        if (!editor.isDestroyed) removeUploadPlaceholder(editor.view, id);
        if (uploadLabels) toast.error(uploadLabels.failed);
      } finally {
        URL.revokeObjectURL(previewUrl);
      }
    };
  });

  // Drop a pending debounced onChange on unmount so it can't fire after the
  // editor is torn down.
  // A blur still waiting on a menu or popover is reported then too, so text
  // typed before opening one is not left unsaved.
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (blurPendingRef.current) {
        blurPendingRef.current = false;
        onBlurRef.current?.(lastEmittedRef.current);
      }
    };
  }, []);

  // Sync external value resets (e.g. revision restore in the same view) without
  // clobbering the cursor during normal typing. A `value` that equals what we
  // last emitted is just our own change echoing back — ignore it. Re-parsing
  // the live doc to compare would race: chars typed between emit and this
  // effect would make `current` newer than `value` and trigger a setContent
  // that discards them and jumps the cursor. Gating on lastEmittedRef means we
  // only ever reset for a value the editor did NOT produce.
  useEffect(() => {
    if (!editor) return;
    if (value === lastEmittedRef.current) {
      // First run: the editor holds `value` as parsed on mount, untouched.
      baselineRef.current ??= { value, markdown: editorMarkdown(editor) };
      return;
    }
    lastEmittedRef.current = value;
    baselineRef.current = replaceBody(editor, value);
  }, [value, editor]);

  // null only on the first client render, before the editor instance exists.
  if (!editor) return null;

  // Link the selected text to an internal document, or insert the document's
  // title as the link text at a collapsed caret. Either way the serializer
  // emits `[text](/knowledge/slug)`, which the backlink extractor recognizes —
  // so picking a doc here creates a real backlink edge.
  const insertDocLink = (doc: LinkableDoc) => {
    setPickerOpen(false);
    const href = `/knowledge/${doc.slug}`;
    if (!editor.state.selection.empty) {
      editor.chain().focus().setLink({ href }).run();
      return;
    }
    editor
      .chain()
      .focus()
      .insertContent({
        type: "text",
        text: doc.title,
        marks: [{ type: "link", attrs: { href } }],
      })
      .run();
  };

  // Formatting lives in contextual menus (TipTap BubbleMenus) instead of a
  // fixed toolbar: a selection toolbar for selected text, a table menu while
  // the caret is in a table, an image menu for a selected image. Undo/redo
  // stay on their keyboard shortcuts (Mod+Z / Mod+Shift+Z).
  return (
    // React focus events bubble through portals, so focus leaving a menu,
    // popover or the document picker for elsewhere arrives here.
    // biome-ignore lint/a11y/noStaticElementInteractions: a focusout listener for the editor's own portaled menus, not an interactive element
    <div
      className={cn("flex flex-col", fill && "min-h-0 flex-1")}
      onBlur={(event) => {
        if (!blurPendingRef.current) return;
        const next = event.relatedTarget;
        if (next instanceof Node && editor?.view.dom.contains(next)) return;
        if (ownsFocus(next)) return;
        blurPendingRef.current = false;
        onBlurRef.current?.(lastEmittedRef.current);
      }}
    >
      <EditorContent
        editor={editor}
        className={fill ? "flex min-h-0 flex-1 flex-col" : undefined}
      />
      {compact ? null : (
        <BlockHandle
          editor={editor}
          labels={blockHandleLabels}
          // A framed editor keeps the handle inside its own padding at every
          // width; a borderless one hangs it in the page's px-8 margin,
          // which narrower layouts lack (`@max-3xl/page` in a page, `max-lg` in
          // the New issue dialog, which the page container does not reach).
          // Touch has no hover, so the handle never helps there: the `/` menu
          // is the touch and keyboard path.
          className={
            borderless
              ? "max-lg:hidden @max-3xl/page:hidden pointer-coarse:hidden"
              : "pointer-coarse:hidden"
          }
        />
      )}
      <SlashMenu
        editor={editor}
        store={slashStore}
        labels={slashLabels}
        onImage={compact ? undefined : () => fileInputRef.current?.click()}
        onLinkDocument={
          linkableDocs.length > 0 ? () => setPickerOpen(true) : undefined
        }
      />
      {withMentions ? (
        <MentionMenu
          editor={editor}
          store={mentionStore}
          people={mentionPeople ?? []}
          label={mentionLabel}
        />
      ) : null}
      <input
        ref={fileInputRef}
        type="file"
        accept={anyFiles ? undefined : "image/*"}
        multiple
        hidden
        tabIndex={-1}
        onChange={(e) => {
          for (const f of pickFiles(e.target.files)) uploadRef.current(f);
          e.target.value = "";
        }}
      />
      <SelectionMenu
        editor={editor}
        labels={toolbarLabels}
        linkLabels={linkInputLabels}
        // "Link to document" is also on the selection toolbar: there it links
        // the selected text (the `/` command inserts the document's title).
        linkDocumentLabel={linkLabels?.title ?? "Link to document"}
        onLinkDocument={
          linkableDocs.length > 0 ? () => setPickerOpen(true) : undefined
        }
        menuRef={setMenu(0)}
        popupOwner={popupOwner}
      />
      <TableMenu
        editor={editor}
        label={toolbarLabels?.tableMenu}
        labels={tableLabels}
        menuRef={setMenu(1)}
      />
      <ImageMenu
        editor={editor}
        label={toolbarLabels?.imageMenu}
        labels={imageAltLabels}
        menuRef={setMenu(2)}
        popupOwner={popupOwner}
      />

      <CommandDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        title={linkLabels?.title ?? "Link to document"}
        description={linkLabels?.title ?? "Link to document"}
      >
        <div data-editor-owner={popupOwner} className="contents">
          <CommandInput
            placeholder={linkLabels?.search ?? "Search documents…"}
          />
          <CommandList>
            <CommandEmpty>{linkLabels?.empty ?? "No documents"}</CommandEmpty>
            <CommandGroup>
              {linkableDocs.map((doc) => (
                <CommandItem
                  key={doc.slug}
                  value={`${doc.title} ${doc.slug}`}
                  onSelect={() => insertDocLink(doc)}
                >
                  <FileText className="text-muted-foreground" />
                  <span className="truncate">{doc.title}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </div>
      </CommandDialog>
    </div>
  );
}
