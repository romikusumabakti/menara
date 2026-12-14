import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useRunSnapshots } from "@/components/active-runs-provider";
import { BackupFileName } from "@/components/backup-file-name";
import { useRunErrorText } from "@/hooks/use-run-error-text";
import { useParams, useRouter } from "@/i18n/navigation";
import { runHref } from "@/lib/nav-path";
import { getRunQuery } from "@/web/api/runs";

/** A run a page just started, as its toast shows it. */
export type StartedRun = {
  id: string;
  title: string;
  /** `/KEY/slug`: the run's page is under its History. */
  envPath: string;
  /** What the page refreshed when the run ended; refetched then. */
  invalidate: QueryKey[];
};

type RunToast = (run: StartedRun) => void;

const RUN_READS: QueryKey = ["runs"];

// The run read's 404 (an ApiError, web/api/client.ts).
const isNotFound = (error: unknown) =>
  error instanceof Error &&
  "status" in error &&
  (error as { status: unknown }).status === 404;

const RunToastsContext = React.createContext<RunToast | null>(null);

/**
 * Turns started runs into toasts that follow them to the end. A run shows a
 * loading toast with View log; when a running-list snapshot received after it
 * started no longer lists it (the run row exists before the start request
 * returns, so even a run shorter than the 2 s list poll is caught), its final
 * state is read once and the same toast turns into success or error. The
 * snapshots come from ActiveRunsProvider's one stream: no EventSource or
 * polling per run. Mounted in the shell, so a run started on a page the user
 * has since left still ends its toast and refreshes `invalidate`.
 */
export function RunToastsProvider({ children }: { children: React.ReactNode }) {
  const t = useTranslations("liveTask");
  const runErrorText = useRunErrorText();
  const router = useRouter();
  const queryClient = useQueryClient();
  const subscribe = useRunSnapshots();
  const watched = React.useRef(new Map<string, StartedRun>());
  const reading = React.useRef(new Set<string>());

  // Read through a ref so the subscription and runToast stay stable while
  // the locale's strings or the router change.
  const latest = React.useRef({ t, runErrorText, router, queryClient });
  React.useLayoutEffect(() => {
    latest.current = { t, runErrorText, router, queryClient };
  });

  const action = React.useCallback(
    (run: StartedRun) => ({
      label: latest.current.t("viewLog"),
      onClick: () => latest.current.router.push(runHref(run.envPath, run.id)),
    }),
    []
  );

  const settle = React.useCallback(
    async (run: StartedRun) => {
      const { t, runErrorText, queryClient } = latest.current;
      reading.current.add(run.id);
      try {
        const final = await queryClient.fetchQuery({
          ...getRunQuery(run.id),
          staleTime: 0,
        });
        // The snapshot was computed before the run row existed: still going,
        // the next snapshot decides.
        if (final.status === "started") return;
        if (final.status === "failed") {
          toast.error(run.title, {
            id: run.id,
            description: runErrorText(final) || undefined,
            action: action(run),
          });
        } else {
          toast.success(run.title, {
            id: run.id,
            description: final.backupFile ? (
              <BackupFileName file={final.backupFile} />
            ) : undefined,
            // Time to copy the file name (hovering also pauses it).
            duration: final.backupFile ? 15_000 : undefined,
            action: action(run),
          });
        }
      } catch (error) {
        // Offline or a server error: keep watching, the next frame retries.
        if (!isNotFound(error)) return;
        // The run is gone (with its environment): its outcome is unknown, so
        // the toast just stops spinning.
        toast(run.title, {
          id: run.id,
          description: t("outcomeUnknown"),
          action: action(run),
        });
      } finally {
        reading.current.delete(run.id);
      }
      watched.current.delete(run.id);
      // Every run's end changes the run reads (History, the KPIs, activity).
      await Promise.all(
        [RUN_READS, ...run.invalidate].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey })
        )
      );
    },
    [action]
  );

  // The ids the last snapshot reported as just finished: a run that ended
  // before its start request returned is settled as soon as it registers.
  const lastFinished = React.useRef(new Set<string>());

  React.useEffect(
    () =>
      subscribe(({ running, recentlyFinished }) => {
        lastFinished.current = new Set(recentlyFinished);
        if (watched.current.size === 0) return;
        const runningIds = new Set(running.map((r) => r.id));
        for (const run of watched.current.values()) {
          if (reading.current.has(run.id)) continue;
          if (lastFinished.current.has(run.id) || !runningIds.has(run.id)) {
            void settle(run);
          }
        }
      }),
    [subscribe, settle]
  );

  const runToast = React.useCallback<RunToast>(
    (run) => {
      watched.current.set(run.id, run);
      toast.loading(run.title, { id: run.id, action: action(run) });
      if (lastFinished.current.has(run.id)) void settle(run);
    },
    [action, settle]
  );

  return (
    <RunToastsContext.Provider value={runToast}>
      {children}
    </RunToastsContext.Provider>
  );
}

/** Show a started run's toast and follow it to the end (RunToastsProvider). */
export function useRunToast(): RunToast {
  const runToast = React.useContext(RunToastsContext);
  if (!runToast) {
    throw new Error("useRunToast needs a RunToastsProvider above it");
  }
  return runToast;
}

/** `/KEY/slug` of the environment route the component is rendered under. */
export function useEnvPath(): string {
  const params = useParams() as { projectKey?: string; envSlug?: string };
  return `/${params.projectKey ?? ""}/${params.envSlug ?? ""}`;
}
