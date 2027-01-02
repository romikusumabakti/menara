// Where the user is inside the project → environment hierarchy, read from the
// locale-stripped pathname, plus the ordering rules every project/environment
// picker shares. Pure and client-safe: the header switchers, the sidebar and
// the command palette all read the same rules.

import {
  canProject,
  type ProjectPermissions,
  type ProjectRole,
} from "@/lib/permissions";
import {
  RESERVED_ENV_SLUGS,
  RESERVED_PROJECT_KEYS,
} from "@/lib/reserved-paths";

// Canonical casing only: the proxy 308s /cmem/PROD to /CMEM/prod before render.
const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,9}$/;
const ENV_SLUG = /^[a-z0-9][a-z0-9-]*$/;

export type ProjectPage =
  | "assistant"
  | "environments"
  | "issues"
  | "issue"
  | "releases"
  | "settings"
  | "new-environment"
  | "other";

export type NavPath =
  | {
      scope: "env";
      projectKey: string;
      envSlug: string;
      section: string | null;
      // /KEY/env/services/<role>/logs — a log viewer, reached from the Dashboard.
      logs: boolean;
      // /KEY/env/history/<runId> — one run's page, reached from History.
      runId: string | null;
    }
  | {
      scope: "project";
      projectKey: string;
      page: ProjectPage;
      // Set only for page "issue".
      issueNumber: string | null;
    }
  | { scope: null };

export type NavProject = { id: string; key: string; name: string };

// A project's own sub-routes, keyed by their reserved second segment.
const PROJECT_PAGES: Record<string, ProjectPage> = {
  assistant: "assistant",
  settings: "settings",
  issues: "issues",
  releases: "releases",
  environments: "new-environment",
};

export function parseNavPath(pathname: string): NavPath {
  const [key, second, third, fourth, fifth] = pathname
    .split("/")
    .filter(Boolean);
  if (!key || !PROJECT_KEY.test(key) || RESERVED_PROJECT_KEYS.has(key)) {
    return { scope: null };
  }
  if (!second) {
    return {
      scope: "project",
      projectKey: key,
      page: "environments",
      issueNumber: null,
    };
  }
  // Reserved slugs are the project's own routes; an environment can never
  // carry one, so they are checked before the environment reading.
  if (RESERVED_ENV_SLUGS.has(second)) {
    if (second === "issues" && third) {
      return {
        scope: "project",
        projectKey: key,
        page: "issue",
        issueNumber: third,
      };
    }
    return {
      scope: "project",
      projectKey: key,
      page: PROJECT_PAGES[second] ?? "other",
      issueNumber: null,
    };
  }
  if (!ENV_SLUG.test(second)) return { scope: null };
  return {
    scope: "env",
    projectKey: key,
    envSlug: second,
    section: third ?? null,
    logs: third === "services" && fifth === "logs",
    runId: third === "history" && fourth ? fourth : null,
  };
}

/** A run's page, under its environment's History (`envPath` = `/KEY/slug`). */
export function runHref(envPath: string, runId: string): string {
  return `${envPath}/history/${runId}`;
}

// Kind decides an environment's position within its project so lists read in
// promotion order (prod last) instead of alphabetically shuffled.
export const KIND_ORDER: Readonly<Record<string, number>> = {
  dev: 0,
  release: 1,
  prod: 2,
};

export function compareEnvironments(
  a: { kind: string | null; name: string },
  b: { kind: string | null; name: string }
): number {
  return (
    (KIND_ORDER[a.kind ?? ""] ?? 99) - (KIND_ORDER[b.kind ?? ""] ?? 99) ||
    a.name.localeCompare(b.name)
  );
}

// An environment name for display outside its project's own pages, where the
// project must be named too (e.g. "Kestrel Membership · Dev 1").
export function qualifiedEnvName(envName: string, projectName: string): string {
  return `${projectName} · ${envName}`;
}

type Sortable = { projectId: string; kind: string | null; name: string };

/** One project's environments in display order. */
export function environmentsOf<T extends Sortable>(
  envs: readonly T[],
  projectId: string
): T[] {
  return envs
    .filter((e) => e.projectId === projectId)
    .sort(compareEnvironments);
}

