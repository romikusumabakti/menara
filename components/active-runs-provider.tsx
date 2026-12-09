import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ActiveRun } from "@/web/api/runs";

// The currently-running runs, streamed from /api/runs/running/stream. Two
// consumers need this list — the header indicator and the sidebar History
// badge — and each opening its own EventSource would double the long-lived
// connections per tab (the server holds one poll loop per connection). One
// provider in the shell keeps it at a single stream no matter how many
// consumers appear.
const ActiveRunsContext = createContext<ActiveRun[]>([]);

/**
 * One frame of the stream: the running list (newest 10) and the ids of runs
 * that finished in the last 30 s. A run shorter than one poll never shows up
 * in `running`, but its id in `recentlyFinished` still produces a frame.
 */
export type RunningSnapshot = {
  running: ActiveRun[];
  recentlyFinished: string[];
};

/** Called with every snapshot as it arrives. */
export type RunSnapshotListener = (snapshot: RunningSnapshot) => void;
type SubscribeToSnapshots = (listener: RunSnapshotListener) => () => void;

// Snapshots as events rather than state, for consumers that care about each
// arrival, not just the latest list: the run toasts read a run's id in
// `recentlyFinished`, or "a snapshot received after the run started no longer
// lists it", as "the run ended".
const RunSnapshotsContext = createContext<SubscribeToSnapshots>(() => () => {});

export function ActiveRunsProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [runs, setRuns] = useState<ActiveRun[]>([]);
  const listeners = useRef(new Set<RunSnapshotListener>());
  const subscribe = useCallback<SubscribeToSnapshots>((listener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);

  // EventSource auto-reconnects on transient errors and after the server's
  // 10-minute max-duration close.
  useEffect(() => {
    const es = new EventSource("/api/runs/running/stream");

    es.addEventListener("snapshot", (ev) => {
      let data: RunningSnapshot;
      try {
        data = JSON.parse((ev as MessageEvent).data) as RunningSnapshot;
      } catch {
        return; // ignore malformed frame
      }
      if (!Array.isArray(data?.running)) return;
      setRuns(data.running);
      for (const listener of listeners.current) listener(data);
    });

    return () => {
      es.close();
    };
  }, []);

  return (
    <RunSnapshotsContext.Provider value={subscribe}>
      <ActiveRunsContext.Provider value={runs}>
        {children}
      </ActiveRunsContext.Provider>
    </RunSnapshotsContext.Provider>
  );
}

export function useActiveRuns(): ActiveRun[] {
  return useContext(ActiveRunsContext);
}

/** Subscribe to each running-list snapshot; returns the unsubscribe. */
export function useRunSnapshots(): SubscribeToSnapshots {
  return useContext(RunSnapshotsContext);
}

/** How many runs are in flight for one environment. 0 when none. */
export function useActiveRunCount(environmentId: string | null): number {
  const runs = useActiveRuns();
  if (!environmentId) return 0;
  return runs.filter((run) => run.environmentId === environmentId).length;
}
