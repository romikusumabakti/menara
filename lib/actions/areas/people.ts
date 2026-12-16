import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionPermission,
  ActionRisk,
} from "@/lib/actions/types";
import { ORG_ROLES } from "@/lib/permissions";
import { uuidSchema } from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getAccessMatrixFor, offboardUserFor } from "@/server/services/access";
import type {
  PeopleOutcome,
  PeopleRefusal,
} from "@/server/services/people-outcome";
import {
  adminRemoveAvatarFor,
  adminUpdateProfileFor,
} from "@/server/services/profile";
import {
  bulkDeleteUsersFor,
  bulkRevokeInvitationsFor,
  deleteUserFor,
  inviteUserFor,
  listPendingInvitationsFor,
  listUsersFor,
  resendInvitationFor,
  revokeInvitationFor,
  updateUserRoleFor,
} from "@/server/services/users";
import { definedParams, newValues, writeViaOf } from "./shared";

// The admin's people, invitations and access as actions (batch 12b): the
// scope-taking cores the users, access and profile routes call, so an agent
// meets the UI's rules (the self-protections: no own role change, no own
// delete or offboard, no removing the last admin; the email-domain allowlist).
// The user list and the access matrix are weak reads (user:list, audit:read).
// Everything else is a strong org right: the invitation list reads under a
// strong-read grant, every write waits for its own strong approval (a role
// change, which can make an admin, included). Removals cannot be undone.
// The invitation list never carries the invitation's token (the core selects
// its columns), and an invitation's link is only ever mailed.

const USER_LIST: ActionPermission = { org: { user: ["list"] } };
const AUDIT_READ: ActionPermission = { org: { audit: ["read"] } };
const USER_INVITE: ActionPermission = { org: { user: ["invite"] } };
const USER_SET_ROLE: ActionPermission = { org: { user: ["set-role"] } };
const USER_UPDATE: ActionPermission = { org: { user: ["update"] } };
const USER_DELETE: ActionPermission = { org: { user: ["delete"] } };
const USER_OFFBOARD: ActionPermission = { org: { user: ["offboard"] } };

/** The refusal of a core, as a coded one (its code is the actionErrors key). */
export const REFUSALS: Record<PeopleRefusal, [ContentfulStatusCode, string]> = {
  invalidInput: [422, "The input is invalid"],
  nameAndEmailRequired: [422, "A name and an email are required"],
  domainNotAllowed: [422, "Only emails of the allowed domain can be invited"],
  emailAlreadyRegistered: [409, "That email already has an account"],
  emailSendFailed: [
    502,
    "The invitation was saved but its email could not be sent",
  ],
  cannotChangeOwnRole: [409, "You cannot change your own role"],
  cannotRemoveLastAdmin: [409, "The last admin cannot be demoted"],
  cannotDeleteSelf: [409, "You cannot delete your own account"],
  invitationInvalid: [404, "The invitation is unknown or already accepted"],
  nameRequired: [422, "A name is required"],
  nameTooLong: [422, "The name is too long"],
  nameTaken: [409, "Another active person already has this name"],
  errorGeneric: [502, "The change could not be made"],
  unknownUser: [404, "No such user"],
  cannotOffboardSelf: [409, "You cannot offboard yourself"],
  cannotOffboardLastAdmin: [409, "The last admin cannot be offboarded"],
  jiraNotConnected: [409, "No Jira connection is set up"],
  jiraAccountUnknown: [422, "Jira has no account with this id"],
  jiraAccountCheckFailed: [502, "Jira could not be asked about this account"],
};

/** A core's answer: its result, or its refusal as a coded one. */
function unwrap<T extends object>(
  outcome: PeopleOutcome<T>
): Omit<Extract<PeopleOutcome<T>, { ok: true }>, "ok"> {
  if (outcome.ok) {
    const { ok: _ok, ...result } = outcome;
    return result;
  }
  const [status, message] = REFUSALS[outcome.error];
  throw new CodedHTTPException(status, outcome.error, message, outcome.params);
}

const userId = uuidSchema.describe("The person's id, from list_users");
const userIds = z
  .array(uuidSchema)
  .min(1)
  .max(500)
  .describe("Up to 500 ids, from list_users");
const invitationId = uuidSchema.describe(
  "The invitation's id, from list_invitations"
);
const invitationIds = z
  .array(invitationId)
  .min(1)
  .max(500)
  .describe("Up to 500 invitation ids, from list_invitations");
const role = z
  .enum(ORG_ROLES)
  .describe("The job role: one of the roles list_users shows");

