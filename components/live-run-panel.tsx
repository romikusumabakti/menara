import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleExclamationPoint,
  RotateCcw,
  Terminal,
  X,
} from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { TooltipHint } from "@/components/ui/tooltip";
import { useRunErrorText } from "@/hooks/use-run-error-text";
import { cn } from "@/lib/utils";

type TaskStatus = "started" | "success" | "failed";

type RunSnapshot = {
  id: string;
  description: string;
  status: TaskStatus;
  output: string;
  errorMessage: string | null;
  errorCode: string | null;
  errorParams: Record<string, unknown> | null;
  runAt: string;
  completedAt: string | null;
};

type Props = {
  runId: string;
  // Optional: keeps the panel mounted by parent so it can be dismissed.
  onDismiss?: () => void;
  // Fires once when the run transitions into success — handy for parents
  // that want to surface a result (e.g. copy generated filename to clipboard).
  onSuccess?: (snapshot: RunSnapshot) => void;
  // Fires once when the stream reports the run finished (success or
  // failure), including a run that had already finished when it opened.
  onSettled?: (snapshot: RunSnapshot) => void;
  // When set, a Retry button is shown on failure. The parent re-triggers the
  // original operation (it owns the action + its params, not this panel).
  onRetry?: () => void;
  // Drops the description/elapsed/status row: the run page's own header
  // already carries them, so the card shows only the log (GitHub Actions'
  // job page shape).
  hideHeader?: boolean;
};

// Last non-empty output line, stripped of its `[timestamp]` prefix — used as a
// human-readable "current step" while the run runs.
function lastStep(output: string | undefined): string | null {
  if (!output) return null;
  const lines = output.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (line) return line.replace(/^\[[^\]]*\]\s*/, "");
  }
  return null;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  return `${m}m ${rs}s`;
}

