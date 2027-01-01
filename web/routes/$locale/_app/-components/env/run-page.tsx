import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import * as React from "react";
import { useFormatter, useTranslations } from "use-intl";
import { BackupFileName } from "@/components/backup-file-name";
import { LiveRunPanel } from "@/components/live-run-panel";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { useRunErrorText } from "@/hooks/use-run-error-text";
import { Link } from "@/i18n/navigation";
import { DATE_TIME } from "@/lib/format-date";
import { runHref } from "@/lib/nav-path";
import { getRunQuery } from "@/web/api/runs";
import { AskAboutThisButton } from "@/web/components/assistant/ask-about-this";
import {
  type PageSubject,
  useEnvironmentPlace,
  usePageSubject,
} from "@/web/components/assistant/page-subject";
import { DiscussInChatButton } from "@/web/components/chat/discuss-in-chat";
import { formatDuration, RunActorCell, StatusBadge } from "./history-client";

/**
 * One run's page: what ran, who ran it, when and for how long, and its live
 * log. The header comes from the run read; the log streams like it does
 * anywhere else (LiveRunPanel), and a run that ends while the page is open
 * refreshes the header.
 */
export function RunPage({
  runId,
  envPath,
}: {
  runId: string;
  /** `/KEY/slug`: History is under it. */
  envPath: string;
}) {
  const t = useTranslations("history");
  const format = useFormatter();
  const runErrorText = useRunErrorText();
  const queryClient = useQueryClient();
  const query = getRunQuery(runId);
  const run = useSuspenseQuery(query).data;
  const running = run.status === "started";
  const subject: PageSubject = {
    subject: { kind: "run", runId },
    // As the server names it: a deploy by its tag, any other by its kind.
    label: (run.kind === "deploy" && run.tag) || "",
    ...(run.kind ? { runKind: run.kind } : {}),
    ...useEnvironmentPlace(run.environmentId),
  };
  usePageSubject(subject);

  // Tick while running so the elapsed time advances.
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running]);

  const startedAt = new Date(run.runAt);
  const endMs = run.completedAt ? new Date(run.completedAt).getTime() : now;
  const elapsed = Math.max(0, endMs - startedAt.getTime());

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={run.description}
        badge={
          <StatusBadge
            status={run.status}
            errorText={runErrorText(run)}
            t={t}
          />
        }
        subtitle={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="inline-flex items-center gap-1.5">
              <span>{t("colUser")}</span>
              <RunActorCell run={run} />
            </span>
            <span>
              {t("runStarted")}{" "}
              <time dateTime={startedAt.toISOString()}>
                {format.dateTime(startedAt, DATE_TIME)}
              </time>
            </span>
            <span>
              {t("runElapsed")}{" "}
              <span className="font-mono tabular-nums">
                {formatDuration(elapsed)}
              </span>
            </span>
            {run.backupFile ? (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                <span className="shrink-0">{t("runBackupFile")}</span>
                <BackupFileName file={run.backupFile} />
              </span>
            ) : null}
          </span>
        }
        action={
          // Three buttons in a row leave a middling page no room for the title.
          <div className="flex flex-col items-end gap-2 @3xl/page:flex-row">
            <AskAboutThisButton subject={subject} />
            {run.kind === "deploy" && (
              <DiscussInChatButton
                projectId={subject.projectId}
                href={runHref(envPath, runId)}
              />
            )}
            <Button
              render={<Link href={`${envPath}/history`} />}
              nativeButton={false}
              variant="outline"
            >
              <ArrowLeft className="size-4" />
              {t("runBackToHistory")}
            </Button>
          </div>
        }
      />
      <LiveRunPanel
        runId={runId}
        hideHeader
        onSettled={() => {
          // Only a run this page saw running has a stale header.
          if (running) {
            void queryClient.invalidateQueries({ queryKey: query.queryKey });
          }
        }}
      />
    </div>
  );
}
