import { describe, expect, it } from "vitest";
import {
  canOpenSection,
  compareEnvironments,
  environmentSwitchHref,
  environmentsOf,
  groupEnvironmentsByProject,
  isProjectReleasable,
  PARALLEL_SECTIONS,
  parseNavPath,
  projectNavItems,
  projectSwitchHref,
  qualifiedEnvName,
  runHref,
  stripProjectPrefix,
} from "@/lib/nav-path";
import { canProject } from "@/lib/permissions";

// next-intl's usePathname returns the path without the locale prefix, which is
// what every caller passes in.
describe("parseNavPath", () => {
  it.each([
    [
      "/CMEM/prod",
      {
        scope: "env",
        projectKey: "CMEM",
        envSlug: "prod",
        section: null,
        logs: false,
        runId: null,
      },
    ],
    [
      "/CMEM/prod/services",
      {
        scope: "env",
        projectKey: "CMEM",
        envSlug: "prod",
        section: "services",
        logs: false,
        runId: null,
      },
    ],
    [
      "/CMEM/prod/services/db/logs",
      {
        scope: "env",
        projectKey: "CMEM",
        envSlug: "prod",
        section: "services",
        logs: true,
        runId: null,
      },
    ],
    [
      "/CMEM/fee-daily-129/mock-time",
      {
        scope: "env",
        projectKey: "CMEM",
        envSlug: "fee-daily-129",
        section: "mock-time",
        logs: false,
        runId: null,
      },
    ],
    [
      "/CMEM/prod/history/0197f3a0-1b2c-7def-8000-0000000000b1",
      {
        scope: "env",
        projectKey: "CMEM",
        envSlug: "prod",
        section: "history",
        logs: false,
        runId: "0197f3a0-1b2c-7def-8000-0000000000b1",
      },
    ],
  ])("reads environment path %s", (path, expected) => {
    expect(parseNavPath(path)).toEqual(expected as never);
  });

  it.each([
    ["/CMEM", "environments"],
    ["/CMEM/settings", "settings"],
    ["/CMEM/issues", "issues"],
    ["/CMEM/issues/42", "issue"],
    ["/CMEM/environments/new", "new-environment"],
    ["/CMEM/members", "other"],
    ["/CMEM/milestones", "other"],
    ["/CMEM/releases", "releases"],
    ["/CMEM/new", "other"],
  ])("reads project-level path %s as %s", (path, page) => {
    expect(parseNavPath(path)).toEqual({
      scope: "project",
      projectKey: "CMEM",
      page,
      issueNumber: path === "/CMEM/issues/42" ? "42" : null,
    } as never);
  });

  it.each([
    "/",
    "/projects",
    "/issues",
    "/admin/jira",
    "/servers/new",
    "/account/change-password",
    "/PROJECTS",
    "/ISSUES/12",
    "/C",
    "/cmem/prod",
    "/CMEM/Prod",
  ])("treats %s as outside any project", (path) => {
    expect(parseNavPath(path)).toEqual({ scope: null });
  });
});

describe("parseNavPath project pages", () => {
  it.each([
    ["/HMEM/issues", "issues"],
    ["/HMEM/releases", "releases"],
    ["/HMEM/settings", "settings"],
  ])("%s is the %s page", (path, page) => {
    expect(parseNavPath(path)).toEqual({
      scope: "project",
      projectKey: "HMEM",
      page,
      issueNumber: null,
    });
  });
  it("reads an issue detail with its number", () => {
    expect(parseNavPath("/HMEM/issues/42")).toEqual({
      scope: "project",
      projectKey: "HMEM",
      page: "issue",
      issueNumber: "42",
    });
  });
});

describe("projectNavItems", () => {
  it("gives an engineer every page of a releasable project, in order", () => {
    expect(projectNavItems("HMEM", "engineer", true)).toEqual([
      { key: "environments", href: "/HMEM" },
      { key: "issues", href: "/HMEM/issues" },
      { key: "releases", href: "/HMEM/releases" },
      { key: "settings", href: "/HMEM/settings" },
    ]);
  });
  it("drops Releases for a container-only project", () => {
    expect(
      projectNavItems("KMEM", "engineer", false).map((i) => i.key)
    ).not.toContain("releases");
  });
  it("gives QA only what its role allows", () => {
    // Derived from canProject so the test follows the role matrix.
    const keys = projectNavItems("HMEM", "qa", true).map((i) => i.key);
    expect(keys.slice(0, 2)).toEqual(["environments", "issues"]);
    expect(keys.includes("settings")).toBe(
      canProject("qa", { environment: ["update"] })
    );
    expect(keys.includes("releases")).toBe(
      canProject("qa", { deploy: ["view"] })
    );
  });
  it("is empty without a role", () => {
    expect(projectNavItems("HMEM", null, true)).toEqual([]);
  });
});

