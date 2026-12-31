import { useQuery } from "@tanstack/react-query";
import { Maximize2, Plus, RotateCcwClock, X } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TooltipHint } from "@/components/ui/tooltip";
import { Link } from "@/i18n/navigation";
import { listConversationsQuery } from "@/web/api/assistant";
import {
  ASSISTANT_PATH,
  PANEL_COMPOSER_ID,
  useAssistantPanel,
  usePanelHost,
} from "./assistant-panel-provider";
import { ChatPane } from "./chat-pane";
import { composerDrafts } from "./composer-drafts";
import { DraftsSheet } from "./draft-panel";
import { ShareButton } from "./share-button";
import { type AssistantChat, useAssistantChat } from "./use-assistant-chat";

const RECENT_CHATS = 10;

const panelBox = () => document.getElementById(PANEL_COMPOSER_ID);

/**
 * What the side panel shows: the chat's header and the chat. Loaded with the
 * first opening (assistant-panel.tsx), so the shell does not carry the chat's
 * code, the markdown renderer above all, in front of every page.
 */
export default function PanelChat({ side }: { side: "left" | "right" }) {
  const { conversationId, openConversation, subject, removeSubject } =
    useAssistantPanel();
  const { boxReady, watchCreated, temporary, place, subjectSent } =
    usePanelHost();
  const chat = useAssistantChat({
    conversationId,
    onConversationChange: openConversation,
    // The panel is opened with its box focused; a chat set from elsewhere
    // leaves the focus alone.
    focusOnChange: false,
    watchCreated,
    temporaryChoice: temporary,
    screen: { subject, removeSubject, subjectSent, place },
  });
  React.useEffect(() => boxReady(), [boxReady]);
  return (
    <>
      <PanelHeader chat={chat} />
      <div className="flex min-h-0 flex-1 flex-col px-4 pt-2 pb-4">
        <ChatPane
          chat={chat}
          composerId={PANEL_COMPOSER_ID}
          variant="panel"
          // The provider focuses the box when the user opens the panel; one
          // restored with its page leaves the focus alone.
          autoFocus={false}
        />
      </div>
      <DraftsSheet chat={chat} side={side} />
    </>
  );
}

function PanelHeader({ chat }: { chat: AssistantChat }) {
  const t = useTranslations("assistant");
  const { closePanel } = useAssistantPanel();
  const list = useQuery(listConversationsQuery()).data;
  const all = [...(list?.pinned ?? []), ...(list?.recent ?? [])];
  const { conversationId, conversation, chatOpen, select, subject } = chat;
  const title = !chatOpen
    ? t("newChat")
    : conversation
      ? conversation.title || t("untitled")
      : // Not read (yet): as the chat list has it.
        all.find((c) => c.id === conversationId)?.title || t("title");

  return (
    <div className="flex h-12 shrink-0 items-center gap-1 border-b ps-4 pe-2">
      <h2 className="me-auto truncate text-sm font-medium" title={title}>
        {title}
      </h2>
      <TooltipHint label={t("newChat")}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("newChat")}
          onClick={() => {
            select(null);
            panelBox()?.focus();
          }}
        >
          <Plus />
        </Button>
      </TooltipHint>
      <RecentChats
        chats={
          list &&
          all
            .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
            .slice(0, RECENT_CHATS)
        }
        openId={conversationId}
        onOpen={select}
      />
      <ShareButton chat={chat} />
      <TooltipHint label={t("openFullPage")}>
        <Button
          variant="ghost"
          size="icon-sm"
          nativeButton={false}
          aria-label={t("openFullPage")}
          render={
            <Link
              href={
                chatOpen && conversationId
                  ? `${ASSISTANT_PATH}?c=${conversationId}`
                  : ASSISTANT_PATH
              }
              // The question goes on there, and so does what it is about,
              // also when that is nothing: a label carried earlier goes.
              // Not for a new tab: its drafts are its own.
              onClick={(e) => {
                if (e.ctrlKey || e.metaKey || e.shiftKey) return;
                composerDrafts.update(chat.draftKey, (d) => ({
                  ...d,
                  subject: subject && { ...subject },
                }));
              }}
            />
          }
        >
          <Maximize2 />
        </Button>
      </TooltipHint>
      <TooltipHint label={t("closeAssistant")}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("closeAssistant")}
          onClick={closePanel}
        >
          <X />
        </Button>
      </TooltipHint>
    </div>
  );
}

function RecentChats({
  chats,
  openId,
  onOpen,
}: {
  /** Newest first; undefined until read. */
  chats: { id: string; title: string }[] | undefined;
  openId: string | null;
  onOpen: (id: string) => void;
}) {
  const t = useTranslations("assistant");
  // A picked chat is asked next: its box takes the focus, not the button.
  const picked = React.useRef(false);
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) picked.current = false;
      }}
    >
      <TooltipHint label={t("recentChatsMenu")}>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("recentChatsMenu")}
            />
          }
        >
          <RotateCcwClock />
        </DropdownMenuTrigger>
      </TooltipHint>
      <DropdownMenuContent
        align="end"
        className="w-72"
        finalFocus={() => (picked.current ? panelBox() : true)}
      >
        {chats?.length === 0 && (
          <DropdownMenuLabel>{t("noChats")}</DropdownMenuLabel>
        )}
        {chats?.map((c) => (
          <DropdownMenuItem
            key={c.id}
            aria-current={c.id === openId ? "true" : undefined}
            className="aria-[current=true]:font-medium"
            onClick={() => {
              picked.current = true;
              onOpen(c.id);
            }}
          >
            <span className="truncate" title={c.title || undefined}>
              {c.title || t("untitled")}
            </span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem render={<Link href={ASSISTANT_PATH} />}>
          {t("allChats")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
