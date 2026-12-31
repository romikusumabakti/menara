import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Ellipsis,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Share2,
  Trash,
  UserRoundMinus,
  Users,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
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
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import {
  RowContextMenu,
  RowContextMenuItems,
} from "@/components/ui/row-context-menu";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { Link } from "@/i18n/navigation";
import { cn } from "@/lib/utils";
import {
  type ConversationSummary,
  deleteConversation,
  getConversationQuery,
  listConversationsQuery,
  pinConversation,
  renameConversation,
} from "@/web/api/assistant";
import {
  getSharedChatQuery,
  leaveShare,
  listSharedChatsQuery,
  SHARED_CHATS_KEY,
  type SharedChatItem,
} from "@/web/api/assistant-shares";
import { ApiError } from "@/web/api/client";
import { useAssistantErrorText } from "./error-text";
import { LazyShareDialog, useMayShare } from "./share-button";

// The server's limits (TITLE_MAX_CHARS in lib/assistant/conversation-store.ts,
// SEARCH_QUERY_MAX_CHARS in the route schema).
const TITLE_MAX_CHARS = 80;
const SEARCH_MAX_CHARS = 200;
const SEARCH_DEBOUNCE_MS = 250;

// A row: its title, the open chat's, and the ⋯ button over its end.
const ROW_CLASS =
  "flex h-8 w-full items-center gap-2 rounded-lg px-2 group-hover:pe-9 group-focus-within:pe-9 group-has-data-popup-open:pe-9 pointer-coarse:pe-9 text-start text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50";
const ROW_OPEN_CLASS = "bg-muted font-medium";
const ROW_MENU_CLASS =
  "absolute end-1 top-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100";

const newestFirst = (a: ConversationSummary, b: ConversationSummary) =>
  Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

/**
 * The caller's chats (all projects): a search field, then "Pinned" (most
 * recently pinned first) above "Recent" (newest first). A row is one line,
 * the title truncated, with a ⋯ menu to pin or unpin it, rename it (in
 * place: Enter or leaving the field saves, Escape cancels), share it or delete
 * it (after a confirmation). While a search is typed (debounced, server-side:
 * title or any message text of the caller's own chats) one flat list of its
 * results, newest first, replaces the sections; Escape clears it. A chat the
 * caller shares has an icon at the end of its row; the ones shared with them
 * are a section below their own. The list scrolls on its own below the "New
 * chat" button and the search.
 */
