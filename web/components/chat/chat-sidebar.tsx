import { Plus } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { WORKSPACE_SIDEBAR_PADDING } from "@/components/workspace-layout";
import type { ChatSearchAddress } from "@/lib/nav-path";
import { cn } from "@/lib/utils";
import { useMe } from "@/web/api/session";
import { ConversationList } from "./conversation-list";
import { MessageSearch } from "./message-search";
import { NewMessageDialog } from "./new-message-dialog";

/**
 * A new message, the search, and below them the conversations or, while
 * something is searched for, what was found. Only that part scrolls.
 */
export function ChatSidebar({
  selectedId,
  messageId,
  onOpen,
  search,
  onSearch,
}: {
  selectedId: string | null;
  /** The message the page was opened at. */
  messageId: string | null;
  /** Goes to a direct conversation that was started or found. */
  onOpen: (conversationId: string) => void;
  search: ChatSearchAddress | null;
  onSearch: (search: ChatSearchAddress | null) => void;
}) {
  const t = useTranslations("chat");
  // An administrator starts none as somebody else.
  const canStart = !(useMe()?.session.impersonated ?? false);
  const [isStarting, setIsStarting] = React.useState(false);
  return (
    <>
      {canStart && (
        <div className={cn(WORKSPACE_SIDEBAR_PADDING, "flex flex-col pb-3")}>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => setIsStarting(true)}
          >
            <Plus className="size-4" />
            {t("newMessage")}
          </Button>
          <NewMessageDialog
            open={isStarting}
            onOpenChange={setIsStarting}
            onOpen={onOpen}
          />
        </div>
      )}
      <MessageSearch
        search={search}
        messageId={messageId}
        onSearch={onSearch}
        className={canStart ? "pt-0" : undefined}
      >
        <div
          className={cn(
            WORKSPACE_SIDEBAR_PADDING,
            "min-h-0 flex-1 overflow-y-auto pt-0"
          )}
        >
          <ConversationList selectedId={selectedId} />
        </div>
      </MessageSearch>
    </>
  );
}
