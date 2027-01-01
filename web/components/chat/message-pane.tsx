import { useMutation, useQueryClient } from "@tanstack/react-query";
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
import type { ChatMessage } from "@/lib/chat/types";
import { useMe } from "@/web/api/session";
import { deleteChatMessage } from "./chat-actions";
import { ChatComposer, type ChatComposerHandle } from "./chat-composer";
import { useChatDraft } from "./chat-drafts";
import { refusalText } from "./chat-text";
import {
  type MessageActions,
  MessageActionsContext,
  useStable,
} from "./message-actions";
import {
  MessageList,
  type MessageListHandle,
  type OpenAt,
} from "./message-list";
import type { ChatWindow } from "./use-chat-window";
import { useSendMessage } from "./use-send-message";

export type MessagePaneHandle = {
  /** To the box, or where there is none (or a touch keyboard) the pane. */
  focus: () => void;
  /** To a message that is on screen, else as `focus`. */
  focusMessage: (messageId: string) => void;
};

/** Nothing has the focus: what had it is gone. */
const isFocusLost = () =>
  !document.activeElement || document.activeElement === document.body;

/**
 * The messages of a channel, or of a thread in it with `rootId`, the box
 * below them, and what can be done with a message: edit it in its place,
 * delete it after a question. Whatever closes here hands the focus to the
 * message or the box.
 */
