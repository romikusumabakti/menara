import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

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
  className,
}: {
  sidebar: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "-mx-4 -my-6 flex h-[calc(100svh-3.5rem)] flex-col overflow-hidden sm:-mx-6 @3xl/page:-mx-8 @3xl/page:flex-row",
        className
      )}
    >
      <aside className="flex shrink-0 flex-col border-b @3xl/page:h-full @3xl/page:w-64 @3xl/page:border-b-0 @3xl/page:border-e">
        {sidebar}
      </aside>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {children}
      </main>
      {aside && (
        <aside className="flex shrink-0 flex-col border-t @3xl/page:h-full @3xl/page:w-96 @3xl/page:border-s @3xl/page:border-t-0">
          {aside}
        </aside>
      )}
    </div>
  );
}
