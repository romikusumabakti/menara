import { ChartNoAxesColumn, FileText, MessageCircleDashed } from "lucide-react";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { TooltipHint } from "@/components/ui/tooltip";
import { useModKey } from "@/hooks/use-is-mac";
import { Link } from "@/i18n/navigation";
import { LANDING_TOP } from "@/lib/landing";
import { cn } from "@/lib/utils";
import { AllowanceBadge, showMeter } from "./allowance-badge";
import {
  assistantShortcutLabel,
  newChatShortcutLabel,
} from "./assistant-shortcut";
import { ChatThread } from "./chat-thread";
import { Composer } from "./composer";
import { ShareButton } from "./share-button";
import { SuggestionChips } from "./suggestion-chips";
import type { AssistantChat } from "./use-assistant-chat";

/**
 * A chat as it is read and written: its toolbar, thread and question box,
 * with the greeting and suggestions while nothing is asked. It fills the
 * height its host gives it: the thread scrolls on its own while the question
 * box stays at the bottom. The host shows the chat's saved drafts
 * (`chat.drafts`), which the toolbar and the answers only open.
 */
export function ChatPane({
  chat,
  composerId,
  variant,
  autoFocus,
}: {
  chat: AssistantChat;
  /** The question box's DOM id, unique among the boxes on screen. */
  composerId: string;
  /** "panel": no padding of its own, a smaller greeting, no shortcut hint,
   * and a finished draft waits to be opened. */
  variant: "page" | "panel";
  /** The box takes focus on mount; opening another chat always focuses it. */
  autoFocus: boolean;
}) {
  const t = useTranslations("assistant");
  const modKey = useModKey();
  const {
    conversationId: selectedId,
    conversation,
    chatOpen,
    focusKey,
    emptyChat,
    allowance,
    capped,
    userId,
    draftKey,
    context,
    subject,
    removeSubject,
    busy,
    send,
    stop,
    stopping,
    retry,
    retrying,
    editLast,
    temporary,
    toggleTemporary,
    drafts,
  } = chat;

  return (
    <div
      data-chat-pane
      className={cn(
        "flex min-h-0 flex-1 flex-col gap-4",
        variant === "page" && "px-4 py-6 sm:px-6 @3xl/page:px-8"
      )}
    >
      <div className="mx-auto flex h-8 w-full max-w-3xl shrink-0 items-center justify-end gap-2">
        {chatOpen && conversation?.temporary && (
          <Badge variant="secondary" data-temporary-badge className="me-auto">
            <MessageCircleDashed data-icon="inline-start" />
            {t("temporaryBadge")}
          </Badge>
        )}
        {showMeter(allowance) && <AllowanceBadge allowance={allowance} />}
        {!chatOpen && (
          <TooltipHint label={t("temporaryChat")}>
            <Button
              variant={temporary ? "secondary" : "ghost"}
              size="icon-sm"
              aria-label={t("temporaryChat")}
              aria-pressed={temporary}
              onClick={toggleTemporary}
            >
              <MessageCircleDashed />
            </Button>
          </TooltipHint>
        )}
        {chatOpen && (drafts.count > 0 || drafts.open) && (
          <Button
            variant="outline"
            size="sm"
            aria-expanded={drafts.open}
            onClick={() => drafts.setOpen((open) => !open)}
          >
            <FileText data-icon="inline-start" />
            {t("drafts", { count: drafts.count })}
          </Button>
        )}
        {/* The panel has its own in its header. */}
        {variant === "page" && <ShareButton chat={chat} />}
        {/* Reachable at the cap too, when it matters most. */}
        <TooltipHint label={t("usageMenu")}>
          <Button
            variant="ghost"
            size="icon-sm"
            nativeButton={false}
            aria-label={t("usageMenu")}
            render={<Link href="/account?tab=usage" />}
          >
            <ChartNoAxesColumn />
          </Button>
        </TooltipHint>
      </div>
      {emptyChat || !selectedId ? null : (
        <ChatThread
          key={selectedId}
          conversationId={selectedId}
          onRetry={() => void retry()}
          retryDisabled={busy || capped || retrying}
          onEditLast={editLast}
          editDisabled={capped || stopping}
          onOpenDraft={drafts.show}
          // Beside a page the drafts' modal sheet would interrupt whatever the
          // user does there: the answer's chip opens it.
          onDraftReady={variant === "page" ? drafts.show : undefined}
        />
      )}
      {/* One place in the tree for both layouts, so the box (its focus
          and text) stays mounted when the first question docks it. */}
      <div
        data-composer-dock={emptyChat ? "center" : "bottom"}
        className={cn(
          "mx-auto flex w-full max-w-3xl flex-col",
          emptyChat ? cn("gap-6", LANDING_TOP) : "shrink-0"
        )}
      >
        {emptyChat && (
          <div className="flex flex-col items-center gap-2 text-center">
            <h2
              className={cn(
                "font-semibold tracking-tight",
                variant === "page" ? "text-2xl" : "text-lg"
              )}
            >
              {temporary && !chatOpen ? t("temporaryChat") : t("greeting")}
            </h2>
            {temporary && !chatOpen && (
              <p className="max-w-md text-sm text-muted-foreground">
                {t("temporaryDescription")}
              </p>
            )}
          </div>
        )}
        <Composer
          id={composerId}
          autoFocus={autoFocus}
          disabled={busy || capped}
          running={busy}
          stopping={stopping}
          onStop={() => void stop()}
          capResetsAt={capped ? allowance.resetsAt : null}
          readsImages={allowance.readsImages}
          onSend={send}
          focusKey={focusKey}
          draftKey={draftKey}
          userId={userId}
          context={context}
          subject={subject}
          onRemoveSubject={removeSubject}
        />
        {emptyChat && !capped && !temporary && !conversation?.temporary && (
          <SuggestionChips draftKey={draftKey} composerId={composerId} />
        )}
        {variant === "page" && emptyChat && (
          <p className="text-center text-xs text-muted-foreground">
            {t("shortcutHint", {
              shortcut: assistantShortcutLabel(modKey),
              newChat: newChatShortcutLabel(modKey),
            })}
          </p>
        )}
      </div>
    </div>
  );
}
