import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { chatConversationsQuery } from "@/web/api/chat";

type Favorite = {
  environmentId: string;
  name: string;
  slug: string;
  projectKey: string;
  projectName: string;
  kind: string;
  favoritedAt: string;
};

/** A starred environment as the favorites endpoint returns it (ACME fixtures). */
export function favorite(
  environmentId: string,
  over: Partial<Favorite> = {}
): Favorite {
  return {
    environmentId,
    name: "ACME Dev",
    slug: "dev",
    projectKey: "ACME",
    projectName: "ACME",
    kind: "dev",
    favoritedAt: "2026-12-01T10:00:00.000Z",
    ...over,
  };
}

/**
 * A query client that already holds the caller's favorites and chat channels,
 * so components that read them render without a network request (stale time is
 * infinite).
 */
export function favoritesClient(
  favorites: Favorite[] = [],
  conversations: ChatConversationSummary[] = []
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(["environments", "favorites"], favorites);
  client.setQueryData(chatConversationsQuery().queryKey, conversations);
  return client;
}

export function WithFavorites({
  favorites,
  conversations,
  children,
}: {
  favorites?: Favorite[];
  conversations?: ChatConversationSummary[];
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={favoritesClient(favorites, conversations)}>
      {children}
    </QueryClientProvider>
  );
}
