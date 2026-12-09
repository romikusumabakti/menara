import * as React from "react";
import { useTranslations } from "use-intl";
import { useActiveRuns } from "@/components/active-runs-provider";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { Link } from "@/i18n/navigation";
import { formatElapsed } from "@/lib/elapsed";
import { qualifiedEnvName, runHref } from "@/lib/nav-path";

export function ActiveRunsIndicator() {
  const t = useTranslations("activeTasks");
  // Shared with the sidebar History badge via ActiveRunsProvider — one SSE
  // connection feeds both.
  const runs = useActiveRuns();
  const [open, setOpen] = React.useState(false);
  const [now, setNow] = React.useState(() => Date.now());

  // Tick the elapsed display once a second only while something is running.
  React.useEffect(() => {
    if (runs.length === 0) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [runs.length]);

  const count = runs.length;
  if (count === 0) return null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5 h-8 px-2"
            aria-label={t("trigger", { count })}
          />
        }
      >
        <Spinner className="text-primary" aria-hidden />
        <span className="text-xs font-medium tabular-nums">{count}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 gap-0 p-0">
        <div className="px-3 py-2 border-b">
          <p className="text-sm font-medium">{t("title")}</p>
          <p className="text-xs text-muted-foreground">
            {t("subtitle", { count })}
          </p>
        </div>
        <ul className="max-h-72 overflow-auto py-1">
          {runs.map((run) => {
            const env = run.environment;
            const body = (
              <>
                <Spinner
                  className="size-3.5 text-primary mt-0.5 shrink-0"
                  aria-hidden
                />
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-medium truncate">
                    {run.description}
                  </span>
                  <span className="block text-xs text-muted-foreground truncate">
                    {env ? qualifiedEnvName(env.name, env.project.name) : "—"} ·{" "}
                    {formatElapsed(run.runAt, now)}
                  </span>
                </span>
              </>
            );
            return (
              <li key={run.id}>
                {env ? (
                  // The run's page: its status and live log, with a URL.
                  <Link
                    href={runHref(`/${env.project.key}/${env.slug}`, run.id)}
                    onClick={() => setOpen(false)}
                    className="w-full px-3 py-2 hover:bg-muted/40 focus-visible:bg-muted/40 flex items-start gap-2 transition-colors"
                  >
                    {body}
                  </Link>
                ) : (
                  <div className="w-full px-3 py-2 flex items-start gap-2">
                    {body}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
