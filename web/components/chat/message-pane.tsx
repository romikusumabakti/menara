import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { DropOverlay, useFileDrop } from "@/components/files/file-drop";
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
import type { ChatConversationSummary, ChatMessage } from "@/lib/chat/types";
import { useMe } from "@/web/api/session";
import { deleteChatMessage } from "./chat-actions";
import { ChatComposer, type ChatComposerHandle } from "./chat-composer";
import { useChatDraft, useChatEdit } from "./chat-drafts";
import { useFileBox } from "./chat-files";
import { isBlank, refusalText } from "./chat-text";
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
import { useCreateIssue } from "./use-create-issue";
import { type PendingMessage, useSendMessage } from "./use-send-message";

export type MessagePaneHandle = {
  /** To the box, or where there is none (or a touch keyboard) the pane. */
  focus: () => void;
  /** To a message that is on screen, else as `focus`. */
  focusMessage: (messageId: string) => void;
};

/** Nothing has the focus: what had it is gone. */
const isFocusLost = () =>
  !document.activeElement || document.activeElement === document.body;

/** Whether the message would be there, if there still was one. */
function isLoadedPast(loaded: ChatWindow, messageId: string): boolean {
  const { messages, hasOlder, hasNewer, isPending, isFetching } = loaded;
  const [first, last] = [messages[0], messages.at(-1)];
  return (
    !(isPending || isFetching) &&
    (!hasOlder || (first !== undefined && first.id < messageId)) &&
    (!hasNewer || (last !== undefined && last.id > messageId))
  );
}

/**
 * The messages of a channel, or of a thread in it with `rootId`, the box
 * below them, and what can be done with a message: edit it in its place,
 * delete it after a question. Whatever closes here hands the focus to the
 * message or the box.
 */
