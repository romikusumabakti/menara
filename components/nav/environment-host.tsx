import { ArrowUpRight } from "lucide-react";
import { useTranslations } from "use-intl";
import { cn } from "@/lib/utils";

/** The host (with any port) of an environment's URL, or null when it has no
 * URL or the URL does not parse. */
export function urlHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

// An environment's address (the host of its URL) as muted monospace secondary
// text, placed beside its name. Renders nothing when there is no parseable URL.
// Not lifted above a stretched row link: plain text must let clicks through
// to the row (the row link's target is the environment anyway).
export function EnvironmentHost({
  url,
  className,
}: {
  url: string | null | undefined;
  className?: string;
}) {
  const host = urlHost(url);
  if (!host) return null;
  return (
    <span
      title={host}
      className={cn(
        "min-w-0 truncate font-mono text-sm text-muted-foreground",
        className
      )}
    >
      {host}
    </span>
  );
}

const HTTP_URL = /^https?:\/\//i;

/**
 * An environment's host as a link to its URL, opened in a new tab, with a
 * trailing ↗ marking it as external. Renders nothing without an http(s) URL
 * with a parseable host. Lifted above a stretched row link (z-10) so it keeps
 * its own click; the focus ring is drawn on the link itself.
 */
export function EnvironmentHostLink({
  url,
  className,
}: {
  url: string | null | undefined;
  className?: string;
}) {
  const t = useTranslations("common");
  const host = urlHost(url);
  // Defense in depth: never render another scheme (e.g. `javascript:`) as a link.
  if (!url || !host || !HTTP_URL.test(url)) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={url}
      aria-label={t("openUrlInNewTab", { url })}
      onClick={(e) => e.stopPropagation()}
      className={cn(
        "relative z-10 inline-flex min-w-0 items-center gap-0.5 rounded-sm font-mono text-sm text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className
      )}
    >
      <span className="min-w-0 truncate">{host}</span>
      <ArrowUpRight aria-hidden className="size-3.5 shrink-0" />
    </a>
  );
}
