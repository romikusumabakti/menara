import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { useTranslations } from "use-intl";
import { EnvironmentSwitcher } from "@/components/nav/environment-switcher";
import { ProjectSwitcher } from "@/components/nav/project-switcher";
import { Separator } from "@/components/ui/separator";
import { useViewTransitionRouter } from "@/hooks/use-view-transition-router";
import { Link, usePathname, useSearchParams } from "@/i18n/navigation";
import { issueKey } from "@/lib/issue-key";
import {
  environmentSwitchHref,
  environmentsOf,
  isProjectReleasable,
  type NavPath,
  type NavProject,
  parseNavPath,
  projectSwitchHref,
} from "@/lib/nav-path";
import {
  canCreateProject,
  canProject,
  type OrgRole,
  type ProjectRole,
  SETUP_PERMISSIONS,
} from "@/lib/permissions";
import { cn } from "@/lib/utils";
import type { EnvironmentListItem } from "@/web/api/environments";
import { getIssueDetailQuery } from "@/web/api/issues";
import { getRunQuery } from "@/web/api/runs";

export type StaticSegment = {
  kind: "static";
  href?: string;
  // Either an i18n key or, for data-driven crumbs, the literal label to render.
  labelKey?: string;
  label?: string;
};

// Section landing pages that share a parent with deeper routes. Top-level
// list pages (e.g. /servers, /users, /account) intentionally show no crumb —
// the sidebar already highlights them and the in-page PageHeader carries the
// title. We only add crumbs where they reveal context the user can't see
// elsewhere (a sub-page name, or a deep route outside an environment).
function getStaticSegments(pathname: string): StaticSegment[] {
  // /servers/new
  if (pathname === "/servers/new") {
    return [
      { kind: "static", href: "/servers", labelKey: "breadcrumbs.servers" },
      { kind: "static", labelKey: "breadcrumbs.new" },
    ];
  }
  // /servers/[id]/terminal and /servers/[id]/files
  const serverSubPage = /^\/servers\/[^/]+\/(terminal|files)$/.exec(pathname);
  if (serverSubPage?.[1]) {
    return [
      { kind: "static", href: "/servers", labelKey: "breadcrumbs.servers" },
      { kind: "static", labelKey: `breadcrumbs.${serverSubPage[1]}` },
    ];
  }
  // /servers/[id] — edit view
  if (pathname.startsWith("/servers/")) {
    return [
      { kind: "static", href: "/servers", labelKey: "breadcrumbs.servers" },
      { kind: "static", labelKey: "breadcrumbs.edit" },
    ];
  }
  // /admin/jira/new
  if (pathname === "/admin/jira/new") {
    return [
      { kind: "static", href: "/admin/jira", labelKey: "breadcrumbs.jira" },
      { kind: "static", labelKey: "breadcrumbs.new" },
    ];
  }
  // /admin/jira/[id] — edit view
  if (pathname.startsWith("/admin/jira/")) {
    return [
      { kind: "static", href: "/admin/jira", labelKey: "breadcrumbs.jira" },
      { kind: "static", labelKey: "breadcrumbs.edit" },
    ];
  }
  // /admin/services/[serviceKey] — a service's page; the key is the crumb.
  if (pathname.startsWith("/admin/services/")) {
    return [
      {
        kind: "static",
        href: "/admin/services",
        labelKey: "breadcrumbs.serviceCatalog",
      },
      {
        kind: "static",
        label: decodeURIComponent(pathname.slice("/admin/services/".length)),
      },
    ];
  }
  // /account/change-password
  if (pathname === "/account/change-password") {
    return [
      { kind: "static", href: "/account", labelKey: "breadcrumbs.account" },
      { kind: "static", labelKey: "breadcrumbs.changePassword" },
    ];
  }
  return [];
}

// Map the environment sub-route slug onto an i18n key in the `breadcrumbs`
// namespace. Returning null means we render only the environment switcher (the
// environment dashboard itself — no extra crumb needed since the environment
// name already anchors the location).
function getEnvironmentSubKey(slug: string | undefined): string | null {
  switch (slug) {
    case "deploys":
      return "breadcrumbs.deploys";
    case "databases":
      return "breadcrumbs.databases";
    case "backup-restore":
      return "breadcrumbs.backupRestore";
    case "mock-time":
      return "breadcrumbs.mockTime";
    case "mail":
      return "breadcrumbs.mail";
    case "storage":
      return "breadcrumbs.storage";
    case "history":
      return "breadcrumbs.history";
    case "settings":
      return "breadcrumbs.settings";
    default:
      return null;
  }
}

