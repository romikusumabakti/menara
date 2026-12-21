import { MessageSquarePlus } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";

/**
 * The issue's compact bar, stuck to the top of the page's scroller
 * (#main-content) once the title has scrolled out of it: key, title, jumps to
 * the description and the comments, and Comment when the user may write.
 *
 * The sticky holder is zero-height and the bar is absolutely placed in it, so
 * showing the bar moves no content: the title it watches never shifts back
 * into view because of it (no show/hide loop). It is the first grid item of
 * the issue layout, sharing the main column's cell (`col-start-1 row-start-1`)
 * with the main column, so it adds no row and no gap. The bar covers only
 * that column from `lg` (the properties sidebar beside it sticks at the
 * scroller's top instead), and below `lg` the one column is the full width.
 * Its negative margins reach across the scroller's side padding on the left
 * (and on the right below `lg`). Sticky offsets count from the scroller's
 * content edge (inside its py-6), so `-top-6` puts the bar flush with the
 * scroller's top.
 */
export function IssueCompactHeader({
  watchRef,
  issueKey,
  title,
  commentCount,
  onJumpDescription,
  onJumpComments,
  onComment,
}: {
  /** The title row: the bar shows while it is above the scroller's top. */
  watchRef: React.RefObject<HTMLElement | null>;
  issueKey: string;
  title: string;
  commentCount: number;
  onJumpDescription: () => void;
  onJumpComments: () => void;
  /** Absent without `issue: write` (there is no composer). */
  onComment?: () => void;
}) {
  const t = useTranslations("issues");
  const [shown, setShown] = React.useState(false);

  React.useEffect(() => {
    const target = watchRef.current;
    if (!target || typeof IntersectionObserver === "undefined") return;
    // The page scrolls inside #main-content, not the document; looked up
    // after mount, when it exists.
    const root = document.getElementById("main-content");
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        const top = entry.rootBounds?.top ?? 0;
        // Out of view above the top, not below the bottom.
        setShown(
          !entry.isIntersecting && entry.boundingClientRect.bottom <= top
        );
      },
      { root }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [watchRef]);

  return (
    <div
      data-slot="issue-compact-header"
      className="sticky -top-6 z-20 col-start-1 row-start-1 h-0 self-start"
    >
      <div
        data-slot="issue-compact-bar"
        hidden={!shown}
        className="absolute inset-x-0 top-0 -mx-4 flex h-12 items-center gap-2 border-b bg-background px-4 sm:-mx-6 sm:px-6 lg:-mr-0 lg:-ml-8 lg:pl-8 lg:pr-4"
      >
        <span className="shrink-0 font-mono text-sm text-muted-foreground">
          {issueKey}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {title}
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="hidden sm:inline-flex"
          onClick={onJumpDescription}
        >
          {t("jumpDescription")}
        </Button>
        <Button size="sm" variant="ghost" onClick={onJumpComments}>
          {t("jumpComments", { count: commentCount })}
        </Button>
        {onComment ? (
          <Button
            size="sm"
            variant="outline"
            // Apart from the composer's own "Comment" (post) button.
            aria-label={t("writeComment")}
            onClick={onComment}
          >
            <MessageSquarePlus data-icon="inline-start" />
            {t("addComment")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