export function MessagePane({
  conversationId,
  conversation,
  rootId,
  window: loaded,
  root,
  opening,
  lastReadId,
  label,
  empty,
  intro,
  onRead,
  onToEnd,
  composer,
  closed = null,
  openThread,
  ref,
}: {
  conversationId: string;
  conversation: ChatConversationSummary;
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
  /** Above the very first message. */
  intro?: React.ReactNode;
  onRead: (messageId: string) => void;
  onToEnd: () => void;
  composer: { label: string; autoFocus: boolean };
  /** Why this thread takes no more replies, instead of the box. */
  closed?: string | null;
  openThread: MessageActions["openThread"];
  ref?: React.Ref<MessagePaneHandle>;
}) {
  const t = useTranslations("chat");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("actionErrors");
  const client = useQueryClient();
  const me = useMe();
  const impersonated = me?.session.impersonated ?? false;
  const isAlone = conversation.readOnly === "noOneLeft";
  const canWrite = !(impersonated || isAlone);
  const canDelete: MessageActions["canDelete"] = impersonated
    ? "none"
    : me?.orgRole === "admin" && conversation.kind !== "direct"
      ? "any"
      : "own";
  const { people, deletedCount } = conversation;
  const directWith =
    conversation.kind === "direct" && people.length + deletedCount === 1
      ? (people[0]?.id ?? null)
      : null;
  const notice = impersonated
    ? t("impersonated")
    : isAlone
      ? tErrors("chatNoOneLeft")
      : closed;
  const { pending, retry, discard, takeBack } = useSendMessage(
    conversationId,
    rootId
  );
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

  const openIssueForm = useCreateIssue(conversation, focusMessage);
  const canCreateIssue = openIssueForm !== null;
  const createIssue = useStable((message: ChatMessage) =>
    openIssueForm?.(message)
  );

  const files = useFileBox(conversationId, rootId);
  // On the whole pane: beside the box the browser would leave the page for
  // the file.
  const drop = useFileDrop((list) => {
    files.add(list);
    focus();
  }, notice !== null);

  // The box can go while somebody writes in it.
  const isClosed = notice !== null;
  const wasClosed = React.useRef(isClosed);
  React.useEffect(() => {
    if (isClosed && !wasClosed.current) {
      if (isFocusLost()) focus();
    }
    wasClosed.current = isClosed;
  }, [isClosed, focus]);

  const {
    pane: editPane,
    edit: editing,
    start: startEdit,
    leave: leaveEdit,
    close: closeEditor,
  } = useChatEdit(conversationId, rootId);
  // Open from before: the list goes where it was asked to, not to it.
  const [restored] = React.useState(editing);
  const [deleting, setDeleting] = React.useState<{
    message: ChatMessage;
    /** False while the dialog fades out. */
    isOpen: boolean;
  } | null>(null);
  const [actions] = React.useState(() => ({
    remove: (message: ChatMessage) => setDeleting({ message, isOpen: true }),
  }));
  // Right when the editor is gone, and a focus in it with it. One that is
  // elsewhere by now stays there.
  const wasEditing = React.useRef(editing);
  React.useLayoutEffect(() => {
    const left = wasEditing.current;
    wasEditing.current = editing;
    if (editing || !left || !isFocusLost()) return;
    if (left.fromBox) focus();
    else focusMessage(left.messageId);
  }, [editing, focus, focusMessage]);
  const context = React.useMemo(
    () => ({
      ...actions,
      edit: ({ id }: ChatMessage) => startEdit(id, false),
      editPane,
      canWrite,
      canDelete,
      directWith,
      openThread,
      createIssue: canCreateIssue ? createIssue : null,
      closeEditor,
    }),
    [
      actions,
      startEdit,
      editPane,
      canWrite,
      canDelete,
      directWith,
      openThread,
      canCreateIssue,
      createIssue,
      closeEditor,
    ]
  );

  const editable = (message?: ChatMessage | null) =>
    canWrite && message?.body != null && message.author?.id === me?.user.id;
  const editLast = () => {
    const last = loaded.hasNewer ? null : loaded.messages.findLast(editable);
    if (!last) return false;
    startEdit(last.id, true);
    return true;
  };
  React.useEffect(() => {
    if (editing?.fromBox && editing !== restored) {
      list.current?.reveal(editing.messageId);
    }
  }, [editing, restored]);
  // Deleted meanwhile, or not to be changed any more. One that is not loaded
  // has its editor again when it is.
  const edited =
    editing &&
    [root, ...loaded.messages].find((m) => m?.id === editing.messageId);
  const isOver =
    editing !== null &&
    (edited
      ? !editable(edited)
      : editing.messageId !== rootId &&
        isLoadedPast(loaded, editing.messageId));
  // A change to a deleted one is given up: nobody can save it. It is kept
  // while the message is only closed to writing or could not be read.
  const isDeleted = edited ? edited.deleted : !loaded.error;
  const overId = isOver ? editing.messageId : null;
  React.useEffect(() => {
    if (!overId) return;
    if (isDeleted) closeEditor(overId);
    else leaveEdit();
  }, [overId, isDeleted, closeEditor, leaveEdit]);

  const remove = useMutation({
    mutationFn: (message: ChatMessage) => deleteChatMessage(client, message),
    onError: (error) => {
      toast.error(refusalText(error) ?? t("deleteFailed"));
    },
    onSettled: () => closeDialog(),
  });
  const closeDialog = () =>
    setDeleting((now) => now && { ...now, isOpen: false });

  /** Puts an unsent message back into the box. */
  const takeIntoBox = (message: PendingMessage) => {
    if (!takeBack(message.nonce)) return false;
    if (message.body) draft.restore(message.body);
    return true;
  };

  return (
    <MessageActionsContext value={context}>
      <div
        ref={pane}
        tabIndex={-1}
        className="relative flex min-h-0 flex-1 flex-col outline-none"
        {...drop.dropProps}
      >
        <DropOverlay show={drop.dragging} />
        <MessageList
          key={opening.count}
          ref={list}
          label={label}
          window={loaded}
          root={root}
          editingId={isOver ? null : editing?.messageId}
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
            cancel: (message) => {
              // Nothing is lost, unless something else is being written.
              const isFree =
                notice === null && isBlank(draft.text) && files.isEmpty();
              if (isFree) takeIntoBox(message);
              else discard(message.nonce);
              // The caret goes after what came back.
              requestAnimationFrame(focus);
            },
            onFocusLost: focus,
            edit:
              notice === null
                ? (message) => {
                    if (!takeIntoBox(message)) return;
                    // To type in it, on a touch screen too. Once the text is
                    // there: the caret goes after it.
                    requestAnimationFrame(() => box.current?.focus());
                  }
                : undefined,
          }}
          empty={empty}
          intro={intro}
          onRead={onRead}
          onToEnd={onToEnd}
        />
        <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-4 sm:px-6">
          {notice === null ? (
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
              {notice}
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
