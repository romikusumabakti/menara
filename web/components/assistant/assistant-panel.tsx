import { useQuery } from "@tanstack/react-query";
import { Bot, History, Maximize2, Plus, X } from "lucide-react";
import * as React from "react";
import { useLocale, useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { TooltipHint } from "@/components/ui/tooltip";
import { useModKey } from "@/hooks/use-is-mac";
import { isRtlLocale, type Locale } from "@/i18n/locales";
import { Link, usePathname } from "@/i18n/navigation";
import { listConversationsQuery } from "@/web/api/assistant";
import {
  ASSISTANT_PANEL_ID,
  ASSISTANT_PATH,
  PANEL_COMPOSER_ID,
  useAssistantPanel,
  usePanelReturnTarget,
} from "./assistant-panel-provider";
import { assistantShortcutLabel } from "./assistant-shortcut";
import { ChatPane } from "./chat-pane";
import { DraftsSheet } from "./draft-panel";
import { type AssistantChat, useAssistantChat } from "./use-assistant-chat";

const RECENT_CHATS = 10;

const panelBox = () => document.getElementById(PANEL_COMPOSER_ID);

/**
 * The shell header's button for the panel; the full view needs none. Not on
 * phones: it would squeeze the breadcrumb to nothing, and a sheet as wide as
 * the screen shows no more than the Assistant page in the sidebar.
 */
export function AssistantPanelToggle() {
  const t = useTranslations("assistant");
  const modKey = useModKey();
  const pathname = usePathname();
  const { available, open, openPanel, closePanel } = useAssistantPanel();
  if (!available || pathname === ASSISTANT_PATH) return null;
  return (
    <TooltipHint label={`${t("title")} (${assistantShortcutLabel(modKey)})`}>
      <Button
        variant={open ? "secondary" : "ghost"}
        size="icon-sm"
        className="max-sm:hidden"
        aria-label={t("title")}
        aria-expanded={open}
        aria-controls={open ? ASSISTANT_PANEL_ID : undefined}
        onClick={() => (open ? closePanel() : openPanel())}
      >
        <Bot />
      </Button>
    </TooltipHint>
  );
}

/**
 * The assistant beside the page: docked at the inline end of the shell from
 * 80rem, where the page narrows and both stay usable, else a modal sheet.
 * Belongs next to PageContainer in the shell, so a docked panel (and an
 * answer streaming in it) outlives the page. Not shown on `/assistant`.
 */
export function AssistantPanel() {
  const t = useTranslations("assistant");
  const side = isRtlLocale(useLocale() as Locale) ? "left" : "right";
  const pathname = usePathname();
  const { available, open, docked, closePanel } = useAssistantPanel();
  const returnTarget = usePanelReturnTarget();
  if (!available) return null;
  const shown = open && pathname !== ASSISTANT_PATH;

  const chat = (
    // The chat waits for the allowance, not the shell with it.
    <React.Suspense fallback={null}>
      <PanelChat side={side} />
    </React.Suspense>
  );

  if (docked) {
    if (!shown) return null;
    return (
      <aside
        id={ASSISTANT_PANEL_ID}
        aria-label={t("title")}
        className="flex min-h-0 w-100 shrink-0 flex-col border-s bg-background"
      >
        {chat}
      </aside>
    );
  }
  return (
    <Sheet open={shown} onOpenChange={(next) => !next && closePanel()}>
      <SheetContent
        id={ASSISTANT_PANEL_ID}
        side={side}
        showCloseButton={false}
        aria-label={t("title")}
        initialFocus={panelBox}
        finalFocus={() => {
          // The page a link led to may have taken the focus already.
          const active = document.activeElement;
          const moved =
            active !== document.body &&
            !document.getElementById(ASSISTANT_PANEL_ID)?.contains(active);
          return moved ? false : returnTarget();
        }}
        className="gap-0 data-[side=left]:w-full data-[side=right]:w-full data-[side=left]:sm:max-w-100 data-[side=right]:sm:max-w-100"
      >
        {chat}
      </SheetContent>
    </Sheet>
  );
}

function PanelChat({ side }: { side: "left" | "right" }) {
  const { conversationId, openConversation } = useAssistantPanel();
  const chat = useAssistantChat({
    conversationId,
    onConversationChange: openConversation,
  });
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
  const { conversationId, conversation, chatOpen, select } = chat;
  const title = !chatOpen
    ? t("newChat")
    : conversation
      ? conversation.title || t("untitled")
      : // Not read yet: as the chat list has it.
        all.find((c) => c.id === conversationId)?.title;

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
          <History />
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
