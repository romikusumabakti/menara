import { eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  cloudflareZones,
  databaseHosts,
  environments,
  issues,
  jiraConnections,
  jiraProjectLinks,
  projects,
  servers,
  tunnels,
  users,
} from "@/lib/db/schema";
import { issueKey } from "@/lib/issue-key";
import { canOrg, ORG_ROLES } from "@/lib/permissions";

// Display names for activity rows. Best-effort by design: a lookup that fails
// gives the fallback and never fails the change that already landed.

export async function bestEffort<T>(
  read: () => Promise<T>,
  fallback: T
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    console.error("Failed to read a name for the activity:", error);
    return fallback;
  }
}

export const serverNameOf = (id: string) =>
  bestEffort(async () => {
    const [row] = await db
      .select({ name: servers.name })
      .from(servers)
      .where(eq(servers.id, id))
      .limit(1);
    return row?.name ?? "";
  }, "");

/** A database host's label (the name people see), empty when it is gone. */
export const databaseHostNameOf = (id: string) =>
  bestEffort(async () => {
    const [row] = await db
      .select({ name: databaseHosts.label })
      .from(databaseHosts)
      .where(eq(databaseHosts.id, id))
      .limit(1);
    return row?.name ?? "";
  }, "");

export const zoneNameOf = (id: string) =>
  bestEffort(async () => {
    const [row] = await db
      .select({ name: cloudflareZones.name })
      .from(cloudflareZones)
      .where(eq(cloudflareZones.id, id))
      .limit(1);
    return row?.name ?? "";
  }, "");

export const projectNameOf = (id: string) =>
  bestEffort(async () => {
    const [row] = await db
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, id))
      .limit(1);
    return row?.name ?? "";
  }, "");

export const userNameOf = (id: string | null | undefined) =>
  bestEffort(async () => {
    if (!id) return "";
    const [row] = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    return row?.name ?? "";
  }, "");

export const environmentNameOf = (id: string | null | undefined) =>
  bestEffort(async () => {
    if (!id) return "";
    const [row] = await db
      .select({ name: environments.name })
      .from(environments)
      .where(eq(environments.id, id))
      .limit(1);
    return row?.name ?? "";
  }, "");

type IssueKeyParts = {
  projectId: string;
  number: number;
  jiraKey: string | null;
};

/** The shown key of each issue (its Jira key when mirrored), in input order. */
export const issueKeysOf = (rows: IssueKeyParts[]) =>
  bestEffort(async () => {
    if (rows.length === 0) return [];
    const projectRows = await db
      .select({ id: projects.id, key: projects.key })
      .from(projects)
      .where(inArray(projects.id, [...new Set(rows.map((r) => r.projectId))]));
    const keys = new Map(projectRows.map((p) => [p.id, p.key]));
    return rows.map((r) =>
      issueKey({
        projectKey: keys.get(r.projectId) ?? "",
        number: r.number,
        jiraKey: r.jiraKey,
      })
    );
  }, [] as string[]);

/** The shown key of one issue by id; empty when it is gone. */
export const issueKeyOf = (id: string | null | undefined) =>
  bestEffort(async () => {
    if (!id) return "";
    const [row] = await db
      .select({
        projectId: issues.projectId,
        number: issues.number,
        jiraKey: issues.jiraKey,
      })
      .from(issues)
      .where(eq(issues.id, id))
      .limit(1);
    if (!row) return "";
    const [key] = await issueKeysOf([row]);
    return key ?? "";
  }, "");

export const tunnelNameOf = (id: string) =>
  bestEffort(async () => {
    const [row] = await db
      .select({ name: tunnels.name })
      .from(tunnels)
      .where(eq(tunnels.id, id))
      .limit(1);
    return row?.name ?? "";
  }, "");

export const jiraConnectionNameOf = (id: string) =>
  bestEffort(async () => {
    const [row] = await db
      .select({ name: jiraConnections.name })
      .from(jiraConnections)
      .where(eq(jiraConnections.id, id))
      .limit(1);
    return row?.name ?? "";
  }, "");

export const jiraLinkedProjectNamesOf = (connectionId: string) =>
  bestEffort(async () => {
    const rows = await db
      .select({ name: projects.name })
      .from(jiraProjectLinks)
      .innerJoin(projects, eq(projects.id, jiraProjectLinks.projectId))
      .where(eq(jiraProjectLinks.connectionId, connectionId))
      .orderBy(projects.name);
    return rows.map((row) => row.name);
  }, [] as string[]);

/** A URL without `user:password@`, for display in an activity row. */
export function withoutCredentials(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return url.replace(/\/\/[^/@\s]*@/, "//");
  }
}

/** A list of names joined for display, cut at 200 characters. */
export function joinNames(names: string[]): string {
  const text = names.join(", ");
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/**
 * Whether everyone who can read the activity feed (the org roles holding
 * `audit:read`, derived from lib/permissions) can also read a knowledge
 * collection visible to `visibleToRoles`: an empty list is every role, and a
 * list that names every audit role is open too. A role with `knowledge:manage`
 * sees every collection without being listed (a list never names admin), so
 * it never counts against a list; one that cannot read knowledge at all
 * makes every collection not open. Activity rows about a collection that is not
 * open to them must not carry its titles or names.
 */
export function openToAuditors(visibleToRoles: readonly string[]): boolean {
  const auditors = ORG_ROLES.filter(
    (role) =>
      canOrg(role, { audit: ["read"] }) &&
      !canOrg(role, { knowledge: ["manage"] })
  );
  // An auditor who cannot read knowledge at all opens nothing.
  if (!auditors.every((role) => canOrg(role, { knowledge: ["read"] }))) {
    return false;
  }
  if (visibleToRoles.length === 0) return true;
  return auditors.every((role) => visibleToRoles.includes(role));
}
