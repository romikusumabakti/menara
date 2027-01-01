import {
  Copy,
  Ellipsis,
  FaceSlightlySmilingPlus,
  FilePlusCorner,
  Link as LinkIcon,
  MessageSquareReply,
  Pencil,
  Trash,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useLocale, useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { RowContextMenuItems } from "@/components/ui/row-context-menu";
import type { ChatMessage } from "@/lib/chat/types";
import { absoluteHref, chatHref } from "@/lib/nav-path";
import { useMe } from "@/web/api/session";
import { MessageActionsContext } from "./message-actions";
import { systemOf, useSystemWords } from "./system-message";

/**
 * Runs what a menu item asks for once its menu has closed: an editor, picker
 * or dialog that opens before that loses the focus to the closing menu.
 */
export function useAfterMenu() {
  const next = React.useRef<(() => void) | null>(null);
  const [menu] = React.useState(() => ({
    /** What a click on the item does. */
    run: (action: () => void) => () => {
      next.current = action;
    },
    onOpenChangeComplete: (open: boolean) => {
      if (open) return;
      const action = next.current;
      next.current = null;
      action?.();
    },
    /** The focus goes back to the opener, unless something follows. */
    finalFocus: () => next.current === null,
  }));
  return menu;
}
type AfterMenu = ReturnType<typeof useAfterMenu>;

/**
 * A message's ⋯ button and its menu, which a right-click on the message opens
 * too (it goes inside the message's `RowContextMenu`). A deleted message only
 * has its link.
 */
export function MessageMenu({
  message,
  after,
  isEditing,
  onReact,
  ref,
}: {
  message: ChatMessage;
  /** Shared with the enclosing `RowContextMenu`. */
  after: AfterMenu;
  isEditing: boolean;
  onReact: () => void;
  /** The ⋯ button. */
  ref: React.Ref<HTMLButtonElement>;
}) {
  const t = useTranslations("chat");
  const tIssues = useTranslations("issues");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const me = useMe();
  const actions = React.use(MessageActionsContext);
  const { textOf } = useSystemWords();
  const { id, conversationId, rootId, body } = message;
  const canChange = actions.canWrite && body !== null;
  const isOwn = message.author !== null && message.author.id === me?.user.id;
  const canDelete =
    body !== null &&
    (actions.canDelete === "any" || (actions.canDelete === "own" && isOwn));
  const { openThread, createIssue } = actions;
  const system = systemOf(message);
  const text = system ? textOf(system) : body;

  const copy = async (text: string, done: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(done);
    } catch {
      toast.error(tCommon("copyFailed"));
    }
  };
  const copyLink = () =>
    copy(
      absoluteHref(
        locale,
        chatHref(conversationId, { threadId: rootId, messageId: id })
      ),
      tCommon("linkCopied")
    );

  const items = (
    <>
      {canChange && openThread && (
        <DropdownMenuItem onClick={after.run(() => openThread(id))}>
          <MessageSquareReply />
          {t("writeReply")}
        </DropdownMenuItem>
      )}
      {canChange && (
        <DropdownMenuItem onClick={after.run(onReact)}>
          <FaceSlightlySmilingPlus />
          {tIssues("addReaction")}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onClick={copyLink}>
        <LinkIcon />
        {t("copyMessageLink")}
      </DropdownMenuItem>
      {text && (
        <DropdownMenuItem onClick={() => copy(text, tCommon("copied"))}>
          <Copy />
          {t("copyText")}
        </DropdownMenuItem>
      )}
      {createIssue && body !== null && (
        <DropdownMenuItem onClick={after.run(() => createIssue(message))}>
          <FilePlusCorner />
          {tIssues("create")}
        </DropdownMenuItem>
      )}
      {canChange && isOwn && !isEditing && (
        <DropdownMenuItem onClick={after.run(() => actions.edit(message))}>
          <Pencil />
          {t("edit")}
        </DropdownMenuItem>
      )}
      {canDelete && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onClick={after.run(() => actions.remove(message))}
          >
            <Trash />
            {t("delete")}
          </DropdownMenuItem>
        </>
      )}
    </>
  );
  return (
    <>
      <DropdownMenu onOpenChangeComplete={after.onOpenChangeComplete}>
        <DropdownMenuTrigger
          render={
            <Button
              ref={ref}
              variant="ghost"
              size="icon-xs"
              aria-label={t("messageActions")}
              className="-my-0.5 shrink-0 text-muted-foreground opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100"
            />
          }
        >
          <Ellipsis />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" finalFocus={after.finalFocus}>
          {items}
        </DropdownMenuContent>
      </DropdownMenu>
      <RowContextMenuItems finalFocus={after.finalFocus}>
        {items}
      </RowContextMenuItems>
    </>
  );
}
