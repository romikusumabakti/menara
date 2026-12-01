import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  cloudflareZones,
  jiraConnections,
  jiraProjectLinks,
  projects,
  servers,
  tunnels,
  users,
} from "@/lib/db/schema";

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
