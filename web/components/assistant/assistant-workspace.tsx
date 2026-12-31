import { useTranslations } from "use-intl";
import {
  WORKSPACE_SIDEBAR_PADDING,
  WorkspaceLayout,
} from "@/components/workspace-layout";
import { useContainerMin } from "@/hooks/use-container-width";
import type { QuestionContextInput } from "@/lib/assistant/context";
import { cn } from "@/lib/utils";
import { AssistantGate } from "./assistant-gate";
import { ASSISTANT_COMPOSER_ID } from "./assistant-panel-provider";
import { ChatPane } from "./chat-pane";
import { ConversationList } from "./conversation-list";
import { DraftPanel, DraftsSheet } from "./draft-panel";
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
  const chat = useAssistantChat({
    conversationId,
    onConversationChange: (id) => onConversationChange?.(id),
    initialContext,
  });
  const { conversationId: selectedId, drafts } = chat;
  // As WorkspaceLayout: from here its columns sit side by side.
  const isLarge = useContainerMin(48);

  const draftPanel = chat.chatOpen && selectedId && (
    <DraftPanel
      conversationId={selectedId}
      selectedId={drafts.selectedId}
      onClose={() => drafts.setOpen(false)}
    />
  );

  return (
    <AssistantGate>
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
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              {draftPanel}
            </div>
          ) : undefined
        }
      >
        <h1 className="sr-only">{t("title")}</h1>
        <ChatPane
          chat={chat}
          composerId={ASSISTANT_COMPOSER_ID}
          variant="page"
          autoFocus
        />
        {!isLarge && <DraftsSheet chat={chat} />}
      </WorkspaceLayout>
    </AssistantGate>
  );
}
