import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { CHAT_THREADS } from "@/lib/nav-path";
import { chatConversationsQuery } from "@/web/api/chat";
import { ChatPage } from "@/web/components/chat/chat-page";
import { loaderQuery } from "@/web/query-client";
import { ChatPending } from "./-components/chat-pending";

// Team chat: one channel per project and one for everybody. `?c=` is the open
// conversation or the list of followed threads, `?t=` a thread beside it (its
// first message), `?m=` a message to open at: in the thread, if there is one.
export const Route = createFileRoute("/$locale/_app/chat")({
  validateSearch: z.object({
    c: z
      .union([z.uuid(), z.literal(CHAT_THREADS)])
      .optional()
      .catch(undefined),
    t: z.uuid().optional().catch(undefined),
    m: z.uuid().optional().catch(undefined),
  }),
  loader: ({ context: { queryClient } }) =>
    loaderQuery(queryClient, chatConversationsQuery()),
  pendingComponent: ChatPending,
  component: ChatRoute,
});

function ChatRoute() {
  const { c, t, m } = Route.useSearch();
  return (
    <ChatPage
      conversationId={c ?? null}
      threadId={t ?? null}
      messageId={m ?? null}
    />
  );
}
