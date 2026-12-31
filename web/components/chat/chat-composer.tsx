import { useQuery } from "@tanstack/react-query";
import { ArrowUp } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import type { EditorHandle } from "@/components/knowledge-editor";
import { MarkdownEditor } from "@/components/markdown-editor";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/ui/input-group";
import { TooltipHint } from "@/components/ui/tooltip";
import { chatPeopleQuery } from "@/web/api/chat";
import { useChatDraft } from "./chat-drafts";
import { isBlank, MAX_CHARS } from "./chat-text";
import { useSendMessage } from "./use-send-message";

export type ChatComposerHandle = {
  /** Puts the caret at the end; false while the box is not there yet. */
  focus: () => boolean;
};

/**
 * The box a message is written in: the comment editor, where Enter sends and
 * Shift+Enter breaks the line. What is typed is the draft of its channel or
 * thread and survives leaving the page. Mount one per place (`key`).
 */
export function ChatComposer({
  conversationId,
  rootId,
  autoFocus,
  label,
  onSent,
  onEditLast,
  ref,
}: {
  conversationId: string;
  /** Replies to this message instead of writing in the channel. */
  rootId?: string;
  autoFocus: boolean;
  /** The box's name and placeholder. */
  label: string;
  /** The message is on its way and shown as pending. */
  onSent?: () => void;
  /** ArrowUp in the empty box; false when there is nothing to edit. */
  onEditLast?: () => boolean;
  ref?: React.Ref<ChatComposerHandle>;
}) {
  const t = useTranslations("chat");
  const tErrors = useTranslations("actionErrors");
  const { send } = useSendMessage(conversationId, rootId);
  const draft = useChatDraft(conversationId, rootId);
  const people = useQuery(chatPeopleQuery(conversationId)).data ?? [];
  const editor = React.useRef<EditorHandle>(null);
  const [tooLong, setTooLong] = React.useState(false);
  // The keyboard of a touch screen would cover half of what was opened.
  const [focusNow] = React.useState(
    () => autoFocus && !window.matchMedia("(pointer: coarse)").matches
  );

  React.useImperativeHandle(
    ref,
    () => ({ focus: () => editor.current?.focus() ?? false }),
    []
  );

  // The editor reports what is typed a moment later: leaving takes the rest.
  React.useLayoutEffect(() => {
    const handle = editor;
    const flush = () => void handle.current?.flush();
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  const submit = () => {
    const body = (editor.current?.flush() ?? draft.text).trim();
    if (isBlank(body)) return;
    if (body.length > MAX_CHARS) {
      setTooLong(true);
      return;
    }
    send(body);
    editor.current?.clear();
    draft.setText("");
    editor.current?.focus();
    onSent?.();
  };

  return (
    <div data-slot="chat-composer" className="flex flex-col gap-2">
      {tooLong && (
        <p role="alert" className="text-sm text-destructive">
          {tErrors("chatMessageTooLong")}
        </p>
      )}
      <InputGroup className="rounded-2xl has-[.ProseMirror:focus-visible]:border-ring has-[.ProseMirror:focus-visible]:ring-3 has-[.ProseMirror:focus-visible]:ring-ring/50">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a keyboard shortcut for the editor inside, not a control */}
        <div
          className="w-full min-w-0"
          onKeyDown={(event) => {
            if (event.key !== "ArrowUp" || event.nativeEvent.isComposing)
              return;
            if (event.shiftKey || event.altKey) return;
            if (event.ctrlKey || event.metaKey) return;
            // Blank lines are not empty: the caret moves in them.
            if (editor.current?.flush() !== "" || !onEditLast?.()) return;
            event.preventDefault();
          }}
        >
          <MarkdownEditor
            ref={editor}
            compact
            borderless
            submitOnEnter
            autoFocus={focusNow}
            value={draft.text}
            onChange={(text) => {
              setTooLong(false);
              draft.setText(text);
            }}
            onSubmit={submit}
            mentionPeople={people}
            placeholder={label}
            ariaLabel={label}
            contentClassName="max-h-60 min-h-0 overflow-y-auto px-2.5 pt-3 pb-1 break-words [&>*:last-child]:mb-0"
          />
        </div>
        <InputGroupAddon
          align="block-end"
          onClick={(event) => {
            if (event.target === event.currentTarget) editor.current?.focus();
          }}
        >
          <span className="text-xs font-normal pointer-coarse:hidden">
            {t("lineBreakHint")}
          </span>
          <TooltipHint label={t("send")}>
            <InputGroupButton
              variant="default"
              size="icon-sm"
              className="ms-auto rounded-full"
              aria-label={t("send")}
              onClick={submit}
            >
              <ArrowUp />
            </InputGroupButton>
          </TooltipHint>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}
