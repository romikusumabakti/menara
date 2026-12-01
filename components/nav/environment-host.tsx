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