describe("isProjectReleasable", () => {
  const envs = [
    { projectId: "p1", projectReleasable: false },
    { projectId: "p1", projectReleasable: true },
    { projectId: "p2", projectReleasable: false },
  ];
  it("is true when any environment of the project says so", () => {
    expect(isProjectReleasable(envs, "p1")).toBe(true);
  });
  it("is false when none of the project's environments says so", () => {
    expect(isProjectReleasable(envs, "p2")).toBe(false);
  });
  it("is false for a project without environments", () => {
    expect(isProjectReleasable([], "p1")).toBe(false);
  });
});

describe("compareEnvironments", () => {
  it("orders by kind (dev, qa, sandbox, release, prod, none), then name", () => {
    const envs = [
      { kind: null, name: "Alpha" },
      { kind: "prod", name: "Prod" },
      { kind: "qa", name: "core2 (QA Wulan)" },
      { kind: "dev", name: "core3" },
      { kind: "release", name: "Release" },
      { kind: "qa", name: "core (QA Annisa)" },
      { kind: "sandbox", name: "Sandbox" },
    ];
    expect([...envs].sort(compareEnvironments).map((e) => e.name)).toEqual([
      "core3",
      "core (QA Annisa)",
      "core2 (QA Wulan)",
      "Sandbox",
      "Release",
      "Prod",
      "Alpha",
    ]);
  });
});

describe("stripProjectPrefix", () => {
  it.each([
    ["Heron Membership P2SK (137)", "Heron Membership", "P2SK (137)"],
    ["heron membership - Release", "Heron Membership", "Release"],
    ["Heron Membership", "Heron Membership", "Heron Membership"],
    ["Fee Daily (129)", "Heron Membership", "Fee Daily (129)"],
    ["Anything", "", "Anything"],
  ])("%s under %s -> %s", (env, project, expected) => {
    expect(stripProjectPrefix(env, project)).toBe(expected);
  });
});

describe("qualifiedEnvName", () => {
  it.each([
    ["Dev 1", "Kestrel Membership", "Kestrel Membership · Dev 1"],
    [
      "Kestrel Membership Dev 1",
      "Kestrel Membership",
      "Kestrel Membership · Dev 1",
    ],
    [
      "Kestrel Membership",
      "Kestrel Membership",
      "Kestrel Membership · Kestrel Membership",
    ],
  ])("%s in %s -> %s", (envName, project, expected) => {
    expect(qualifiedEnvName(envName, project)).toBe(expected);
  });
});

const env = (
  id: string,
  projectId: string,
  name: string,
  kind: string | null = null
) => ({ id, projectId, name, kind });

describe("environmentsOf", () => {
  it("keeps only the project's environments, in kind order", () => {
    const envs = [
      env("1", "a", "Release", "release"),
      env("2", "b", "Other"),
      env("3", "a", "Dev", "dev"),
    ];
    expect(environmentsOf(envs, "a").map((e) => e.id)).toEqual(["3", "1"]);
  });

  it("returns an empty list for a project without environments", () => {
    expect(environmentsOf([env("1", "a", "Dev")], "z")).toEqual([]);
  });
});

describe("groupEnvironmentsByProject", () => {
  const projects = [
    { id: "a", name: "Heron Membership" },
    { id: "b", name: "Common Membership" },
    { id: "c", name: "Empty Project" },
  ];

  it("keeps project order, drops empty projects, sorts each group", () => {
    const envs = [
      env("1", "b", "Release", "release"),
      env("2", "a", "Release", "release"),
      env("3", "a", "Fee Daily", "dev"),
    ];
    const groups = groupEnvironmentsByProject(projects, envs);
    expect(groups.map((g) => g.project.id)).toEqual(["a", "b"]);
    expect(groups[0]?.environments.map((e) => e.id)).toEqual(["3", "2"]);
    // Same-named environments stay in their own project's group.
    expect(groups[1]?.environments.map((e) => e.id)).toEqual(["1"]);
  });
});

const target = (
  slug: string,
  lastAccessedAt: string | null,
  hasMailpit = true
) => ({
  id: slug,
  key: "KESTREL",
  slug,
  hasMailpit,
  hasStorage: true,
  lastAccessedAt,
});

