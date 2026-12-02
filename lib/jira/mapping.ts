import type {
  IssuePriority,
  IssueStatus,
  IssueType,
  JiraMappingOverrides,
  JiraStatusMapEntry,
} from "@/lib/db/schema";

/**
 * Field mapping between Jira's vocabulary and Menara's four-value enums.
 *
 * Pure functions over plain strings — no database, no client — so the whole
 * mapping is unit-testable (tests/jira-mapping.test.ts) and callable from both
 * the sync and push directions.
 *
 * The inbound default keys off Jira's **status category**, not the status
 * name. Categories (`new` / `indeterminate` / `done`) are a fixed, three-value
 * system field; status names are per-workflow and get renamed at will. Keying
 * off the category means a team can rename "In Progress" to "Sedang dikerjakan"
 * without breaking sync. A per-link override keys off the *name*, because the
 * only reason to override is a workflow whose names carry distinctions the
 * three categories flatten — "Ready for QA" and "In Progress" are both
 * `indeterminate`, but a team may want the former to land on `resolved`.
 */

export type RemoteStatus = {
  id?: string;
  name: string;
  categoryKey?: string;
};

const STATUS_BY_CATEGORY: Record<string, IssueStatus> = {
  new: "open",
  // Jira's own alias for the "new" category on some endpoints.
  undefined: "open",
  indeterminate: "in_progress",
  done: "closed",
};

const TYPE_BY_NAME: Record<string, IssueType> = {
  bug: "bug",
  defect: "bug",
  task: "task",
  "sub-task": "task",
  subtask: "task",
  story: "story",
  "user story": "story",
  epic: "epic",
  improvement: "task",
  "new feature": "story",
};

const PRIORITY_BY_NAME: Record<string, IssuePriority> = {
  highest: "urgent",
  blocker: "urgent",
  critical: "urgent",
  urgent: "urgent",
  high: "high",
  major: "high",
  medium: "medium",
  normal: "medium",
  low: "low",
  minor: "low",
  lowest: "low",
  trivial: "low",
};

