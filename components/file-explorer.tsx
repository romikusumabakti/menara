import {
  ChevronRight,
  ClipboardPaste,
  Columns3,
  Copy,
  Download,
  Ellipsis,
  FileArchive,
  File as FileIcon,
  FileUp,
  Folder,
  FolderInput,
  FolderOutput,
  FolderPlus,
  FolderUp,
  Info,
  LayoutGrid,
  List,
  ListChecks,
  Pencil,
  RefreshCw,
  Scissors,
  SquarePen,
  SquareTerminal,
  Trash,
  Upload,
  X,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import {
  isHostKeyMismatchFailure,
  serverPageHref,
} from "@/components/host-key-mismatch";
import { RelativeTime, useRelativeTimeText } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { TooltipHint } from "@/components/ui/tooltip";
import { Link } from "@/i18n/navigation";
import type { ExplorerSource } from "@/lib/explorer";
import {
  type PendingUpload,
  pendingFromDrop,
  pendingFromInput,
  uploadAll,
} from "@/lib/explorer-upload";
import { DATE_TIME } from "@/lib/format-date";
import { cn, formatBytes } from "@/lib/utils";
import type { ExplorerEntry } from "@/web/api/explorer";
import {
  compressEntries,
  copyEntry,
  createFolder,
  deleteEntry,
  getDownloadTarget,
  listEntries,
  moveEntry,
  renameEntry,
} from "@/web/api/explorer";

// The editor drags in CodeMirror and its lazily-loaded language modes. Split it
// out so browsing and downloading don't pay for a bundle most visits never use.
// Both other dialogs open on demand and neither is on the browsing path, so
// they follow the editor's pattern.
//
// Each render site wraps its dialog in its own null-fallback <Suspense>:
// without one, the first open suspends up to the route's pending component and
// replaces the explorer behind the dialog with the page skeleton. The dialog
// is the only thing that should appear, and only once it can render.
const FileEditorDialog = React.lazy(
  () => import("@/components/file-editor-dialog")
);
const FolderPickerDialog = React.lazy(
  () => import("@/components/folder-picker-dialog")
);
const EntryPropertiesDialog = React.lazy(
  () => import("@/components/entry-properties-dialog")
);

// Which optional columns the table shows. Name is not in here — a listing
// without it would be unusable. Adding a column later means one entry here plus
// its cell; the stored shape tolerates unknown/missing keys either way.
type Columns = { size: boolean; modified: boolean };
const DEFAULT_COLUMNS: Columns = { size: true, modified: true };
const COLUMNS_KEY = "menara.explorer.columns";

// List or grid. The column choices apply to both: in grid they decide what the
// tile caption says, so turning "Size" off is one preference, not two.
type View = "list" | "grid";
const VIEW_KEY = "menara.explorer.view";

// Custom drag type marking a drag that started inside the explorer. Only the
// type list (not the value) is readable during dragover, which is where the
// decision "is this a move or an upload?" has to be made, so the distinction
// has to live in the MIME type itself.
const MOVE_MIME = "application/x-menara-explorer-entry";

type RowAction = {
  key: string;
  icon: React.ReactNode;
  label: string;
  run: () => void;
};

type Props = {
  source: ExplorerSource;
  // Label for the root crumb (e.g. the bucket name or "/").
  rootLabel: string;
};

// Split a path into breadcrumb segments with their cumulative paths. Trailing
// slash on dirs is dropped for display; each crumb navigates to that dir.
function crumbs(path: string): { name: string; path: string }[] {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return [];
  const parts = trimmed.split("/");
  const acc: { name: string; path: string }[] = [];
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    acc.push({ name: part, path: `${cur}/` });
  }
  return acc;
}

// True when the drag carries OS files rather than an entry being moved inside
// the explorer.
function isFileDrag(e: React.DragEvent): boolean {
  return e.dataTransfer.types.includes("Files");
}

function isMoveDrag(e: React.DragEvent): boolean {
  return e.dataTransfer.types.includes(MOVE_MIME);
}

// Whether a dragged selection can land in `dirPath`. Rejects a folder dropped
// on itself or anywhere inside its own subtree; the server enforces the same
// rule. All-or-nothing: a drag that would half-succeed is refused outright
// rather than silently moving part of what the user picked up.
function canMove(from: string[] | null, dirPath: string): boolean {
  if (!from || from.length === 0) return false;
  return from.every(
    (p) => p !== dirPath && !(p.endsWith("/") && dirPath.startsWith(p))
  );
}

// The dragged paths travel as JSON so a multi-row drag stays one payload.
function parseMove(raw: string): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((p) => typeof p === "string")
      : [];
  } catch {
    return [];
  }
}

