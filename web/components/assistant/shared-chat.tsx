import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { RelativeTime } from "@/components/relative-time";
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import {
  WORKSPACE_SIDEBAR_PADDING,
  WorkspaceLayout,
} from "@/components/workspace-layout";
import { notFound, useRouter } from "@/i18n/navigation";
import { cn } from "@/lib/utils";
import {
  getSharedChatQuery,
  type SharedChatMessage,
  sharedFileUrl,
} from "@/web/api/assistant-shares";
import { ApiError } from "@/web/api/client";
import { listEnvironmentsQuery } from "@/web/api/environments";
import { AssistantGate } from "./assistant-gate";
import { ASSISTANT_PATH } from "./assistant-panel-provider";
import { composerDrafts, useDraftUser } from "./composer-drafts";
import { ConversationList } from "./conversation-list";
import { FileUrlProvider } from "./file-url";
import { MessageView, type ShownMessage } from "./message-view";
import { isProjectBranches, ownEnvironmentOf } from "./question-context";

/** A message of the copy as the thread shows one of a chat. */
function shownMessage({
  stopped,
  attachmentCount,
  ...message
}: SharedChatMessage): ShownMessage {
  return {
    ...message,
    // The only reason a copy keeps.
    errorCode: stopped ? "assistant.stopped" : null,
    // Only counted: the copy does not say which they were.
    attachmentIds: Array<string>(attachmentCount).fill(""),
    rating: null,
  };
}

/**
 * The page of a chat shared with the caller (or their own): the Assistant's
 * chat list beside the copy, which is only read. One that is not open to the
 * caller, or no longer, is the page's 404.
 */
export function SharedChat({ shareId }: { shareId: string }) {
  return (
    <AssistantGate>
      <SharedChatPage shareId={shareId} />
    </AssistantGate>
  );
}

function SharedChatPage({ shareId }: { shareId: string }) {
  const { data: chat, error } = useSuspenseQuery(getSharedChatQuery(shareId));
  // Taken back, or access was lost, since it was read.
  if (error instanceof ApiError && error.status === 404) notFound();

  const t = useTranslations("assistant");
  const router = useRouter();
  const userId = useDraftUser();
  const title = chat.title || t("untitled");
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
            selectedId={null}
            selectedSharedId={shareId}
            onSelect={(id) => void router.push(`${ASSISTANT_PATH}?c=${id}`)}
            onNew={() => void router.push(ASSISTANT_PATH)}
            onDeleted={(id) => {
              // Its unsent text and uploads go with it, as on the
              // Assistant's page.
              if (!userId) return;
              composerDrafts.forgetCreated(id);
              composerDrafts.drop(id);
            }}
          />
        </div>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4 px-4 py-6 sm:px-6 @3xl/page:px-8">
        <div className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-1">
          <h1
            title={title}
            className="line-clamp-2 text-2xl font-semibold tracking-tight break-words"
          >
            <bdi>{title}</bdi>
          </h1>
          <p className="text-sm text-muted-foreground">
            {t.rich("sharedBy", {
              name: chat.owner,
              user: (name) => <bdi>{name}</bdi>,
              date: () => <RelativeTime date={chat.copiedAt} />,
            })}
          </p>
        </div>
        <FileUrlProvider urlOf={sharedFileUrl}>
          <SharedThread
            key={shareId}
            messages={chat.messages.map(shownMessage)}
          />
        </FileUrlProvider>
      </div>
    </WorkspaceLayout>
  );
}

/** The copy's messages in their own scroll area, read from the start. */
function SharedThread({ messages }: { messages: ShownMessage[] }) {
  const t = useTranslations("assistant");
  // Only what the app shell already loaded, as in a chat.
  const environments =
    useQuery({ ...listEnvironmentsQuery(), enabled: false }).data ?? [];
  return (
    <MessageScrollerProvider defaultScrollPosition="start">
      <MessageScroller className="h-auto flex-1">
        <MessageScrollerViewport aria-label={t("thread")}>
          <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-6">
            {messages.map((message, index) => {
              const question = messages
                .slice(0, index)
                .findLast((m) => m.role === "user");
              return (
                <MessageScrollerItem
                  key={message.id}
                  messageId={message.id}
                  // As in a chat: the stock `content-visibility: auto` also
                  // cuts the focus rings at the message's edge.
                  className="[content-visibility:visible]"
                >
                  <MessageView
                    message={message}
                    isLast={index === messages.length - 1}
                    failedText={t("answerUnfinished")}
                    projectBranches={isProjectBranches(question)}
                    ownEnvironment={ownEnvironmentOf(question, environments)}
                  />
                </MessageScrollerItem>
              );
            })}
          </MessageScrollerContent>
        </MessageScrollerViewport>
      </MessageScroller>
    </MessageScrollerProvider>
  );
}