/** Environments grouped under their project, in the given project order. */
export function groupEnvironmentsByProject<
  P extends { id: string },
  T extends Sortable,
>(
  projects: readonly P[],
  envs: readonly T[]
): { project: P; environments: T[] }[] {
  return projects
    .map((project) => ({
      project,
      environments: environmentsOf(envs, project.id),
    }))
    .filter((group) => group.environments.length > 0);
}

// Sections that exist identically under every environment. Switching from one
// of these keeps the user on the same section in the target ("show me area X
// for another environment"). backup-restore is deliberately excluded: it's a
// source-specific flow, often mid-operation, so switching drops to the dashboard.
export const PARALLEL_SECTIONS: ReadonlySet<string> = new Set([
  "deploys",
  "databases",
  "mock-time",
  "mail",
  "storage",
  "history",
  "settings",
]);

// Project permission each gated section needs. The sidebar hides the same
// entries with this map, so a switch never lands on a 403.
// `satisfies` keeps the known keys non-optional under noUncheckedIndexedAccess.
export const SECTION_PERMS = {
  "mock-time": { clock: ["control"] },
  mail: { mail: ["read"] },
  storage: { variable: ["read"] },
  settings: { environment: ["update"] },
  variables: { variable: ["read"] },
} satisfies Record<string, ProjectPermissions>;

/** A page's whole address, to be read outside the app too. Browser only. */
export const absoluteHref = (locale: string, href: string): string =>
  `${window.location.origin}/${locale}${href}`;

/** Stands for the list of followed threads where a conversation id would. */
export const CHAT_THREADS = "threads";

/** A search of team chat, as the chat page's address holds it. */
export type ChatSearchAddress = {
  q: string;
  /** Only in this conversation. */
  conversationId: string | null;
  /** Only what this person wrote. */
  authorId: string | null;
};

/** A conversation on the chat page, or the followed threads. */
export function chatHref(
  conversationId: string | null,
  {
    threadId,
    messageId,
    search,
  }: {
    /** The first message of a thread to open beside it. */
    threadId?: string | null;
    /** Opens at this message: in the thread when there is one. */
    messageId?: string | null;
    /** What was found stays beside it, in place of the conversations. */
    search?: ChatSearchAddress | null;
  } = {}
): string {
  const query = new URLSearchParams();
  if (conversationId) {
    query.set("c", conversationId);
    if (threadId) query.set("t", threadId);
    if (messageId) query.set("m", messageId);
  }
  if (search) {
    query.set("q", search.q);
    if (search.conversationId) query.set("in", search.conversationId);
    if (search.authorId) query.set("from", search.authorId);
  }
  return query.size > 0 ? `/chat?${query}` : "/chat";
}

/** The whole address of a message, in its thread if it is in one. */
export const messageAddress = (
  locale: string,
  {
    conversationId,
    rootId,
    id,
  }: { conversationId: string; rootId: string | null; id: string }
): string =>
  absoluteHref(
    locale,
    chatHref(conversationId, { threadId: rootId, messageId: id })
  );

export type ProjectNavKey =
  "environments" | "issues" | "chat" | "releases" | "settings";

/**
 * The project-level pages a role may open, in sidebar order. `releasable` is
 * whether the project has any environment that deploys releases. `chatId` is
 * the project's channel: Chat is not a page of the project but a conversation
 * on the chat page.
 */
export function projectNavItems(
  projectKey: string,
  role: ProjectRole | null,
  releasable: boolean,
  chatId: string | null = null
): { key: ProjectNavKey; href: string }[] {
  if (!role) return [];
  const base = `/${projectKey}`;
  const allowed: Record<ProjectNavKey, boolean> = {
    environments: true,
    issues: true,
    chat: chatId !== null,
    releases: releasable && canProject(role, { deploy: ["view"] }),
    settings: canProject(role, SECTION_PERMS.settings),
  };
  const keys: ProjectNavKey[] = [
    "environments",
    "issues",
    "chat",
    "releases",
    "settings",
  ];
  return keys
    .filter((key) => allowed[key])
    .map((key) => ({
      key,
      href:
        key === "environments"
          ? base
          : key === "chat"
            ? chatHref(chatId)
            : `${base}/${key}`,
    }));
}

