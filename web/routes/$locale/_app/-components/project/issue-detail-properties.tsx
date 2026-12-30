import { useTranslations } from "use-intl";
import {
  AssigneeProperty,
  EnvironmentProperty,
  LabelsProperty,
  ParentProperty,
  PriorityProperty,
  type PropertyVariant,
  StatusProperty,
  TypeProperty,
} from "@/components/issue-property-trigger";
import type {
  AssignableUser,
  IssueType,
  Priority,
  Status,
} from "@/components/issues-board";
import { RelativeTime } from "@/components/relative-time";
import type { LabelLite } from "@/lib/db/schema";
import type { IssueDetail } from "@/web/api/issues";

/** A property change the page sends through its update queue. */
export type IssuePatch = {
  status?: Status;
  jiraStatusId?: string;
  priority?: Priority;
  type?: IssueType;
  assigneeId?: string | null;
  environmentId?: string | null;
  parentId?: string | null;
};

type PropertiesProps = {
  issue: IssueDetail;
  readOnly: boolean;
  users: AssignableUser[];
  environments: { id: string; name: string }[];
  parentCandidates: {
    id: string;
    number: number;
    jiraKey: string | null;
    title: string;
  }[];
  allLabels: LabelLite[];
  labelIds: string[];
  onPatch: (patch: IssuePatch) => void;
  onLabelsChange: (ids: string[]) => void;
};

/** The issue's properties as triggers of one variant, in the sidebar's
 *  order. Labels and Parent only when set or when there is something to
 *  pick. */
function PropertyList({
  variant,
  issue,
  readOnly,
  users,
  environments,
  parentCandidates,
  allLabels,
  labelIds,
  onPatch,
  onLabelsChange,
}: PropertiesProps & { variant: PropertyVariant }) {
  const common = { variant, readOnly };
  return (
    <>
      <StatusProperty
        {...common}
        value={issue.status as Status}
        onChange={(status) => onPatch({ status })}
        jira={{
          id: issue.jiraStatusId,
          name: issue.jiraStatusName,
          statusMap: issue.jiraStatusMap,
        }}
        onJiraChange={(jiraStatusId) => onPatch({ jiraStatusId })}
      />
      <PriorityProperty
        {...common}
        value={issue.priority as Priority}
        onChange={(priority) => onPatch({ priority })}
      />
      <AssigneeProperty
        {...common}
        users={users}
        value={issue.assignee?.id ?? null}
        onChange={(assigneeId) => onPatch({ assigneeId })}
      />
      <TypeProperty
        {...common}
        value={issue.type as IssueType}
        onChange={(type) => onPatch({ type })}
      />
      {allLabels.length > 0 || labelIds.length > 0 ? (
        <LabelsProperty
          {...common}
          allLabels={allLabels}
          value={labelIds}
          onChange={onLabelsChange}
        />
      ) : null}
      <EnvironmentProperty
        {...common}
        environments={environments}
        value={issue.environment?.id ?? null}
        onChange={(environmentId) => onPatch({ environmentId })}
      />
      {parentCandidates.length > 0 || issue.parentId ? (
        <ParentProperty
          {...common}
          parents={parentCandidates}
          projectKey={issue.project.key}
          value={issue.parentId ?? null}
          onChange={(parentId) => onPatch({ parentId })}
        />
      ) : null}
    </>
  );
}

/**
 * From `@3xl/page`: the properties sidebar, with the read-only dates. It sticks
 * right under the issue's compact header (3rem at the scroller's top, across
 * both columns): measured in Chromium and Firefox, sticky offsets count from
 * the scroller's content edge (inside its py-6) and apply to the border box,
 * so `top-6` puts the box at 3rem. With nothing above the layout it rests
 * there too, a little below the title (level with the line under it), since
 * a sticky box cannot rest above where it sticks; under a banner it rests
 * level with the title. It scrolls on its own when taller than what is left
 * of the viewport: 100svh less the 6.5rem it sticks at (app header 3.5rem + the
 * compact header 3rem) and a 1.5rem bottom margin, hence 8rem.
 * `-m-1 p-1` keeps the rows' focus rings clear of its scroll clip.
 */
export function IssuePropertiesSidebar(props: PropertiesProps) {
  const t = useTranslations("issues");
  return (
    <aside
      aria-label={t("properties")}
      className="sticky top-6 -m-1 hidden max-h-[calc(100svh-8rem)] min-w-0 flex-col gap-0.5 self-start overflow-y-auto p-1 @3xl/page:col-start-2 @3xl/page:row-start-1 @3xl/page:flex"
    >
      <PropertyList variant="row" {...props} />
      <div
        data-slot="issue-dates"
        className="mt-2 flex flex-col gap-0.5 border-t pt-2"
      >
        <DateRow label={t("columnUpdated")} date={props.issue.updatedAt} />
      </div>
    </aside>
  );
}

/** Below `@3xl/page`: the same properties as a chip row under the title. */
export function IssuePropertyChips(props: PropertiesProps) {
  const t = useTranslations("issues");
  return (
    <div
      role="group"
      aria-label={t("properties")}
      className="flex flex-wrap items-center gap-1.5 @3xl/page:hidden"
    >
      <PropertyList variant="chip" {...props} />
    </div>
  );
}

/** Below `@3xl/page`: the sidebar's Updated date as a muted line under the chip
 *  row (Created is in the meta line under the title). */
export function IssueDatesLine({ issue }: { issue: PropertiesProps["issue"] }) {
  const t = useTranslations("issues");
  return (
    <p
      data-slot="issue-dates-inline"
      className="-mt-4 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground @3xl/page:hidden"
    >
      <span>
        {t("columnUpdated")} <RelativeTime date={issue.updatedAt} />
      </span>
    </p>
  );
}

function DateRow({ label, date }: { label: string; date: string | Date }) {
  return (
    <div className="grid h-8 grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-2 text-sm">
      <span className="truncate text-muted-foreground">{label}</span>
      <RelativeTime date={date} className="truncate px-2.5" />
    </div>
  );
}
