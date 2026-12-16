import { eq } from "drizzle-orm";
import type { Locale } from "@/i18n/locales";
import { accentSchema } from "@/lib/accents";
import { type AccessScope, accessScopeFromSession } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { requireSession } from "@/lib/auth-session";
import { removeAvatar } from "@/lib/avatars";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { verifyJiraAccount } from "@/lib/jira/accounts";
import { motifPreferenceSchema, storedMotif } from "@/lib/motifs";
import { isUniqueViolation } from "@/lib/people/names";
import type { ActionResponse } from "@/lib/types";
import type { WorkingHours } from "@/lib/user-display";
import {
  normalizeDisplayName,
  PROFILE_LIMITS,
  profileInputSchema,
  statusInputSchema,
  timeZoneSchema,
  uuidSchema,
} from "@/lib/validation";
import { CodedHTTPException, notFound } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";
import {
  type PeopleOutcome,
  refusedPeople,
  respondPeople,
} from "@/server/services/people-outcome";

// Self-service profile edits. Every action here edits only the caller,
// except adminUpdateProfile and adminRemoveAvatar, which need user:update.

/** The caller of an own-data core: their id is all it needs. */
type Own = Pick<AccessScope, "userId">;

/** Why an own-profile core refused its input; the wrappers word it. */
export type ProfileRefusal = "invalidInput" | "nameTaken" | "statusExpired";
export type ProfileOutcome =
  { ok: true } | { ok: false; error: ProfileRefusal };

const done: ProfileOutcome = { ok: true };
const refused = (error: ProfileRefusal): ProfileOutcome => ({
  ok: false,
  error,
});

/** The session's own scope, and how the UI words an outcome. */
async function ownOf(): Promise<Own> {
  return { userId: (await requireSession()).user.id };
}

async function respond(
  outcome: ProfileOutcome,
  success: string | null
): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");
  if (!outcome.ok) return { success: false, message: t(outcome.error) };
  return success ? { success: true, message: t(success) } : { success: true };
}

/**
 * An agent's change of the caller's profile shows on the activity feed, as
 * the UI's own profile edit does; the UI records none for the small
 * preference switches, so only an agent's call (`via`) does.
 */
async function recordAgentChange(
  userId: string,
  via: WriteVia | undefined
): Promise<void> {
  if (!via) return;
  const [row] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const shown = row?.name ?? "";
  await recordActivity({
    actorId: userId,
    action: "profile.updated",
    entityType: "user",
    entityId: userId,
    data: { user: shown, ...viaActivityData(via) },
  });
}

/** The caller's own profile as the agents read it back. */
export type OwnProfile = {
  name: string;
  preferredName: string | null;
  title: string | null;
  bio: string | null;
  timezone: string | null;
  workingHours: WorkingHours | null;
  statusEmoji: string | null;
  statusText: string | null;
  statusExpiresAt: Date | null;
  accentColor: string | null;
  motif: string | null;
  locale: string | null;
};

/** The caller's own profile row. */
export async function getOwnProfileFor(scope: Own): Promise<OwnProfile> {
  const [row] = await db
    .select({
      name: users.name,
      preferredName: users.preferredName,
      title: users.title,
      bio: users.bio,
      timezone: users.timezone,
      workingHours: users.workingHours,
      statusEmoji: users.statusEmoji,
      statusText: users.statusText,
      statusExpiresAt: users.statusExpiresAt,
      accentColor: users.accentColor,
      motif: users.motif,
      locale: users.locale,
    })
    .from(users)
    .where(eq(users.id, scope.userId))
    .limit(1);
  if (!row) notFound();
  return row;
}

/**
 * Whether the caller has a linked Microsoft account (the "Use Microsoft
 * photo" control) and a password (Entra-only users have none, so two-factor,
 * which asks for the password, does not apply to them). Their own rows only.
 */
export async function getAccountFor(
  scope: Own
): Promise<{ hasMicrosoftAccount: boolean; hasPassword: boolean }> {
  const microsoftAccount = await db.query.accounts.findFirst({
    where: { userId: scope.userId, providerId: "microsoft" },
    columns: { id: true },
  });
  const passwordAccount = await db.query.accounts.findFirst({
    where: { userId: scope.userId, providerId: "credential" },
    columns: { id: true },
  });
  return {
    hasMicrosoftAccount: Boolean(microsoftAccount),
    hasPassword: Boolean(passwordAccount),
  };
}

export async function updateProfileFor(
  scope: Own,
  input: unknown,
  via?: WriteVia
): Promise<ProfileOutcome> {
  const parsed = profileInputSchema.safeParse(input);
  if (!parsed.success) return refused("invalidInput");

  try {
    await db
      .update(users)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(eq(users.id, scope.userId));
  } catch (error) {
    if (isUniqueViolation(error)) return refused("nameTaken");
    throw error;
  }

  await recordActivity({
    actorId: scope.userId,
    action: "profile.updated",
    entityType: "user",
    entityId: scope.userId,
    data: { user: parsed.data.name, ...viaActivityData(via) },
  });
  // Name, timezone and avatar appear in the shell on every page.
  return done;
}