describe("canOpenSection", () => {
  it("needs a connected Mailpit for mail", () => {
    expect(
      canOpenSection(
        "mail",
        { hasMailpit: false, hasStorage: false },
        "engineer"
      )
    ).toBe(false);
    expect(
      canOpenSection(
        "mail",
        { hasMailpit: true, hasStorage: false },
        "engineer"
      )
    ).toBe(true);
  });
  it("needs a configured storage and variable read for storage", () => {
    const env = { hasMailpit: false, hasStorage: true };
    expect(canOpenSection("storage", env, "engineer")).toBe(true);
    expect(
      canOpenSection("storage", { ...env, hasStorage: false }, "engineer")
    ).toBe(false);
    expect(canOpenSection("storage", env, "qa")).toBe(false);
    expect(canOpenSection("storage", env, null)).toBe(false);
  });
  it("checks the section permission against the role", () => {
    expect(
      canOpenSection(
        "settings",
        { hasMailpit: true, hasStorage: false },
        "viewer"
      )
    ).toBe(false);
    expect(
      canOpenSection(
        "settings",
        { hasMailpit: true, hasStorage: false },
        "engineer"
      )
    ).toBe(true);
  });
  it("allows ungated sections for any member", () => {
    expect(
      canOpenSection(
        "deploys",
        { hasMailpit: false, hasStorage: false },
        "viewer"
      )
    ).toBe(true);
  });
  it("denies everything without a role", () => {
    expect(
      canOpenSection("settings", { hasMailpit: true, hasStorage: false }, null)
    ).toBe(false);
  });
});

describe("PARALLEL_SECTIONS", () => {
  it("keeps Services out of the parallel sections", () => {
    expect(PARALLEL_SECTIONS.has("services")).toBe(false);
  });
});

describe("environmentSwitchHref", () => {
  const dest = { key: "CMEM", slug: "qa", hasMailpit: false, hasStorage: true };

  it("keeps a parallel section", () => {
    expect(
      environmentSwitchHref(dest, parseNavPath("/CMEM/prod/deploys"), "viewer")
    ).toBe("/CMEM/qa/deploys");
  });
  it("goes from a log viewer to the target's Dashboard", () => {
    expect(
      environmentSwitchHref(
        dest,
        parseNavPath("/CMEM/prod/services/db/logs"),
        "viewer"
      )
    ).toBe("/CMEM/qa");
  });
  it("carries the settings tab to the target's Settings", () => {
    expect(
      environmentSwitchHref(
        dest,
        parseNavPath("/CMEM/prod/settings"),
        "engineer",
        "variables"
      )
    ).toBe("/CMEM/qa/settings?tab=variables");
  });
  it("ignores the tab outside Settings", () => {
    expect(
      environmentSwitchHref(
        dest,
        parseNavPath("/CMEM/prod/deploys"),
        "viewer",
        "variables"
      )
    ).toBe("/CMEM/qa/deploys");
  });
  it("drops non-parallel sections to the dashboard", () => {
    expect(
      environmentSwitchHref(
        dest,
        parseNavPath("/CMEM/prod/backup-restore"),
        "engineer"
      )
    ).toBe("/CMEM/qa");
  });
  it("drops mail when the target has no Mailpit", () => {
    expect(
      environmentSwitchHref(dest, parseNavPath("/CMEM/prod/mail"), "engineer")
    ).toBe("/CMEM/qa");
  });
  it("drops a section the role may not open", () => {
    expect(
      environmentSwitchHref(dest, parseNavPath("/CMEM/prod/settings"), "viewer")
    ).toBe("/CMEM/qa");
  });
  it("no longer treats variables as a parallel section", () => {
    expect(PARALLEL_SECTIONS.has("variables")).toBe(false);
  });
  it("no longer treats issues as a parallel section", () => {
    expect(
      environmentSwitchHref(dest, parseNavPath("/CMEM/prod/issues"), "engineer")
    ).toBe("/CMEM/qa");
  });
  it("lands on the dashboard from a project-level page", () => {
    expect(
      environmentSwitchHref(dest, parseNavPath("/CMEM/settings"), "engineer")
    ).toBe("/CMEM/qa");
  });
});

