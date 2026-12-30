import { Bot } from "lucide-react";
import { useTranslations } from "use-intl";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import {
  WORKSPACE_SIDEBAR_PADDING,
  WorkspaceLayout,
} from "@/components/workspace-layout";
import { useContainerMin } from "@/hooks/use-container-width";
import type { QuestionContextInput } from "@/lib/assistant/context";
import { cn } from "@/lib/utils";
import { ASSISTANT_COMPOSER_ID } from "./assistant-shortcut";
import { ChatPane } from "./chat-pane";
import { useContextOptions } from "./context-picker";
import { ConversationList } from "./conversation-list";
import { DraftPanel } from "./draft-panel";
import { useAssistantChat } from "./use-assistant-chat";

/**
 * The Assistant page: the caller's chats, the open one (`useAssistantChat`,
 * `ChatPane`), and, on demand, the drafts of that chat. It fills the height
 * its route gives it: the conversation list and the thread scroll on their
 * own while the question box stays at the bottom.
 */
export function AssistantWorkspace({
  initialContext = null,
  conversationId = null,
  onConversationChange,
}: {
  /** Sets the open chat's chip, e.g. from `?project=` or `?env=`. */
  initialContext?: QuestionContextInput | null;
  /** The open conversation, e.g. `?c=`; a change from outside opens it. */
  conversationId?: string | null;
  /** Called with the conversation the user opens, or null for a new one. */
  onConversationChange?: (id: string | null) => void;
}) {
  const t = useTranslations("assistant");
  const tErrors = useTranslations("assistantErrors");
  const chat = useAssistantChat({
    conversationId,
    onConversationChange: (id) => onConversationChange?.(id),
    initialContext,
  });
  const { conversationId: selectedId, drafts } = chat;
  const contextOptions = useContextOptions();
  // As WorkspaceLayout: from here its columns sit side by side.
  const isLarge = useContainerMin(48);

  const heading = <h1 className="sr-only">{t("title")}</h1>;

  if (!chat.allowance.enabled) {
    return (
      <div className="flex flex-col gap-6">
        {heading}
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Bot />
            </EmptyMedia>
            <EmptyTitle>{t("notEnabledTitle")}</EmptyTitle>
            <EmptyDescription>{tErrors("notConfigured")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }
  // The assistant takes questions only from users who see a project.
  if (contextOptions.loaded && contextOptions.projects.length === 0) {
    return (
      <div className="flex flex-col gap-6">
        {heading}
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Bot />
            </EmptyMedia>
            <EmptyTitle>{t("noProjectsTitle")}</EmptyTitle>
            <EmptyDescription>{t("noProjectsDescription")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const draftPanel = chat.chatOpen && selectedId && (
    <DraftPanel
      conversationId={selectedId}
      selectedId={drafts.selectedId}
      onClose={() => drafts.setOpen(false)}
    />
  );

  return (
    <WorkspaceLayout
      sidebar={
        <div
          className={cn(
            "flex max-h-40 min-h-0 flex-1 flex-col overflow-y-auto @3xl/page:max-h-none",
            WORKSPACE_SIDEBAR_PADDING
          )}
        >
          <ConversationList
            selectedId={selectedId}
            onSelect={chat.select}
            // New chat's draft, as it was left.
            onNew={() => chat.select(null)}
            onDeleted={chat.forget}
          />
        </div>
      }
      aside={
        draftPanel && isLarge && drafts.open ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-4">{draftPanel}</div>
        ) : undefined
      }
    >
      {heading}
      <ChatPane
        chat={chat}
        composerId={ASSISTANT_COMPOSER_ID}
        variant="page"
        autoFocus
      />
      {draftPanel && !isLarge && (
        <Sheet open={drafts.open} onOpenChange={drafts.setOpen}>
          <SheetContent
            side="right"
            showCloseButton={false}
            aria-label={t("draftsTitle")}
            className="overflow-y-auto p-4"
          >
            {draftPanel}
          </SheetContent>
        </Sheet>
      )}
    </WorkspaceLayout>
  );
}
