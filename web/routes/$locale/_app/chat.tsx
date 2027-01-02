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
// `?q=` is a search, shown in place of the conversations, `?in=` the one
// conversation and `?from=` the one person it is about.
export const Route = createFileRoute("/$locale/_app/chat")({
  validateSearch: z.object({
    c: z
      .union([z.uuid(), z.literal(CHAT_THREADS)])
      .optional()
      .catch(undefined),
    t: z.uuid().optional().catch(undefined),
    m: z.uuid().optional().catch(undefined),
    q: z.string().optional().catch(undefined),
    in: z.uuid().optional().catch(undefined),
    from: z.uuid().optional().catch(undefined),
  }),
  loader: ({ context: { queryClient } }) =>
    loaderQuery(queryClient, chatConversationsQuery()),
  pendingComponent: ChatPending,
  component: ChatRoute,
});

function ChatRoute() {
  const { c, t, m, q, in: conversationId, from } = Route.useSearch();
  return (
    <ChatPage
      conversationId={c ?? null}
      threadId={t ?? null}
      messageId={m ?? null}
      search={
        q?.trim()
          ? {
              q: q.trim(),
              conversationId: conversationId ?? null,
              authorId: from ?? null,
            }
          : null
      }
    />
  );
}
