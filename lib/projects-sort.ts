import { compareEnvironments } from "@/lib/nav-path";

export type SortKey = "recent" | "opened" | "name_asc" | "name_desc";

/** What the Projects page shows when the URL carries no `?sort=`. */
export const DEFAULT_PROJECT_SORT: SortKey = "opened";

type SortableEnvironment = { id: string; kind: string | null; name: string };
type SortableProject = { name: string; environments: SortableEnvironment[] };

/**
 * Orders the Projects page cards. Under `opened` the environments inside each
 * card follow the user's own recency too (never-opened last, then kind/name);
 * every other sort leaves the environment order as given.
 */
export function sortProjectsForUser<
  E extends SortableEnvironment,
  P extends SortableProject & { environments: E[] },
>(
  projects: readonly P[],
  sort: SortKey,
  lastOpened: Record<string, number>,
  lastActivity: Record<string, { runAt: string | Date } | null>
): P[] {
  const activityOf = (p: P) =>
    Math.max(
      0,
      ...p.environments.map((env) => {
        const a = lastActivity[env.id];
        return a ? new Date(a.runAt).getTime() : 0;
      })
    );
  const openedOf = (p: P) =>
    Math.max(0, ...p.environments.map((env) => lastOpened[env.id] ?? 0));

  switch (sort) {
    case "recent":
      return [...projects].sort((a, b) => activityOf(b) - activityOf(a));
    case "opened":
      return projects
        .map((p) => ({
          ...p,
          environments: [...p.environments].sort(
            (a, b) =>
              (lastOpened[b.id] ?? 0) - (lastOpened[a.id] ?? 0) ||
              compareEnvironments(a, b)
          ),
        }))
        .sort((a, b) => openedOf(b) - openedOf(a));
    case "name_asc":
      return [...projects].sort((a, b) => a.name.localeCompare(b.name));
    case "name_desc":
      return [...projects].sort((a, b) => b.name.localeCompare(a.name));
  }
}
