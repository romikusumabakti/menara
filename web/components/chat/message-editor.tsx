import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import type { EditorHandle } from "@/components/knowledge-editor";
import { MarkdownEditor } from "@/components/markdown-editor";
import { Button } from "@/components/ui/button";
import type { ChatMessage } from "@/lib/chat/types";
import { chatPeopleQuery } from "@/web/api/chat";
import { editChatMessage } from "./chat-actions";
import { editTextOf, isNewEdit, keepEditText, showEdit } from "./chat-drafts";
import { currentUser } from "./chat-live";
import {
  isBlank,
  isComposing,
  isRefused,
  MAX_CHARS,
  refusalText,
} from "./chat-text";

/**
 * Edits one's own message in its place. Enter saves (on a touch screen the
 * button does) and Escape leaves it as it was; an unchanged text just closes.
 * When saving fails the text stays, with the reason under it. So does what was
 * typed while it was being saved, and what is there when the list goes from
 * under it: the next editor of the message in this pane starts with that.
 */
export function MessageEditor({
  message,
  pane,
  onClose,
}: {
  message: ChatMessage;
  /** Where it is open, as useChatEdit names it. */
  pane: string;
  onClose: () => void;
}) {
  const t = useTranslations("chat");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("actionErrors");
  const client = useQueryClient();
  const people = useQuery(chatPeopleQuery(message.conversationId)).data ?? [];
  // A change from another tab does not take away what is being typed.
  const [opened] = React.useState(message.body ?? "");
  const [text, setText] = React.useState(
    () => editTextOf(pane, message.id) ?? opened
  );
  // Shown anew, it does not take the focus from where it is.
  const [focusNow] = React.useState(() => isNewEdit(pane));
  React.useEffect(() => showEdit(pane), [pane]);
  const [failure, setFailure] = React.useState<string | null>(null);
  const editor = React.useRef<EditorHandle>(null);
  /**
   * The text as last stored, and as last sent: the same but while saving.
   * Null when a save got no answer: what is stored is unknown then, and the
   * next Enter sends whatever the text is.
   */
  const stored = React.useRef<string | null>(opened);
  const wanted = React.useRef<string | null>(opened);
  // Left while it is being saved: what is open by then is not this one.
  const isOpen = React.useRef(true);
  /** Saved or given up: nothing of it is kept. */
  const isDone = React.useRef(false);
  const close = () => {
    isDone.current = true;
    onClose();
  };
  // The editor reports what is typed a moment later: leaving takes the rest.
  React.useLayoutEffect(() => {
    isOpen.current = true;
    const handle = editor;
    return () => {
      isOpen.current = false;
      if (!isDone.current) handle.current?.flush();
    };
  }, []);
  // The one before this may have told the last of it only as this one came.
  React.useLayoutEffect(() => {
    const kept = editTextOf(pane, message.id);
    if (kept !== undefined) setText(kept);
  }, [pane, message.id]);
  const change = (next: string) => {
    setText(next);
    const isStored = [stored, wanted].every((ref) => ref.current === next);
    keepEditText(pane, message.id, isStored ? null : next);
  };

  // They stay, and are enough for a message.
  const hasFiles = message.files.length > 0;
  const typed = () => {
    const now = (editor.current?.flush() ?? text).trim();
    return isBlank(now) ? "" : now;
  };
  const save = async () => {
    const body = typed();
    if (!(body || hasFiles)) return;
    if (body === wanted.current) {
      // Already on its way: it closes the editor when it is stored.
      if (wanted.current === stored.current) close();
      return;
    }
    if (body.length > MAX_CHARS) {
      return setFailure(tErrors("chatMessageTooLong"));
    }
    const user = currentUser(client)?.id;
    wanted.current = body;
    setFailure(null);
    try {
      await editChatMessage(client, message, body);
      stored.current = body;
      // Not over a later save, or over what was typed since, here or in the
      // editor that took over from this one.
      const now = isOpen.current
        ? typed()
        : editTextOf(pane, message.id)?.trim();
      if (wanted.current === body && now === body) close();
    } catch (error) {
      if (!isRefused(error)) stored.current = null;
      // A later save has the whole text, and its own answer.
      if (wanted.current !== body) return;
      wanted.current = stored.current;
      const words = refusalText(error) ?? t("editFailed");
      if (isOpen.current) return setFailure(words);
      // Not for somebody else who signed in since.
      const reader = currentUser(client)?.id;
      if (!reader || reader === user) toast.error(words);
    }
  };

  return (
    // Escape in the text: an open `@` or `/` list takes the key itself.
    // biome-ignore lint/a11y/noStaticElementInteractions: a keyboard shortcut for the editor inside, not a control
    <div
      data-slot="message-editor"
      className="flex flex-col gap-2 py-1"
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          isComposing(event) ||
          !event.currentTarget.contains(event.target as Node)
        )
          return;
        event.preventDefault();
        close();
      }}
    >
      <MarkdownEditor
        ref={editor}
        compact
        submitOnEnter
        autoFocus={focusNow}
        value={text}
        onChange={change}
        onSubmit={() => void save()}
        mentionPeople={people}
        ariaLabel={t("editLabel")}
        contentClassName="max-h-60 min-h-0 overflow-y-auto px-2.5 py-2 break-words"
      />
      {failure && (
        <p role="alert" className="text-xs text-destructive">
          {failure}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button size="xs" variant="ghost" onClick={close}>
          {tCommon("cancel")}
        </Button>
        <Button
          size="xs"
          onClick={() => void save()}
          disabled={isBlank(text) && !hasFiles}
        >
          {tCommon("save")}
        </Button>
      </div>
    </div>
  );
}
