import { useSearch } from "@tanstack/react-router";
import { Skeleton } from "@/components/ui/skeleton";
import {
  WORKSPACE_SIDEBAR_PADDING,
  WorkspaceLayout,
} from "@/components/workspace-layout";
import { cn } from "@/lib/utils";
import { MessagesSkeleton } from "@/web/components/chat/message-list";

// On the page's own WorkspaceLayout, so the shell does not jump when the data
// arrives.
export function ChatPending() {
  const { c } = useSearch({ from: "/$locale/_app/chat" });
  return (
    <WorkspaceLayout
      pane={c ? "main" : "sidebar"}
      sidebar={
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col gap-1 overflow-hidden",
            WORKSPACE_SIDEBAR_PADDING
          )}
        >
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton
              key={`conversation-${i}`}
              data-slot="sidebar-skeleton-row"
              className="h-8 w-full"
            />
          ))}
        </div>
      }
    >
      <MessagesSkeleton />
    </WorkspaceLayout>
  );
}