// Crumbs after the switchers: the environment section (or Logs), or
// the project-level page's own name.
export function getTrailingSegments(
  nav: NavPath,
  activeEnv: EnvironmentListItem | null,
  // The issue's shown key once known (its Jira key when mirrored); until then
  // the Menara key from the URL.
  shownIssueKey?: string | null,
  // A run page's run description once known; until then a generic label.
  runTitle?: string | null
): StaticSegment[] {
  if (nav.scope === "env" && activeEnv) {
    if (nav.logs) {
      // The log viewer hangs off the Dashboard, which the environment crumb
      // already links to, so Logs stands alone as the current page.
      return [{ kind: "static", labelKey: "breadcrumbs.logs" }];
    }
    if (nav.runId) {
      return [
        {
          kind: "static",
          href: `/${nav.projectKey}/${nav.envSlug}/history`,
          labelKey: "breadcrumbs.history",
        },
        runTitle
          ? { kind: "static", label: runTitle }
          : { kind: "static", labelKey: "history.runFallbackTitle" },
      ];
    }
    const subKey = getEnvironmentSubKey(nav.section ?? undefined);
    return subKey ? [{ kind: "static", labelKey: subKey }] : [];
  }
  if (nav.scope === "project") {
    switch (nav.page) {
      case "issues":
        return [{ kind: "static", labelKey: "breadcrumbs.issues" }];
      case "issue":
        return [
          {
            kind: "static",
            href: `/${nav.projectKey}/issues`,
            labelKey: "breadcrumbs.issues",
          },
          {
            kind: "static",
            label: shownIssueKey ?? `${nav.projectKey}-${nav.issueNumber}`,
          },
        ];
      case "settings":
        return [{ kind: "static", labelKey: "breadcrumbs.settings" }];
      case "releases":
        return [{ kind: "static", labelKey: "breadcrumbs.releases" }];
      case "assistant":
        return [{ kind: "static", labelKey: "breadcrumbs.assistant" }];
      case "new-environment":
        return [{ kind: "static", labelKey: "breadcrumbs.newEnvironment" }];
      default:
        return [];
    }
  }
  return [];
}

function Slash() {
  return (
    <span
      className="shrink-0 text-muted-foreground/50 text-base font-light select-none"
      aria-hidden="true"
    >
      /
    </span>
  );
}

function StaticCrumb({
  href,
  label,
  isLast,
  title,
}: {
  href?: string;
  label: string;
  isLast: boolean;
  // Set for a data-driven label (a run's description), which may be cut.
  title?: string;
}) {
  // shrink-0: static crumbs are short (the current page); the switchers give
  // way first when the header runs out of room. A long data label (a run's
  // description) is capped and cut instead of pushing them out.
  const base =
    "shrink-0 max-w-64 text-sm font-medium px-2 h-8 inline-flex items-center rounded-md";
  const text = <span className="truncate">{label}</span>;
  if (href && !isLast) {
    return (
      <Link
        href={href}
        title={title}
        className={cn(
          base,
          "text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
        )}
      >
        {text}
      </Link>
    );
  }
  return (
    <span
      title={title}
      className={cn(base, isLast ? "text-foreground" : "text-muted-foreground")}
      aria-current={isLast ? "page" : undefined}
    >
      {text}
    </span>
  );
}

