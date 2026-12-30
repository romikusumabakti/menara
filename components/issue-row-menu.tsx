import { useTranslations } from "use-intl";
import { STATUS_DOT, STATUSES, type Status } from "@/components/issues-board";
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import type { JiraStatusMapEntry } from "@/lib/db/schema";
import { cn } from "@/lib/utils";
import type { GlobalIssue } from "@/web/api/issues";

/**
 * An issue table row's right-click menu, under the link items the row adds:
 * the choices of its status cell (see StatusCell in issue-table-columns), so
 * a synced issue offers its link's Jira statuses. One whose Jira status the
 * map does not list is read-only in the list, here too.
 */
export function IssueRowMenu({
  issue,
  statusMap,
  onStatusChange,
  onJiraStatusChange,
}: {
  issue: GlobalIssue;
  statusMap: JiraStatusMapEntry[] | undefined;
  onStatusChange: (id: string, status: Status) => void;
  onJiraStatusChange: (
    id: string,
    jiraStatusId: string,
    projectId: string
  ) => void;
}) {
  const t = useTranslations("issues");
  const mapped = Boolean(statusMap?.length && issue.jiraStatusName);
  const known = statusMap?.some((e) => e.id === issue.jiraStatusId);
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={mapped && !known}>
        {/* The status it has now, as in its cell; as wide as an icon. */}
        <span
          aria-hidden
          className={cn("mx-1 size-2 rounded-full", STATUS_DOT[issue.status])}
        />
        {t("columnStatus")}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-72 overflow-y-auto">
        {mapped ? (
          <DropdownMenuRadioGroup
            value={issue.jiraStatusId}
            onValueChange={(id: string) => {
              // Also called for the choice already made.
              if (id !== issue.jiraStatusId)
                onJiraStatusChange(issue.id, id, issue.projectId);
            }}
          >
            {statusMap?.map((entry) => (
              <DropdownMenuRadioItem
                key={entry.id}
                value={entry.id}
                closeOnClick
              >
                <span
                  className={cn(
                    "size-2 rounded-full",
                    STATUS_DOT[entry.status]
                  )}
                />
                {entry.name}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        ) : (
          <DropdownMenuRadioGroup
            value={issue.status}
            onValueChange={(s: Status) => {
              if (s !== issue.status) onStatusChange(issue.id, s);
            }}
          >
            {STATUSES.map((s) => (
              <DropdownMenuRadioItem key={s} value={s} closeOnClick>
                <span className={cn("size-2 rounded-full", STATUS_DOT[s])} />
                {t(`status.${s}`)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
