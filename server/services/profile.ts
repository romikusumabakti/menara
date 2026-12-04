import { eq } from "drizzle-orm";
import type { Locale } from "@/i18n/locales";
import { accentSchema } from "@/lib/accents";
import { recordActivity } from "@/lib/activity";
import { requireSession } from "@/lib/auth-session";
import { requireOrgPermission } from "@/lib/authz";
import { removeAvatar } from "@/lib/avatars";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { motifPreferenceSchema, storedMotif } from "@/lib/motifs";
import { isUniqueViolation } from "@/lib/people/names";
import type { ActionResponse } from "@/lib/types";
import {
  normalizeDisplayName,
  PROFILE_LIMITS,
  profileInputSchema,
  statusInputSchema,
  timeZoneSchema,
  uuidSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";

// Self-service profile edits. Every action here edits only the caller,
// except adminUpdateProfile and adminRemoveAvatar, which need user:update.

export async function updateProfile(input: unknown): Promise<ActionResponse> {
  const session = await requireSession();
  const t = await getServerTranslator("actionErrors");
  const parsed = profileInputSchema.safeParse(input);
  if (!parsed.success) return { success: false, message: t("invalidInput") };

  try {
    await db
      .update(users)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(eq(users.id, session.user.id));
  } catch (error) {
    if (isUniqueViolation(error))
      return { success: false, message: t("nameTaken") };
    throw error;
  }

  await recordActivity({
    actorId: session.user.id,
    action: "profile.updated",
    entityType: "user",
    entityId: session.user.id,
    data: { user: parsed.data.name },
  });
  // Name, timezone and avatar appear in the shell on every page.
  return { success: true, message: t("profileUpdated") };
}

export async function setStatus(input: unknown): Promise<ActionResponse> {
  const session = await requireSession();
  const t = await getServerTranslator("actionErrors");
  const parsed = statusInputSchema.safeParse(input);
  if (!parsed.success) return { success: false, message: t("invalidInput") };
  const expiresAt = parsed.data.expiresAt
    ? new Date(parsed.data.expiresAt)
    : null;
  if (expiresAt && expiresAt.getTime() <= Date.now()) {
    return { success: false, message: t("statusExpired") };
  }

  await db
    .update(users)
    .set({
      statusEmoji: parsed.data.emoji,
      statusText: parsed.data.text,
      statusExpiresAt: expiresAt,
      updatedAt: new Date(),
    })
    .where(eq(users.id, session.user.id));
  return { success: true, message: t("statusUpdated") };
}

export async function clearStatus(): Promise<ActionResponse> {
  const session = await requireSession();
  const t = await getServerTranslator("actionErrors");
  await db
    .update(users)
    .set({
      statusEmoji: null,
      statusText: null,
      statusExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(eq(users.id, session.user.id));
  return { success: true, message: t("statusCleared") };
}

export async function adminUpdateProfile(input: {
  userId: string;
  name: string;
  title: string | null;
}): Promise<ActionResponse> {
  const session = await requireOrgPermission({ user: ["update"] });
  const t = await getServerTranslator("actionErrors");
  if (!uuidSchema.safeParse(input.userId).success) {
    return { success: false, message: t("invalidInput") };
  }
  const name = normalizeDisplayName(input.name);
  const title = input.title?.trim() || null;
  if (!name) return { success: false, message: t("nameRequired") };
  if (name.length > PROFILE_LIMITS.name)
    return { success: false, message: t("nameTooLong") };
  if (title && title.length > PROFILE_LIMITS.title)
    return { success: false, message: t("invalidInput") };

  let result: { id: string }[];
  try {
    result = await db
      .update(users)
      .set({ name, title, updatedAt: new Date() })
      .where(eq(users.id, input.userId))
      .returning({ id: users.id });
  } catch (error) {
    if (isUniqueViolation(error))
      return { success: false, message: t("nameTaken") };
    throw error;
  }
  if (result.length === 0)
    return { success: false, message: t("errorGeneric") };

  await recordActivity({
    actorId: session.user.id,
    action: "profile.updated",
    entityType: "user",
    entityId: input.userId,
    data: { user: name },
  });
  return { success: true, message: t("nameUpdated") };
}

export async function adminRemoveAvatar(input: {
  userId: string;
}): Promise<ActionResponse> {
  const session = await requireOrgPermission({ user: ["update"] });
  const t = await getServerTranslator("actionErrors");
  if (!uuidSchema.safeParse(input.userId).success) {
    return { success: false, message: t("invalidInput") };
  }
  const [target] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!target) return { success: false, message: t("errorGeneric") };

  await removeAvatar(input.userId);
  await recordActivity({
    actorId: session.user.id,
    action: "profile.updated",
    entityType: "user",
    entityId: input.userId,
    data: { user: target.name },
  });
  // The avatar shows wherever the user appears, not just on admin pages.
  return { success: true, message: t("avatarRemoved") };
}

export async function setMyTimeZone(timezone: string): Promise<ActionResponse> {
  const session = await requireSession();
  const t = await getServerTranslator("actionErrors");
  if (!timeZoneSchema.safeParse(timezone).success) {
    return { success: false, message: t("invalidInput") };
  }
  await db
    .update(users)
    .set({ timezone, updatedAt: new Date() })
    .where(eq(users.id, session.user.id));
  return { success: true, message: t("profileUpdated") };
}

/** Save the caller's accent colour. The UI applies it optimistically. */
export async function setAccentColor(input: unknown): Promise<ActionResponse> {
  const session = await requireSession();
  const t = await getServerTranslator("actionErrors");
  const parsed = accentSchema.safeParse(input);
  if (!parsed.success) return { success: false, message: t("invalidInput") };

  await db
    .update(users)
    .set({ accentColor: parsed.data, updatedAt: new Date() })
    .where(eq(users.id, session.user.id));

  // The accent is on <html> and in the favicon link on every page.
  return { success: true };
}

/**
 * Store the caller's UI language, which their pushes are written in. The
 * client sends it on load when it differs from the stored one, and after a
 * switch. Refused in an impersonation session (403 localeImpersonation).
 */
export async function setMyLocale(locale: Locale): Promise<{ success: true }> {
  const session = await requireSession();
  // An admin acting as the user would write the admin's language into the
  // user's pushes.
  if (session.session.impersonatedBy) {
    throw new CodedHTTPException(
      403,
      "localeImpersonation",
      "The stored language cannot be changed while impersonating a user"
    );
  }
  await db.update(users).set({ locale }).where(eq(users.id, session.user.id));
  return { success: true };
}

/** Save the caller's background motif. The UI applies it optimistically. */
export async function setMotif(input: unknown): Promise<ActionResponse> {
  const session = await requireSession();
  const t = await getServerTranslator("actionErrors");
  const parsed = motifPreferenceSchema.safeParse(input);
  if (!parsed.success) return { success: false, message: t("invalidInput") };

  await db
    .update(users)
    .set({ motif: storedMotif(parsed.data), updatedAt: new Date() })
    .where(eq(users.id, session.user.id));

  // The sidebar watermark is rendered by the root layout.
  return { success: true };
}