export function FileExplorer({ source, rootLabel }: Props) {
  const t = useTranslations("explorer");
  const tCommon = useTranslations("common");
  const relativeTimeText = useRelativeTimeText();
  const format = useFormatter();
  const dialog = useDialog();

  // "" = root. Dir paths carry a trailing slash (backend convention).
  const [path, setPath] = React.useState("");
  const [entries, setEntries] = React.useState<ExplorerEntry[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  // The listing was refused on a changed host key: link to the server page,
  // where an admin reviews it.
  const [hostKeyMismatch, setHostKeyMismatch] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  // The file currently open in the editor; null when the editor is closed.
  const [editing, setEditing] = React.useState<ExplorerEntry | null>(null);
  // Path of the row whose ⋯ menu is open, or null — only one can be open at a
  // time. Controlled so that opening a context menu anywhere closes it: at most
  // one menu is ever on screen, whatever route the pointer took to get there.
  const [rowMenuOpen, setRowMenuOpen] = React.useState<string | null>(null);
  // Paths of the currently selected entries. Selection is by row click (single
  // click selects, double click opens), with ⌘/Ctrl to toggle one and Shift to
  // extend from the anchor — the row that started the current run.
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(
    () => new Set()
  );
  const anchor = React.useRef<string | null>(null);
  // Paths being dragged inside the explorer, and the directory currently
  // highlighted as their drop target ("" = the current folder).
  // Cut/copy holds paths, not entries: what matters at paste time is where they
  // live now. Scoped to this explorer — the clipboard is component state, so it
  // follows folder navigation and dies with the page, which is what keeps paste
  // from ever addressing a different backend than the one it was filled from.
  const [clipboard, setClipboard] = React.useState<{
    mode: "cut" | "copy";
    paths: string[];
  } | null>(null);
  // A pending "Move to…"/"Copy to…": the mode and the entries it will act on,
  // held while the destination picker is open.
  const [transfer, setTransfer] = React.useState<{
    mode: "move" | "copy";
    paths: string[];
  } | null>(null);
  // The entry whose properties dialog is open.
  const [inspecting, setInspecting] = React.useState<ExplorerEntry | null>(
    null
  );
  const [columns, setColumns] = React.useState<Columns>(DEFAULT_COLUMNS);
  const [view, setView] = React.useState<View>("list");
  const [dragging, setDragging] = React.useState<string[] | null>(null);
  const [dropTarget, setDropTarget] = React.useState<string | null>(null);
  // Whether an OS file drag is hovering the panel, for the drop overlay.
  const [fileDrag, setFileDrag] = React.useState(false);
  // dragenter/dragleave fire for every nested element, so a plain boolean would
  // flicker as the pointer crosses cell boundaries. Count enters instead.
  const dragDepth = React.useRef(0);

  const fileInput = React.useRef<HTMLInputElement>(null);
  const folderInput = React.useRef<HTMLInputElement>(null);

  const refresh = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    setHostKeyMismatch(false);
    const result = await listEntries(source, path);
    if (result.success) {
      setEntries(result.data);
    } else {
      setError(result.message);
      setHostKeyMismatch(isHostKeyMismatchFailure(result));
      setEntries([]);
    }
    setLoading(false);
  }, [source, path]);

  React.useEffect(() => {
    refresh();
  }, [refresh]);

  // Every listing change (navigation, refresh, a delete landing) can retire the
  // paths that were selected. Drop the ones that no longer exist rather than
  // letting a bulk action address something that is already gone.
  React.useEffect(() => {
    setSelected((cur) => {
      if (cur.size === 0) return cur;
      const alive = new Set(
        entries.filter((e) => cur.has(e.path)).map((e) => e.path)
      );
      return alive.size === cur.size ? cur : alive;
    });
  }, [entries]);

  // Column choices are a per-browser preference, so they load after mount:
  // reading localStorage during render would make the server and client markup
  // disagree.
  React.useEffect(() => {
    try {
      const stored = localStorage.getItem(COLUMNS_KEY);
      if (stored) setColumns({ ...DEFAULT_COLUMNS, ...JSON.parse(stored) });
      const storedView = localStorage.getItem(VIEW_KEY);
      if (storedView === "grid" || storedView === "list") setView(storedView);
    } catch {
      // Unreadable or malformed — the defaults are a fine answer.
    }
  }, []);

  function chooseView(next: View) {
    setView(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      // Private mode / quota. The choice still applies for this session.
    }
  }

  function toggleColumn(key: keyof Columns) {
    setColumns((cur) => {
      const next = { ...cur, [key]: !cur[key] };
      try {
        localStorage.setItem(COLUMNS_KEY, JSON.stringify(next));
      } catch {
        // Private mode / quota. The choice still applies for this session.
      }
      return next;
    });
  }

  const selectedEntries = React.useMemo(
    () => entries.filter((e) => selected.has(e.path)),
    [entries, selected]
  );

  const clearSelection = React.useCallback(() => {
    anchor.current = null;
    setSelected((cur) => (cur.size === 0 ? cur : new Set()));
  }, []);

  // A GET the browser can follow straight into a download: the route streams the
  // paths as a single ZIP under the caller's own session cookie.
  const archiveUrl = React.useCallback(
    (paths: string | string[]) => {
      const params = new URLSearchParams({ source: JSON.stringify(source) });
      for (const p of Array.isArray(paths) ? paths : [paths]) {
        params.append("path", p);
      }
      return `/api/explorer/archive?${params}`;
    },
    [source]
  );

  // Resolve a download target for a file and hand it to the browser. Presigned
  // URLs (S3) open directly; proxy targets (SFTP) go through the route.
  async function onDownload(entry: ExplorerEntry) {
    const result = await getDownloadTarget(source, entry.path);
    if (!result.success) {
      toast.error(result.message);
      return;
    }
    const url =
      result.target.kind === "presigned"
        ? result.target.url
        : `/api/explorer/download?source=${encodeURIComponent(
            JSON.stringify(source)
          )}&path=${encodeURIComponent(entry.path)}`;
    window.open(url, "_blank");
  }

  // Clicks that land on a nested control (the row-actions menu and anything it
  // renders) belong to that control and must not touch the selection.
  function fromControl(target: EventTarget | null): boolean {
    return Boolean(
      (target as HTMLElement | null)?.closest(
        'button, a, input, label, [role="menu"], [role="menuitem"]'
      )
    );
  }

  // Replace the selection with a single row, and make it the anchor a later
  // Shift-click extends from.
  const selectOnly = React.useCallback((path: string) => {
    anchor.current = path;
    setSelected(new Set([path]));
  }, []);

  // ⌘/Ctrl-click: add or remove one row without disturbing the rest.
  const toggleSelection = React.useCallback((path: string) => {
    anchor.current = path;
    setSelected((cur) => {
      const next = new Set(cur);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }, []);

  // Shift-click selects everything between the anchor and the clicked row, in
  // listing order. With no anchor yet the clicked row becomes one.
  function selectRange(to: string) {
    const paths = entries.map((e) => e.path);
    const end = paths.indexOf(to);
    if (end < 0) return;
    const start = anchor.current ? paths.indexOf(anchor.current) : -1;
    if (start < 0) {
      selectOnly(to);
      return;
    }
    const [lo, hi] = start <= end ? [start, end] : [end, start];
    setSelected(new Set(paths.slice(lo, hi + 1)));
  }

  // The whole row is the selection target: a plain click selects it alone,
  // ⌘/Ctrl toggles it, Shift extends. Opening is a double-click, which is what
  // frees the single click to mean "select".
  function onRowClick(entry: ExplorerEntry) {
    return (e: React.MouseEvent) => {
      if (fromControl(e.target)) return;
      if (e.shiftKey) {
        selectRange(entry.path);
        return;
      }
      if (e.metaKey || e.ctrlKey) {
        toggleSelection(entry.path);
        return;
      }
      selectOnly(entry.path);
    };
  }

  // What a double click (or Enter) does to a row: folders navigate, files open
  // in the editor. Reading a file is the common case; downloading its bytes
  // stays an explicit menu action, and the editor shows its own "can't edit
  // this" state for anything it won't render as text.
  function onActivate(entry: ExplorerEntry) {
    if (entry.type === "dir") {
      setPath(entry.path);
      return;
    }
    setEditing(entry);
  }

  function onRowDoubleClick(entry: ExplorerEntry) {
    return (e: React.MouseEvent) => {
      // A modified double-click is still a selection gesture, not an open.
      if (fromControl(e.target) || e.shiftKey || e.metaKey || e.ctrlKey) return;
      onActivate(entry);
    };
  }

  // Keyboard equivalent: Enter activates, Space toggles selection. Only fires
  // when the row itself holds focus — a key typed on a nested button belongs to
  // that button.
  function onRowKeyDown(entry: ExplorerEntry) {
    return (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter") {
        e.preventDefault();
        onActivate(entry);
        return;
      }
      if (e.key !== " ") return;
      e.preventDefault();
      if (e.shiftKey) {
        selectRange(entry.path);
        return;
      }
      toggleSelection(entry.path);
    };
  }

  async function onNewFolder() {
    const name = await dialog.prompt({
      title: t("newFolder"),
      description: t("newFolderDescription"),
      placeholder: t("folderNamePlaceholder"),
      confirmText: tCommon("create"),
      cancelText: tCommon("cancel"),
    });
    if (!name) return;
    setBusy(true);
    const result = await createFolder(source, path, name);
    setBusy(false);
    if (!result.success) {
      toast.error(result.message);
      return;
    }
    toast.success(result.message ?? "");
    refresh();
  }

  async function onRename(entry: ExplorerEntry) {
    const name = await dialog.prompt({
      title: t("rename"),
      defaultValue: entry.name,
      placeholder: t("newNamePlaceholder"),
      confirmText: tCommon("save"),
      cancelText: tCommon("cancel"),
    });
    if (!name || name === entry.name) return;
    setBusy(true);
    const result = await renameEntry(source, entry.path, name);
    setBusy(false);
    if (!result.success) {
      toast.error(result.message);
      return;
    }
    toast.success(result.message ?? "");
    refresh();
  }

  async function onDelete(entry: ExplorerEntry) {
    const ok = await dialog.confirm({
      title: t("deleteTitle"),
      // Deleting a folder takes its contents with it, which the copy has to say
      // out loud — the listing doesn't show what is nested inside.
      description:
        entry.type === "dir"
          ? t("deleteFolderDescription", { name: entry.name })
          : t("deleteDescription", { name: entry.name }),
      confirmText: tCommon("delete"),
      cancelText: tCommon("cancel"),
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    const result = await deleteEntry(source, entry.path);
    setBusy(false);
    if (!result.success) {
      toast.error(result.message);
      return;
    }
    toast.success(result.message ?? "");
    refresh();
  }

  // Every batch mutation runs the same way: sequentially (over SFTP these share
  // one pooled connection, and a burst of parallel calls buys nothing but a
  // noisier failure mode), then reports once for the whole batch.
  async function runBatch(
    paths: string[],
    run: (path: string) => Promise<{ success: boolean; message?: string }>,
    done: (count: number, lastMessage?: string) => void
  ) {
    if (paths.length === 0) return;
    setBusy(true);
    let failed = 0;
    let lastMessage: string | undefined;
    for (const p of paths) {
      const result = await run(p);
      if (result.success) lastMessage = result.message;
      else failed++;
    }
    setBusy(false);
    if (failed > 0) {
      toast.error(t("actionPartial", { failed, total: paths.length }));
    } else {
      done(paths.length, lastMessage);
    }
    refresh();
  }

  // Bulk delete. One entry falls through to the single-entry flow so the
  // confirmation still names it; past that, only a count can be shown.
  async function onDeleteSelected() {
    const items = selectedEntries;
    const only = items.length === 1 ? items[0] : null;
    if (items.length === 0) return;
    if (only) {
      await onDelete(only);
      return;
    }
    const ok = await dialog.confirm({
      title: t("deleteSelectedTitle"),
      description: t("deleteSelectedDescription", { count: items.length }),
      confirmText: tCommon("delete"),
      cancelText: tCommon("cancel"),
      destructive: true,
    });
    if (!ok) return;
    await runBatch(
      items.map((item) => item.path),
      (p) => deleteEntry(source, p),
      (count) => toast.success(t("deletedCount", { count }))
    );
    clearSelection();
  }

  // Bulk download. A lone file keeps its own bytes and its own name; anything
  // else (several entries, or a folder) is zipped by the archive route.
  function onDownloadSelected() {
    const items = selectedEntries;
    const only = items.length === 1 ? items[0] : null;
    if (items.length === 0) return;
    if (only?.type === "file") {
      onDownload(only);
      return;
    }
    window.open(archiveUrl(items.map((item) => item.path)), "_blank");
  }

  // Shared by the toolbar pickers and every drop that carries OS files.
  const upload = React.useCallback(
    async (items: PendingUpload[], destDir: string) => {
      const single = items.length === 1 ? items[0] : null;
      if (items.length === 0) return;
      setBusy(true);
      const toastId = toast.loading(
        t("uploading", { done: 0, total: items.length })
      );
      try {
        const { uploaded, failed } = await uploadAll(
          source,
          destDir,
          items,
          (done, total) => {
            toast.loading(t("uploading", { done, total }), { id: toastId });
          }
        );
        if (failed > 0) {
          toast.error(t("uploadPartial", { failed, total: items.length }), {
            id: toastId,
          });
        } else if (single) {
          toast.success(t("uploaded", { name: single.file.name }), {
            id: toastId,
          });
        } else {
          toast.success(t("uploadedCount", { count: uploaded }), {
            id: toastId,
          });
        }
      } finally {
        setBusy(false);
        refresh();
      }
    },
    [source, t, refresh]
  );

  function onPick(event: React.ChangeEvent<HTMLInputElement>) {
    const items = pendingFromInput(event.target.files);
    event.target.value = ""; // allow re-selecting the same file/folder
    upload(items, path);
  }

  async function onMove(from: string[], destDir: string) {
    await runBatch(
      from,
      (p) => moveEntry(source, p, destDir),
      (count, lastMessage) => {
        if (count > 1) toast.success(t("movedCount", { count }));
        else if (lastMessage) toast.success(lastMessage);
      }
    );
  }

  async function onCopyInto(from: string[], destDir: string) {
    await runBatch(
      from,
      (p) => copyEntry(source, p, destDir),
      (count, lastMessage) => {
        if (count > 1) toast.success(t("copiedCount", { count }));
        else if (lastMessage) toast.success(lastMessage);
      }
    );
  }

  // Cut and copy only record intent; the storage call happens on paste, which
  // is what lets the user navigate to the destination in between.
  function onClip(mode: "cut" | "copy", items: ExplorerEntry[]) {
    if (items.length === 0) return;
    setClipboard({ mode, paths: items.map((item) => item.path) });
  }

  async function onPaste() {
    if (!clipboard) return;
    const { mode, paths } = clipboard;
    // A cut is spent once pasted; a copy stays on the clipboard so it can be
    // pasted into several folders, the way every file manager behaves.
    if (mode === "cut") setClipboard(null);
    if (mode === "cut") await onMove(paths, path);
    else await onCopyInto(paths, path);
  }

  // "Move to…" / "Copy to…" — same operations as drag-and-drop and paste, but
  // with a destination chosen in a picker instead of a drop target.
  async function onTransferPick(dest: string) {
    const pending = transfer;
    setTransfer(null);
    if (!pending) return;
    if (pending.mode === "move") await onMove(pending.paths, dest);
    else await onCopyInto(pending.paths, dest);
  }

  // Zip a selection into the folder being browsed. The name is asked for
  // up-front because an archive lands next to its sources and inherits their
  // namespace — an implicit "archive.zip" would be a guess at what to overwrite.
  async function onCompress(items: ExplorerEntry[]) {
    if (items.length === 0) return;
    const only = items.length === 1 ? items[0] : null;
    const suggested = only
      ? only.name.replace(/\.[^./]+$/, "")
      : path.replace(/\/+$/, "").split("/").pop() || rootLabel;
    const name = await dialog.prompt({
      title: t("compressTitle"),
      description: t("compressDescription", { count: items.length }),
      defaultValue: `${suggested}.zip`,
      placeholder: t("archiveNamePlaceholder"),
      confirmText: t("compress"),
      cancelText: tCommon("cancel"),
    });
    if (!name) return;
    setBusy(true);
    const result = await compressEntries(
      source,
      items.map((item) => item.path),
      path,
      name
    );
    setBusy(false);
    if (!result.success) {
      toast.error(result.message);
      return;
    }
    toast.success(result.message ?? "");
    refresh();
  }

  // Clear every transient drag flag. Called from each terminal drag event, since
  // whichever handler wins the drop is the only one that runs.
  const endDrag = React.useCallback(() => {
    dragDepth.current = 0;
    setFileDrag(false);
    setDropTarget(null);
    setDragging(null);
  }, []);

  // Drop handlers for anything that accepts a directory: folder rows and
  // breadcrumbs. Files land in `dirPath`; a dragged entry moves into it.
  function dirDropProps(dirPath: string) {
    return {
      onDragOver: (e: React.DragEvent) => {
        if (isMoveDrag(e)) {
          if (!canMove(dragging, dirPath)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
        } else if (isFileDrag(e)) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        } else {
          return;
        }
        e.stopPropagation();
        setDropTarget(dirPath);
      },
      onDragLeave: (e: React.DragEvent) => {
        // Ignore the leave events fired while crossing between child cells.
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDropTarget((cur) => (cur === dirPath ? null : cur));
      },
      onDrop: (e: React.DragEvent) => {
        if (!(isMoveDrag(e) || isFileDrag(e))) return;
        e.preventDefault();
        e.stopPropagation();
        const from = parseMove(e.dataTransfer.getData(MOVE_MIME));
        const dataTransfer = e.dataTransfer;
        endDrag();
        if (from.length > 0) {
          if (canMove(from, dirPath)) onMove(from, dirPath);
          return;
        }
        pendingFromDrop(dataTransfer).then((items) => upload(items, dirPath));
      },
    };
  }

  // panel-level drop: uploads into the folder currently being browsed. Move
  // drags are ignored here — the entry already lives in this folder.
  const panelDropProps = {
    onDragEnter: (e: React.DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepth.current++;
      setFileDrag(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!isFileDrag(e)) return;
      dragDepth.current--;
      if (dragDepth.current <= 0) {
        dragDepth.current = 0;
        setFileDrag(false);
      }
    },
    onDrop: (e: React.DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      const dataTransfer = e.dataTransfer;
      endDrag();
      pendingFromDrop(dataTransfer).then((items) => upload(items, path));
    },
  };

  function rowDragProps(entry: ExplorerEntry) {
    return {
      draggable: true,
      onDragStart: (e: React.DragEvent) => {
        // Dragging a selected row carries the whole selection; dragging an
        // unselected one takes over the selection first, so what moves is
        // always exactly what is highlighted.
        const dragged = selected.has(entry.path) ? selectedEntries : [entry];
        if (!selected.has(entry.path)) selectOnly(entry.path);
        const paths = dragged.map((item) => item.path);
        e.dataTransfer.setData(MOVE_MIME, JSON.stringify(paths));
        // A plain-text flavor so dragging out to another app degrades to the
        // entry names instead of an empty payload.
        e.dataTransfer.setData(
          "text/plain",
          dragged.map((item) => item.name).join("\n")
        );
        e.dataTransfer.effectAllowed = "move";
        setDragging(paths);
      },
      onDragEnd: endDrag,
      ...(entry.type === "dir" ? dirDropProps(entry.path) : {}),
    };
  }

  function selectAll() {
    anchor.current = entries[0]?.path ?? null;
    setSelected(new Set(entries.map((entry) => entry.path)));
  }

  // Keys handled for the browsing area as a whole. Only fires while focus is
  // inside it, so none of these shortcuts fight the rest of the page — and
  // rows are select-none, so ⌘C here can't be a text copy either.
  const panelKeyProps = {
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Escape" && selected.size > 0) {
        e.preventDefault();
        clearSelection();
        return;
      }
      if (e.key === "Delete" && selected.size > 0) {
        e.preventDefault();
        onDeleteSelected();
        return;
      }
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (key === "a") {
        e.preventDefault();
        selectAll();
        return;
      }
      if (key === "v") {
        e.preventDefault();
        onPaste();
        return;
      }
      if ((key === "x" || key === "c") && selected.size > 0) {
        e.preventDefault();
        onClip(key === "x" ? "cut" : "copy", selectedEntries);
      }
    },
    // Clicking past the last entry is the canonical "deselect everything" — but
    // not when the click belongs to an entry (row or tile, hence the shared
    // data-entry marker) or to the floating selection bar.
    onClick: (e: React.MouseEvent) => {
      const target = e.target as HTMLElement;
      if (fromControl(target) || target.closest("[data-entry]")) return;
      clearSelection();
    },
  };

  // A menu opened on a row that is part of a multi-selection acts on the whole
  // selection: the highlight is the promise of what the action will touch.
  function inMultiSelection(entry: ExplorerEntry): boolean {
    return selected.size > 1 && selected.has(entry.path);
  }

  // The ⋯ button and the right-click menu offer exactly the same actions, so
  // the list is declared once and rendered through whichever menu is in play.
  // Delete is appended separately by each menu, behind a separator.
  function rowActions(entry: ExplorerEntry): RowAction[] {
    // What the menu will act on: the whole selection when the row is part of
    // one, otherwise just this row.
    const targets = inMultiSelection(entry) ? selectedEntries : [entry];
    const shared: RowAction[] = [
      {
        key: "cut",
        icon: <Scissors className="size-4" />,
        label: t("cut"),
        run: () => onClip("cut", targets),
      },
      {
        key: "copy",
        icon: <Copy className="size-4" />,
        label: tCommon("copy"),
        run: () => onClip("copy", targets),
      },
      {
        key: "move-to",
        icon: <FolderInput className="size-4" />,
        label: t("moveTo"),
        run: () =>
          setTransfer({
            mode: "move",
            paths: targets.map((item) => item.path),
          }),
      },
      {
        key: "copy-to",
        icon: <FolderOutput className="size-4" />,
        label: t("copyTo"),
        run: () =>
          setTransfer({
            mode: "copy",
            paths: targets.map((item) => item.path),
          }),
      },
      {
        key: "compress",
        icon: <FileArchive className="size-4" />,
        label: t("compress"),
        run: () => onCompress(targets),
      },
    ];
    if (inMultiSelection(entry)) {
      return [
        {
          key: "download-selected",
          icon: <Download className="size-4" />,
          label: t("downloadZip"),
          run: onDownloadSelected,
        },
        ...shared,
      ];
    }
    const actions: RowAction[] =
      entry.type === "file"
        ? [
            {
              key: "edit",
              icon: <SquarePen className="size-4" />,
              label: t("edit"),
              run: () => setEditing(entry),
            },
            {
              key: "download",
              icon: <Download className="size-4" />,
              label: t("download"),
              run: () => onDownload(entry),
            },
          ]
        : [
            {
              key: "open",
              icon: <Folder className="size-4" />,
              label: t("open"),
              run: () => onActivate(entry),
            },
            {
              key: "zip",
              icon: <Download className="size-4" />,
              label: t("downloadZip"),
              run: () => window.open(archiveUrl(entry.path), "_blank"),
            },
          ];
    actions.push(...shared, {
      key: "rename",
      icon: <Pencil className="size-4" />,
      label: t("rename"),
      run: () => onRename(entry),
    });
    actions.push({
      key: "properties",
      icon: <Info className="size-4" />,
      label: t("properties"),
      run: () => setInspecting(entry),
    });
    return actions;
  }

  // Everything a selectable entry needs, whichever shape it renders in: the
  // selection gestures, activation, drag, and the marker the panel uses to tell
  // "clicked an entry" from "clicked the background".
  function entryProps(entry: ExplorerEntry) {
    return {
      "data-entry": "",
      // Focusability + Enter/Space is what makes an entry reachable without a
      // pointer. No role override in the table: a <tr> must stay a `row` for
      // the table's semantics to survive.
      tabIndex: 0,
      "aria-selected": selected.has(entry.path),
      onClick: onRowClick(entry),
      onDoubleClick: onRowDoubleClick(entry),
      onKeyDown: onRowKeyDown(entry),
      // Right-clicking outside the selection moves the selection onto that
      // entry, so the menu that opens can never act on something that isn't
      // highlighted.
      onContextMenu: () => {
        if (!selected.has(entry.path)) selectOnly(entry.path);
      },
      ...rowDragProps(entry),
    };
  }

  // Shared visual state: which entry is selected, being dragged, or waiting on
  // a paste. The two views differ only in how they paint it.
  function entryState(entry: ExplorerEntry) {
    return {
      selected: selected.has(entry.path),
      dragging: dragging?.includes(entry.path) === true,
      cut: clipboard?.mode === "cut" && clipboard.paths.includes(entry.path),
      dropping: dropTarget === entry.path,
    };
  }

  // The ⋯ control owns its own menu, so a right-click on it must not also open
  // the entry's context menu. preventDefault as well as stopPropagation:
  // without it the browser's own menu would take over that one spot, which
  // reads as broken next to everything around it.
  const stopContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  // The ⋯ menu, in both views. Controlled by path so only one is ever open.
  function entryMenu(entry: ExplorerEntry) {
    return (
      <DropdownMenu
        open={rowMenuOpen === entry.path}
        onOpenChange={(open) => setRowMenuOpen(open ? entry.path : null)}
      >
        <TooltipHint label={tCommon("more")}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={tCommon("more")}
                onContextMenu={stopContextMenu}
              >
                <Ellipsis className="size-4" />
              </Button>
            }
          />
        </TooltipHint>
        <DropdownMenuContent align="end">
          {rowActions(entry).map((item) => (
            <DropdownMenuItem key={item.key} onClick={item.run}>
              {item.icon}
              {item.label}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onClick={() =>
              inMultiSelection(entry) ? onDeleteSelected() : onDelete(entry)
            }
          >
            <Trash className="size-4" />
            {tCommon("delete")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  function entryContextItems(entry: ExplorerEntry) {
    return (
      <>
        {rowActions(entry).map((item) => (
          <ContextMenuItem key={item.key} onClick={item.run}>
            {item.icon}
            {item.label}
          </ContextMenuItem>
        ))}
        <ContextMenuSeparator />
        <ContextMenuItem
          variant="destructive"
          onClick={() =>
            inMultiSelection(entry) ? onDeleteSelected() : onDelete(entry)
          }
        >
          <Trash className="size-4" />
          {tCommon("delete")}
        </ContextMenuItem>
      </>
    );
  }

  // A tile has no columns, so the column choices become its caption instead.
  function tileCaption(entry: ExplorerEntry): string {
    return [
      columns.size && entry.type === "file" && entry.sizeBytes != null
        ? formatBytes(entry.sizeBytes)
        : null,
      columns.modified && entry.modifiedAt
        ? relativeTimeText(entry.modifiedAt)
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  const trail = crumbs(path);

  const header = (
    <TableHeader className="sticky top-0 z-10 [&_th]:bg-card [&_th]:border-b">
      <TableRow>
        <TableHead>{t("name")}</TableHead>
        {columns.size ? (
          <TableHead className="w-32 text-right">{t("size")}</TableHead>
        ) : null}
        {columns.modified ? (
          <TableHead className="w-48">{t("modified")}</TableHead>
        ) : null}
        <TableHead className="w-12" />
      </TableRow>
    </TableHeader>
  );

  // Body scrolls inside the bounded bg-card panel; the header row pins via
  // sticky (single-<table> layout, same approach as DataTable).
  function listBody() {
    return (
      <Table containerClassName="flex-1 min-h-0">
        {header}
        <TableBody>
          {entries.map((entry) => {
            const state = entryState(entry);
            return (
              <ContextMenu
                key={entry.path}
                onOpenChange={(open) => {
                  if (open) setRowMenuOpen(null);
                }}
              >
                <ContextMenuTrigger
                  render={
                    <TableRow
                      className={cn(
                        // select-none: a double click to open must not leave
                        // the filename highlighted behind the dialog, and a
                        // Shift-click must extend the selection rather than
                        // sweep text.
                        "cursor-pointer select-none hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                        // The palette is neutral, so a surface tint alone reads
                        // as "merely hovered". The inset bar down the leading
                        // edge is what makes a selected row obvious; box-shadow
                        // has no logical-property form, hence the mirrored rtl
                        // variant.
                        state.selected &&
                          "bg-muted hover:bg-muted shadow-[inset_3px_0_0_var(--primary)] rtl:shadow-[inset_-3px_0_0_var(--primary)]",
                        state.dragging && "opacity-40",
                        // A cut entry stays in place until it is pasted; the
                        // dimming is the only sign that it is spoken for.
                        state.cut && "opacity-50",
                        state.dropping &&
                          "bg-primary/10 ring-1 ring-primary/40 ring-inset"
                      )}
                      {...entryProps(entry)}
                    />
                  }
                >
                  <TableCell>
                    <div className="flex items-center gap-2 text-left">
                      {entry.type === "dir" ? (
                        <Folder className="size-4 shrink-0 text-muted-foreground" />
                      ) : (
                        <FileIcon className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate">{entry.name}</span>
                    </div>
                  </TableCell>
                  {columns.size ? (
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {entry.type === "file" && entry.sizeBytes != null
                        ? formatBytes(entry.sizeBytes)
                        : "—"}
                    </TableCell>
                  ) : null}
                  {columns.modified ? (
                    <TableCell className="text-muted-foreground">
                      {entry.modifiedAt ? (
                        <RelativeTime date={entry.modifiedAt} />
                      ) : (
                        "—"
                      )}
                    </TableCell>
                  ) : null}
                  <TableCell onContextMenu={stopContextMenu}>
                    {entryMenu(entry)}
                  </TableCell>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  {entryContextItems(entry)}
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </TableBody>
      </Table>
    );
  }

  // Grid view. The same entries and the same gestures — a tile is a row in a
  // different shape, which is why both go through entryProps/entryMenu — with
  // the column choices reduced to a caption under the name.
  function gridBody() {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto p-3">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2">
          {entries.map((entry) => {
            const state = entryState(entry);
            const caption = tileCaption(entry);
            return (
              <ContextMenu
                key={entry.path}
                onOpenChange={(open) => {
                  if (open) setRowMenuOpen(null);
                }}
              >
                <ContextMenuTrigger
                  render={
                    <div
                      className={cn(
                        "group relative flex cursor-pointer select-none flex-col items-center gap-1.5 rounded-lg border border-transparent p-3 text-center hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        state.selected &&
                          "border-primary bg-muted hover:bg-muted",
                        state.dragging && "opacity-40",
                        state.cut && "opacity-50",
                        state.dropping && "border-primary/40 bg-primary/10"
                      )}
                      {...entryProps(entry)}
                    />
                  }
                >
                  {entry.type === "dir" ? (
                    <Folder className="size-10 text-muted-foreground" />
                  ) : (
                    <FileIcon className="size-10 text-muted-foreground" />
                  )}
                  {/* title: the tile is narrower than most names, and truncation
                      without a way to read the rest is a dead end. */}
                  <span className="w-full truncate text-sm" title={entry.name}>
                    {entry.name}
                  </span>
                  {caption ? (
                    <span
                      className="w-full truncate text-xs text-muted-foreground"
                      title={
                        columns.modified && entry.modifiedAt
                          ? format.dateTime(
                              new Date(entry.modifiedAt),
                              DATE_TIME
                            )
                          : undefined
                      }
                    >
                      {caption}
                    </span>
                  ) : null}
                  <div
                    className={cn(
                      "absolute end-1 top-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100",
                      (state.selected || rowMenuOpen === entry.path) &&
                        "opacity-100"
                    )}
                  >
                    {entryMenu(entry)}
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  {entryContextItems(entry)}
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>
      </div>
    );
  }

  // Wraps the browsing area: right-click anywhere that isn't a row acts on the
  // folder being browsed, and OS files dropped anywhere in it upload here.
  // A plain function, not a component — declaring a component inside the render
  // would give it a fresh identity every render and remount the whole table.
  function panel(children: React.ReactNode) {
    return (
      <ContextMenu>
        <ContextMenuTrigger
          render={
            <div
              className={cn(
                "relative flex flex-1 min-h-0 flex-col overflow-hidden rounded-md border bg-card transition-colors",
                fileDrag && "border-primary/60 bg-primary/5"
              )}
              {...panelDropProps}
              {...panelKeyProps}
            />
          }
        >
          {children}
          {fileDrag ? (
            // A hint, not a curtain: it must not obscure the rows, because a
            // folder row is itself a drop target and the highlight showing
            // which one is under the pointer has to stay readable. Pointer
            // events are off so the drop still reaches that row.
            <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center">
              <div className="rounded-md border border-primary border-dashed bg-background/95 px-3 py-1.5 text-sm font-medium shadow-sm">
                {t("dropToUpload")}
              </div>
            </div>
          ) : null}
          {selected.size > 1 && !fileDrag ? (
            // Only for a real multi-selection: one row already has every one of
            // these actions in its own ⋯ menu, and a bar that appeared on every
            // single click would be noise over the listing.
            //
            // Floats over the listing rather than sitting above it: a bar in
            // the flow would appear on the first click of a double click and
            // shove the row the user is aiming at out from under the pointer.
            <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
              <div
                // A toolbar in its own right: the role is what lets it carry
                // handlers, and what tells a screen reader these controls act
                // on the selection rather than on the row behind them.
                role="toolbar"
                aria-label={tCommon("actions")}
                className="pointer-events-auto flex items-center gap-2 rounded-full border bg-popover py-1.5 pe-1.5 ps-4 shadow-lg"
                // The bar is its own surface: a right-click on it must not
                // open the menu that belongs to the folder behind it.
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
              >
                <span className="text-sm font-medium">
                  {t("selectedCount", { count: selected.size })}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="rounded-full"
                  onClick={onDownloadSelected}
                  disabled={busy}
                >
                  <Download className="size-4" />
                  {t("download")}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="rounded-full"
                  onClick={onDeleteSelected}
                  disabled={busy}
                >
                  <Trash className="size-4" />
                  {tCommon("delete")}
                </Button>
                <TooltipHint label={t("clearSelection")}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="rounded-full"
                    onClick={clearSelection}
                    aria-label={t("clearSelection")}
                  >
                    <X className="size-4" />
                  </Button>
                </TooltipHint>
              </div>
            </div>
          ) : null}
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onClick={onNewFolder}>
            <FolderPlus className="size-4" />
            {t("newFolder")}
          </ContextMenuItem>
          <ContextMenuItem disabled={!clipboard} onClick={onPaste}>
            <ClipboardPaste className="size-4" />
            {clipboard
              ? t("pasteCount", { count: clipboard.paths.length })
              : t("paste")}
          </ContextMenuItem>
          <ContextMenuItem disabled={entries.length === 0} onClick={selectAll}>
            <ListChecks className="size-4" />
            {t("selectAll")}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onClick={() => fileInput.current?.click()}>
            <FileUp className="size-4" />
            {t("uploadFiles")}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => folderInput.current?.click()}>
            <FolderUp className="size-4" />
            {t("uploadFolder")}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            onClick={() => window.open(archiveUrl(path), "_blank")}
          >
            <Download className="size-4" />
            {t("downloadFolderZip")}
          </ContextMenuItem>
          <ContextMenuItem onClick={refresh}>
            <RefreshCw className="size-4" />
            {t("refresh")}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col gap-4">
      {/* Toolbar: breadcrumb + actions. Stays pinned while the list scrolls. */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
        <nav className="flex items-center gap-1 text-sm text-muted-foreground">
          <button
            type="button"
            className={cn(
              "rounded px-1 py-0.5 hover:text-foreground",
              dropTarget === "" &&
                "bg-primary/10 text-foreground ring-1 ring-primary/40"
            )}
            onClick={() => setPath("")}
            {...dirDropProps("")}
          >
            {rootLabel}
          </button>
          {trail.map((c) => (
            <React.Fragment key={c.path}>
              <ChevronRight className="size-3.5 shrink-0" />
              <button
                type="button"
                className={cn(
                  "rounded px-1 py-0.5 hover:text-foreground",
                  dropTarget === c.path &&
                    "bg-primary/10 text-foreground ring-1 ring-primary/40"
                )}
                onClick={() => setPath(c.path)}
                {...dirDropProps(c.path)}
              >
                {c.name}
              </button>
            </React.Fragment>
          ))}
        </nav>
        <div className="flex items-center gap-2">
          {/* View toggle. Two buttons rather than one that flips: which view is
              active has to be readable without first decoding the icon. */}
          <div className="flex items-center gap-0.5 rounded-md border p-0.5">
            <TooltipHint label={t("listView")}>
              <Button
                type="button"
                variant={view === "list" ? "secondary" : "ghost"}
                size="icon-sm"
                aria-pressed={view === "list"}
                aria-label={t("listView")}
                onClick={() => chooseView("list")}
              >
                <List className="size-4" />
              </Button>
            </TooltipHint>
            <TooltipHint label={t("gridView")}>
              <Button
                type="button"
                variant={view === "grid" ? "secondary" : "ghost"}
                size="icon-sm"
                aria-pressed={view === "grid"}
                aria-label={t("gridView")}
                onClick={() => chooseView("grid")}
              >
                <LayoutGrid className="size-4" />
              </Button>
            </TooltipHint>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button type="button" variant="outline" size="sm">
                  <Columns3 className="size-4" />
                  {t("columns")}
                </Button>
              }
            />
            <DropdownMenuContent align="end">
              <DropdownMenuCheckboxItem
                checked={columns.size}
                onCheckedChange={() => toggleColumn("size")}
              >
                {t("size")}
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={columns.modified}
                onCheckedChange={() => toggleColumn("modified")}
              >
                {t("modified")}
              </DropdownMenuCheckboxItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {source.kind === "sftp" && (
            <Button
              nativeButton={false}
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              render={
                <Link
                  href={`/servers/${source.serverId}/terminal?cwd=${encodeURIComponent(path || "/")}`}
                />
              }
            >
              <SquareTerminal className="size-4" />
              {t("openInTerminal")}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onNewFolder}
            disabled={busy}
          >
            <FolderPlus className="size-4" />
            {t("newFolder")}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button type="button" size="sm" disabled={busy}>
                  {busy ? (
                    <Spinner aria-hidden />
                  ) : (
                    <Upload className="size-4" />
                  )}
                  {t("upload")}
                </Button>
              }
            />
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => fileInput.current?.click()}>
                <FileUp className="size-4" />
                {t("uploadFiles")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => folderInput.current?.click()}>
                <FolderUp className="size-4" />
                {t("uploadFolder")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <input
            ref={fileInput}
            type="file"
            multiple
            className="hidden"
            onChange={onPick}
          />
          <input
            ref={folderInput}
            type="file"
            className="hidden"
            onChange={onPick}
            // Directory picking still has no standard attribute; every engine
            // that supports it reads the webkit-prefixed one, which React has
            // no typing for.
            {...({
              webkitdirectory: "",
            } as React.InputHTMLAttributes<HTMLInputElement>)}
          />
        </div>
      </div>

      {error ? (
        <div className="flex flex-1 min-h-0 items-center justify-center">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Folder />
              </EmptyMedia>
              <EmptyTitle>{t("loadFailed")}</EmptyTitle>
              <EmptyDescription>{error}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="empty:hidden">
              {hostKeyMismatch && source.kind === "sftp" ? (
                <Button
                  variant="outline"
                  nativeButton={false}
                  render={<Link href={serverPageHref(source.serverId)} />}
                >
                  {t("reviewHostKey")}
                </Button>
              ) : undefined}
            </EmptyContent>
          </Empty>
        </div>
      ) : loading ? (
        // Skeleton mirrors whichever view is active (same panel, same shape) so
        // there's no layout shift when entries arrive.
        <div className="flex flex-1 min-h-0 flex-col overflow-hidden rounded-md border bg-card">
          {view === "grid" ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2 p-3">
              {Array.from({ length: 12 }, (_, i) => (
                <div
                  key={`sk-${i}`}
                  className="flex flex-col items-center gap-2 p-3"
                >
                  <Skeleton className="size-10 rounded-md" />
                  <Skeleton className="h-4 w-20" />
                </div>
              ))}
            </div>
          ) : (
            <Table containerClassName="flex-1 min-h-0">
              {header}
              <TableBody>
                {Array.from({ length: 8 }, (_, i) => (
                  <TableRow key={`sk-${i}`}>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <Skeleton className="size-4 shrink-0 rounded-sm" />
                        <Skeleton className="h-4 w-40" />
                      </div>
                    </TableCell>
                    {columns.size ? (
                      <TableCell className="text-right">
                        <Skeleton className="ml-auto h-4 w-12" />
                      </TableCell>
                    ) : null}
                    {columns.modified ? (
                      <TableCell>
                        <Skeleton className="h-4 w-24" />
                      </TableCell>
                    ) : null}
                    <TableCell>
                      <Skeleton className="size-8 rounded-md" />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </div>
      ) : entries.length === 0 ? (
        panel(
          <div className="flex flex-1 min-h-0 items-center justify-center">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Folder />
                </EmptyMedia>
                <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
                <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        )
      ) : (
        panel(view === "grid" ? gridBody() : listBody())
      )}

      {editing ? (
        <React.Suspense fallback={null}>
          <FileEditorDialog
            source={source}
            entry={editing}
            onClose={() => setEditing(null)}
            onSaved={refresh}
          />
        </React.Suspense>
      ) : null}

      {transfer ? (
        <React.Suspense fallback={null}>
          <FolderPickerDialog
            source={source}
            rootLabel={rootLabel}
            initialPath={path}
            title={transfer.mode === "move" ? t("moveTo") : t("copyTo")}
            confirmText={
              transfer.mode === "move" ? t("moveHere") : t("copyHere")
            }
            // A folder can't receive itself or its own subtree; the actions
            // enforce this too, but a disabled row explains it better than a
            // toast after the fact.
            blocked={transfer.paths.filter((p) => p.endsWith("/"))}
            onClose={() => setTransfer(null)}
            onPick={onTransferPick}
          />
        </React.Suspense>
      ) : null}

      {inspecting ? (
        <React.Suspense fallback={null}>
          <EntryPropertiesDialog
            source={source}
            entry={inspecting}
            onClose={() => setInspecting(null)}
          />
        </React.Suspense>
      ) : null}
    </div>
  );
}
