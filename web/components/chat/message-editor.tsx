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
 * typed while it was being saved.
 */
export function MessageEditor({
  message,
  onClose,
}: {
  message: ChatMessage;
  onClose: () => void;
}) {
  const t = useTranslations("chat");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("actionErrors");
  const client = useQueryClient();
  const people = useQuery(chatPeopleQuery(message.conversationId)).data ?? [];
  // A change from another tab does not take away what is being typed.
  const [opened] = React.useState(message.body ?? "");
  const [text, setText] = React.useState(opened);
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
  React.useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);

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
      if (wanted.current === stored.current) onClose();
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
      // Not over a later save, or over what was typed since.
      if (isOpen.current && wanted.current === body && typed() === body) {
        onClose();
      }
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
        onClose();
      }}
    >
      <MarkdownEditor
        ref={editor}
        compact
        submitOnEnter
        autoFocus
        value={text}
        onChange={setText}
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
        <Button size="xs" variant="ghost" onClick={onClose}>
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
