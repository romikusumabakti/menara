import { z } from "zod";
import { locales } from "@/i18n/locales";
import { accentSchema } from "@/lib/accents";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionRisk,
  AgentOutputFilter,
} from "@/lib/actions/types";
import { createAgentView, currentScope } from "@/lib/chat/agents";
import { NOTIFICATION_TYPES } from "@/lib/db/schema";
import { motifPreferenceSchema } from "@/lib/motifs";
import {
  PROFILE_LIMITS,
  statusInputSchema,
  timeZoneSchema,
  uuidSchema,
  workingHoursSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import {
  getNotificationPreferencesFor,
  getUnreadNotificationCountFor,
  listNotificationsFor,
  markAllNotificationsReadFor,
  markNotificationReadFor,
  setNotificationPreferencesFor,
} from "@/server/services/notifications";
import {
  clearStatusFor,
  getAccountFor,
  getOwnProfileFor,
  type ProfileOutcome,
  removeAvatarFor,
  setAccentColorFor,
  setMotifFor,
  setMyLocaleFor,
  setMyTimeZoneFor,
  setStatusFor,
  updateProfileFor,
} from "@/server/services/profile";
import { definedParams, plainSummary, writeViaOf } from "./shared";

// The person's own notifications and profile as actions (batch 12b). Every
// action acts on the signed-in person alone: the cores take the scope's user
// id and nothing else, so there is no target to name and no way to reach
// another person's rows (an unknown or foreign notification id is a plain
// not-found). Rows of team chat are of channels the person may open at that
// moment, never of a direct conversation (lib/chat/agents). No permission
// beyond the sign-in, no environment, no approval (except removing the avatar,
// which cannot be undone). Agent scopes carry no impersonation because none
// exists: the Assistant answers no turn and no MCP grant is issued while a
// session is impersonated (server/impersonation, the consent hook in
// lib/auth), so the locale switch the UI refuses while impersonating needs no
// agent-side guard.
// An agent's profile change is recorded on the activity feed with its channel.

type OwnSpec<I extends z.ZodType, O> = {
  id: `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  risk: ActionRisk;
  idempotent?: boolean;
  outputFilter?: AgentOutputFilter;
  /** Display params for the approval page (a destructive call only). */
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(scope: AccessScope, input: z.infer<I>, ctx: ActionContext): Promise<O>;
};

function ownAction<I extends z.ZodType, O>(
  spec: OwnSpec<I, O>
): AnyActionDefinition {
  return defineAction({
    id: spec.id,
    area: "profile",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: { signedIn: true },
    strong: false,
    environment: "none",
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    summary: spec.params
      ? (input: z.infer<I>) => ({
          titleKey: `actions.${spec.id}`,
          params: definedParams(spec.params?.(input) ?? {}),
        })
      : plainSummary(spec.id),
    run: spec.run,
  });
}

/**
 * The refusals of the own-profile and notification cores, by code (each is
 * an `actionErrors` key).
 */
export const REFUSALS: readonly string[] = [
  "invalidInput",
  "nameTaken",
  "statusExpired",
  "notificationNotFound",
  "notificationUpdateFailed",
];

/** An own-profile core's refusal as a coded one; its code is the actionErrors key. */
function outcomeOrRefuse(outcome: ProfileOutcome): void {
  if (outcome.ok) return;
  const refusals = {
    invalidInput: [422, "The profile input is invalid"],
    nameTaken: [409, "Another active person already has this name"],
    statusExpired: [422, "The status already expired: pick a later end"],
  } as const;
  const [status, message] = refusals[outcome.error];
  throw new CodedHTTPException(status, outcome.error, message);
}

const notificationUpdateFailed = () =>
  new CodedHTTPException(
    502,
    "notificationUpdateFailed",
    "The notifications could not be updated"
  );

// --- notifications -------------------------------------------------------------

const notificationList = ownAction({
  id: "notifications.list",
  mcpName: "list_notifications",
  mcpTitle: "List my notifications",
  description:
    "List the person's own 30 most recent notifications, newest first: kind, the values it was written with, the page it links to and whether (when) it was read. Beside them the 10 newest rows of team chat channels (chat_mention, chat_reply): channel, who wrote, how many unread messages concern the person; direct messages do not exist for you.",
  input: z.object({}),
  risk: "read",
  outputFilter: { secretLines: ["data"] },
  run: async (scope, _input, ctx) => {
    const rows = await listNotificationsFor(await currentScope(scope));
    const view = await createAgentView();
    // The projects whose chat it shows (who may read a shared copy). Also
    // without any: a call that says nothing counts as one from before chat.
    const chatProjects = rows.flatMap((row) =>
      "conversation" in row ? (row.conversation.project?.id ?? []) : []
    );
    ctx.reportMeta?.({ chatProjects: [...new Set(chatProjects)] });
    return {
      notifications: rows.map((row) =>
        "conversation" in row
          ? view.notice(row)
          : {
              id: row.id,
              type: row.type,
              data: row.data,
              href: row.href,
              readAt: row.readAt,
              createdAt: row.createdAt,
            }
      ),
    };
  },
});

const unreadCount = ownAction({
  id: "notifications.unreadCount",
  mcpName: "get_unread_notification_count",
  mcpTitle: "Count my unread notifications",
  description:
    "Count the person's own unread notifications, with the rows of team chat channels that list_notifications shows.",
  input: z.object({}),
  risk: "read",
  run: async (scope) => ({
    unread: await getUnreadNotificationCountFor(await currentScope(scope)),
  }),
});

const markRead = ownAction({
  id: "notifications.markRead",
  mcpName: "mark_notification_read",
  mcpTitle: "Mark a notification read",
  description:
    "Mark one of the person's own notifications read, by its id from list_notifications. A row of team chat goes away; the chat itself stays unread. Another person's notification does not exist for you.",
  input: z.object({
    id: uuidSchema.describe("The notification's id, from list_notifications"),
  }),
  risk: "write",
  idempotent: true,
  run: async (scope, input) => {
    const { success, found } = await markNotificationReadFor(
      await currentScope(scope),
      input.id
    );
    if (!success) throw notificationUpdateFailed();
    if (!found) {
      throw new CodedHTTPException(
        404,
        "notificationNotFound",
        "No such notification"
      );
    }
    return { id: input.id, read: true };
  },
});

const markAllRead = ownAction({
  id: "notifications.markAllRead",
  mcpName: "mark_all_notifications_read",
  mcpTitle: "Mark all my notifications read",
  description:
    "Mark every unread notification of the person's own read. Rows of team chat channels go away; the chat itself stays unread.",
  input: z.object({}),
  risk: "write",
  idempotent: true,
  run: async (scope) => {
    const { success } = await markAllNotificationsReadFor(
      await currentScope(scope)
    );
    if (!success) throw notificationUpdateFailed();
    return { read: true };
  },
});

/** Without the kinds of team chat, whose push only the person chooses. */
const agentPreferences = ({
  push: { chat_direct, chat_mention, chat_reply, ...push },
}: Awaited<ReturnType<typeof getNotificationPreferencesFor>>) => ({ push });

const getPreferences = ownAction({
  id: "notifications.getPreferences",
  mcpName: "get_notification_preferences",
  mcpTitle: "Get my notification preferences",
  description:
    "Read the person's push choice for every notification kind (the inbox itself is always on).",
  input: z.object({}),
  risk: "read",
  run: async (scope) =>
    agentPreferences(await getNotificationPreferencesFor(scope)),
});

const pushChoices = z
  .strictObject(
    Object.fromEntries(
      NOTIFICATION_TYPES.map((kind) => [
        kind,
        z.boolean().optional().describe(`Push for ${kind} notifications`),
      ])
    ) as Record<
      (typeof NOTIFICATION_TYPES)[number],
      z.ZodOptional<z.ZodBoolean>
    >
  )
  .refine((push) => Object.values(push).some((value) => value !== undefined), {
    message: "Name at least one notification kind",
  });

const setPreferences = ownAction({
  id: "notifications.setPreferences",
  mcpName: "set_notification_preferences",
  mcpTitle: "Set my notification preferences",
  description:
    "Turn push on or off for some notification kinds of the person's own; kinds not named keep their choice. Answers the choice for every kind.",
  input: z.object({
    push: pushChoices.describe("Push on (true) or off (false), by kind"),
  }),
  risk: "write",
  idempotent: true,
  run: async (scope, input) =>
    agentPreferences(await setNotificationPreferencesFor(scope, input.push)),
});

// --- profile ----------------------------------------------------------------------

const profileAccount = ownAction({
  id: "profile.account",
  mcpName: "get_my_profile",
  mcpTitle: "Get my profile",
  description:
    "Read the person's own profile: name, preferred name, title, bio, time zone, working hours, status, accent color, background motif and language, and whether a Microsoft account is linked and a password is set.",
  input: z.object({}),
  risk: "read",
  outputFilter: { secretLines: ["bio", "statusText", "title"] },
  run: async (scope) => ({
    ...(await getAccountFor(scope)),
    profile: await getOwnProfileFor(scope),
  }),
});

const updateInput = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(PROFILE_LIMITS.name)
      .optional()
      .describe("Display name, unique among active people"),
    preferredName: z
      .string()
      .trim()
      .max(PROFILE_LIMITS.preferredName)
      .nullable()
      .optional()
      .describe("What people call you; null or blank clears it"),
    title: z
      .string()
      .trim()
      .max(PROFILE_LIMITS.title)
      .nullable()
      .optional()
      .describe("Job title; null or blank clears it"),
    bio: z
      .string()
      .trim()
      .max(PROFILE_LIMITS.bio)
      .nullable()
      .optional()
      .describe("Short bio; null or blank clears it"),
    timezone: timeZoneSchema
      .nullable()
      .optional()
      .describe("IANA time zone, e.g. Asia/Jakarta; null = the instance's"),
    workingHours: workingHoursSchema
      .nullable()
      .optional()
      .describe(
        'Working days (1 = Monday … 7 = Sunday) and start/end as "HH:MM"; null clears it'
      ),
  })
  .refine(
    (input) => Object.values(input).some((value) => value !== undefined),
    {
      message: "Name at least one field to change",
    }
  );

const updateProfile = ownAction({
  id: "profile.update",
  mcpName: "update_my_profile",
  mcpTitle: "Update my profile",
  description:
    "Change fields of the person's own profile (name, preferred name, title, bio, time zone, working hours); fields not named stay as they are, null or blank clears an optional one. Read the current values with get_my_profile.",
  input: updateInput,
  risk: "write",
  idempotent: true,
  run: async (scope, input, ctx) => {
    const current = await getOwnProfileFor(scope);
    // The UI form sends the whole profile; an agent names only what changes.
    const merged = {
      name: current.name,
      preferredName: current.preferredName,
      title: current.title,
      bio: current.bio,
      timezone: current.timezone,
      workingHours: current.workingHours,
      ...Object.fromEntries(
        Object.entries(input).filter(([, value]) => value !== undefined)
      ),
    };
    outcomeOrRefuse(await updateProfileFor(scope, merged, writeViaOf(ctx)));
    return getOwnProfileFor(scope);
  },
});

const setStatus = ownAction({
  id: "profile.setStatus",
  mcpName: "set_my_status",
  mcpTitle: "Set my status",
  description:
    "Set the person's own status: one emoji and/or a short text (80 characters), optionally ending at a later time (ISO 8601 with offset). Replaces the current status.",
  input: statusInputSchema,
  risk: "write",
  idempotent: true,
  run: async (scope, input, ctx) => {
    outcomeOrRefuse(await setStatusFor(scope, input, writeViaOf(ctx)));
    const { statusEmoji, statusText, statusExpiresAt } =
      await getOwnProfileFor(scope);
    return { statusEmoji, statusText, statusExpiresAt };
  },
});

const clearStatus = ownAction({
  id: "profile.clearStatus",
  mcpName: "clear_my_status",
  mcpTitle: "Clear my status",
  description: "Clear the person's own status.",
  input: z.object({}),
  risk: "write",
  idempotent: true,
  run: async (scope, _input, ctx) => {
    outcomeOrRefuse(await clearStatusFor(scope, writeViaOf(ctx)));
    return { cleared: true };
  },
});

const setAccentColor = ownAction({
  id: "profile.setAccentColor",
  mcpName: "set_my_accent_color",
  mcpTitle: "Set my accent color",
  description: "Set the person's own accent color.",
  input: z.object({ accentColor: accentSchema }),
  risk: "write",
  idempotent: true,
  run: async (scope, input, ctx) => {
    outcomeOrRefuse(
      await setAccentColorFor(scope, input.accentColor, writeViaOf(ctx))
    );
    return { accentColor: input.accentColor };
  },
});

const setMotif = ownAction({
  id: "profile.setMotif",
  mcpName: "set_my_motif",
  mcpTitle: "Set my background motif",
  description:
    "Set the person's own background motif: a motif slug, none, or daily for the daily rotation.",
  input: z.object({ motif: motifPreferenceSchema }),
  risk: "write",
  idempotent: true,
  run: async (scope, input, ctx) => {
    outcomeOrRefuse(await setMotifFor(scope, input.motif, writeViaOf(ctx)));
    return { motif: input.motif };
  },
});

const setTimeZone = ownAction({
  id: "profile.setTimeZone",
  mcpName: "set_my_time_zone",
  mcpTitle: "Set my time zone",
  description: "Set the person's own time zone (IANA name, e.g. Asia/Jakarta).",
  input: z.object({ timezone: timeZoneSchema }),
  risk: "write",
  idempotent: true,
  run: async (scope, input, ctx) => {
    outcomeOrRefuse(
      await setMyTimeZoneFor(scope, input.timezone, writeViaOf(ctx))
    );
    return { timezone: input.timezone };
  },
});

const setLocale = ownAction({
  id: "profile.setLocale",
  mcpName: "set_my_locale",
  mcpTitle: "Set my language",
  description:
    "Set the person's own stored language, in which their push notifications are written.",
  input: z.object({ locale: z.enum(locales) }),
  risk: "write",
  idempotent: true,
  run: async (scope, input, ctx) => {
    await setMyLocaleFor(scope, input.locale, writeViaOf(ctx));
    return { locale: input.locale };
  },
});

const removeAvatar = ownAction({
  id: "profile.removeAvatar",
  mcpName: "remove_my_avatar",
  mcpTitle: "Remove my avatar",
  description:
    "Remove the person's own avatar (the stored picture is deleted; cannot be undone, waits for the person's approval). Initials show instead, and the Microsoft photo is not imported again.",
  input: z.object({}),
  risk: "destructive",
  run: (scope, _input, ctx) => removeAvatarFor(scope, writeViaOf(ctx)),
});

export const PROFILE_ACTIONS: readonly AnyActionDefinition[] = [
  notificationList,
  unreadCount,
  markRead,
  markAllRead,
  getPreferences,
  setPreferences,
  profileAccount,
  updateProfile,
  setStatus,
  clearStatus,
  setAccentColor,
  setMotif,
  setTimeZone,
  setLocale,
  removeAvatar,
];
