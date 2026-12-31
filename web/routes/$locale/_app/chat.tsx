import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { chatConversationsQuery } from "@/web/api/chat";
import { ChatPage } from "@/web/components/chat/chat-page";
import { loaderQuery } from "@/web/query-client";
import { ChatPending } from "./-components/chat-pending";

// Team chat: one channel per project and one for everybody. `?c=` is the open
// conversation, `?m=` a message in it that the page opens at.
export const Route = createFileRoute("/$locale/_app/chat")({
  validateSearch: z.object({
    c: z.uuid().optional().catch(undefined),
    m: z.uuid().optional().catch(undefined),
  }),
  loader: ({ context: { queryClient } }) =>
    loaderQuery(queryClient, chatConversationsQuery()),
  pendingComponent: ChatPending,
  component: ChatRoute,
});

function ChatRoute() {
  const { c, m } = Route.useSearch();
  return <ChatPage conversationId={c ?? null} messageId={m ?? null} />;
}
