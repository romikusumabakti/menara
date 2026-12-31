import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** The parts of a workspace page. */
type WorkspacePane = "sidebar" | "main" | "aside";

/**
 * The sidebar's inset, one for every workspace page (and its skeleton), so
 * its buttons and search field sit in the same place on each.
 */
export const WORKSPACE_SIDEBAR_PADDING = "px-3 py-4";

// Shared shell for the workspace pages (Knowledge, Assistant): a left sidebar,
// the main column and an optional right aside, filling the viewport below the
// app header and canceling the page padding.
export function WorkspaceLayout({
  sidebar,
  aside,
  children,
  pane,
  className,
}: {
  sidebar: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  /**
   * Where the columns do not fit side by side, show only this one, over the
   * whole height, instead of stacking them; the aside replaces the main
   * column until all three fit (`@5xl/page`). The page offers the way between
   * them. The others stay mounted.
   */
  pane?: WorkspacePane;
  className?: string;
}) {
  const alone = (part: WorkspacePane) =>
    pane &&
    (pane === part
      ? "min-h-0 flex-1 border-0 @3xl/page:flex-none"
      : "@max-3xl/page:hidden");
  return (
    <div
      className={cn(
        "-mx-4 -my-6 flex h-[calc(100svh-3.5rem)] flex-col overflow-hidden sm:-mx-6 @3xl/page:-mx-8 @3xl/page:flex-row",
        className
      )}
    >
      <aside
        className={cn(
          "flex shrink-0 flex-col border-b @3xl/page:h-full @3xl/page:w-64 @3xl/page:border-b-0 @3xl/page:border-e",
          alone("sidebar")
        )}
      >
        {sidebar}
      </aside>
      <main
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
          pane === "sidebar" && "@max-3xl/page:hidden",
          pane === "aside" && "@max-5xl/page:hidden"
        )}
      >
        {children}
      </main>
      {aside && (
        <aside
          className={cn(
            "flex shrink-0 flex-col border-t @3xl/page:h-full @3xl/page:w-96 @3xl/page:border-s @3xl/page:border-t-0",
            alone("aside"),
            // Three columns need more room: until then it is in the main
            // column's place.
            pane === "aside" &&
              "@3xl/page:w-auto @3xl/page:flex-1 @3xl/page:border-s-0 @5xl/page:w-96 @5xl/page:flex-none @5xl/page:border-s"
          )}
        >
          {aside}
        </aside>
      )}
    </div>
  );
}
