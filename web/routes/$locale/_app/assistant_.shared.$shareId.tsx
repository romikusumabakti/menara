import type { QueryClient } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { uuidSchema } from "@/lib/validation";
import { getAllowanceQuery } from "@/web/api/assistant";
import { getSharedChatQuery } from "@/web/api/assistant-shares";
import { ApiError } from "@/web/api/client";
import { listEnvironmentsQuery } from "@/web/api/environments";
import { listProjectsQuery } from "@/web/api/project-catalog";
import { SharedChat } from "@/web/components/assistant/shared-chat";
import { orNotFound } from "@/web/project-guard";
import { loaderQuery } from "@/web/query-client";
import { AssistantPending } from "./-components/assistant-pending";

/** Whether the assistant is there for the caller, by what the server says now. */
async function isAvailable(queryClient: QueryClient): Promise<boolean> {
  const [allowance, projects] = await Promise.all([
    queryClient.query({ ...getAllowanceQuery(), staleTime: 0 }),
    queryClient.query({ ...listProjectsQuery(), staleTime: 0 }),
  ]);
  return allowance.enabled && projects.length > 0;
}

// `assistant_`: not nested under the Assistant's page. A frozen copy of a chat
// that a colleague shared with the caller, read only; a 404 for anyone else.
export const Route = createFileRoute(
  "/$locale/_app/assistant_/shared/$shareId"
)({
  beforeLoad: ({ params: { shareId } }) => {
    if (!uuidSchema.safeParse(shareId).success) throw notFound();
  },
  loader: async ({ params: { shareId }, context: { queryClient } }) => {
    const [allowance, projects] = await Promise.all([
      loaderQuery(queryClient, getAllowanceQuery()),
      loaderQuery(queryClient, listProjectsQuery()),
      loaderQuery(queryClient, listEnvironmentsQuery()),
    ]);
    // The page says why the assistant is not there; no share opens then. What
    // was cached may be from before it was switched on.
    if (
      (!allowance.enabled || projects.length === 0) &&
      !(await isAvailable(queryClient))
    ) {
      return;
    }
    try {
      await orNotFound(queryClient.query(getSharedChatQuery(shareId)));
    } catch (error) {
      // Refused by the assistant's own gate: what was read above is old.
      const gated =
        error instanceof ApiError &&
        (error.code === "assistant.not_configured" || error.status === 403);
      if (!gated || (await isAvailable(queryClient))) throw error;
    }
  },
  pendingComponent: () => <AssistantPending shared />,
  component: SharedChatRoute,
});

function SharedChatRoute() {
  return <SharedChat shareId={Route.useParams().shareId} />;
}
