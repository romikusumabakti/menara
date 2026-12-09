import { ExternalLink } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { LogContent, parseLogLine } from "@/lib/log-render";
import { cn } from "@/lib/utils";

// How close to the end (px) still counts as following the tail.
const FOLLOW_SLACK_PX = 24;

/**
 * A CI step's log as Woodpecker answered it (the last lines; `truncated`
 * when it was cut), verbatim with ANSI colors and error/warning lines
 * tinted like the service log viewer. Scrolled to the end on open, and kept
 * there while new lines arrive unless the reader has scrolled up.
 */
export function PipelineLog({
  lines,
  truncated,
  url,
  label,
}: {
  lines: string[];
  truncated: boolean;
  // The pipeline in Woodpecker, for the whole log when this one is cut.
  url?: string | null;
  // The log region's accessible name.
  label?: string;
}) {
  const t = useTranslations("deploys.ci");
  const tDeploys = useTranslations("deploys");
  const parsed = React.useMemo(() => lines.map(parseLogLine), [lines]);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const followRef = React.useRef(true);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when lines arrive.
  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && followRef.current) el.scrollTop = el.scrollHeight;
  }, [parsed]);

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    followRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
  }

  return (
    <div
      data-slot="pipeline-log"
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border bg-background"
    >
      {truncated && (
        <p
          data-slot="pipeline-log-truncated"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        >
          <span>{t("logTruncated", { count: lines.length })}</span>
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              {t("openInWoodpecker")}
              <span className="sr-only"> {tDeploys("opensInNewTab")}</span>
            </a>
          )}
        </p>
      )}
      <div
        ref={scrollRef}
        role="log"
        // Build output reads left to right in every locale.
        dir="ltr"
        aria-label={label}
        // A scrollable region is reachable from the keyboard.
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scroll container.
        tabIndex={0}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-auto py-1 font-mono text-xs leading-relaxed outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        {parsed.length === 0 ? (
          <p className="px-3 py-2 text-muted-foreground italic">
            {t("logEmpty")}
          </p>
        ) : (
          parsed.map((line, index) => (
            <div
              // A tail of a log: lines repeat, and the position is the line.
              key={index}
              data-slot="pipeline-log-line"
              data-level={line.level ?? undefined}
              className={cn(
                "border-s-2 border-transparent px-3 py-px break-all whitespace-pre-wrap",
                line.level === "error" &&
                  "border-s-destructive/60 bg-destructive/5",
                line.level === "warn" && "border-s-amber-500/60 bg-amber-500/5"
              )}
            >
              <LogContent parsed={line} pretty={false} />
            </div>
          ))
        )}
      </div>
    </div>
  );
}
