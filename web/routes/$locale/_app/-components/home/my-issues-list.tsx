import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  STATUS_DOT,
  type Status,
  StatusSelect,
} from "@/components/issues-board";
import { Link } from "@/i18n/navigation";
import { issueKey } from "@/lib/issue-key";
import { cn } from "@/lib/utils";
import type { MyIssue } from "@/web/api/home";
import { setIssueStatus } from "@/web/api/issues";

export function MyIssuesList({ items }: { items: MyIssue[] }) {
  const t = useTranslations("homePage");
  const tIssues = useTranslations("issues");
  const [, startTransition] = React.useTransition();
  const [rows, setOptimistic] = React.useOptimistic(
    items,
    (cur, change: { id: string; status: Status }) =>
      cur.map((i) => (i.id === change.id ? { ...i, status: change.status } : i))
  );

  function changeStatus(id: string, status: Status) {
    startTransition(async () => {
      setOptimistic({ id, status });
      // updateIssue revalidates Home, so resolved/closed rows drop out.
      try {
        const res = await setIssueStatus(id, status);
        if (!res.success) toast.error(t("issues.statusFailed"));
      } catch {
        // A thrown action (forbidden, expired session) must not reach the
        // route error boundary; the optimistic status rolls back.
        toast.error(t("issues.statusFailed"));
      }
    });
  }

  return (
    <ul className="flex flex-col divide-y">
      {rows.map((i) => (
        <li
          key={i.id}
          className={cn(
            "flex items-center gap-3 px-3 py-1.5 transition-opacity",
            (i.status === "resolved" || i.status === "closed") && "opacity-50"
          )}
        >
          <Link
            href={`/${i.projectKey}/issues/${i.number}`}
            title={i.title}
            className="flex min-w-0 flex-1 items-center gap-3 hover:underline"
          >
            <span className="shrink-0 font-mono text-sm text-muted-foreground">
              {issueKey(i)}
            </span>
            <span className="truncate text-sm" title={i.title}>
              {i.title}
            </span>
          </Link>
          <span className="hidden shrink-0 text-xs text-muted-foreground md:@lg/page:inline">
            {i.projectName}
          </span>
          {i.canWrite ? (
            <StatusSelect
              value={i.status as Status}
              onChange={(s) => changeStatus(i.id, s)}
              variant="compact"
              // One fixed width, as in the Issues table, so the controls line
              // up down the list whatever the status label.
              className="w-32 shrink-0 justify-between"
            />
          ) : (
            <span className="flex h-7 w-32 shrink-0 items-center gap-2 px-2 text-sm">
              <span
                className={cn(
                  "size-2 rounded-full",
                  STATUS_DOT[i.status as Status]
                )}
              />
              {tIssues(`status.${i.status as Status}`)}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