export function ConversationList({
  selectedId,
  selectedSharedId = null,
  onSelect,
  onNew,
  onDeleted,
}: {
  selectedId: string | null;
  /** The open chat of someone else's, by its share. */
  selectedSharedId?: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  /** After a chat was deleted, before its cached read is dropped. */
  onDeleted?: (id: string) => void;
}) {
  const t = useTranslations("assistant");
  const tCommon = useTranslations("common");
  const tShare = useTranslations("assistantShare");
  const mayShare = useMayShare();
  const { errorText } = useAssistantErrorText();
  const queryClient = useQueryClient();
  const [search, setSearch] = React.useState("");
  const query = useDebouncedValue(search.trim(), SEARCH_DEBOUNCE_MS);
  const searching = query !== "";
  const list = useQuery({
    ...listConversationsQuery(searching ? query : undefined),
    // The previous results stay while the next query's load.
    placeholderData: searching ? keepPreviousData : undefined,
  }).data;
  // A section per heading (none while searching: one flat list of the
  // results, newest first); empty ones are left out.
  type Section = {
    key: string;
    heading?: string;
    rows: ConversationSummary[];
  };
  const sections: Section[] = (
    !list
      ? []
      : searching
        ? [
            {
              key: "results",
              rows: [...list.pinned, ...list.recent].sort(newestFirst),
            },
          ]
        : [
            { key: "pinned", heading: t("pinnedChats"), rows: list.pinned },
            { key: "recent", heading: t("recentChats"), rows: list.recent },
          ]
  ).filter((section) => section.rows.length > 0);
  const empty = list !== undefined && sections.length === 0;
  const pinnedIds = new Set(list?.pinned.map((c) => c.id));
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [titleTooLong, setTitleTooLong] = React.useState(false);
  // Escape cancels; the blur that may follow must not save.
  const canceled = React.useRef(false);
  // Rename opens the title field once its menu has closed (handing focus
  // back to nothing), so the menu's focus handling (its highlighted item,
  // then its trigger) cannot take focus from the field: a blur saves it.
  const [renameAfterClose, setRenameAfterClose] = React.useState<string | null>(
    null
  );
  const [deleting, setDeleting] = React.useState<ConversationSummary | null>(
    null
  );

  // Kept after closing, so the dialog fades out as it was.
  const [sharing, setSharing] = React.useState<ConversationSummary | null>(
    null
  );
  const [shareOpen, setShareOpen] = React.useState(false);

  const pin = useMutation({
    mutationFn: (input: { conversationId: string; pinned: boolean }) =>
      pinConversation(input),
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: listConversationsQuery().queryKey,
      }),
    onError: (error) => toast.error(errorText(error)),
  });
  const rename = useMutation({
    mutationFn: (input: { conversationId: string; title: string }) =>
      renameConversation(input),
    onError: () => toast.error(tCommon("errorGeneric")),
  });
  const remove = useMutation({
    mutationFn: (id: string) => deleteConversation(id),
    onSuccess: async (_result, id) => {
      setDeleting(null);
      // The open chat goes first, so nothing reads it again.
      onDeleted?.(id);
      queryClient.removeQueries({
        queryKey: getConversationQuery(id).queryKey,
      });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: listConversationsQuery().queryKey,
        }),
        // Its share went with it, and the owner may be looking at that.
        queryClient.invalidateQueries({ queryKey: SHARED_CHATS_KEY }),
      ]);
      toast.success(t("chatDeleted"));
    },
    onError: () => toast.error(tCommon("errorGeneric")),
  });

  const startEditing = (id: string) => {
    canceled.current = false;
    setTitleTooLong(false);
    setEditingId(id);
  };
  const stopEditing = () => {
    canceled.current = true;
    setEditingId(null);
  };

  /**
   * Saves a changed title, else (empty or unchanged) cancels. One over the
   * limit, in characters (code points, as the server counts), stays open
   * with the error.
   */
  const saveTitle = (conversation: ConversationSummary, value: string) => {
    if (canceled.current) return;
    const title = value.trim().replace(/\s+/g, " ");
    if (Array.from(title).length > TITLE_MAX_CHARS) {
      setTitleTooLong(true);
      return;
    }
    stopEditing();
    if (!title || title === conversation.title) return;
    rename.mutate({ conversationId: conversation.id, title });
  };

  const renderRow = (c: ConversationSummary, pinned: boolean) => {
    const onMenuClosed = (open: boolean) => {
      if (open || renameAfterClose !== c.id) return;
      setRenameAfterClose(null);
      startEditing(c.id);
    };
    // The ⋯ menu and the row's right-click menu.
    const items = (
      <>
        <DropdownMenuItem
          onClick={() => pin.mutate({ conversationId: c.id, pinned: !pinned })}
        >
          {pinned ? <PinOff /> : <Pin />}
          {pinned ? t("unpinChat") : t("pinChat")}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => setRenameAfterClose(c.id)}>
          <Pencil />
          {t("renameChat")}
        </DropdownMenuItem>
        {mayShare && (
          <DropdownMenuItem
            onClick={() => {
              setSharing(c);
              setShareOpen(true);
            }}
          >
            <Share2 />
            {tShare("action")}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => setDeleting(c)}>
          <Trash />
          {t("deleteChat")}
        </DropdownMenuItem>
      </>
    );
    return (
      <RowContextMenu
        key={c.id}
        onOpenChangeComplete={onMenuClosed}
        render={<li className="group relative" />}
      >
        {editingId === c.id ? (
          <div className="flex flex-col gap-1">
            <Input
              autoFocus
              aria-label={t("chatTitle")}
              aria-invalid={titleTooLong || undefined}
              aria-describedby={
                titleTooLong ? `chat-title-error-${c.id}` : undefined
              }
              defaultValue={c.title}
              onFocus={(event) => event.currentTarget.select()}
              onChange={() => setTitleTooLong(false)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  saveTitle(c, event.currentTarget.value);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  stopEditing();
                }
              }}
              onBlur={(event) => saveTitle(c, event.currentTarget.value)}
            />
            {titleTooLong && (
              <p
                id={`chat-title-error-${c.id}`}
                className="px-1 text-xs text-destructive"
              >
                {t("chatTitleTooLong", { max: TITLE_MAX_CHARS })}
              </p>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => onSelect(c.id)}
            aria-current={c.id === selectedId ? "true" : undefined}
            title={c.title || t("untitled")}
            className={cn(ROW_CLASS, c.id === selectedId && ROW_OPEN_CLASS)}
          >
            <span className="min-w-0 truncate">{c.title || t("untitled")}</span>
            {c.shared && (
              <>
                <Users
                  className="ms-auto size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <span className="sr-only">{t("sharedChat")}</span>
              </>
            )}
          </button>
        )}
        <DropdownMenu onOpenChangeComplete={onMenuClosed}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("chatActions")}
                className={cn(ROW_MENU_CLASS, editingId === c.id && "hidden")}
              />
            }
          >
            <Ellipsis />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            finalFocus={renameAfterClose !== c.id}
          >
            {items}
          </DropdownMenuContent>
        </DropdownMenu>
        <RowContextMenuItems finalFocus={renameAfterClose !== c.id}>
          {items}
        </RowContextMenuItems>
      </RowContextMenu>
    );
  };

  return (
    <nav aria-label={t("chats")} className="flex min-h-0 flex-col gap-3">
      <Button variant="outline" size="sm" onClick={onNew} className="shrink-0">
        <Plus className="size-4" />
        {t("newChat")}
      </Button>
      <InputGroup className="shrink-0">
        <InputGroupAddon>
          <Search />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          value={search}
          maxLength={SEARCH_MAX_CHARS}
          placeholder={t("searchChats")}
          aria-label={t("searchChats")}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && search !== "") {
              event.preventDefault();
              setSearch("");
            }
          }}
        />
      </InputGroup>
      {empty && (
        <p className="px-2 text-sm text-muted-foreground">
          {searching ? t("noChatsFound") : t("noChats")}
        </p>
      )}
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
        {sections.map((section) => (
          <section key={section.key} className="flex flex-col gap-0.5">
            {section.heading && (
              <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
                {section.heading}
              </h2>
            )}
            <ul className="flex flex-col gap-0.5">
              {section.rows.map((c) => renderRow(c, pinnedIds.has(c.id)))}
            </ul>
          </section>
        ))}
        {!searching && (
          // Leaving the open one opens New chat: there is nothing to go
          // back to.
          <SharedWithMe selectedId={selectedSharedId} onLeftOpen={onNew} />
        )}
      </div>
      {sharing && (
        <LazyShareDialog
          conversationId={sharing.id}
          title={sharing.title}
          open={shareOpen}
          onOpenChange={setShareOpen}
        />
      )}
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleting(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteChatConfirm")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("deleteChatDescription", {
                title: deleting?.title || t("untitled"),
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>
              {tCommon("cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => deleting && remove.mutate(deleting.id)}
            >
              {t("deleteChat")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </nav>
  );
}

/**
 * The chats others shared with the caller, nothing while there are none. A
 * row opens the copy; its tooltip and description is the owner's name. Its
 * menu gives the access up, after a confirmation; there is none while
 * impersonating, as the API refuses it.
 */
function SharedWithMe({
  selectedId,
  onLeftOpen,
}: {
  selectedId: string | null;
  /** The open chat was removed from the list. */
  onLeftOpen: () => void;
}) {
  const t = useTranslations("assistant");
  const tCommon = useTranslations("common");
  const mayShare = useMayShare();
  const { shareErrorText } = useAssistantErrorText();
  const queryClient = useQueryClient();
  const { data, refetch } = useQuery({
    ...listSharedChatsQuery(),
    // Others change it: one just found gone must not be here.
    refetchOnMount: "always",
  });
  const items = data?.items;
  // A chat just opened from its notification must be here, also when the page
  // showed another one before and stayed mounted. Joins a read under way.
  const readIfMissing = React.useEffectEvent(() => {
    if (selectedId && !items?.some((chat) => chat.id === selectedId)) {
      void refetch({ cancelRefetch: false });
    }
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: another chat opened is the trigger
  React.useEffect(() => readIfMissing(), [selectedId]);
  const [leaving, setLeaving] = React.useState<SharedChatItem | null>(null);
  const leave = useMutation({
    mutationFn: (id: string) => leaveShare(id),
    onSuccess: async (_result, id) => {
      if (id === selectedId) onLeftOpen();
      // Read again if it is ever opened again. Not dropped: the page that
      // shows it is only now going away, and would ask for it at once.
      await queryClient.invalidateQueries({
        queryKey: getSharedChatQuery(id).queryKey,
        refetchType: "none",
      });
      toast.success(t("leftShare"));
    },
    onError: (error, id) => {
      toast.error(shareErrorText(error));
      // Taken back meanwhile: the page that shows it is told.
      if (error instanceof ApiError && error.status === 404) {
        void queryClient.invalidateQueries({
          queryKey: getSharedChatQuery(id).queryKey,
        });
      }
    },
    onSettled: () => {
      setLeaving(null);
      return queryClient.invalidateQueries({
        queryKey: listSharedChatsQuery().queryKey,
      });
    },
  });
  if (!items?.length) return null;
  return (
    <section className="flex flex-col gap-0.5">
      <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
        {t("sharedWithMe")}
      </h2>
      <ul className="flex flex-col gap-0.5">
        {items.map((chat) => {
          const actions = (
            <DropdownMenuItem
              variant="destructive"
              onClick={() => setLeaving(chat)}
            >
              <UserRoundMinus />
              {t("leaveShare")}
            </DropdownMenuItem>
          );
          const link = (
            <Link
              href={`/assistant/shared/${chat.id}`}
              aria-current={chat.id === selectedId ? "page" : undefined}
              title={chat.owner}
              className={cn(
                ROW_CLASS,
                chat.id === selectedId && ROW_OPEN_CLASS
              )}
            >
              <bdi className="min-w-0 truncate">
                {chat.title || t("untitled")}
              </bdi>
            </Link>
          );
          if (!mayShare) return <li key={chat.id}>{link}</li>;
          return (
            <RowContextMenu
              key={chat.id}
              render={<li className="group relative" />}
            >
              {link}
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("chatActions")}
                      className={ROW_MENU_CLASS}
                    />
                  }
                >
                  <Ellipsis />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">{actions}</DropdownMenuContent>
              </DropdownMenu>
              <RowContextMenuItems>{actions}</RowContextMenuItems>
            </RowContextMenu>
          );
        })}
      </ul>
      <AlertDialog
        open={leaving !== null}
        onOpenChange={(open) => {
          if (!open && !leave.isPending) setLeaving(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("leaveShareConfirm")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t.rich("leaveShareDescription", {
                title: leaving?.title || t("untitled"),
                chat: (title) => <bdi>{title}</bdi>,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={leave.isPending}>
              {tCommon("cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={leave.isPending}
              onClick={() => leaving && leave.mutate(leaving.id)}
            >
              {t("leaveShare")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
