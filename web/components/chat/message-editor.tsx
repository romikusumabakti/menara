import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { useTranslations } from "use-intl";
import type { EditorHandle } from "@/components/knowledge-editor";
import { MarkdownEditor } from "@/components/markdown-editor";
import { Button } from "@/components/ui/button";
import type { ChatMessage } from "@/lib/chat/types";
import { chatPeopleQuery } from "@/web/api/chat";
import { ApiError } from "@/web/api/client";
import { editChatMessage } from "./chat-actions";
import { isBlank, MAX_CHARS } from "./chat-text";

/**
 * Edits one's own message in its place. Enter saves (on a touch screen the
 * button does) and Escape leaves it as it was; an unchanged text just closes.
 * When saving fails the text stays, with the reason under it.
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
  const [text, setText] = React.useState(message.body ?? "");
  const [isSaving, setIsSaving] = React.useState(false);
  const [failure, setFailure] = React.useState<string | null>(null);
  const editor = React.useRef<EditorHandle>(null);

  const save = async () => {
    const body = (editor.current?.flush() ?? text).trim();
    if (isSaving || isBlank(body)) return;
    if (body === message.body) return onClose();
    if (body.length > MAX_CHARS) {
      return setFailure(tErrors("chatMessageTooLong"));
    }
    setIsSaving(true);
    setFailure(null);
    try {
      await editChatMessage(client, message, body);
      onClose();
    } catch (error) {
      setFailure(error instanceof ApiError ? error.message : t("editFailed"));
      setIsSaving(false);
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
        <Button size="xs" onClick={() => void save()} disabled={isBlank(text)}>
          {tCommon("save")}
        </Button>
      </div>
    </div>
  );
}