/** Case- and whitespace-insensitive key for every override/default lookup. */
function key(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/**
 * Remote status → Menara status. A per-link status map entry (by status id)
 * wins, then a name override, then the category default; an unrecognized
 * category falls back to `open` (visible and actionable) rather than `closed`
 * (silently hidden from the board).
 */
export function mapStatus(
  remote: RemoteStatus | null | undefined,
  overrides?: JiraMappingOverrides | null,
  statusMap?: readonly JiraStatusMapEntry[] | null
): IssueStatus {
  if (remote?.id && statusMap) {
    const entry = statusMap.find((item) => item.id === remote.id);
    if (entry) return entry.status;
  }
  const override = overrides?.status?.[key(remote?.name)];
  if (override) return override;
  return STATUS_BY_CATEGORY[key(remote?.categoryKey)] ?? "open";
}

/** Remote issue type → Menara type. Unknown types are ordinary work. */
export function mapType(
  name: string | null | undefined,
  overrides?: JiraMappingOverrides | null
): IssueType {
  return overrides?.type?.[key(name)] ?? TYPE_BY_NAME[key(name)] ?? "task";
}

/** Remote priority → Menara priority. Unset priority means `medium`. */
export function mapPriority(
  name: string | null | undefined,
  overrides?: JiraMappingOverrides | null
): IssuePriority {
  return (
    overrides?.priority?.[key(name)] ?? PRIORITY_BY_NAME[key(name)] ?? "medium"
  );
}

/**
 * Menara status → the Jira status category a transition must land in.
 *
 * The ambiguous direction is pinned here: `resolved` and `closed` both map to
 * `done`, because Jira has no "resolved but not closed" category. Push looks
 * up the available transitions whose target sits in this category; when the
 * category holds several statuses, `pickStatusTransition` decides which.
 */
export function targetCategoryFor(status: IssueStatus): string {
  switch (status) {
    case "open":
      return "new";
    case "in_progress":
      return "indeterminate";
    default:
      return "done";
  }
}

/**
 * The status Jira itself creates for each category in a new workflow. Most
 * workflows keep it, next to extra statuses in the same category ("On Hold",
 * "Cancelled", "In review"), so it is the safe default target.
 */
const DEFAULT_STATUS_BY_CATEGORY: Record<string, string> = {
  new: "to do",
  indeterminate: "in progress",
  done: "done",
};

/** The first item whose name an override maps to `status` (reverse lookup). */
function findOverridden<T>(
  items: readonly T[],
  nameOf: (item: T) => string | null | undefined,
  status: IssueStatus,
  overrides?: JiraMappingOverrides | null
): T | undefined {
  const names = new Set(
    Object.entries(overrides?.status ?? {})
      .filter(([, mapped]) => mapped === status)
      .map(([name]) => key(name))
  );
  return items.find((item) => names.has(key(nameOf(item))));
}

/** The first item named like Jira's default status of `category`. */
function findCategoryDefault<T>(
  items: readonly T[],
  nameOf: (item: T) => string | null | undefined,
  category: string
): T | undefined {
  const fallback = DEFAULT_STATUS_BY_CATEGORY[category];
  return items.find((item) => key(nameOf(item)) === fallback);
}

export type RemoteTransition = {
  id: string;
  name?: string;
  to?: {
    id?: string;
    name: string;
    statusCategory?: { key: string };
  };
};

/**
 * Pick the transition a status push should take, or explain why there is none.
 *
 * A category alone is not enough: a workflow often offers several statuses in
 * one category, and its transition order puts shortcuts like "Cancelled" ahead
 * of "Done". In order of preference the target is:
 *
 *  1. a status the link's overrides map to this Menara status (the inbound
 *     mapping read in reverse, so a round trip lands where it came from);
 *  2. Jira's default status of the category ("To Do", "In Progress", "Done");
 *  3. the category's only target status.
 *
 * Anything else is ambiguous and is refused rather than guessed: moving an
 * issue to "Cancelled" because it sorts first is worse than not moving it.
 */
export function pickStatusTransition(
  transitions: readonly RemoteTransition[],
  status: IssueStatus,
  overrides?: JiraMappingOverrides | null
): { id: string } | { ambiguous: string[] } | null {
  // An override may cross categories ("In review" → resolved), so its reverse
  // is looked up among every transition, before the category narrows them.
  const nameOf = (transition: RemoteTransition) => transition.to?.name;
  const viaOverride = findOverridden(transitions, nameOf, status, overrides);
  if (viaOverride) return { id: viaOverride.id };

  const category = targetCategoryFor(status);
  const candidates = transitions.filter(
    (transition) => transition.to?.statusCategory?.key === category
  );
  if (candidates.length === 0) return null;

  const match = findCategoryDefault(candidates, nameOf, category);
  if (match) return { id: match.id };

  const targets = new Map<string, string>();
  for (const transition of candidates) {
    const name = transition.to?.name ?? "";
    targets.set(transition.to?.id ?? key(name), name);
  }
  const [only] = candidates;
  if (targets.size === 1 && only) return { id: only.id };
  return { ambiguous: [...targets.values()].sort() };
}

export type RemoteStatusRef = { id: string; name: string; category: string };

/**
 * Build (or refresh) a link's status map from the remote project's statuses.
 *
 * Ids still present keep their `status` and `isDefault` (names are refreshed);
 * new ids are mapped like any inbound status; vanished ids are dropped. Each
 * Menara status that has entries ends up with exactly one default, chosen like
 * `pickStatusTransition` does: override name → Jira's default name → first.
 */
export function buildStatusMap(
  remote: readonly RemoteStatusRef[],
  previous: readonly JiraStatusMapEntry[] | null,
  overrides?: JiraMappingOverrides | null
): JiraStatusMapEntry[] {
  const before = new Map((previous ?? []).map((entry) => [entry.id, entry]));
  const entries: JiraStatusMapEntry[] = remote.map((item) => {
    const kept = before.get(item.id);
    return {
      id: item.id,
      name: item.name,
      category: item.category,
      status:
        kept?.status ??
        mapStatus({ name: item.name, categoryKey: item.category }, overrides),
      isDefault: kept?.isDefault ?? false,
    };
  });

  const statuses = new Set(entries.map((entry) => entry.status));
  for (const status of statuses) {
    const group = entries.filter((entry) => entry.status === status);
    const chosen =
      group.find((entry) => entry.isDefault) ??
      findOverridden(group, (entry) => entry.name, status, overrides) ??
      findCategoryDefault(
        group,
        (entry) => entry.name,
        targetCategoryFor(status)
      ) ??
      group[0];
    for (const entry of group) entry.isDefault = entry === chosen;
  }
  return entries;
}

/** One row of the status map as the link settings form submits it. */
export type StatusMapEdit = {
  id: string;
  status: IssueStatus;
  isDefault: boolean;
};

/**
 * Apply the settings form's choices to a stored map.
 *
 * Only ids already in the stored map count (the form cannot invent Jira
 * statuses); names and categories stay as Jira reported them. When several
 * edits claim the default of one Menara status the first wins, and a status
 * left without a default gets one elected the same way `buildStatusMap` does.
 */
export function applyStatusMapEdits(
  stored: readonly JiraStatusMapEntry[],
  edits: readonly StatusMapEdit[],
  overrides?: JiraMappingOverrides | null
): JiraStatusMapEntry[] {
  const known = new Set(stored.map((entry) => entry.id));
  const chosen = new Map<string, StatusMapEdit>();
  for (const edit of edits) {
    if (known.has(edit.id) && !chosen.has(edit.id)) chosen.set(edit.id, edit);
  }

  const claimed = new Set<IssueStatus>();
  const defaults = new Set<string>();
  for (const edit of chosen.values()) {
    if (edit.isDefault && !claimed.has(edit.status)) {
      claimed.add(edit.status);
      defaults.add(edit.id);
    }
  }

  const next = stored.map((entry) => {
    const edit = chosen.get(entry.id);
    if (edit)
      return {
        ...entry,
        status: edit.status,
        isDefault: defaults.has(entry.id),
      };
    // An untouched entry keeps its default unless an edit took that status.
    return {
      ...entry,
      isDefault: entry.isDefault && !claimed.has(entry.status),
    };
  });
  // Re-elect a default for any status the edits left without one.
  return buildStatusMap(next, next, overrides);
}

/** The status a push should land on for a Menara status, per the map. */
export function defaultJiraStatusFor(
  map: readonly JiraStatusMapEntry[],
  status: IssueStatus
): JiraStatusMapEntry | undefined {
  return map.find((entry) => entry.status === status && entry.isDefault);
}

/**
 * Decide which Menara status and exact Jira status an edit lands on.
 *
 * An explicit `jiraStatusId` must exist in this link's map (an id from another
 * link's workflow is `"invalid"`). A status-only edit keeps the current Jira
 * status when it already maps there (so "Ready" stays "Ready" when the user
 * drags to `resolved`), else takes the default for that status. Without a map
 * a status edit leaves the stored id alone, as before maps existed.
 */
export function resolveStatusTarget(
  input: { status?: IssueStatus; jiraStatusId?: string },
  current: { status: IssueStatus; jiraStatusId: string | null },
  map: readonly JiraStatusMapEntry[] | null
): { status: IssueStatus; jiraStatusId: string | null } | "invalid" | null {
  if (input.jiraStatusId !== undefined) {
    const chosen = map?.find((entry) => entry.id === input.jiraStatusId);
    return chosen
      ? { status: chosen.status, jiraStatusId: chosen.id }
      : "invalid";
  }
  if (input.status === undefined) return null;
  if (!map) {
    return { status: input.status, jiraStatusId: current.jiraStatusId };
  }
  const kept = map.find((entry) => entry.id === current.jiraStatusId);
  if (kept?.status === input.status) {
    return { status: input.status, jiraStatusId: kept.id };
  }
  return {
    status: input.status,
    jiraStatusId: defaultJiraStatusFor(map, input.status)?.id ?? null,
  };
}

/**
 * The issue columns an edit writes once `resolveStatusTarget` has decided.
 * The Jira status name and category (the badge) come from the map entry, and
 * only when the link has a map: without one, only `status` is written and the
 * stored badge is left as the last sync set it.
 */
export function statusEditColumns(
  target: { status: IssueStatus; jiraStatusId: string | null },
  map: readonly JiraStatusMapEntry[] | null
): {
  status: IssueStatus;
  jiraStatusId?: string | null;
  jiraStatusName?: string | null;
  jiraStatusCategory?: string | null;
} {
  if (!map) return { status: target.status };
  const entry = map.find((item) => item.id === target.jiraStatusId);
  return {
    status: target.status,
    jiraStatusId: target.jiraStatusId,
    jiraStatusName: entry?.name ?? null,
    jiraStatusCategory: entry?.category ?? null,
  };
}

/** The transition whose target is the given Jira status id. */
export function pickTransitionTo(
  transitions: readonly RemoteTransition[],
  jiraStatusId: string
): { id: string } | null {
  const match = transitions.find(
    (transition) => transition.to?.id === jiraStatusId
  );
  return match ? { id: match.id } : null;
}

/**
 * Names Jira commonly uses for each Menara priority, best first. Push tries
 * them in order against the values the remote project actually offers, since
 * `priority` is a select whose allowed values vary per project.
 */
const PRIORITY_NAME_CANDIDATES: Record<IssuePriority, string[]> = {
  urgent: ["Highest", "Blocker", "Critical", "Urgent"],
  high: ["High", "Major"],
  medium: ["Medium", "Normal"],
  low: ["Low", "Minor", "Lowest"],
};

export function priorityNameCandidates(priority: IssuePriority): string[] {
  return PRIORITY_NAME_CANDIDATES[priority];
}

/**
 * Merge a user-supplied override object into a normalized, lowercased shape,
 * dropping anything that isn't a valid target enum value. Overrides arrive as
 * free-form JSON (from the settings form and, historically, from whatever was
 * already in the column), so this is the boundary that keeps an invalid value
 * out of the mapper.
 */
export function normalizeOverrides(
  raw: unknown,
  valid: {
    status: readonly string[];
    type: readonly string[];
    priority: readonly string[];
  }
): JiraMappingOverrides | null {
  if (raw == null || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const pick = <T extends string>(
    field: "status" | "type" | "priority",
    allowed: readonly string[]
  ): Record<string, T> | undefined => {
    const entry = source[field];
    if (entry == null || typeof entry !== "object") return undefined;
    const out: Record<string, T> = {};
    for (const [name, value] of Object.entries(entry)) {
      if (typeof value === "string" && allowed.includes(value)) {
        out[key(name)] = value as T;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  const result: JiraMappingOverrides = {
    status: pick<IssueStatus>("status", valid.status),
    type: pick<IssueType>("type", valid.type),
    priority: pick<IssuePriority>("priority", valid.priority),
  };
  return result.status || result.type || result.priority ? result : null;
}
