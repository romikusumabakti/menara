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
 * into view because of it (no show/hide loop). The holder is a child of the
 * scroller itself, right before the issue layout, so the bar spans the
 * scroller's whole width (both columns, past the layout's max-w-6xl) and
 * hides the app header's scroll shadow under one seam of its own (the header
 * is z-20 too; the bar paints over its shadow by coming later in the DOM);
 * the properties sidebar sticks under it. Its contents keep to the layout's
 * max-w-6xl, so on wide screens the buttons end where the issue does.
 * `-mb-6` takes back the scroller's gap-6 the holder would add before the
 * layout. The bar's negative margins reach across the scroller's side
 * padding. Sticky offsets count from the
 * scroller's content edge (inside its py-6), so `-top-6` puts the bar flush
 * with the scroller's top.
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
      className="sticky -top-6 z-20 -mb-6 h-0"
    >
      <div
        data-slot="issue-compact-bar"
        hidden={!shown}
        className="absolute inset-x-0 top-0 -mx-4 h-12 border-b bg-background px-4 sm:-mx-6 sm:px-6 @3xl/page:-mx-8 @3xl/page:px-8"
      >
        <div className="flex h-full w-full max-w-6xl items-center gap-2">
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
    </div>
  );
}
