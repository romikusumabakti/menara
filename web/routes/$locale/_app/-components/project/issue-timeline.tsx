import * as React from "react";
import { useTranslations } from "use-intl";
import { RelativeTime } from "@/components/relative-time";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { UserAvatar } from "@/components/user/user-avatar";
import type { IssueDetail } from "@/web/api/issues";

type IssueComment = IssueDetail["comments"][number];
export type IssueEvent = IssueDetail["events"][number];
export type CommentThreadModel = {
  root: IssueComment;
  replies: IssueComment[];
};

export type TimelineEntry =
  | { kind: "thread"; at: number; thread: CommentThreadModel }
  | { kind: "events"; at: number; events: IssueEvent[] };

export type TimelineFilter = "all" | "comments";

export const TIMELINE_FILTER_KEY = "menara:issue-timeline-filter";

/** Consecutive events by one actor closer than this share a row. */
export const GROUP_WINDOW_MS = 5 * 60_000;

const actorKey = (a: IssueEvent["actor"]): string =>
  a === null ? "" : "id" in a ? `id:${a.id}` : `name:${a.name}`;

/**
 * Comment threads (placed at their root's time) and change events merged
 * oldest first. Runs of adjacent events by the same actor, each within
 * GROUP_WINDOW_MS of the one before, become one entry. `filter: "comments"`
 * leaves the events out.
 */
export function buildTimeline(
  threads: readonly CommentThreadModel[],
  events: readonly IssueEvent[],
  filter: TimelineFilter
): TimelineEntry[] {
  const items: ({ at: number } & (
    | { kind: "thread"; thread: CommentThreadModel }
    | { kind: "event"; event: IssueEvent }
  ))[] = threads.map((thread) => ({
    kind: "thread",
    at: new Date(thread.root.createdAt).getTime(),
    thread,
  }));
  if (filter === "all") {
    for (const event of events) {
      items.push({ kind: "event", at: new Date(event.at).getTime(), event });
    }
  }
  // Stable: ties keep comments (pushed first) before events.
  items.sort((a, b) => a.at - b.at);

  const out: TimelineEntry[] = [];
  let lastAt = 0;
  for (const item of items) {
    if (item.kind === "thread") {
      out.push({ kind: "thread", at: item.at, thread: item.thread });
      continue;
    }
    const prev = out[out.length - 1];
    const first = prev?.kind === "events" ? prev.events[0] : undefined;
    if (
      prev?.kind === "events" &&
      first &&
      actorKey(first.actor) === actorKey(item.event.actor) &&
      item.at - lastAt <= GROUP_WINDOW_MS
    ) {
      prev.events.push(item.event);
    } else {
      out.push({ kind: "events", at: item.at, events: [item.event] });
    }
    lastAt = item.at;
  }
  return out;
}

function readFilter(): TimelineFilter {
  try {
    return localStorage.getItem(TIMELINE_FILTER_KEY) === "comments"
      ? "comments"
      : "all";
  } catch {
    return "all";
  }
}

/**
 * The issue's activity: comment threads interleaved with change events by
 * time, with a Comments / All activity filter remembered in localStorage.
 * Threads render through `renderThread` (the page owns their menus, editors
 * and permalink highlight).
 */
export function IssueTimeline({
  threads,
  events,
  renderThread,
  empty,
}: {
  threads: readonly CommentThreadModel[];
  events: readonly IssueEvent[];
  renderThread: (thread: CommentThreadModel) => React.ReactNode;
  empty: React.ReactNode;
}) {
  const t = useTranslations("issueTimeline");
  const [filter, setFilter] = React.useState<TimelineFilter>(readFilter);
  const entries = React.useMemo(
    () => buildTimeline(threads, events, filter),
    [threads, events, filter]
  );

  function changeFilter(next: TimelineFilter) {
    setFilter(next);
    try {
      localStorage.setItem(TIMELINE_FILTER_KEY, next);
    } catch {
      // Private mode: the choice just doesn't persist.
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Tabs
        value={filter}
        onValueChange={(v) =>
          changeFilter(v === "comments" ? "comments" : "all")
        }
      >
        <TabsList aria-label={t("filterLabel")}>
          <TabsTrigger value="all">{t("all")}</TabsTrigger>
          <TabsTrigger value="comments">{t("commentsOnly")}</TabsTrigger>
        </TabsList>
      </Tabs>
      {entries.length === 0 ? (
        empty
      ) : (
        <ul className="flex flex-col gap-3">
          {entries.map((entry) =>
            entry.kind === "thread" ? (
              <React.Fragment key={entry.thread.root.id}>
                {renderThread(entry.thread)}
              </React.Fragment>
            ) : (
              <EventGroup key={entry.events[0]?.id} events={entry.events} />
            )
          )}
        </ul>
      )}
    </div>
  );
}

const SIMPLE_VALUE_NAMESPACE: Partial<
  Record<IssueEvent["field"], "status" | "priority" | "type">
> = { status: "status", priority: "priority", type: "type" };

function EventGroup({ events }: { events: IssueEvent[] }) {
  const t = useTranslations("issueTimeline");
  const first = events[0];
  const last = events[events.length - 1];
  if (!first || !last) return null;
  const actor = first.actor;
  return (
    <li
      data-slot="issue-event"
      className="flex items-start gap-2 text-sm text-muted-foreground"
    >
      {actor ? (
        <UserAvatar
          size="xs"
          className="mt-0.5"
          user={{
            id: "id" in actor ? actor.id : actor.name,
            name: actor.name,
            image: "image" in actor ? actor.image : null,
          }}
        />
      ) : (
        <span className="size-5 shrink-0" aria-hidden />
      )}
      <p className="min-w-0 flex-1 wrap-anywhere">
        <span className="font-medium text-foreground">
          {actor ? actor.name : t("someone")}
        </span>{" "}
        {events.map((event, i) => (
          <React.Fragment key={event.id}>
            {i > 0 ? ", " : null}
            <EventChange event={event} />
          </React.Fragment>
        ))}
        {" · "}
        <RelativeTime date={last.at} />
      </p>
    </li>
  );
}

function EventChange({ event }: { event: IssueEvent }) {
  const t = useTranslations("issueTimeline");
  if (event.field === "description") return <>{t("editedDescription")}</>;
  return (
    <>
      {t("changed", { field: t(`field.${event.field}`) })}{" "}
      <EventValue event={event} side="from" />
      {" → "}
      <EventValue event={event} side="to" />
    </>
  );
}

function EventValue({
  event,
  side,
}: {
  event: IssueEvent;
  side: "from" | "to";
}) {
  const t = useTranslations("issueTimeline");
  const tIssues = useTranslations("issues");
  const value = side === "from" ? event.from : event.to;
  const missing = side === "from" ? event.fromMissing : event.toMissing;
  if (missing) return <span className="italic">{t("deleted")}</span>;
  if (value === null) return <span className="italic">{t("none")}</span>;
  // Menara rows hold the enum value; Jira rows already hold a display string.
  const namespace = SIMPLE_VALUE_NAMESPACE[event.field];
  const text =
    namespace && event.source === "menara"
      ? tIssues.has(`${namespace}.${value}`)
        ? tIssues(`${namespace}.${value}`)
        : value
      : value;
  return (
    <span className="font-medium text-foreground" title={text}>
      {text}
    </span>
  );
}
