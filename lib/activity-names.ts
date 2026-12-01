import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { cloudflareZones, projects, servers } from "@/lib/db/schema";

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