export async function updateProfile(input: unknown): Promise<ActionResponse> {
  return respond(
    await updateProfileFor(await ownOf(), input),
    "profileUpdated"
  );
}

export async function setStatusFor(
  scope: Own,
  input: unknown,
  via?: WriteVia
): Promise<ProfileOutcome> {
  const parsed = statusInputSchema.safeParse(input);
  if (!parsed.success) return refused("invalidInput");
  const expiresAt = parsed.data.expiresAt
    ? new Date(parsed.data.expiresAt)
    : null;
  if (expiresAt && expiresAt.getTime() <= Date.now()) {
    return refused("statusExpired");
  }

  await db
    .update(users)
    .set({
      statusEmoji: parsed.data.emoji,
      statusText: parsed.data.text,
      statusExpiresAt: expiresAt,
      updatedAt: new Date(),
    })
    .where(eq(users.id, scope.userId));
  await recordAgentChange(scope.userId, via);
  return done;
}

export async function setStatus(input: unknown): Promise<ActionResponse> {
  return respond(await setStatusFor(await ownOf(), input), "statusUpdated");
}

export async function clearStatusFor(
  scope: Own,
  via?: WriteVia
): Promise<ProfileOutcome> {
  await db
    .update(users)
    .set({
      statusEmoji: null,
      statusText: null,
      statusExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(eq(users.id, scope.userId));
  await recordAgentChange(scope.userId, via);
  return done;
}

export async function clearStatus(): Promise<ActionResponse> {
  return respond(await clearStatusFor(await ownOf()), "statusCleared");
}

/** What an admin may change on another person's profile; an absent field stays. */
export type AdminProfileInput = {
  userId: string;
  name?: string;
  title?: string | null;
  /** Their Jira account id, checked against Jira; null or "" unlinks. */
  jiraAccountId?: string | null;
};

/** A Jira account id: Cloud's are 24-128 characters, Data Center's a username. */
const JIRA_ACCOUNT_ID_MAX = 128;

export async function adminUpdateProfileFor(
  scope: AccessScope,
  input: AdminProfileInput,
  via?: WriteVia
): Promise<
  PeopleOutcome<{
    name: string;
    title: string | null;
    jiraAccountId: string | null;
  }>
> {
  await requireStrongOrgPermissionIn(scope, { user: ["update"] }, via, "write");
  if (!uuidSchema.safeParse(input.userId).success) {
    return refusedPeople("invalidInput");
  }
  const set: Partial<
    Pick<typeof users.$inferInsert, "name" | "title" | "jiraAccountId">
  > = {};
  if (input.name !== undefined) {
    const name = normalizeDisplayName(input.name);
    if (!name) return refusedPeople("nameRequired");
    if (name.length > PROFILE_LIMITS.name) return refusedPeople("nameTooLong");
    set.name = name;
  }
  if (input.title !== undefined) {
    const title = input.title?.trim() || null;
    if (title && title.length > PROFILE_LIMITS.title) {
      return refusedPeople("invalidInput");
    }
    set.title = title;
  }
  if (input.jiraAccountId !== undefined) {
    const jiraAccountId = input.jiraAccountId?.trim() || null;
    if (jiraAccountId) {
      if (jiraAccountId.length > JIRA_ACCOUNT_ID_MAX) {
        return refusedPeople("invalidInput");
      }
      const verdict = await verifyJiraAccount(jiraAccountId);
      if (verdict === "notConnected") return refusedPeople("jiraNotConnected");
      if (verdict === "unknown") return refusedPeople("jiraAccountUnknown");
      if (verdict === "checkFailed") {
        return refusedPeople("jiraAccountCheckFailed");
      }
    }
    set.jiraAccountId = jiraAccountId;
  }
  const fields = Object.keys(set);
  if (fields.length === 0) return refusedPeople("invalidInput");

  const now = new Date();
  let result: {
    id: string;
    name: string;
    title: string | null;
    jiraAccountId: string | null;
  }[];
  try {
    result = await db
      .update(users)
      .set({
        ...set,
        // An admin's choice counts as this user's lookup, so the next sweep
        // neither overrides nor immediately re-links a cleared account.
        ...("jiraAccountId" in set && { jiraAccountCheckedAt: now }),
        updatedAt: now,
      })
      .where(eq(users.id, input.userId))
      .returning({
        id: users.id,
        name: users.name,
        title: users.title,
        jiraAccountId: users.jiraAccountId,
      });
  } catch (error) {
    if (isUniqueViolation(error)) return refusedPeople("nameTaken");
    throw error;
  }
  const [row] = result;
  if (!row) return refusedPeople("errorGeneric");
  const name = set.name ?? row.name;

  await recordActivity({
    actorId: scope.userId,
    action: "profile.updated",
    entityType: "user",
    entityId: input.userId,
    data: { user: name, fields: fields.join(","), ...viaActivityData(via) },
  });
  return {
    ok: true,
    name,
    title: set.title !== undefined ? set.title : (row.title ?? null),
    jiraAccountId:
      set.jiraAccountId !== undefined
        ? set.jiraAccountId
        : (row.jiraAccountId ?? null),
  };
}

export async function adminUpdateProfile(
  input: AdminProfileInput
): Promise<ActionResponse> {
  const onlyJira =
    input.jiraAccountId !== undefined &&
    input.name === undefined &&
    input.title === undefined;
  return respondPeople(
    await adminUpdateProfileFor(await accessScopeFromSession(), input),
    onlyJira ? "jiraAccountUpdated" : "nameUpdated"
  );
}

export async function adminRemoveAvatarFor(
  scope: AccessScope,
  input: { userId: string },
  via?: WriteVia
): Promise<PeopleOutcome> {
  await requireStrongOrgPermissionIn(scope, { user: ["update"] }, via, "write");
  if (!uuidSchema.safeParse(input.userId).success) {
    return refusedPeople("invalidInput");
  }
  const [target] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!target) return refusedPeople("errorGeneric");

  await removeAvatar(input.userId);
  await recordActivity({
    actorId: scope.userId,
    action: "profile.updated",
    entityType: "user",
    entityId: input.userId,
    data: { user: target.name, ...viaActivityData(via) },
  });
  return { ok: true };
}

export async function adminRemoveAvatar(input: {
  userId: string;
}): Promise<ActionResponse> {
  return respondPeople(
    await adminRemoveAvatarFor(await accessScopeFromSession(), input),
    "avatarRemoved"
  );
}

export async function setMyTimeZoneFor(
  scope: Own,
  timezone: string,
  via?: WriteVia
): Promise<ProfileOutcome> {
  if (!timeZoneSchema.safeParse(timezone).success) {
    return refused("invalidInput");
  }
  await db
    .update(users)
    .set({ timezone, updatedAt: new Date() })
    .where(eq(users.id, scope.userId));
  await recordAgentChange(scope.userId, via);
  return done;
}

export async function setMyTimeZone(timezone: string): Promise<ActionResponse> {
  return respond(
    await setMyTimeZoneFor(await ownOf(), timezone),
    "profileUpdated"
  );
}

/** Save the caller's accent color. The UI applies it optimistically. */
export async function setAccentColorFor(
  scope: Own,
  input: unknown,
  via?: WriteVia
): Promise<ProfileOutcome> {
  const parsed = accentSchema.safeParse(input);
  if (!parsed.success) return refused("invalidInput");

  await db
    .update(users)
    .set({ accentColor: parsed.data, updatedAt: new Date() })
    .where(eq(users.id, scope.userId));
  await recordAgentChange(scope.userId, via);
  // The accent is on <html> and in the favicon link on every page.
  return done;
}

export async function setAccentColor(input: unknown): Promise<ActionResponse> {
  return respond(await setAccentColorFor(await ownOf(), input), null);
}

/**
 * Store the caller's UI language, which their pushes are written in. The
 * client sends it on load when it differs from the stored one, and after a
 * switch. The session wrapper refuses an impersonation session (403
 * localeImpersonation); an agent's scope carries no impersonation (its token
 * is the person's own consent), so the core has nothing to check.
 */
export async function setMyLocaleFor(
  scope: Own,
  locale: Locale,
  via?: WriteVia
): Promise<{ success: true }> {
  await db.update(users).set({ locale }).where(eq(users.id, scope.userId));
  await recordAgentChange(scope.userId, via);
  return { success: true };
}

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
  return setMyLocaleFor({ userId: session.user.id }, locale);
}

/** Save the caller's background motif. The UI applies it optimistically. */
export async function setMotifFor(
  scope: Own,
  input: unknown,
  via?: WriteVia
): Promise<ProfileOutcome> {
  const parsed = motifPreferenceSchema.safeParse(input);
  if (!parsed.success) return refused("invalidInput");

  await db
    .update(users)
    .set({ motif: storedMotif(parsed.data), updatedAt: new Date() })
    .where(eq(users.id, scope.userId));
  await recordAgentChange(scope.userId, via);
  // The sidebar watermark is rendered by the root layout.
  return done;
}

export async function setMotif(input: unknown): Promise<ActionResponse> {
  return respond(await setMotifFor(await ownOf(), input), null);
}

/** Removes the caller's avatar (the stored object goes with it). */
export async function removeAvatarFor(
  scope: Own,
  via?: WriteVia
): Promise<{ removed: true }> {
  await removeAvatar(scope.userId);
  await recordAgentChange(scope.userId, via);
  return { removed: true };
}
