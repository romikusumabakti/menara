import { Ellipsis, Folder, Trash } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import type { EditorHandle, LinkableDoc } from "@/components/knowledge-editor";
import { MarkdownEditor } from "@/components/markdown-editor";
import { SearchSelect } from "@/components/search-select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipHint,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useUnsavedChangesGuard } from "@/hooks/use-unsaved-changes-guard";
import { useRouter } from "@/i18n/navigation";
import type {
  KnowledgeCollectionView,
  KnowledgeDocument,
} from "@/lib/db/schema";
import { isSaveShortcutTarget } from "@/lib/page-shortcut";
import type { Serialized } from "@/web/api/client";
import {
  createDocument,
  deleteDocument,
  updateDocument,
} from "@/web/api/knowledge";

type DocType = KnowledgeDocument["docType"];

const DOC_TYPES: readonly DocType[] = ["doc", "runbook", "spec", "requirement"];

// The editor body takes the read view's Markdown typography (components/markdown.tsx).
const CANVAS_BODY = [
  "text-base",
  "[&_h1]:text-xl [&_h1]:mt-6 [&_h1]:mb-3",
  "[&_h2]:text-lg [&_h2]:mt-5 [&_h2]:mb-2",
  "[&_p]:my-3",
  "[&_blockquote]:my-3",
].join(" ");

/** A title is one line: pasted line breaks become spaces. */
const flattenLines = (value: string) => value.replace(/\s*[\r\n]+\s*/g, " ");

type Mode =
  | { type: "create"; defaultCollectionId?: string }
  | {
      type: "edit";
      document: Serialized<KnowledgeDocument>;
      canDelete: boolean;
    };