describe("projectSwitchHref", () => {
  const environments = [
    target("old", "2026-10-01T00:00:00Z"),
    target("never", null),
    target("latest", "2026-10-08T00:00:00Z"),
  ];

  it("lands on the most recently opened environment, same section", () => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments,
        role: "viewer",
        from: parseNavPath("/CMEM/prod/deploys"),
      })
    ).toBe("/KESTREL/latest/deploys");
  });
  it("uses the landing environment's dashboard for a non-parallel section", () => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments,
        role: "engineer",
        from: parseNavPath("/CMEM/prod/backup-restore"),
      })
    ).toBe("/KESTREL/latest");
  });
  it("falls back to the overview when no environment was ever opened", () => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments: [target("never", null)],
        role: "viewer",
        from: parseNavPath("/CMEM/prod/deploys"),
      })
    ).toBe("/KESTREL");
  });
  it("falls back to the overview for a project without environments", () => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments: [],
        role: "viewer",
        from: parseNavPath("/CMEM/prod"),
      })
    ).toBe("/KESTREL");
  });
  it("keeps project settings when permitted", () => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments,
        role: "engineer",
        from: parseNavPath("/CMEM/settings"),
      })
    ).toBe("/KESTREL/settings");
  });
  it("drops project settings to the overview when not permitted", () => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments,
        role: "viewer",
        from: parseNavPath("/CMEM/settings"),
      })
    ).toBe("/KESTREL");
  });
  it.each([
    ["/CMEM/issues", true, "/KESTREL/issues"],
    ["/CMEM/issues/42", true, "/KESTREL/issues"],
    ["/CMEM/milestones", true, "/KESTREL"],
    ["/CMEM/members", true, "/KESTREL"],
    ["/CMEM/releases", true, "/KESTREL/releases"],
    ["/CMEM/releases", false, "/KESTREL"],
  ])("from %s (target releasable %s) goes to %s", (path, releasable, href) => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments,
        role: "engineer",
        from: parseNavPath(path),
        releasable,
      })
    ).toBe(href);
  });
  it.each(["/CMEM", "/CMEM/environments/new"])(
    "goes from %s to the overview",
    (path) => {
      expect(
        projectSwitchHref({
          projectKey: "KESTREL",
          environments,
          role: "engineer",
          from: parseNavPath(path),
        })
      ).toBe("/KESTREL");
    }
  );
});

describe("projectSwitchHref within a session", () => {
  const environments = [
    target("old", "2026-10-01T00:00:00Z"),
    target("latest", "2026-10-08T00:00:00Z"),
  ];

  // The shell's environment list is loaded once per hard load, so a visit made
  // since then only exists in the client's session record.
  it("prefers an environment visited this session over stale server data", () => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments,
        role: "viewer",
        from: parseNavPath("/CMEM/prod/deploys"),
        visitedAt: { old: Date.parse("2026-10-09T10:00:00Z") },
      })
    ).toBe("/KESTREL/old/deploys");
  });

  // Server timestamps and the browser clock aren't comparable (a
  // `timestamp without time zone` read as UTC can sit hours in the future), so
  // any visit this session must beat any server timestamp.
  it("prefers a session visit even when server timestamps look newer", () => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments: [
          target("old", "2026-10-01T00:00:00Z"),
          target("skewed", "2099-01-01T00:00:00Z"),
        ],
        role: "viewer",
        from: parseNavPath("/CMEM/prod/deploys"),
        visitedAt: { old: Date.parse("2026-10-09T10:00:00Z") },
      })
    ).toBe("/KESTREL/old/deploys");
  });

  it("treats a session visit as opened for a never-opened environment", () => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments: [target("never", null)],
        role: "viewer",
        from: parseNavPath("/CMEM/prod"),
        visitedAt: { never: Date.parse("2026-10-09T10:00:00Z") },
      })
    ).toBe("/KESTREL/never");
  });
});

describe("projectSwitchHref for the active project", () => {
  // Picking the project you're already in is the way back to its overview,
  // like the plain project crumb it replaced.
  it.each([
    "/KESTREL/latest/services",
    "/KESTREL/settings",
    "/KESTREL/issues/7",
  ])("goes from %s to the overview", (path) => {
    expect(
      projectSwitchHref({
        projectKey: "KESTREL",
        environments: [target("latest", "2026-10-08T00:00:00Z")],
        role: "engineer",
        from: parseNavPath(path),
      })
    ).toBe("/KESTREL");
  });
});

describe("runHref", () => {
  it("is the run's page under the environment's History", () => {
    expect(runHref("/ACME/qa", "0197f3a0-1b2c-7def-8000-0000000000b1")).toBe(
      "/ACME/qa/history/0197f3a0-1b2c-7def-8000-0000000000b1"
    );
  });

  it("reads back as the run of that environment", () => {
    const nav = parseNavPath(runHref("/ACME/qa", "r1"));
    expect(nav).toMatchObject({
      scope: "env",
      section: "history",
      runId: "r1",
    });
  });
});
