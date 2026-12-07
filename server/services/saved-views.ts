import { and, asc, eq } from "drizzle-orm";
import type { AccessScope } from "@/lib/access-scope";
import { requireSession } from "@/lib/auth-session";
import { db } from "@/lib/db";
import { type SavedView, savedViews } from "@/lib/db/schema";

// A person's saved issue views: their own, needing only a session (the UI)
// or a scope (an agent's, `…For`), whose person they belong to.

/** The current user's saved issue views, oldest first. */
export async function listSavedViews(): Promise<SavedView[]> {
  return listSavedViewsOf((await requireSession()).user.id);
}

/** listSavedViews for a scope (an agent's): its person's views. */
export async function listSavedViewsFor(
  scope: AccessScope
): Promise<SavedView[]> {
  return listSavedViewsOf(scope.userId);
}

async function listSavedViewsOf(userId: string): Promise<SavedView[]> {
  try {
    return await db
      .select()
      .from(savedViews)
      .where(eq(savedViews.userId, userId))
      .orderBy(asc(savedViews.createdAt));
  } catch (error) {
    console.error("Failed to list saved views:", error);
    return [];
  }
}

export async function createSavedView(
  name: string,
  params: Record<string, string>
): Promise<{ success: boolean }> {
  return createSavedViewOf((await requireSession()).user.id, name, params);
}

/** createSavedView for a scope (an agent's): a view of its person's. */
export async function createSavedViewFor(
  scope: AccessScope,
  name: string,
  params: Record<string, string>
): Promise<{ success: boolean }> {
  return createSavedViewOf(scope.userId, name, params);
}

async function createSavedViewOf(
  userId: string,
  name: string,
  params: Record<string, string>
): Promise<{ success: boolean }> {
  const trimmed = name.trim().slice(0, 80);
  if (!trimmed) return { success: false };
  try {
    await db.insert(savedViews).values({ userId, name: trimmed, params });
    return { success: true };
  } catch (error) {
    console.error("Failed to create saved view:", error);
    return { success: false };
  }
}

export async function deleteSavedView(
  id: string
): Promise<{ success: boolean }> {
  return deleteSavedViewOf((await requireSession()).user.id, id);
}

/** deleteSavedView for a scope (an agent's): only its person's own view. */
export async function deleteSavedViewFor(
  scope: AccessScope,
  id: string
): Promise<{ success: boolean }> {
  return deleteSavedViewOf(scope.userId, id);
}

async function deleteSavedViewOf(
  userId: string,
  id: string
): Promise<{ success: boolean }> {
  try {
    await db
      .delete(savedViews)
      .where(and(eq(savedViews.id, id), eq(savedViews.userId, userId)));
    return { success: true };
  } catch (error) {
    console.error("Failed to delete saved view:", error);
    return { success: false };
  }
}