export function DocumentForm({
  mode,
  collections,
  linkableDocs = [],
  toolbarStart,
}: {
  mode: Mode;
  collections: Serialized<KnowledgeCollectionView>[];
  linkableDocs?: LinkableDoc[];
  toolbarStart?: ReactNode;
}) {
  const t = useTranslations("knowledge");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  const doc = mode.type === "edit" ? mode.document : null;
  const [title, setTitle] = useState(doc?.title ?? "");
  const [content, setContent] = useState(doc?.content ?? "");
  const [collectionId, setCollectionId] = useState(
    doc?.collectionId ??
      (mode.type === "create" ? mode.defaultCollectionId : undefined) ??
      collections[0]?.id ??
      ""
  );
  const [published, setPublished] = useState(
    doc ? doc.publishedAt !== null : true
  );
  const [docType, setDocType] = useState<DocType>(doc?.docType ?? "doc");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const collectionName =
    collections.find((c) => c.id === collectionId)?.name ?? t("collection");
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<EditorHandle>(null);

  // Browsers without `field-sizing: content` get the height from the content.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure whenever the title text changes
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (!el || CSS.supports?.("field-sizing", "content")) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [title]);

  // Snapshot of the form as first rendered; edits are diffed against it to drive
  // the unsaved-changes guard below.
  const initialRef = useRef({
    title: doc?.title ?? "",
    content: doc?.content ?? "",
    collectionId,
    published,
    docType,
  });
  const initial = initialRef.current;
  const differs = (body: string) =>
    title !== initial.title ||
    body !== initial.content ||
    collectionId !== initial.collectionId ||
    published !== initial.published ||
    docType !== initial.docType;
  const dirty = differs(content);
  // The editor reports typing after a 300 ms debounce, so `content` can lag
  // the text on screen. Anything that decides on the spot (the save shortcut,
  // leaving the page) asks the editor for its latest text first.
  const dirtyNow = () => differs(editorRef.current?.flush() ?? content);

  // One router blocker covers in-app navigation, back/forward and tab close.
  const { release } = useUnsavedChangesGuard(dirty, isPending, dirtyNow);

  const canSubmit = title.trim().length > 0 && collectionId && !isPending;

  function onSubmit() {
    if (!canSubmit) return;
    const body = editorRef.current?.flush() ?? content;
    startTransition(async () => {
      if (mode.type === "create") {
        const res = await createDocument({
          collectionId,
          title,
          docType,
          content: body,
          publishedAt: published ? new Date().toISOString() : null,
        });
        if (!res.success || !res.data) {
          toast.error(res.message ?? tCommon("errorGeneric"));
          return;
        }
        toast.success(t("created"));
        release();
        router.push(`/knowledge/${res.data.slug}`);
      } else {
        const res = await updateDocument(mode.document.id, {
          title,
          docType,
          content: body,
          collectionId,
          publishedAt: published ? new Date().toISOString() : null,
          // Optimistic-concurrency guard: reject if the doc changed since load.
          expectedVersion: mode.document.version,
        });
        if (!res.success || !res.data) {
          toast.error(res.message ?? tCommon("errorGeneric"));
          return;
        }
        toast.success(t("saved"));
        release();
        router.push(`/knowledge/${res.data.slug}`);
      }
    });
  }

  // Ctrl/Cmd+S saves like the button. Always swallow the browser's own
  // "save page" dialog when the page owns the key, even if a save is running.
  // Latest handler through a ref so the listener is bound once.
  const saveRef = useRef(onSubmit);
  saveRef.current = onSubmit;
  const dirtyNowRef = useRef(dirtyNow);
  dirtyNowRef.current = dirtyNow;
  const isEdit = mode.type === "edit";
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // A Latin `key` decides (so Dvorak's Ctrl+O stays Ctrl+O); `code`
      // covers layouts where the S key types a non-Latin letter.
      const latin = /^[a-z]$/i.test(e.key);
      const isS = latin ? e.key.toLowerCase() === "s" : e.code === "KeyS";
      if (!isS || e.isComposing) return;
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
      if (!isSaveShortcutTarget(e.target)) return;
      e.preventDefault();
      // An untouched edit has nothing to save; don't write a no-op revision.
      if (isEdit && !dirtyNowRef.current()) return;
      saveRef.current();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isEdit]);

  function onDelete() {
    if (mode.type !== "edit") return;
    startTransition(async () => {
      const res = await deleteDocument(mode.document.id);
      if (!res.success) {
        toast.error(res.message ?? tCommon("errorGeneric"));
        return;
      }
      toast.success(t("deleted"));
      release();
      router.push("/knowledge");
    });
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-4 bg-background px-4 pt-4 pb-3 sm:px-6 @3xl/page:px-8">
        <div className="min-w-0 flex-1">{toolbarStart}</div>
        <div className="flex shrink-0 items-center gap-2">
          <Tooltip>
            <TooltipTrigger
              render={
                <label
                  htmlFor="doc-published"
                  className="flex cursor-pointer items-center gap-2 pe-1 text-sm"
                >
                  <Switch
                    id="doc-published"
                    checked={published}
                    onCheckedChange={setPublished}
                  />
                  {t("published")}
                </label>
              }
            />
            <TooltipContent>{t("publishedHint")}</TooltipContent>
          </Tooltip>

          {/* Always mounted: a live region only announces changes to a node
              that already exists. Empty, it takes no room (`empty:` undoes the
              row gap), so the toolbar does not shift. */}
          <span
            role="status"
            data-slot="unsaved-indicator"
            className="flex items-center gap-1.5 pe-1 text-xs text-muted-foreground empty:-me-2 empty:p-0"
          >
            {dirty && (
              <>
                <span
                  aria-hidden
                  className="size-1.5 rounded-full bg-amber-500"
                />
                {t("unsavedChanges")}
              </>
            )}
          </span>

          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              release();
              router.back();
            }}
            disabled={isPending}
          >
            {tCommon("cancel")}
          </Button>
          <Button size="sm" onClick={onSubmit} disabled={!canSubmit}>
            {isPending && <Spinner aria-hidden />}
            {tCommon("save")}
          </Button>

          {mode.type === "edit" && mode.canDelete && (
            <DropdownMenu>
              <TooltipHint label={tCommon("more")}>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={tCommon("more")}
                      disabled={isPending}
                    />
                  }
                >
                  <Ellipsis className="size-4" />
                </DropdownMenuTrigger>
              </TooltipHint>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => setConfirmOpen(true)}
                >
                  <Trash className="size-4" />
                  {tCommon("delete")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {mode.type === "edit" && mode.canDelete && (
        <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("deleteConfirmTitle")}</AlertDialogTitle>
              <AlertDialogDescription>
                {t("deleteConfirmBody")}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isPending}>
                {tCommon("cancel")}
              </AlertDialogCancel>
              <AlertDialogAction onClick={onDelete} disabled={isPending}>
                {tCommon("delete")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}

      <div
        data-scroll-shadow
        className="flex min-h-0 flex-1 justify-center gap-10 overflow-y-auto px-4 sm:px-6 @3xl/page:px-8"
      >
        <div className="flex w-full min-w-0 max-w-[46rem] flex-col gap-4 pt-6 pb-6">
          {/* Same size, weight and position as the read view's PageHeader h1. */}
          <textarea
            ref={titleRef}
            id="doc-title"
            aria-label={t("titleLabel")}
            rows={1}
            value={title}
            onChange={(e) => setTitle(flattenLines(e.target.value))}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
              e.preventDefault();
              editorRef.current?.focus(content ? "start" : "end");
            }}
            placeholder={t("titlePlaceholder")}
            className="block min-h-8 w-full resize-none break-words border-0 bg-transparent p-0 text-2xl font-semibold tracking-tight outline-none field-sizing-content placeholder:text-muted-foreground/60"
          />

          <div
            data-slot="doc-properties"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
          >
            {mode.type === "edit" && (
              <SearchSelect
                value={collectionId || null}
                onChange={(v) => setCollectionId(v ?? "")}
                options={collections.map((c) => ({
                  value: c.id,
                  label: c.name,
                }))}
                placeholder={t("collection")}
                trigger={{
                  render: (
                    <Button
                      type="button"
                      id="doc-collection"
                      aria-label={`${t("collection")}: ${collectionName}`}
                      variant="outline"
                      size="xs"
                      className="max-w-60 font-normal"
                    />
                  ),
                  content: (
                    <>
                      <Folder className="size-3" aria-hidden />
                      <span className="truncate">{collectionName}</span>
                    </>
                  ),
                }}
              />
            )}
            <Select
              value={docType}
              onValueChange={(v) => setDocType(v ?? "doc")}
            >
              <SelectTrigger
                id="doc-type"
                aria-label={`${t("docTypeLabel")}: ${t(`docType.${docType}`)}`}
                size="sm"
                className="h-6 gap-1 px-2 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DOC_TYPES.map((dt) => (
                  <SelectItem key={dt} value={dt}>
                    {t(`docType.${dt}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Boxless, and typeset like the read view's Markdown. */}
          <MarkdownEditor
            ref={editorRef}
            borderless
            value={content}
            onChange={setContent}
            placeholder={t("contentPlaceholder")}
            linkableDocs={linkableDocs}
            contentClassName={CANVAS_BODY}
            ariaLabel={t("content")}
          />
        </div>

        {/* Takes the read view's contents rail's place, so the column sits at
            the same x in both views. */}
        <div aria-hidden className="hidden w-56 shrink-0 @5xl/page:block" />
      </div>
    </div>
  );
}
