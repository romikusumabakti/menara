import { LoaderCircle } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { useActiveRuns } from "@/components/active-runs-provider";
import { Link, useRouter } from "@/i18n/navigation";
import { formatElapsed } from "@/lib/elapsed";
import { qualifiedEnvName, runHref } from "@/lib/nav-path";
import { HomeSection } from "./home-section";

export function RunningRail() {
  const t = useTranslations("homePage");
  const runs = useActiveRuns();
  const router = useRouter();
  const [now, setNow] = React.useState(() => Date.now());

  // Tick the elapsed time only while something is running.
  React.useEffect(() => {
    if (runs.length === 0) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [runs.length]);

  // A run that left the list has finished: refresh once so "Needs attention"
  // and "Jump back in" reflect its outcome without a manual reload.
  const previous = React.useRef<Set<string>>(new Set());
  React.useEffect(() => {
    const ids = new Set(runs.map((r) => r.id));
    const finished = [...previous.current].some((id) => !ids.has(id));
    previous.current = ids;
    if (finished) router.refresh({ includeRemote: true });
  }, [runs, router]);

  if (runs.length === 0) return null;

  return (
    <HomeSection
      icon={LoaderCircle}
      iconClassName="animate-spin text-primary"
      title={t("running.title")}
      count={runs.length}
    >
      <ul className="flex flex-col divide-y">
        {runs.map((run) => {
          const env = run.environment;
          const body = (
            <>
              <span className="w-full truncate text-sm" title={run.description}>
                {run.description}
              </span>
              <span className="w-full truncate text-xs text-muted-foreground">
                {env ? qualifiedEnvName(env.name, env.project.name) : "—"} ·{" "}
                <span className="tabular-nums">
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
                  className="flex w-full flex-col items-start px-3 py-2 text-left transition-colors hover:bg-accent/50 focus-visible:bg-accent/50"
                >
                  {body}
                </Link>
              ) : (
                <div className="flex w-full flex-col items-start px-3 py-2">
                  {body}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </HomeSection>
  );
}