type PeopleSpec<I extends z.ZodType, O> = {
  id: `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: ActionPermission;
  /** The UI asks a strong sign-in (a strong org right). */
  strong: boolean;
  risk: ActionRisk;
  idempotent?: boolean;
  /** Display params for the approval page. */
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(scope: AccessScope, input: z.infer<I>, ctx: ActionContext): Promise<O>;
};

function peopleAction<I extends z.ZodType, O>(
  spec: PeopleSpec<I, O>
): AnyActionDefinition {
  return defineAction({
    id: spec.id,
    area: "people",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: spec.permission,
    strong: spec.strong,
    environment: "none",
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams(spec.params?.(input) ?? {}),
    }),
    run: spec.run,
  });
}

// --- reads -----------------------------------------------------------------------

const listUsers = peopleAction({
  id: "people.listUsers",
  mcpName: "list_users",
  mcpTitle: "List the people with an account",
  description:
    "List everyone with an account (the admin's user list): id, name, email, job role, title, whether banned, whether two-factor is on, their linked Jira account id (null when unlinked), when they last signed in, how many projects they are a member of and when the account was created.",
  input: z.object({}),
  permission: USER_LIST,
  strong: false,
  risk: "read",
  run: async (scope) => ({
    users: (await listUsersFor(scope)).map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      title: u.title,
      role: u.role,
      banned: u.banned === true,
      twoFactorEnabled: u.twoFactorEnabled === true,
      jiraAccountId: u.jiraAccountId,
      lastActiveAt: u.lastActiveAt,
      projectCount: u.projectCount,
      createdAt: u.createdAt,
    })),
  }),
});

const accessMatrix = peopleAction({
  id: "people.accessMatrix",
  mcpName: "get_access_matrix",
  mcpTitle: "Get who is a member of which project",
  description:
    "Every project (id, key, name) and, per person id, the ids of the projects they are an explicit member of. Admins and infra reach every project without a membership.",
  input: z.object({}),
  permission: AUDIT_READ,
  strong: false,
  risk: "read",
  run: async (scope) => getAccessMatrixFor(scope),
});

const listInvitations = peopleAction({
  id: "people.listInvitations",
  mcpName: "list_invitations",
  mcpTitle: "List the pending invitations",
  description:
    "List the invitations not yet accepted, oldest first: id, email, name, job role, who invited them, when they expire (an expired one can be resent or revoked) and when they were created. Never the invitation's link or token. Reads under your strong-read grant.",
  input: z.object({}),
  permission: USER_INVITE,
  strong: true,
  risk: "read",
  run: async (scope, _input, ctx) => ({
    invitations: (await listPendingInvitationsFor(scope, writeViaOf(ctx))).map(
      (i) => ({
        id: i.id,
        email: i.email,
        name: i.name,
        role: i.role,
        invitedById: i.invitedById,
        expiresAt: i.expiresAt,
        createdAt: i.createdAt,
      })
    ),
  }),
});

// --- invitations -------------------------------------------------------------------

const invite = peopleAction({
  id: "people.invite",
  mcpName: "invite_user",
  mcpTitle: "Invite a person",
  description:
    "Invite a person by email with a job role: Menara mails them the link to set a password (the link is never shown here). Replaces a pending invitation for the same email; only emails of the instance's allowed domain are accepted. Waits for a strong approval.",
  input: z.object({
    email: z.string().trim().max(320).describe("The person's email address"),
    name: z.string().trim().max(200).describe("The person's name"),
    role,
  }),
  permission: USER_INVITE,
  strong: true,
  risk: "write",
  params: (input) => ({
    email: input.email,
    name: input.name,
    role: input.role,
  }),
  run: async (scope, input, ctx) =>
    unwrap(await inviteUserFor(scope, input, writeViaOf(ctx))),
});

const resendInvitation = peopleAction({
  id: "people.resendInvitation",
  mcpName: "resend_invitation",
  mcpTitle: "Resend an invitation",
  description:
    "Mail a pending invitation again with a new link valid for 48 hours (the old link stops working). Waits for a strong approval.",
  input: z.object({ invitationId }),
  permission: USER_INVITE,
  strong: true,
  risk: "write",
  params: (input) => ({ invitationId: input.invitationId }),
  run: async (scope, input, ctx) =>
    unwrap(
      await resendInvitationFor(scope, input.invitationId, writeViaOf(ctx))
    ),
});

const revokeInvitation = peopleAction({
  id: "people.revokeInvitation",
  mcpName: "revoke_invitation",
  mcpTitle: "Revoke an invitation",
  description:
    "Delete a pending invitation so its link stops working (cannot be undone: invite again to restore it; waits for a strong approval).",
  input: z.object({ invitationId }),
  permission: USER_INVITE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ invitationId: input.invitationId }),
  run: async (scope, input, ctx) =>
    unwrap(
      await revokeInvitationFor(scope, input.invitationId, writeViaOf(ctx))
    ),
});

const bulkRevokeInvitations = peopleAction({
  id: "people.bulkRevokeInvitations",
  mcpName: "bulk_revoke_invitations",
  mcpTitle: "Revoke several invitations",
  description:
    "Delete up to 500 pending invitations at once so their links stop working (cannot be undone; waits for a strong approval). Ids that match no invitation are ignored; the answer counts the ones revoked.",
  input: z.object({ invitationIds }),
  permission: USER_INVITE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ count: input.invitationIds.length }),
  run: async (scope, input, ctx) =>
    unwrap(
      await bulkRevokeInvitationsFor(
        scope,
        input.invitationIds,
        writeViaOf(ctx)
      )
    ),
});

// --- people ------------------------------------------------------------------------

const updateRole = peopleAction({
  id: "people.updateRole",
  mcpName: "update_user_role",
  mcpTitle: "Change a person's job role",
  description:
    "Change another person's job role (which can make them an admin). Refused for your own account and when it would demote the last admin. Waits for a strong approval.",
  input: z.object({ userId, role }),
  permission: USER_SET_ROLE,
  strong: true,
  risk: "write",
  idempotent: true,
  params: (input) => ({ userId: input.userId, role: input.role }),
  run: async (scope, input, ctx) =>
    unwrap(await updateUserRoleFor(scope, input, writeViaOf(ctx))),
});

const adminUpdateProfile = peopleAction({
  id: "people.adminUpdateProfile",
  mcpName: "update_user_profile",
  mcpTitle: "Change another person's name, title or Jira account",
  description:
    "Change another person's display name, job title or linked Jira account id (what turns a mention of them into a Jira mention and maps Jira assignees to them). Leave out a field to keep it. A Jira account id is checked against the instance's Jira first: refused when no Jira connection is set up or Jira has no such account. Refused when another active person already has the name. Waits for a strong approval.",
  input: z.object({
    userId,
    name: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe("The new display name; leave out to keep it"),
    title: z
      .string()
      .trim()
      .max(200)
      .nullable()
      .optional()
      .describe("The new job title; null clears it, leave out to keep it"),
    jiraAccountId: z
      .string()
      .trim()
      .max(128)
      .nullable()
      .optional()
      .describe(
        "Their Jira account id (Cloud accountId, Data Center username); null or an empty string unlinks, leave out to keep it"
      ),
  }),
  permission: USER_UPDATE,
  strong: true,
  risk: "write",
  idempotent: true,
  params: (input) => ({
    userId: input.userId,
    ...newValues(input, {
      name: "plain",
      title: "plain",
      jiraAccountId: "plain",
    }),
  }),
  run: async (scope, input, ctx) =>
    unwrap(await adminUpdateProfileFor(scope, input, writeViaOf(ctx))),
});

const adminRemoveAvatar = peopleAction({
  id: "people.adminRemoveAvatar",
  mcpName: "remove_user_avatar",
  mcpTitle: "Remove another person's avatar",
  description:
    "Remove another person's avatar: the stored picture is deleted (cannot be undone) and their initials show instead. Waits for a strong approval.",
  input: z.object({ userId }),
  permission: USER_UPDATE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ userId: input.userId }),
  run: async (scope, input, ctx) =>
    unwrap(await adminRemoveAvatarFor(scope, input, writeViaOf(ctx))),
});

const offboard = peopleAction({
  id: "people.offboard",
  mcpName: "offboard_user",
  mcpTitle: "Offboard a person",
  description:
    "Offboard a leaver in one step: ban the account, end their sessions, remove every project membership and delete their pending invitations (the account row stays, so issues and history keep their author; cannot be undone). Refused for yourself and for the last admin. Waits for a strong approval.",
  input: z.object({ userId }),
  permission: USER_OFFBOARD,
  strong: true,
  risk: "destructive",
  params: (input) => ({ userId: input.userId }),
  run: async (scope, input, ctx) =>
    unwrap(await offboardUserFor(scope, input.userId, writeViaOf(ctx))),
});

const deleteUser = peopleAction({
  id: "people.delete",
  mcpName: "delete_user",
  mcpTitle: "Delete a person's account",
  description:
    "Delete another person's account and their assistant uploads (cannot be undone; offboard_user keeps the history instead). Refused for your own account. Waits for a strong approval.",
  input: z.object({ userId }),
  permission: USER_DELETE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ userId: input.userId }),
  run: async (scope, input, ctx) =>
    unwrap(await deleteUserFor(scope, input.userId, writeViaOf(ctx))),
});

const bulkDeleteUsers = peopleAction({
  id: "people.bulkDelete",
  mcpName: "bulk_delete_users",
  mcpTitle: "Delete several accounts",
  description:
    "Delete up to 500 accounts and their assistant uploads at once (cannot be undone). Your own account is skipped (skippedSelf); one that fails does not stop the others (failedIds). Waits for a strong approval.",
  input: z.object({ userIds }),
  permission: USER_DELETE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ count: input.userIds.length }),
  run: async (scope, input, ctx) =>
    unwrap(await bulkDeleteUsersFor(scope, input.userIds, writeViaOf(ctx))),
});

export const PEOPLE_ACTIONS: readonly AnyActionDefinition[] = [
  listUsers,
  accessMatrix,
  listInvitations,
  invite,
  resendInvitation,
  revokeInvitation,
  bulkRevokeInvitations,
  updateRole,
  adminUpdateProfile,
  adminRemoveAvatar,
  offboard,
  deleteUser,
  bulkDeleteUsers,
];
