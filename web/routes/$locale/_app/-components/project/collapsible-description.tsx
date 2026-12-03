import * as React from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { scrollBehavior } from "@/lib/scroll-behavior";
import { cn } from "@/lib/utils";

/** Rendered height (px) above which a description starts collapsed. */
export const DESCRIPTION_COLLAPSE_PX = 480;

/**
 * A description taller than DESCRIPTION_COLLAPSE_PX shows its first 480px
 * under a fade, with Show more / Show less. The height is measured on the
 * inner content (a ResizeObserver), never on the clipped box, so collapsing
 * does not change what is measured — no measure → state → resize loop. It
 * never collapses under the caret: focus moving into it opens it, and so does
 * growing past the limit while focus is inside (typing). Show less brings the
 * toggle back into view.
 */
export function CollapsibleDescription({
  children,
}: {
  children: React.ReactNode;
}) {
  const t = useTranslations("issues");
  const clipRef = React.useRef<HTMLDivElement>(null);
  const toggleRef = React.useRef<HTMLButtonElement>(null);
  const scrollToToggleRef = React.useRef(false);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const clipId = React.useId();
  const [tall, setTall] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);

  React.useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const height =
        entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
      const isTall = height > DESCRIPTION_COLLAPSE_PX;
      // Booleans: React skips the render when they are unchanged.
      setTall(isTall);
      if (isTall && clipRef.current?.contains(document.activeElement)) {
        setExpanded(true);
      }
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const collapsed = tall && !expanded;

  // Editing opens it: a caret never lands under the fade.
  React.useEffect(() => {
    const clip = clipRef.current;
    if (!clip || !collapsed) return;
    const open = () => setExpanded(true);
    clip.addEventListener("focusin", open);
    return () => clip.removeEventListener("focusin", open);
  }, [collapsed]);

  // After Show less the text above shrank: bring the toggle back into view.
  React.useEffect(() => {
    if (expanded || !scrollToToggleRef.current) return;
    scrollToToggleRef.current = false;
    toggleRef.current?.scrollIntoView({
      block: "nearest",
      behavior: scrollBehavior(),
    });
  }, [expanded]);

  return (
    <div className="flex flex-col gap-1">
      <div
        ref={clipRef}
        id={clipId}
        data-slot="description-clip"
        className={cn("relative", collapsed && "max-h-[480px] overflow-hidden")}
      >
        <div ref={contentRef} data-slot="description-content">
          {children}
        </div>
        {collapsed ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-linear-to-t from-background to-transparent"
          />
        ) : null}
      </div>
      {tall ? (
        <div>
          <Button
            ref={toggleRef}
            size="sm"
            variant="ghost"
            aria-expanded={expanded}
            aria-controls={clipId}
            onClick={() => {
              scrollToToggleRef.current = expanded;
              setExpanded(!expanded);
            }}
          >
            {expanded ? t("showLess") : t("showMore")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
