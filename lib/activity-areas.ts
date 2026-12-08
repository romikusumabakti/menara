// The Activity page's "area" filter: coarse groups of activity_log actions,
// matched by the action's prefix (everything up to and including a dot).

export const ACTIVITY_AREAS = [
  "issues",
  "environments",
  "deploys",
  "servers",
  "people",
  "projects",
  "instance",
  "knowledge",
  "integrations",
] as const;
export type ActivityArea = (typeof ACTIVITY_AREAS)[number];

const PREFIXES: Record<ActivityArea, readonly string[]> = {
  issues: ["issue.", "test."],
  environments: [
    "environment.",
    "storage.",
    "mailpit.",
    "mail.",
    "dbClient.",
    "variable.",
    "variables.",
    "variableTemplate.",
    "database.",
    "service.",
    "mockTime.",
  ],
  deploys: [
    "deploy.",
    "deployTarget.",
    "deployLock.",
    "app.",
    "run.",
    "release.",
  ],
  servers: [
    "server.",
    "database_host.",
    "terminal.",
    "files.",
    "tunnel.",
    "cloudflare_account.",
    "proxmox.guest.",
    "proxmox.connection.",
  ],
  people: ["user.", "member.", "profile.", "auth."],
  projects: ["project.", "projectGroup."],
  instance: ["instance.", "mcp.", "assistant.", "approval."],
  knowledge: ["knowledge."],
  integrations: [
    "ciConnection.",
    "jiraConnection.",
    "jiraLink.",
    "cloudflareZone.",
    "serviceCatalog.",
  ],
};

/** The action prefixes (each ending in ".") that make up an area. */
export function actionPrefixes(area: ActivityArea): readonly string[] {
  return PREFIXES[area];
}

/** The area an action belongs to, or null for an action outside all of them. */
export function activityArea(action: string): ActivityArea | null {
  for (const area of ACTIVITY_AREAS) {
    if (PREFIXES[area].some((prefix) => action.startsWith(prefix))) {
      return area;
    }
  }
  return null;
}