export function MessagePane({
  conversationId,
  rootId,
  window: loaded,
  root,
  opening,
  lastReadId,
  label,
  empty,
  onRead,
  onToEnd,
  composer,
  closed,
  openThread,
  ref,
}: {
  conversationId: string;
  rootId?: string;
  window: ChatWindow;
  /** Of a thread, once it is loaded. */
  root?: ChatMessage;
  /** Every `count` is a new list, opened at `openAt`. */
  opening: { count: number; openAt: OpenAt };
  lastReadId: string | null;
  /** The list's accessible name. */
  label: string;
  empty?: React.ReactNode;
  onRead: (messageId: string) => void;
  onToEnd: () => void;
  composer: { label: string; autoFocus: boolean };
  /** Why nothing can be written here, instead of the box. */
  closed: string | null;
  openThread: MessageActions["openThread"];
  ref?: React.Ref<MessagePaneHandle>;
}) {
  const t = useTranslations("chat");
  const tCommon = useTranslations("common");
  const client = useQueryClient();
  const me = useMe();
  const canWrite = !(me?.session.impersonated ?? false);
  const { pending, retry, discard } = useSendMessage(conversationId, rootId);
  const draft = useChatDraft(conversationId, rootId);
  const pane = React.useRef<HTMLDivElement>(null);
  const list = React.useRef<MessageListHandle>(null);
  const box = React.useRef<ChatComposerHandle>(null);

  const focus = React.useCallback(() => {
    // The keyboard of a touch screen would come up unasked.
    const isTouch = window.matchMedia("(pointer: coarse)").matches;
    if (!isTouch && box.current?.focus()) return;
    pane.current?.focus({ preventScroll: true });
  }, []);
  const focusMessage = React.useCallback(
    (messageId: string) => {
      if (!list.current?.focusMessage(messageId)) focus();
    },
    [focus]
  );
  React.useImperativeHandle(ref, () => ({ focus, focusMessage }), [
    focus,
    focusMessage,
  ]);

  // The box can go while somebody writes in it.
  const isClosed = closed !== null;
  const wasClosed = React.useRef(isClosed);
  React.useEffect(() => {
    if (isClosed && !wasClosed.current) {
      if (isFocusLost()) focus();
    }
    wasClosed.current = isClosed;
  }, [isClosed, focus]);

  const [editing, setEditing] = React.useState<{
    id: string;
    fromBox: boolean;
  } | null>(null);
  const [deleting, setDeleting] = React.useState<{
    message: ChatMessage;
    /** False while the dialog fades out. */
    isOpen: boolean;
  } | null>(null);
  const [actions] = React.useState(() => ({
    edit: ({ id }: ChatMessage) => setEditing({ id, fromBox: false }),
    remove: (message: ChatMessage) => setDeleting({ message, isOpen: true }),
  }));
  const closeEditor = useStable((messageId: string) => {
    if (editing?.id === messageId) setEditing(null);
  });
  // Right when the editor is gone, and a focus in it with it. One that is
  // elsewhere by now stays there.
  const wasEditing = React.useRef(editing);
  React.useLayoutEffect(() => {
    const left = wasEditing.current;
    wasEditing.current = editing;
    if (editing || !left || !isFocusLost()) return;
    if (left.fromBox) focus();
    else focusMessage(left.id);
  }, [editing, focus, focusMessage]);
  const context = React.useMemo(
    () => ({ ...actions, canWrite, openThread, closeEditor }),
    [actions, canWrite, openThread, closeEditor]
  );

  const editable = (message?: ChatMessage | null) =>
    message?.body != null && message.author?.id === me?.user.id;
  const editLast = () => {
    const last = loaded.hasNewer ? null : loaded.messages.findLast(editable);
    if (!last) return false;
    setEditing({ id: last.id, fromBox: true });
    return true;
  };
  React.useEffect(() => {
    if (editing?.fromBox) list.current?.reveal(editing.id);
  }, [editing]);
  // Deleted meanwhile, or no longer loaded.
  const isEditing =
    editing !== null &&
    [root, ...loaded.messages].some((m) => m?.id === editing.id && editable(m));
  React.useEffect(() => {
    if (editing && !isEditing) closeEditor(editing.id);
  }, [editing, isEditing, closeEditor]);

  const remove = useMutation({
    mutationFn: (message: ChatMessage) => deleteChatMessage(client, message),
    onError: (error) => {
      toast.error(refusalText(error) ?? t("deleteFailed"));
    },
    onSettled: () => closeDialog(),
  });
  const closeDialog = () =>
    setDeleting((now) => now && { ...now, isOpen: false });

  return (
    <MessageActionsContext value={context}>
      <div
        ref={pane}
        tabIndex={-1}
        className="flex min-h-0 flex-1 flex-col outline-none"
      >
        <MessageList
          key={opening.count}
          ref={list}
          label={label}
          window={loaded}
          root={root}
          editingId={editing?.id}
          lastReadId={lastReadId}
          openAt={opening.openAt}
          unsent={{
            pending,
            retry: (nonce) => {
              retry(nonce);
              focus();
            },
            discard: (nonce) => {
              discard(nonce);
              focus();
            },
            edit:
              closed === null
                ? (message) => {
                    draft.restore(message.body);
                    discard(message.nonce);
                    // To type in it, on a touch screen too. Once the text is
                    // there: the caret goes after it.
                    requestAnimationFrame(() => box.current?.focus());
                  }
                : undefined,
          }}
          empty={empty}
          onRead={onRead}
          onToEnd={onToEnd}
        />
        <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-4 sm:px-6">
          {closed === null ? (
            <ChatComposer
              ref={box}
              conversationId={conversationId}
              rootId={rootId}
              autoFocus={composer.autoFocus}
              label={composer.label}
              onSent={() =>
                loaded.hasNewer ? onToEnd() : list.current?.toEnd()
              }
              onEditLast={editLast}
            />
          ) : (
            <p
              role="note"
              className="rounded-2xl border bg-muted/50 px-4 py-3 text-center text-sm text-muted-foreground"
            >
              {closed}
            </p>
          )}
        </div>
      </div>
      <AlertDialog
        open={deleting?.isOpen ?? false}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) closeDialog();
        }}
      >
        <AlertDialogContent
          finalFocus={() => {
            if (deleting) focusMessage(deleting.message.id);
            return false;
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting?.message.replies
                ? t("deleteWithReplies")
                : t("deleteDescription")}
              {deleting && deleting.message.author?.id !== me?.user.id && (
                <> {t("deleteRecorded")}</>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>
              {tCommon("cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => deleting && remove.mutate(deleting.message)}
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </MessageActionsContext>
  );
}