/** Whether any environment of the project deploys releases. */
export function isProjectReleasable(
  environments: readonly { projectId: string; projectReleasable: boolean }[],
  projectId: string
): boolean {
  return environments.some(
    (e) => e.projectId === projectId && e.projectReleasable
  );
}

export type SwitchEnvironment = {
  key: string;
  slug: string;
  hasMailpit: boolean;
  hasStorage: boolean;
};

export function canOpenSection(
  section: string,
  env: { hasMailpit: boolean; hasStorage: boolean },
  role: ProjectRole | null
): boolean {
  if (!role) return false;
  if (section === "mail" && !env.hasMailpit) return false;
  if (section === "storage" && !env.hasStorage) return false;
  const perm: ProjectPermissions | undefined =
    SECTION_PERMS[section as keyof typeof SECTION_PERMS];
  return !perm || canProject(role, perm);
}

/**
 * Where picking `env` in the environment switcher should go. `settingsTab` is
 * the current `?tab=` value; it is carried over when the target is Settings so
 * switching environments keeps the same tab open.
 */
export function environmentSwitchHref(
  env: SwitchEnvironment,
  from: NavPath,
  role: ProjectRole | null,
  settingsTab: string | null = null
): string {
  const base = `/${env.key}/${env.slug}`;
  if (
    from.scope === "env" &&
    from.section &&
    PARALLEL_SECTIONS.has(from.section) &&
    canOpenSection(from.section, env, role)
  ) {
    const href = `${base}/${from.section}`;
    return from.section === "settings" && settingsTab
      ? `${href}?tab=${encodeURIComponent(settingsTab)}`
      : href;
  }
  return base;
}

function latestBy<T>(
  items: readonly T[],
  at: (item: T) => number | undefined
): T | undefined {
  let latest: T | undefined;
  let latestAt = -Infinity;
  for (const item of items) {
    const t = at(item);
    if (t !== undefined && t > latestAt) {
      latest = item;
      latestAt = t;
    }
  }
  return latest;
}

/**
 * Where picking a project in the project switcher should go: the caller's most
 * recently opened environment there (same section when it can), the equivalent
 * project page, or the project Environments page. Picking the current project
 * goes to its Environments page, like the plain project crumb this replaced.
 *
 * `visitedAt` (environment id → browser epoch ms) carries visits made since the
 * shell's environment list was loaded: the root layout doesn't re-render on
 * client navigation, so its `lastAccessedAt` goes stale within a session.
 */
export function projectSwitchHref({
  projectKey,
  environments,
  role,
  from,
  visitedAt = {},
  releasable = false,
}: {
  projectKey: string;
  environments: readonly (SwitchEnvironment & {
    id: string;
    /** ISO timestamp, as the API sends it. */
    lastAccessedAt: string | null;
  })[];
  role: ProjectRole | null;
  from: NavPath;
  visitedAt?: Readonly<Record<string, number>>;
  /** Whether the target project deploys releases. */
  releasable?: boolean;
}): string {
  const environmentsPage = `/${projectKey}`;
  if (from.scope !== null && from.projectKey === projectKey)
    return environmentsPage;
  if (from.scope === "project") {
    const key = from.page === "issue" ? "issues" : from.page;
    const item = projectNavItems(projectKey, role, releasable).find(
      (i) => i.key === key
    );
    return item?.href ?? environmentsPage;
  }
  if (from.scope === "env") {
    // A visit this session is newer than anything the shell loaded, so it
    // wins outright. Each source is only compared within its own clock: the
    // browser's Date.now() and the server's timestamps aren't comparable.
    const latest =
      latestBy(environments, (env) => visitedAt[env.id]) ??
      latestBy(environments, (env) =>
        env.lastAccessedAt ? Date.parse(env.lastAccessedAt) : undefined
      );
    if (latest) return environmentSwitchHref(latest, from, role);
  }
  return environmentsPage;
}