export function HeaderBreadcrumb({
  environments,
  projects,
  orgRole,
  projectRoles,
}: {
  environments: EnvironmentListItem[];
  projects: readonly NavProject[];
  orgRole: OrgRole;
  projectRoles: Record<string, ProjectRole>;
}) {
  const pathname = usePathname();
  const settingsTab = useSearchParams().get("tab");
  const t = useTranslations();
  // View Transitions give a switch a perceptible crossfade so it doesn't look
  // like an instant context wipe.
  const router = useViewTransitionRouter();

  const nav = parseNavPath(pathname);
  // The route loader has already cached this; the query only fills the crumb
  // with the Jira key of a mirrored issue.
  const issueNumber =
    nav.scope === "project" && nav.page === "issue"
      ? Number(nav.issueNumber)
      : 0;
  const { data: crumbIssue } = useQuery({
    ...getIssueDetailQuery(
      nav.scope === "project" ? nav.projectKey : "",
      issueNumber
    ),
    enabled: issueNumber > 0,
  });
  // Likewise the run page's loader has cached its run: the crumb names it.
  const runId = nav.scope === "env" ? nav.runId : null;
  const { data: crumbRun } = useQuery({
    ...getRunQuery(runId ?? ""),
    enabled: runId !== null,
  });
  const shownIssueKey = crumbIssue
    ? issueKey({
        projectKey: crumbIssue.project.key,
        number: crumbIssue.number,
        jiraKey: crumbIssue.jiraKey,
      })
    : null;
  // An unknown key (stale bookmark, revoked access) resolves to no project: the
  // page itself 404s, the header just falls back to static crumbs.
  const activeProject =
    nav.scope === null
      ? null
      : (projects.find((p) => p.key === nav.projectKey) ?? null);
  const projectEnvs = React.useMemo(
    () => (activeProject ? environmentsOf(environments, activeProject.id) : []),
    [environments, activeProject]
  );
  const activeEnv =
    nav.scope === "env"
      ? (projectEnvs.find((e) => e.slug === nav.envSlug) ?? null)
      : null;

  // Environments opened since the shell loaded. The root layout doesn't
  // re-render on client navigation, so `lastAccessedAt` alone would send a
  // project switch to whatever was most recent at the last hard load.
  const [visitedAt, setVisitedAt] = React.useState<Record<string, number>>({});
  const activeEnvId = activeEnv?.id;
  React.useEffect(() => {
    if (activeEnvId) {
      setVisitedAt((prev) => ({ ...prev, [activeEnvId]: Date.now() }));
    }
  }, [activeEnvId]);

  function go(href: string) {
    if (href !== pathname) router.push(href);
  }

  if (!activeProject) {
    const segments = getStaticSegments(pathname);
    if (segments.length === 0) return null;
    return (
      <Crumbs>
        {segments.map((seg, i) => (
          <React.Fragment key={`${seg.labelKey ?? seg.label}-${i}`}>
            {i > 0 && <Slash />}
            <StaticCrumb
              href={seg.href}
              label={seg.label ?? t(seg.labelKey as never)}
              isLast={i === segments.length - 1}
            />
          </React.Fragment>
        ))}
      </Crumbs>
    );
  }

  const role = projectRoles[activeProject.id] ?? null;
  const trailing = getTrailingSegments(
    nav,
    activeEnv,
    shownIssueKey,
    crumbRun?.description
  );

  return (
    <Crumbs>
      <ProjectSwitcher
        projects={projects}
        activeProject={activeProject}
        canCreateProject={canCreateProject(orgRole)}
        onSelect={(project) =>
          go(
            projectSwitchHref({
              projectKey: project.key,
              environments: environments.filter(
                (e) => e.projectId === project.id
              ),
              role: projectRoles[project.id] ?? null,
              from: nav,
              visitedAt,
              releasable: isProjectReleasable(environments, project.id),
            })
          )
        }
      />
      {nav.scope === "env" && (
        <>
          <Slash />
          <EnvironmentSwitcher
            environments={projectEnvs}
            activeEnvironment={activeEnv}
            projectName={activeProject.name}
            createHref={
              canProject(role, SETUP_PERMISSIONS)
                ? `/${activeProject.key}/environments/new`
                : null
            }
            onSelect={(env) =>
              go(environmentSwitchHref(env, nav, role, settingsTab))
            }
          />
        </>
      )}
      {trailing.map((seg, i) => (
        <React.Fragment key={`${seg.labelKey ?? seg.label}-${i}`}>
          <Slash />
          <StaticCrumb
            href={seg.href}
            label={seg.label ?? t(seg.labelKey as never)}
            title={seg.label}
            isLast={i === trailing.length - 1}
          />
        </React.Fragment>
      ))}
    </Crumbs>
  );
}

function Crumbs({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Separator
        orientation="vertical"
        className="h-5 data-vertical:self-center"
      />
      <nav aria-label="Breadcrumb" className="flex items-center gap-1 min-w-0">
        {children}
      </nav>
    </>
  );
}
