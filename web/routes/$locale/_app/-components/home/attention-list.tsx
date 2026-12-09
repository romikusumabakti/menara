import {
  Check,
  CircleExclamationPoint,
  CircleX,
  FilePlusCorner,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useRunErrorText } from "@/hooks/use-run-error-text";
import { Link } from "@/i18n/navigation";
import { failurePrefill } from "@/lib/home/attention";
import type {
  AttentionGroup,
  InstanceBackupAttentionItem,
} from "@/web/api/home";
import { acknowledgeAttentionGroup, unacknowledgeRuns } from "@/web/api/home";
import { acknowledgeInstanceBackup } from "@/web/api/instance";
import { useIssueDialog } from "./home-issue-dialog";

const groupId = (g: AttentionGroup) => `${g.environmentId}\u0000${g.key}`;
const KINDS = ["backup", "restore", "mock_time", "test", "deploy"] as const;

export function AttentionList({
  groups,
  instanceBackup = null,
}: {
  groups: AttentionGroup[];
  /** Menara's own backup, for those who manage the instance. */
  instanceBackup?: InstanceBackupAttentionItem | null;
}) {
  const t = useTranslations("homePage");
  const runErrorText = useRunErrorText();
  const issueDialog = useIssueDialog();
  const [, startTransition] = React.useTransition();
  // The acknowledged row disappears at once; the action's revalidation brings
  // the fresh list that no longer contains it.
  const [visible, hide] = React.useOptimistic(groups, (cur, id: string) =>
    cur.filter((g) => groupId(g) !== id)
  );

  const kindLabel = (g: AttentionGroup) =>
    (KINDS as readonly string[]).includes(g.latest.kind ?? "")
      ? t(`kind.${g.latest.kind as (typeof KINDS)[number]}`)
      : g.latest.description;

  function undo(g: AttentionGroup, runIds: string[]) {
    startTransition(async () => {
      try {
        const res = await unacknowledgeRuns(g.environmentId, runIds);
        if (!res.success) toast.error(t("attention.undoFailed"));
      } catch {
        // A thrown action (forbidden, expired session) must not reach the
        // route error boundary.
        toast.error(t("attention.undoFailed"));
      }
    });
  }

  function acknowledge(g: AttentionGroup) {
    startTransition(async () => {
      hide(groupId(g));
      let runIds: string[];
      try {
        const res = await acknowledgeAttentionGroup(g.environmentId, g.key);
        if (!res.success) {
          toast.error(t("attention.ackFailed"));
          return;
        }
        runIds = res.data.runIds;
      } catch {
        // The optimistic hide rolls back when the transition ends.
        toast.error(t("attention.ackFailed"));
        return;
      }
      // Empty when someone else acknowledged first: nothing of ours to undo.
      toast.success(
        t("attention.acknowledged"),
        runIds.length > 0
          ? {
              action: {
                label: t("attention.undo"),
                onClick: () => undo(g, runIds),
              },
            }
          : undefined
      );
    });
  }

  function createIssue(g: AttentionGroup) {
    issueDialog.open({
      projectId: g.projectId,
      environmentId: g.environmentId,
      ...failurePrefill(
        g,
        t("attention.issueTitle", {
          kind: kindLabel(g),
          environment: g.environmentName,
        }),
        t("attention.runHistory")
      ),
    });
  }

  function acknowledgeBackup(backupId: string) {
    startTransition(async () => {
      try {
        await acknowledgeInstanceBackup(backupId);
        toast.success(t("attention.acknowledged"));
      } catch {
        toast.error(t("attention.ackFailed"));
      }
    });
  }

  return (
    <ul className="flex flex-col divide-y">
      {instanceBackup ? (
        <li className="relative flex items-center gap-2 px-3 py-2 hover:bg-muted/40 transition-colors">
          <CircleExclamationPoint className="size-3.5 shrink-0 text-destructive" />
          <Link
            href="/admin/instance"
            className="flex min-w-0 flex-1 items-center gap-2 after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          >
            <span className="truncate text-sm">
              {instanceBackup.kind === "failed"
                ? t("attention.instanceBackupFailed")
                : t("attention.instanceBackupStale")}
            </span>
          </Link>
          {instanceBackup.kind === "failed" ? (
            <>
              <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
                <RelativeTime date={instanceBackup.at} />
              </span>
              <Button
                variant="ghost"
                size="xs"
                className="relative z-10 hover:bg-muted dark:hover:bg-muted"
                onClick={() => acknowledgeBackup(instanceBackup.backupId)}
              >
                <Check />
                {t("attention.acknowledge")}
              </Button>
            </>
          ) : null}
        </li>
      ) : null}
      {visible.map((g) => (
        <li
          key={groupId(g)}
          className="relative flex items-center gap-2 px-3 py-2 hover:bg-muted/40 transition-colors"
        >
          <CircleX className="size-3.5 shrink-0 text-destructive" />
          <Link
            href={`${g.envPath}/history`}
            title={runErrorText(g.latest) || g.latest.description}
            className="flex min-w-0 flex-1 items-center gap-2 after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          >
            <span className="truncate text-sm">
              {kindLabel(g)} · {g.environmentName}
            </span>
            {g.count > 1 ? (
              <Badge variant="destructive" className="shrink-0 tabular-nums">
                ×{g.count}
              </Badge>
            ) : null}
          </Link>
          <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
            <RelativeTime date={g.latest.runAt} />
          </span>
          {issueDialog.canCreateIn(g.projectId) ? (
            <Button
              variant="ghost"
              size="xs"
              className="relative z-10 hover:bg-muted dark:hover:bg-muted"
              onClick={() => createIssue(g)}
            >
              <FilePlusCorner />
              {t("attention.createIssue")}
            </Button>
          ) : null}
          {g.canAcknowledge ? (
            <Button
              variant="ghost"
              size="xs"
              className="relative z-10 hover:bg-muted dark:hover:bg-muted"
              onClick={() => acknowledge(g)}
            >
              <Check />
              {t("attention.acknowledge")}
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