export function LiveRunPanel({
  runId,
  onDismiss,
  onSuccess,
  onSettled,
  onRetry,
  hideHeader = false,
}: Props) {
  const t = useTranslations("liveTask");
  const runErrorText = useRunErrorText();
  const [snapshot, setSnapshot] = React.useState<RunSnapshot | null>(null);
  const [streamError, setStreamError] = React.useState<string | null>(null);
  const [reconnecting, setReconnecting] = React.useState(false);
  const [logsOpen, setLogsOpen] = React.useState(true);
  const logRef = React.useRef<HTMLPreElement>(null);
  const userScrolledRef = React.useRef(false);
  const [now, setNow] = React.useState(() => Date.now());

  // Tick every second so the elapsed counter advances while running. Stop the
  // ticker once the run is in a terminal state to avoid wasted renders.
  React.useEffect(() => {
    if (snapshot && snapshot.status !== "started") return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [snapshot]);

  // Track latest snapshot via ref so the EventSource error handler can read it
  // without forcing the effect to re-subscribe whenever it changes.
  const snapshotRef = React.useRef(snapshot);
  React.useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  // Latest onSuccess via ref so the EventSource effect doesn't have to
  // re-subscribe whenever the parent passes a fresh callback reference.
  const onSuccessRef = React.useRef(onSuccess);
  React.useEffect(() => {
    onSuccessRef.current = onSuccess;
  }, [onSuccess]);
  const onSettledRef = React.useRef(onSettled);
  React.useEffect(() => {
    onSettledRef.current = onSettled;
  }, [onSettled]);
  // Same treatment for the translator: `useTranslations` can hand back a fresh
  // `t` reference on re-render (e.g. after a parent's router.refresh()). If the
  // EventSource effect depended on `t`, it would re-subscribe and reset
  // successFiredRef, replaying the final snapshot and re-firing onSuccess — an
  // infinite refresh↔re-subscribe loop when onSuccess itself calls refresh.
  const tRef = React.useRef(t);
  React.useEffect(() => {
    tRef.current = t;
  }, [t]);
  // Guard against firing the callback twice if the server replays the final
  // snapshot (e.g. on resume after a transient disconnect).
  const successFiredRef = React.useRef(false);

  React.useEffect(() => {
    setSnapshot(null);
    setStreamError(null);
    setReconnecting(false);
    successFiredRef.current = false;
    const es = new EventSource(`/api/runs/${runId}/stream`);

    es.addEventListener("snapshot", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as RunSnapshot;
        // A frame arrived — any prior transient reconnect has resolved.
        setReconnecting(false);
        setSnapshot(data);
        if (
          data.status === "success" &&
          !successFiredRef.current &&
          onSuccessRef.current
        ) {
          successFiredRef.current = true;
          onSuccessRef.current(data);
        }
        if (data.status !== "started") {
          es.close();
          onSettledRef.current?.(data);
        }
      } catch {
        /* ignore malformed frame */
      }
    });

    es.addEventListener("not-found", () => {
      setStreamError(tRef.current("notFound"));
      es.close();
    });

    es.addEventListener("timeout", () => {
      es.close();
    });

    es.onerror = () => {
      // EventSource auto-reconnects on transient errors. Surface a soft
      // "reconnecting" hint while a still-running run drops its connection,
      // and only a hard error if no snapshot ever arrives within 5s.
      if (snapshotRef.current?.status === "started") {
        setReconnecting(true);
      }
      setTimeout(() => {
        if (!snapshotRef.current)
          setStreamError(tRef.current("connectionError"));
      }, 5000);
    };

    return () => {
      es.close();
    };
  }, [runId]);

  // Auto-scroll log viewer to bottom unless the user has scrolled up. Trigger
  // intentionally listens to `snapshot?.output` even though the body doesn't
  // textually reference it — Biome's static analysis can't see that link.
  // biome-ignore lint/correctness/useExhaustiveDependencies: triggered by output changes
  React.useEffect(() => {
    const el = logRef.current;
    if (!el || !logsOpen) return;
    if (userScrolledRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [snapshot?.output, logsOpen]);

  function onScroll() {
    const el = logRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
    userScrolledRef.current = !atBottom;
  }

  const status: TaskStatus = snapshot?.status ?? "started";
  const elapsed = snapshot
    ? (snapshot.completedAt ? new Date(snapshot.completedAt).getTime() : now) -
      new Date(snapshot.runAt).getTime()
    : 0;
  const step = status === "started" ? lastStep(snapshot?.output) : null;

  return (
    <Card
      className={cn(
        // Full-bleed header and log footer: clip them to the rounded corners.
        "gap-0 py-0 overflow-hidden transition-colors",
        status === "success" && "ring-success/40",
        status === "failed" && "ring-destructive/50",
        status === "started" && "ring-primary/30"
      )}
      aria-live="polite"
    >
      {!hideHeader && (
        <div className="flex items-center gap-3 px-4 py-3 border-b bg-muted/30">
          <StatusIcon status={status} />
          <div className="flex-1 min-w-0 flex flex-col">
            <span className="text-sm font-medium truncate">
              {snapshot?.description ?? t("starting")}
            </span>
            <span className="text-xs text-muted-foreground truncate">
              <span className="tabular-nums">
                {t("elapsed", { duration: formatDuration(elapsed) })}
              </span>
              {step ? ` · ${step}` : ""}
            </span>
          </div>
          <StatusBadge status={status} t={t} />
          {onRetry && status === "failed" && (
            <Button variant="outline" size="sm" onClick={onRetry}>
              <RotateCcw className="size-3.5" />
              {t("retry")}
            </Button>
          )}
          {onDismiss && status !== "started" && (
            <TooltipHint label={t("dismiss")}>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={onDismiss}
                aria-label={t("dismiss")}
              >
                <X className="size-4" />
              </Button>
            </TooltipHint>
          )}
        </div>
      )}

      {status === "started" && (
        <div
          className="h-0.5 w-full overflow-hidden bg-primary/15"
          role="progressbar"
          aria-label={snapshot?.description ?? t("starting")}
        >
          <div className="h-full w-1/3 bg-primary motion-safe:animate-[indeterminate-progress_1.3s_ease-in-out_infinite] motion-reduce:w-full motion-reduce:animate-pulse" />
        </div>
      )}

      {reconnecting && status === "started" && (
        <div className="px-4 py-2 text-xs text-muted-foreground border-b flex items-center gap-2">
          <Spinner className="size-3 shrink-0" aria-hidden />
          {t("reconnecting")}
        </div>
      )}

      {streamError && (
        <div className="px-4 py-3 text-sm text-destructive border-b flex items-center gap-2">
          <CircleExclamationPoint className="size-4 shrink-0" />
          {streamError}
        </div>
      )}

      {snapshot?.errorMessage && (
        <div className="px-4 py-3 text-sm border-b bg-destructive/5 text-destructive">
          <div className="flex items-start gap-2">
            <CircleExclamationPoint className="size-4 shrink-0 mt-0.5" />
            <div className="flex flex-col gap-1 min-w-0 flex-1">
              <span className="font-medium">{t("errorLabel")}</span>
              <code className="font-mono text-sm break-all">
                {runErrorText(snapshot)}
              </code>
            </div>
          </div>
        </div>
      )}

      <button
        type="button"
        onClick={() => setLogsOpen((v) => !v)}
        className="w-full flex items-center gap-2 px-4 py-2 text-xs font-medium text-muted-foreground hover:bg-muted/40 transition-colors"
      >
        {logsOpen ? (
          <ChevronDown className="size-3.5" />
        ) : (
          <ChevronRight className="size-3.5" />
        )}
        <Terminal className="size-3.5" />
        <span>{t("logsLabel")}</span>
        <span className="ml-auto tabular-nums text-[10px]">
          {snapshot?.output ? snapshot.output.split("\n").length - 1 : 0}{" "}
          {t("lines")}
        </span>
      </button>

      {logsOpen && (
        <pre
          ref={logRef}
          onScroll={onScroll}
          className="font-mono text-sm leading-relaxed bg-background border-t px-4 py-3 max-h-64 overflow-auto whitespace-pre-wrap"
        >
          {snapshot?.output || (
            <span className="text-muted-foreground italic">
              {t("waitingForOutput")}
            </span>
          )}
        </pre>
      )}
    </Card>
  );
}

function StatusIcon({ status }: { status: TaskStatus }) {
  if (status === "success")
    return <CircleCheck className="size-5 text-success shrink-0" />;
  if (status === "failed")
    return (
      <CircleExclamationPoint className="size-5 text-destructive shrink-0" />
    );
  return <Spinner className="size-5 text-primary shrink-0" aria-hidden />;
}

function StatusBadge({
  status,
  t,
}: {
  status: TaskStatus;
  t: (key: string) => string;
}) {
  if (status === "success") {
    return (
      <Badge className="bg-success/15 text-success hover:bg-success/15 border-transparent">
        {t("statusSuccess")}
      </Badge>
    );
  }
  if (status === "failed") {
    return <Badge variant="destructive">{t("statusFailed")}</Badge>;
  }
  return <Badge variant="secondary">{t("statusRunning")}</Badge>;
}
