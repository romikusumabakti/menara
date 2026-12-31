import { useQuery, useSuspenseInfiniteQuery } from "@tanstack/react-query";
import { Activity, CalendarRange, X } from "lucide-react";
import * as React from "react";
import { useFormatter, useLocale, useTranslations } from "use-intl";
import { PersonPicker } from "@/components/person-picker";
import { RelativeTime } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { tableToolbarClass, tableWrapperClass } from "@/components/ui/table";
import { UserAvatar } from "@/components/user/user-avatar";
import { useLoadMore } from "@/hooks/use-load-more";
import { ACTIVITY_AREAS, type ActivityArea } from "@/lib/activity-areas";
import { getDateFnsLocale } from "@/lib/date-fns-locale";
import { toRunOutcome } from "@/lib/db-client/outcome";
import type { SignInMethod } from "@/lib/sign-in-method";
import { cn } from "@/lib/utils";
import {
  type ActivityFilters,
  type ActivityRow,
  listActivityInfiniteQuery,
} from "@/web/api/activity";
import { listPeopleQuery } from "@/web/api/users";

const VARIABLE_MESSAGES = {
  "variable.created": "variableCreated",
  "variable.updated": "variableUpdated",
  "variable.deleted": "variableDeleted",
  "variable.regenerated": "variableRegenerated",
  "variable.escrowRemoved": "variableEscrowRemoved",
} as const;

const TEARDOWN_MESSAGES = {
  "environment.teardownStarted": "environmentTeardownStarted",
  "environment.teardownRetried": "environmentTeardownRetried",
  "environment.teardownCanceled": "environmentTeardownCanceled",
  // Written before the American spelling; old activity rows keep it.
  "environment.teardownCancelled": "environmentTeardownCanceled",
} as const;

const AUTH_METHODS: readonly SignInMethod[] = [
  "password",
  "password+totp",
  "passkey",
  "microsoft",
];

// A Proxmox guest row's names: the server (when the row has one) and the
// guest by name, VMID, connection and node.
function proxmoxGuestParams(d: Record<string, string | number>) {
  return {
    server: String(d.server ?? ""),
    guest: String(d.guest),
    vmid: String(d.vmid),
    connection: String(d.connection),
    node: String(d.node),
  };
}

// The changed fields of an "updated" row, from changedFields(): `label: old →
// new` for a shown field, the bare label for a secret (its value is never
// stored), then the services added or removed and a cleared host key pin.
// Labels come from `activity.fields.<field>`; a field without one shows its
// raw key.
function changesSummary(
  t: ReturnType<typeof useTranslations<"activity">>,
  d: Record<string, string | number>
): string {
  const label = (key: string) =>
    t.has(`fields.${key}` as never) ? t(`fields.${key}` as never) : key;
  // A known value (priority, kind, yes/no…) reads in the viewer's language; an
  // unknown one stays as stored.
  const shownValue = (key: string, raw: string | number | undefined) => {
    const value = String(raw ?? "");
    if (!value) return "—";
    const path =
      value === "true" || value === "false"
        ? `values.boolean.${value}`
        : `values.${key}.${value}`;
    return t.has(path as never) ? t(path as never) : value;
  };
  const roles = (list: string | number) =>
    String(list)
      .split(",")
      .map((role) => shownValue("role", role))
      .join(", ");
  const parts = String(d.changed ?? "")
    .split(",")
    .filter(Boolean)
    .map((key) =>
      `${key}From` in d
        ? `${label(key)}: ${shownValue(key, d[`${key}From`])} → ${shownValue(key, d[`${key}To`])}`
        : label(key)
    );
  if (d.servicesAdded) parts.push(`+ ${roles(d.servicesAdded)}`);
  if (d.servicesRemoved) parts.push(`− ${roles(d.servicesRemoved)}`);
  if (d.hostKeyCleared) parts.push(t("hostKeyCleared"));
  return parts.join(", ");
}

// A DB client run's statements (already redacted of literals when
// recorded) on one line, cut to a readable length.
const STATEMENTS_PREVIEW = 300;
function statementsPreview(value: string | number | undefined): string {
  const line = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > STATEMENTS_PREVIEW
    ? `${line.slice(0, STATEMENTS_PREVIEW)}…`
    : line;
}

function authMethod(
  t: ReturnType<typeof useTranslations<"activity">>,
  method: string | number | undefined
): string {
  const value = String(method);
  return AUTH_METHODS.includes(value as SignInMethod)
    ? t(`authMethod.${value}` as "authMethod.password")
    : value;
}

// instance.brandingChanged flags, in the order the sentence lists them.
const BRANDING_FIELDS = [
  "name",
  "company",
  "accent",
  "logo",
  "logoDark",
] as const;

// Admin-plugin actions on another user, each "{actor} … {user}".
const ADMIN_AUTH_MESSAGES = {
  "auth.userBanned": "authUserBanned",
  "auth.userUnbanned": "authUserUnbanned",
  "auth.impersonated": "authImpersonated",
  "auth.impersonationStopped": "authImpersonationStopped",
  "auth.passwordSetByAdmin": "authPasswordSetByAdmin",
  "auth.userSessionsRevoked": "authUserSessionsRevoked",
  "auth.userSessionRevoked": "authUserSessionRevoked",
} as const;

// Render one event to a localized sentence. `data` is the denormalized params
// snapshotted at write time (see lib/activity.ts).
function message(
  t: ReturnType<typeof useTranslations<"activity">>,
  tIssues: ReturnType<typeof useTranslations<"issues">>,
  format: ReturnType<typeof useFormatter>,
  row: ActivityRow
): string {
  const actor = row.actorName ?? t("someone");
  const d = row.data;
  switch (row.action) {
    case "issue.created":
      return t("issueCreated", { actor, key: String(d.key) });
    case "issue.created_from_assistant":
      return t("issueCreatedFromAssistant", {
        actor,
        key: String(d.key),
        jiraKey: String(d.jiraKey),
      });
    case "issue.jira_create_unlinked":
      return t("issueJiraCreateUnlinked", {
        actor,
        jiraKey: String(d.jiraKey),
      });
    case "issue.commented":
      return t("issueCommented", { actor, key: String(d.key) });
    case "issue.labelsChanged":
      return t("issueLabelsChanged", { actor, key: String(d.key) });
    case "issue.status_changed":
      return t("issueStatusChanged", {
        actor,
        key: String(d.key),
        status: tIssues(`status.${d.status}`),
      });
    case "issue.updated":
      return t("issueUpdated", {
        actor,
        key: String(d.key),
        changes: changesSummary(t, d),
      });
    case "issue.bulkStatusChanged":
      return t("issueBulkStatusChanged", {
        actor,
        count: Number(d.count),
        keys: String(d.keys),
        status: tIssues(`status.${d.status}`),
      });
    case "issue.bulkAssigned":
      // Rows from before assigneeId only have the name.
      return d.assigneeId || d.assignee
        ? t("issueBulkAssigned", {
            actor,
            count: Number(d.count),
            keys: String(d.keys),
            assignee: String(d.assignee || t("someone")),
          })
        : t("issueBulkUnassigned", {
            actor,
            count: Number(d.count),
            keys: String(d.keys),
          });
    case "issue.deleted":
      return t("issueDeleted", {
        actor,
        key: String(d.key),
        title: String(d.title),
        project: String(d.project),
      });
    case "issue.bulkDeleted":
      return t("issueBulkDeleted", {
        actor,
        count: Number(d.count),
        keys: String(d.keys),
      });
    case "issue.attachmentUploaded":
      return t("issueAttachmentUploaded", {
        actor,
        key: String(d.key),
        filename: String(d.filename),
      });
    case "issue.attachmentDeleted":
      return t("issueAttachmentDeleted", {
        actor,
        key: String(d.key),
        filename: String(d.filename),
      });
    case "chat.messageDeleted":
      return t("chatMessageDeleted", {
        actor,
        hasAuthor: String(Boolean(d.author)),
        author: String(d.author ?? ""),
        hasProject: String(Boolean(d.project)),
        project: String(d.project ?? ""),
        key: String(d.key ?? ""),
      });
    case "member.added":
      // Rows written before memberships lost their role still name it.
      return d.role
        ? t("memberAdded", {
            actor,
            user: String(d.user),
            project: String(d.project),
            role: String(d.role),
          })
        : t("memberAddedToProject", {
            actor,
            user: String(d.user),
            project: String(d.project),
          });
    case "member.removed":
      return t("memberRemoved", {
        actor,
        user: String(d.user),
        project: String(d.project),
      });
    case "member.roleChanged":
      return t("memberRoleChanged", {
        actor,
        user: String(d.user),
        project: String(d.project),
        from: String(d.from),
        to: String(d.to),
      });
    case "project.defaultServerChanged":
      return d.server
        ? t("projectDefaultServerSet", {
            actor,
            project: String(d.project),
            server: String(d.server),
          })
        : t("projectDefaultServerCleared", {
            actor,
            project: String(d.project),
          });
    case "project.created":
      return t("projectCreated", {
        actor,
        project: String(d.project),
        key: String(d.key),
        group: String(d.group ?? ""),
        hasGroup: String(Boolean(d.group)),
      });
    case "project.edited":
      return t("projectEdited", {
        actor,
        project: String(d.project),
        changes: changesSummary(t, d),
      });
    case "project.deleted":
      return t("projectDeleted", {
        actor,
        project: String(d.project),
        key: String(d.key),
        hasCounts: String(d.issueCount !== undefined),
        environmentCount: Number(d.environmentCount ?? 0),
        environments: String(d.environments ?? ""),
        hasEnvironments: String(Boolean(d.environments)),
        issueCount: Number(d.issueCount ?? 0),
        escrowConfirmed: String(d.confirmEscrowedDeletion === "true"),
      });
    case "project.groupChanged":
      return d.group
        ? t("projectGroupSet", {
            actor,
            project: String(d.project),
            group: String(d.group),
          })
        : t("projectGroupCleared", { actor, project: String(d.project) });
    case "projectGroup.created":
      return t("projectGroupCreated", { actor, group: String(d.group) });
    case "projectGroup.renamed":
      return t("projectGroupRenamed", {
        actor,
        from: String(d.from),
        to: String(d.to),
      });
    case "projectGroup.merged":
      return t("projectGroupMerged", {
        actor,
        from: String(d.from),
        into: String(d.into),
        count: Number(d.count),
      });
    case "projectGroup.deleted":
      return t("projectGroupDeleted", {
        actor,
        group: String(d.group),
        count: Number(d.count),
      });
    case "projectGroup.reordered":
      return t("projectGroupReordered", { actor, group: String(d.group) });
    case "serviceCatalog.registered":
      return t("serviceRegistered", {
        actor,
        service: String(d.componentKey),
        repo: String(d.repo),
        project: String(d.project),
      });
    case "serviceCatalog.added":
      return t("serviceAdded", {
        actor,
        service: String(d.componentKey),
        repo: String(d.repo),
      });
    case "serviceCatalog.secretRotated":
      return t("serviceSecretRotated", {
        actor,
        service: String(d.componentKey),
      });
    case "serviceCatalog.pipelineFileCommitted":
      return t("servicePipelineFileCommitted", {
        actor,
        service: String(d.componentKey),
        branches: String(d.branches),
      });
    case "project.sourceAdded":
      return t("projectSourceAdded", {
        actor,
        project: String(d.project),
        // A service key since Stage 8; older entries name the app.
        app: String(d.service ?? d.app),
      });
    case "project.sourceRemoved":
      return t("projectSourceRemoved", {
        actor,
        project: String(d.project),
        // A service key since Stage 8; older entries name the app.
        app: String(d.service ?? d.app),
      });
    case "project.defaultBranchChanged":
      return d.from
        ? t("projectDefaultBranchChanged", {
            actor,
            project: String(d.project),
            component: String(d.component),
            from: String(d.from),
            to: String(d.to),
          })
        : t("projectDefaultBranchSet", {
            actor,
            project: String(d.project),
            component: String(d.component),
            to: String(d.to),
          });
    case "user.offboarded":
      return t("userOffboarded", { actor, user: String(d.user) });
    case "user.roleChanged":
      return t("userRoleChanged", {
        actor,
        user: String(d.user),
        from: String(d.from),
        to: String(d.to),
      });
    case "user.invited":
      return t("userInvited", {
        actor,
        email: String(d.email),
        role: String(d.role),
      });
    case "profile.updated":
      return t("profileUpdated", { actor, user: String(d.user) });
    case "user.deleted":
      return t("userDeleted", { actor, user: String(d.user) });
    case "user.invitationRevoked":
      return t("userInvitationRevoked", { actor, email: String(d.email) });
    case "user.invitationResent":
      return t("userInvitationResent", { actor, email: String(d.email) });
    case "tunnel.route.created":
      return t("tunnelRouteCreated", {
        actor,
        hostname: String(d.hostname),
        origin: String(d.origin),
      });
    case "tunnel.route.deleted":
      return t("tunnelRouteDeleted", { actor, hostname: String(d.hostname) });
    case "tunnel.network.attached":
      return t("tunnelNetworkAttached", {
        actor,
        network: String(d.network),
        tunnel: String(d.tunnel),
      });
    case "cloudflare_account.update":
      return t("cloudflareAccountUpdated", {
        actor,
        fields: String(d.fields),
      });
    case "environment.domain.update":
      return t("environmentDomainUpdated", {
        actor,
        environment: String(d.environment),
        hostname: String(d.hostname),
      });
    case "environment.domain.adopted":
      return t("environmentDomainAdopted", {
        actor,
        environment: String(d.environment),
        hostname: String(d.hostname),
      });
    case "environment.domain.delete":
      return t("environmentDomainDeleted", {
        actor,
        environment: String(d.environment),
        hostname: String(d.hostname),
      });
    // An environment's one storage, saved or removed (field names only).
    case "storage.configured":
      return t("storageConfigured", {
        actor,
        environment: String(d.environment),
      });
    case "storage.removed":
      return t("storageRemoved", {
        actor,
        environment: String(d.environment),
      });
    // Older history: an environment's storage connections. An admin deleting
    // an unassigned connection records an empty environment.
    case "storage.created":
      return t("storageCreated", {
        actor,
        name: String(d.name),
        environment: String(d.environment),
      });
    case "storage.updated":
      return t("storageUpdated", {
        actor,
        name: String(d.name),
        environment: String(d.environment),
      });
    case "storage.deleted":
      return d.environment
        ? t("storageDeleted", {
            actor,
            name: String(d.name),
            environment: String(d.environment),
          })
        : t("storageDeletedUnassigned", { actor, name: String(d.name) });
    case "storage.assigned":
      return t("storageAssigned", {
        actor,
        name: String(d.name),
        environment: String(d.environment),
      });
    // Admin › Instance › Backups: the backup destination set or removed.
    case "instance.backupDestinationChanged":
      return d.state === "cleared"
        ? t("backupDestinationCleared", { actor })
        : t("backupDestinationSet", {
            actor,
            bucket: String(d.bucket),
            endpoint: String(d.endpoint),
          });
    // Admin › Instance › Backups: a destination probed (with a secret).
    case "instance.backupDestinationTested":
      return t("backupDestinationTested", {
        actor,
        bucket: String(d.bucket),
        endpoint: String(d.endpoint),
        ok: String(d.ok),
      });
    // Admin › Instance › Branding: which fields changed, never the logo.
    case "instance.brandingChanged": {
      const fields = BRANDING_FIELDS.filter(
        (field) => String(d[`${field}Changed`]) === "true"
      ).map((field) => t(`instanceBrandingField.${field}`));
      return t("instanceBrandingChanged", {
        actor,
        hasFields: String(fields.length > 0),
        fields: format.list(fields, { type: "conjunction" }),
      });
    }
    // Admin › Instance › SSH key: a rotation or "move all" queued.
    case "instance.sshKeyJobRequested":
      return t("instanceSshKeyJobRequested", { actor, kind: String(d.kind) });
    // Admin › Instance › MCP: the instance switch.
    case "instance.mcpToggled":
      return t("instanceMcpToggled", { actor, enabled: String(d.enabled) });
    // Admin › Instance › Backups and Updates.
    case "instance.backupSettingsSaved":
      return t("instanceBackupSettingsSaved", {
        actor,
        changes: changesSummary(t, d),
      });
    case "instance.backupRequested":
      return t("instanceBackupRequested", { actor });
    case "instance.backupAcknowledged":
      return t("instanceBackupAcknowledged", {
        actor,
        date: format.dateTime(new Date(String(d.backupDate)), {
          dateStyle: "medium",
          timeStyle: "short",
        }),
      });
    case "instance.restoreRequested":
      return t("instanceRestoreRequested", {
        actor,
        date: format.dateTime(new Date(String(d.backupDate)), {
          dateStyle: "medium",
          timeStyle: "short",
        }),
        version: String(d.version),
      });
    case "instance.safetyRestoreRequested":
      return t("instanceSafetyRestoreRequested", {
        actor,
        version: String(d.version),
      });
    case "instance.updateSettingsSaved":
      return t("instanceUpdateSettingsSaved", {
        actor,
        changes: changesSummary(t, d),
      });
    case "instance.updateApplied":
      return t("instanceUpdateApplied", {
        actor,
        from: String(d.from),
        to: String(d.to),
      });
    // An MCP grant approved on the consent page, or revoked (by its user on
    // Account › Connected apps, or by an admin).
    case "mcp.grantApproved":
      return t("mcpGrantApproved", { actor, client: String(d.client) });
    case "mcp.grantRevoked":
      return t("mcpGrantRevoked", {
        actor,
        client: String(d.client),
        userName: String(d.userName),
      });
    // An agent's call waiting for its person's approval (lib/approvals):
    // asked, decided on the approval page, or lapsed after ten minutes.
    case "approval.requested":
      return t("approvalRequested", {
        actor,
        action: String(d.action),
        channel: String(d.channel),
      });
    case "approval.approved":
      return t("approvalApproved", {
        actor,
        action: String(d.action),
        channel: String(d.channel),
        client: String(d.client ?? ""),
      });
    case "approval.denied":
      return t("approvalDenied", {
        actor,
        action: String(d.action),
        channel: String(d.channel),
        client: String(d.client ?? ""),
      });
    case "approval.expired":
      return t("approvalExpired", {
        actor,
        action: String(d.action),
        channel: String(d.channel),
        client: String(d.client ?? ""),
      });
    // A strong-read grant reached the end of its 30 minutes.
    case "approval.grantEnded":
      return t("approvalGrantEnded", {
        actor,
        channel: String(d.channel),
        client: String(d.client ?? ""),
      });
    // Its owner ended an active strong-read grant early.
    case "approval.revoked":
      return t("approvalRevoked", {
        actor,
        action: String(d.action),
        channel: String(d.channel),
        client: String(d.client ?? ""),
      });
    case "mailpit.configured":
      return t("mailpitConfigured", {
        actor,
        environment: String(d.environment),
      });
    case "assistant.configured":
      return t("assistantConfigured", {
        actor,
        enabled: String(d.enabled),
        model: String(d.model),
        effort: String(d.effort),
        dailyCapUsd: Number(d.dailyCapUsd),
        keyChanged: String(d.keyChanged),
        providerChanged: String(d.providerChanged),
        pricesChanged: String(d.pricesChanged),
        orgContextChanged: String(d.orgContextChanged),
      });
    case "assistant.databaseQuery":
      return t("assistantDatabaseQuery", {
        actor,
        environment: String(d.environment),
        sql: String(d.sql),
        rows: Number(d.rows ?? 0),
        outcome: String(d.outcome),
        reason: String(d.reason),
      });
    // A copy of a chat shared with people (`users`: their names).
    case "assistant.chat_shared":
      return t("assistantChatShared", { actor, users: String(d.users) });
    case "assistant.share_updated":
      return t("assistantShareUpdated", { actor });
    case "assistant.share_stopped":
      return t("assistantShareStopped", { actor });
    case "variables.revealed":
      return t("variablesRevealed", {
        actor,
        names: String(d.names) || "—",
        environment: String(d.environment),
      });
    case "variable.created":
    case "variable.updated":
    case "variable.deleted":
    case "variable.regenerated":
    case "variable.escrowRemoved":
      return t(VARIABLE_MESSAGES[row.action], {
        actor,
        name: String(d.name),
        environment: String(d.environment),
      });
    // acknowledgedChanges: the preview changes confirmed when turning it on
    // (client-reported); rows written before the preview have none.
    case "variables.envFileManagedOn": {
      const count =
        typeof d.acknowledgedChanges === "number" ? d.acknowledgedChanges : -1;
      return t("envFileManagedOn", {
        actor,
        environment: String(d.environment),
        acknowledged: count < 0 ? "unknown" : count === 0 ? "none" : "some",
        count: Math.max(count, 0),
      });
    }
    case "variables.envFileManagedOff":
      return t("envFileManagedOff", {
        actor,
        environment: String(d.environment),
      });
    case "variables.templateApplied":
      return t("variablesTemplateApplied", {
        actor,
        names: String(d.names),
        environment: String(d.environment),
      });
    case "variables.imported":
      return t("variablesImported", {
        actor,
        environment: String(d.environment),
        source: String(d.source),
        dirs: String(d.dirs ?? ""),
        names: String(d.names),
        replaced: d.overwritten ? "yes" : "no",
        overwritten: String(d.overwritten ?? ""),
      });
    case "variableTemplate.saved":
      return t("variableTemplateSaved", {
        actor,
        name: String(d.name),
        app: String(d.service ?? d.app),
      });
    case "variableTemplate.deleted":
      return t("variableTemplateDeleted", {
        actor,
        name: String(d.name),
        app: String(d.service ?? d.app),
      });
    case "environment.deletedWithVariables":
      return t("environmentDeletedWithVariables", {
        actor,
        environment: String(d.environment),
        count: Number(d.count),
        names: String(d.names) || "—",
      });
    case "environment.deleted":
      return t("environmentDeleted", {
        actor,
        environment: String(d.environment),
      });
    case "environment.assistantDbAccess":
      return t("environmentAssistantDbAccess", {
        actor,
        environment: String(d.environment),
        enabled: String(d.enabled),
      });
    case "environment.dbClientAccess":
      return t("environmentDbClientAccess", {
        actor,
        environment: String(d.environment),
        enabled: String(d.enabled),
      });
    case "environment.slugChanged":
      return t("environmentSlugChanged", {
        actor,
        environment: String(d.environment),
        from: String(d.from),
        to: String(d.to),
      });
    case "environment.created":
      return t("environmentCreated", {
        actor,
        environment: String(d.environment),
        project: String(d.project),
      });
    case "environment.updated":
      return t("environmentUpdated", {
        actor,
        environment: String(d.environment),
        changes: changesSummary(t, d),
      });
    case "environment.teardownStarted":
    case "environment.teardownRetried":
    case "environment.teardownCanceled":
    case "environment.teardownCancelled":
      return t(TEARDOWN_MESSAGES[row.action], {
        actor,
        environment: String(d.environment),
        production: d.production ? "true" : "false",
      });
    case "server.created":
      return t("serverCreated", {
        actor,
        server: String(d.server),
        host: String(d.host),
      });
    case "server.updated":
      return t("serverUpdated", {
        actor,
        server: String(d.server),
        changes: changesSummary(t, d),
      });
    case "ciConnection.updated":
      return t("ciConnectionUpdated", {
        actor,
        connection: String(d.connection),
        changes: changesSummary(t, d),
      });
    case "jiraConnection.created":
      return t("jiraConnectionCreated", {
        actor,
        connection: String(d.connection),
        baseUrl: String(d.baseUrl),
      });
    case "jiraConnection.updated":
      return t("jiraConnectionUpdated", {
        actor,
        connection: String(d.connection),
        changes: changesSummary(t, d),
      });
    case "jiraConnection.deleted":
      return t("jiraConnectionDeleted", {
        actor,
        connection: String(d.connection),
        count: Number(d.count ?? 0),
        projects: String(d.projects ?? ""),
      });
    case "jiraLink.saved":
      return t("jiraLinkSaved", {
        actor,
        created: String(d.created),
        project: String(d.project),
        key: String(d.jiraProjectKey),
        connection: String(d.connection),
      });
    case "jiraLink.unlinked":
      return t("jiraLinkUnlinked", {
        actor,
        project: String(d.project),
        key: String(d.jiraProjectKey),
      });
    case "jiraLink.syncRequested":
      return t("jiraLinkSyncRequested", {
        actor,
        project: String(d.project),
        full: String(d.full),
      });
    case "jiraLink.historyImportRequested":
      return t("jiraLinkHistoryImportRequested", {
        actor,
        project: String(d.project),
      });
    case "cloudflareZone.created":
      return t("cloudflareZoneCreated", { actor, zone: String(d.zone) });
    case "cloudflareZone.updated":
      return t("cloudflareZoneUpdated", {
        actor,
        zone: String(d.zone),
        changes: changesSummary(t, d),
      });
    case "cloudflareZone.deleted":
      return t("cloudflareZoneDeleted", { actor, zone: String(d.zone) });
    case "tunnel.created":
      return t("tunnelCreated", {
        actor,
        tunnel: String(d.tunnel),
        server: String(d.server),
      });
    case "tunnel.updated":
      return t("tunnelUpdated", {
        actor,
        tunnel: String(d.tunnel),
        changes: changesSummary(t, d),
      });
    case "tunnel.deleted":
      return t("tunnelDeleted", { actor, tunnel: String(d.tunnel) });
    case "tunnel.remoteRegistered":
      return t("tunnelRemoteRegistered", {
        actor,
        tunnel: String(d.tunnel),
        server: String(d.server),
      });
    case "tunnel.remoteDeleted":
      return t("tunnelRemoteDeleted", {
        actor,
        tunnel: String(d.tunnel),
        server: String(d.server),
      });
    case "server.deleted":
      return t("serverDeleted", { actor, server: String(d.server) });
    case "server.bulkDeleted":
      return t("serverBulkDeleted", {
        actor,
        count: Number(d.count),
        servers: String(d.servers),
      });
    case "environment.provision":
      return t("environmentProvisioned", {
        actor,
        environment: String(d.environment),
      });
    case "environment.setup":
      return t("environmentSetup", {
        actor,
        environment: String(d.environment),
      });
    case "app.build.trigger":
      return t("appBuildTriggered", {
        actor,
        component: String(d.component),
        branch: String(d.branch),
      });
    case "app.build.cancel":
      return t("appBuildCanceled", {
        actor,
        component: String(d.component),
        branch: String(d.branch),
        number: String(d.number),
      });
    case "app.build.restart":
      return t("appBuildRestarted", {
        actor,
        component: String(d.component),
        branch: String(d.branch),
        number: String(d.number),
        newNumber: String(d.newNumber),
      });
    case "deployLock.locked":
      return typeof d.reason === "string"
        ? t("deployLockLocked", {
            actor,
            environment: String(d.environment),
            reason: d.reason,
          })
        : t("deployLockLockedNoReason", {
            actor,
            environment: String(d.environment),
          });
    case "deployLock.updated":
      return typeof d.reason === "string"
        ? t("deployLockUpdated", {
            actor,
            environment: String(d.environment),
            reason: d.reason,
          })
        : t("deployLockUpdatedNoReason", {
            actor,
            environment: String(d.environment),
          });
    case "deployLock.unlocked":
      return t("deployLockUnlocked", {
        actor,
        environment: String(d.environment),
        count: Number(d.count),
      });
    case "deployLock.forceUnlocked":
      return t("deployLockForceUnlocked", {
        actor,
        environment: String(d.environment),
        reason: String(d.reason),
        count: Number(d.count),
      });
    case "deployLock.expired":
      return t("deployLockExpired", {
        environment: String(d.environment),
        count: Number(d.count),
      });
    case "deploy.requested":
      return t("deployRequested", {
        actor,
        tag: String(d.tag),
        target: String(d.target),
        environment: String(d.environment),
      });
    case "deploy.rollbackRequested":
      return t("deployRollbackRequested", {
        actor,
        tag: String(d.tag),
        target: String(d.target),
        environment: String(d.environment),
      });
    case "deployTarget.created":
      return t("deployTargetCreated", {
        actor,
        component: String(d.component),
        environment: String(d.environment),
      });
    case "deployTarget.updated":
      // `changes` lists each changed field (`name: old → new`, or
      // `name: changed` for the server and the pre-start command).
      return t("deployTargetUpdated", {
        actor,
        component: String(d.component),
        environment: String(d.environment),
        changes: String(d.changes),
      });
    case "deployTarget.deleted":
      return t("deployTargetDeleted", {
        actor,
        component: String(d.component),
        environment: String(d.environment),
      });
    case "release.created":
      return t("releaseCreated", {
        actor,
        project: String(d.project),
        component: String(d.component),
        version: String(d.version),
      });
    case "release.downloaded":
      return t("releaseDownloaded", {
        actor,
        project: String(d.project),
        component: String(d.component),
        version: String(d.version),
      });
    case "release.notesUpdated":
      return t("releaseNotesUpdated", {
        actor,
        project: String(d.project),
        component: String(d.component),
        version: String(d.version),
      });
    case "release.deleted":
      return t("releaseDeleted", {
        actor,
        project: String(d.project),
        component: String(d.component),
        version: String(d.version),
      });
    case "dbClient.savedQueryCreated":
      return t("savedQueryCreated", { actor, name: String(d.name) });
    case "dbClient.savedQueryUpdated":
      return t("savedQueryUpdated", { actor, name: String(d.name) });
    case "dbClient.savedQueryDeleted":
      return t("savedQueryDeleted", { actor, name: String(d.name) });
    case "mailpit.removed":
      return t("mailpitRemoved", { actor, environment: String(d.environment) });
    case "mail.deleted":
      return t("mailDeleted", {
        actor,
        count: Number(d.count),
        environment: String(d.environment),
      });
    case "mail.deleted_search":
      return t("mailDeletedSearch", {
        actor,
        query: String(d.query),
        environment: String(d.environment),
      });
    case "mail.cleared":
      return t("mailCleared", { actor, environment: String(d.environment) });
    case "server.preflight":
      return t("serverPreflight", { actor, server: String(d.server) });
    // Pinned by whichever connection reached the server first. A job has no
    // actor, so that sentence is about the server.
    case "server.hostKeyPinned":
      return row.actorName
        ? t("serverHostKeyPinnedBy", {
            actor,
            server: String(d.server),
            fingerprint: String(d.fingerprint),
          })
        : t("serverHostKeyPinned", {
            server: String(d.server),
            fingerprint: String(d.fingerprint),
          });
    case "server.hostKeyMismatch":
      return t("serverHostKeyMismatch", {
        server: String(d.server),
        fingerprint: String(d.fingerprint),
        pinned: String(d.pinned),
      });
    // Made by the Proxmox sync, so there is no actor.
    case "server.proxmoxAutoLinked":
      return t("serverProxmoxAutoLinked", {
        server: String(d.server),
        connection: String(d.connection),
        node: String(d.node),
        vmid: String(d.vmid),
        address: String(d.address),
      });
    // A re-link also names the guest it moved from (`from…` keys).
    case "server.proxmoxLinked":
      return d.fromGuest !== undefined
        ? t("serverProxmoxRelinked", {
            actor,
            ...proxmoxGuestParams(d),
            fromGuest: String(d.fromGuest),
            fromVmid: String(d.fromVmid),
            fromConnection: String(d.fromConnection),
            fromNode: String(d.fromNode),
          })
        : t("serverProxmoxLinked", { actor, ...proxmoxGuestParams(d) });
    case "server.proxmoxUnlinked":
      return t("serverProxmoxUnlinked", { actor, ...proxmoxGuestParams(d) });
    case "proxmox.connection.created":
      return t("proxmoxConnectionCreated", {
        actor,
        connection: String(d.connection),
        apiUrl: String(d.apiUrl),
      });
    case "proxmox.connection.updated":
      return t("proxmoxConnectionUpdated", {
        actor,
        connection: String(d.connection),
        fields: String(d.fields),
      });
    case "proxmox.connection.deleted":
      return t("proxmoxConnectionDeleted", {
        actor,
        connection: String(d.connection),
      });
    case "proxmox.synced":
      return t("proxmoxSynced", {
        actor,
        connections: Number(d.connections),
        guests: Number(d.guests),
        failed: Number(d.failed),
      });
    case "proxmox.connection.certificateTrusted":
      return t("proxmoxConnectionCertificateTrusted", {
        actor,
        connection: String(d.connection),
        previous: String(d.previous),
        fingerprint: String(d.fingerprint),
      });
    case "proxmox.guest.adopted":
      return t("proxmoxGuestAdopted", { actor, ...proxmoxGuestParams(d) });
    case "proxmox.guest.hidden":
      return t("proxmoxGuestHidden", { actor, ...proxmoxGuestParams(d) });
    case "proxmox.guest.unhidden":
      return t("proxmoxGuestUnhidden", { actor, ...proxmoxGuestParams(d) });
    case "server.hostKeyTrusted":
      return t("serverHostKeyTrusted", {
        actor,
        server: String(d.server),
        fingerprint: String(d.fingerprint),
      });
    case "server.keyInstalled":
      return t("serverKeyInstalled", {
        actor,
        server: String(d.server),
        from: String(d.from),
      });
    case "server.keyReinstalled":
      return t("serverKeyReinstalled", {
        actor,
        server: String(d.server),
        from: String(d.from),
      });
    case "server.keyFromChanged":
      return t("serverKeyFromChanged", {
        actor,
        server: String(d.server),
        before: String(d.before || "—"),
        after: String(d.after),
      });
    case "server.keyRotated":
      return t("serverKeyRotated", {
        actor,
        server: String(d.server),
        from: String(d.from),
      });
    case "database_host.create":
      return t("databaseHostCreated", {
        actor,
        label: String(d.label),
        container: String(d.container),
        server: String(d.server),
      });
    case "database_host.update":
      return t("databaseHostUpdated", {
        actor,
        label: String(d.label),
        container: String(d.container),
        server: String(d.server),
        network: d.network ? String(d.network) : "-",
      });
    case "database_host.delete":
      return t("databaseHostDeleted", {
        actor,
        label: String(d.label),
        container: String(d.container),
        server: String(d.server),
      });
    case "terminal.open":
      return t("terminalOpened", { actor, server: String(d.server) });
    // An agent's run_command; the command has its secret values masked.
    case "server.command":
      return t("serverCommand", {
        actor,
        server: String(d.server),
        command: String(d.command),
        outcome: commandOutcome(d),
      });
    case "terminal.close":
      return t("terminalClosed", {
        actor,
        server: String(d.server),
        seconds: String(d.seconds),
      });
    case "terminal.denied":
      // A denial from an unverifiable ticket names no server — there is no
      // trustworthy id to attribute it to (see lib/terminal/server.ts).
      return d.server
        ? t("terminalDenied", {
            actor,
            server: String(d.server),
            reason: String(d.reason),
          })
        : t("terminalDeniedUnknownServer", {
            actor,
            reason: String(d.reason),
          });
    // File explorer events. `path` is "" for the root; a selection carries its
    // first path and a `count`.
    case "files.read":
    case "files.save":
    case "files.createFolder":
    case "files.delete":
    case "files.upload":
    case "files.rename":
    case "files.move":
    case "files.copy":
    case "files.compress":
    case "files.download": {
      const verb = row.action.slice("files.".length);
      const params = {
        actor,
        target: String(d.target),
        path: String(d.path || "/"),
        to: String(d.to ?? ""),
        archive: String(d.archive ?? ""),
        count: Number(d.count ?? 1),
      };
      return t(`files.${verb}${params.count > 1 ? "Many" : ""}`, params);
    }
    // Jira sync events have no actor — they are written by the worker, so the
    // sentence is about the issue rather than a person.
    case "issue.jira_conflict":
      return t("issueJiraConflict", {
        key: String(d.key),
        fields: String(d.fields),
      });
    case "issue.jira_push_failed":
      return t("issueJiraPushFailed", { field: String(d.field) });
    case "test.recorded":
      return t("testRecorded", {
        actor,
        key: String(d.key),
        result: t(`result.${d.result}` as "result.pass" | "result.fail"),
      });
    case "run.acknowledged":
      return t("runAcknowledged", {
        actor,
        count: Number(d.count),
        environment: String(d.environment),
      });
    case "run.unacknowledged":
      return t("runUnacknowledged", {
        actor,
        count: Number(d.count),
        environment: String(d.environment),
      });
    case "database.backupRequested":
      return t("databaseBackupRequested", {
        actor,
        environment: String(d.environment),
        database: String(d.database),
      });
    case "database.backupDeleted": {
      // `files` names at most 20 of the `count` deleted files.
      const files = String(d.files ?? "");
      const listed = files ? files.split(", ").length : 0;
      const count = Number(d.count) || listed;
      return t("databaseBackupDeleted", {
        actor,
        environment: String(d.environment),
        hasDatabase: d.database ? "true" : "false",
        database: String(d.database ?? ""),
        files,
        count,
        more: Math.max(0, count - listed),
      });
    }
    case "database.backupNoteChanged":
      return t("databaseBackupNoteChanged", {
        actor,
        environment: String(d.environment),
        database: String(d.database),
        file: String(d.file),
        hasNote: d.note ? "true" : "false",
        note: String(d.note ?? ""),
      });
    case "database.restoreRequested":
      return t("databaseRestoreRequested", {
        actor,
        environment: String(d.environment),
        database: String(d.database),
        filename: String(d.filename),
        hasSource: d.sourceEnvironment ? "true" : "false",
        source: String(d.sourceEnvironment ?? ""),
      });
    case "database.restoreUndone":
      return t("databaseRestoreUndone", {
        actor,
        environment: String(d.environment),
        database: String(d.database),
      });
    case "database.previousCopyDeleted":
      return t("databasePreviousCopyDeleted", {
        actor,
        environment: String(d.environment),
        database: String(d.database),
        forgotten: d.forgotten === "true" ? "true" : "false",
      });
    case "database.previousCopyAdopted":
      return t("databasePreviousCopyAdopted", {
        actor,
        environment: String(d.environment),
        database: String(d.database),
      });
    case "database.created":
      return t("databaseCreated", {
        actor,
        environment: String(d.environment),
        database: String(d.database),
      });
    case "database.dropped":
      return t("databaseDropped", {
        actor,
        environment: String(d.environment),
        database: String(d.database),
      });
    case "database.renamed":
      return t("databaseRenamed", {
        actor,
        environment: String(d.environment),
        from: String(d.from),
        to: String(d.to),
      });
    case "database.queryRun":
      return t("databaseQueryRun", {
        actor,
        source: d.source === "grid" ? "grid" : "sql",
        count: Number(d.count) || 0,
        database: String(d.database),
        environment: String(d.environment),
        outcome: toRunOutcome(String(d.outcome ?? "ok")),
        statements: statementsPreview(d.statements),
      });
    case "database.transactionCommitted":
      return t("databaseTransactionCommitted", {
        actor,
        database: String(d.database),
        environment: String(d.environment),
      });
    case "database.transactionRolledBack":
      return t("databaseTransactionRolledBack", {
        actor,
        reason: String(d.reason ?? "other"),
        database: String(d.database),
        environment: String(d.environment),
      });
    case "service.started":
    case "service.stopped":
    case "service.restarted":
      return t("serviceControlled", {
        actor,
        environment: String(d.environment),
        service: String(d.serviceName),
        verb: row.action.slice("service.".length),
      });
    // "mockTime.travelled" was written before the American spelling.
    case "mockTime.travelled":
    case "mockTime.traveled":
      return t("mockTimeTraveled", {
        actor,
        environment: String(d.environment),
        target: String(d.target),
      });
    case "mockTime.frozen":
      return t("mockTimeFrozen", {
        actor,
        environment: String(d.environment),
        at: String(d.at),
      });
    case "mockTime.advanced":
      return t("mockTimeAdvanced", {
        actor,
        environment: String(d.environment),
        duration: String(d.duration),
      });
    case "mockTime.reset":
      return t("mockTimeReset", {
        actor,
        environment: String(d.environment),
      });
    // Sign-in events. A failed attempt has no actor, so its sentence names the
    // email that was tried (empty for a failed second-factor check).
    case "auth.signed_in":
      return t("authSignedIn", {
        actor,
        method: authMethod(t, d.method),
        ip: String(d.ip || "—"),
      });
    case "auth.sign_in_failed":
      return t("authSignInFailed", {
        email: String(d.email || "—"),
        method: authMethod(t, d.method),
        ip: String(d.ip || "—"),
      });
    case "auth.two_factor_enabled":
      return t("authTwoFactorEnabled", { actor });
    case "auth.two_factor_disabled":
      return t("authTwoFactorDisabled", { actor });
    case "auth.passkey_added":
      return t("authPasskeyAdded", { actor });
    case "auth.passkey_removed":
      return t("authPasskeyRemoved", { actor });
    case "auth.two_factor_reset":
      return t("authTwoFactorReset", { actor, target: String(d.target) });
    case "auth.signedOut":
      // The end of an impersonation session is the admin's (the actor).
      return d.impersonatedById
        ? t("authImpersonationSignedOut", {
            actor,
            user: String(d.user || d.userId || "—"),
          })
        : t("authSignedOut", { actor });
    case "auth.passwordChanged":
      return t("authPasswordChanged", {
        actor,
        revokeOtherSessions: String(d.revokeOtherSessions),
      });
    case "auth.passwordResetRequested":
      return t("authPasswordResetRequested", { user: String(d.user || "—") });
    case "auth.passwordReset":
      return t("authPasswordReset", { actor });
    case "auth.sessionRevoked":
      return t("authSessionRevoked", { actor, scope: String(d.scope) });
    // Admin-plugin actions on another user; a name that could not be read
    // falls back to the user's id.
    case "auth.userBanned":
    case "auth.userUnbanned":
    case "auth.impersonated":
    case "auth.impersonationStopped":
    case "auth.passwordSetByAdmin":
    case "auth.userSessionsRevoked":
    case "auth.userSessionRevoked":
      return t(ADMIN_AUTH_MESSAGES[row.action], {
        actor,
        user: String(d.user || d.userId || "—"),
      });
    case "user.initialAdminCreated":
      return t("userInitialAdminCreated", { actor });
    case "user.invitationAccepted":
      return t("userInvitationAccepted", {
        actor,
        role: String(d.role),
        inviter: String(d.inviter ?? ""),
        hasInviter: d.inviter ? "true" : "false",
      });
    case "knowledge.collectionCreated":
      return t("knowledgeCollectionCreated", {
        actor,
        restricted: String(d.restricted === "true"),
        collection: String(d.collection ?? ""),
      });
    case "knowledge.collectionUpdated":
      return t("knowledgeCollectionUpdated", {
        actor,
        restricted: String(d.restricted === "true"),
        visibilityChanged: String(d.visibilityChanged === "true"),
        collection: String(d.collection ?? ""),
        changes: changesSummary(t, d),
      });
    case "knowledge.collectionDeleted":
      return t("knowledgeCollectionDeleted", {
        actor,
        restricted: String(d.restricted === "true"),
        collection: String(d.collection ?? ""),
        documents: Number(d.documentCount ?? 0),
      });
    case "knowledge.collectionMoved":
      return t("knowledgeCollectionMoved", {
        actor,
        restricted: String(d.restricted === "true"),
        collection: String(d.collection ?? ""),
      });
    case "knowledge.documentCreated":
      return t("knowledgeDocumentCreated", {
        actor,
        restricted: String(d.restricted === "true"),
        title: String(d.title ?? ""),
        collection: String(d.collection ?? ""),
      });
    case "knowledge.documentUpdated": {
      const changes = changesSummary(t, d);
      return t("knowledgeDocumentUpdated", {
        actor,
        restricted: String(d.restricted === "true"),
        title: String(d.title ?? ""),
        hasChanges: String(changes !== ""),
        changes,
      });
    }
    case "knowledge.documentMoved":
      return t("knowledgeDocumentMoved", {
        actor,
        restricted: String(d.restricted === "true"),
        title: String(d.title ?? ""),
        collectionChanged: String(d.collectionChanged === "true"),
        from: String(d.from ?? ""),
        to: String(d.to ?? ""),
      });
    case "knowledge.documentDeleted":
      return t("knowledgeDocumentDeleted", {
        actor,
        restricted: String(d.restricted === "true"),
        title: String(d.title ?? ""),
        collection: String(d.collection ?? ""),
      });
    case "knowledge.revisionRestored":
      return t("knowledgeRevisionRestored", {
        actor,
        restricted: String(d.restricted === "true"),
        title: String(d.title ?? ""),
      });
    default:
      return t("unknown", { actor });
  }
}

// A write made through an OAuth client (an MCP tool call) names the client.
function messageWithVia(
  t: ReturnType<typeof useTranslations<"activity">>,
  tIssues: ReturnType<typeof useTranslations<"issues">>,
  format: ReturnType<typeof useFormatter>,
  row: ActivityRow
): string {
  const text = message(t, tIssues, format, row);
  const client = row.data.viaClient;
  return client
    ? t("viaClient", { message: text, client: String(client) })
    : text;
}

const ALL_AREAS = "all";

/** A calendar day as YYYY-MM-DD in local time (the picker's dates). */
function dayString(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseDay(day: string | undefined): Date | undefined {
  if (!day) return undefined;
  const [y, m, d] = day.split("-").map(Number);
  return y && m && d ? new Date(y, m - 1, d) : undefined;
}

/**
 * The Activity page body: the filter bar, an event count, and the feed newest
 * first, which loads older events as the page scrolls. Filters live in the page's URL.
 */
export function ActivityFeed({
  filters,
  onFiltersChange,
}: {
  filters: ActivityFilters;
  onFiltersChange: (next: ActivityFilters) => void;
}) {
  const t = useTranslations("activity");
  const tIssues = useTranslations("issues");
  const format = useFormatter();
  const feed = useSuspenseInfiniteQuery(listActivityInfiniteQuery(filters));
  const events = feed.data.pages.flatMap((page) => page.items);
  const total = feed.data.pages[0]?.total ?? null;
  const tTable = useTranslations("dataTable");
  const loadFailed = feed.isFetchNextPageError;
  // The feed scrolls on its own under the filters, so the sentinel watches it.
  const [scroller, setScroller] = React.useState<HTMLDivElement | null>(null);
  // A different filter is a different feed: start it from its newest event
  // rather than wherever the previous one was scrolled to.
  const filterKey = [
    filters.actor,
    filters.area,
    filters.from,
    filters.to,
  ].join("\u0000");
  const shownFilterKey = React.useRef(filterKey);
  React.useEffect(() => {
    if (shownFilterKey.current === filterKey) return;
    shownFilterKey.current = filterKey;
    scroller?.scrollTo({ top: 0 });
  }, [filterKey, scroller]);
  const sentinel = useLoadMore({
    hasNextPage: feed.hasNextPage,
    isFetching: feed.isFetching,
    isError: loadFailed,
    onLoadMore: () => feed.fetchNextPage(),
    root: scroller,
  });
  const filtered = Object.values(filters).some(Boolean);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div data-slot="table-toolbar" className={tableToolbarClass}>
        <ActivityFilterBar filters={filters} onChange={onFiltersChange} />
        {total !== null ? (
          <p className="ms-auto whitespace-nowrap text-sm text-muted-foreground tabular-nums">
            {t("count", { count: total })}
          </p>
        ) : null}
      </div>
      {events.length === 0 ? (
        <Empty className="shrink-0 border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Activity />
            </EmptyMedia>
            <EmptyTitle>
              {filtered ? t("emptyFiltered") : t("empty")}
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        <div
          ref={setScroller}
          data-slot="activity-feed"
          className={cn(tableWrapperClass, "min-h-0 overflow-y-auto")}
        >
          <ul className="flex flex-col divide-y">
            {events.map((e) => (
              <li
                key={e.id}
                className="flex items-center gap-3 px-3 py-2.5 text-sm"
              >
                {e.actorId && e.actorName ? (
                  <UserAvatar
                    user={{
                      id: e.actorId,
                      name: e.actorName,
                      image: e.actorImage,
                    }}
                    size="sm"
                  />
                ) : (
                  <Activity className="size-4 shrink-0 text-muted-foreground" />
                )}
                <span className="flex-1 min-w-0">
                  {messageWithVia(t, tIssues, format, e)}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  <RelativeTime date={e.createdAt} />
                </span>
              </li>
            ))}
          </ul>
          {feed.hasNextPage && !loadFailed ? (
            <div ref={sentinel} aria-hidden className="h-px" />
          ) : null}
        </div>
      )}
      {loadFailed ? (
        <div className="flex shrink-0 items-center justify-center gap-3 px-4 py-3 text-sm text-muted-foreground">
          <span>{t("loadMoreFailed")}</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => feed.fetchNextPage()}
          >
            {tTable("retry")}
          </Button>
        </div>
      ) : null}
      <div role="status" aria-live="polite" className="sr-only">
        {feed.isFetchingNextPage ? tTable("loadingMore") : ""}
      </div>
    </div>
  );
}

function ActivityFilterBar({
  filters,
  onChange,
}: {
  filters: ActivityFilters;
  onChange: (next: ActivityFilters) => void;
}) {
  const t = useTranslations("activity.filters");
  const format = useFormatter();
  const locale = useLocale();
  const people = useQuery(listPeopleQuery()).data ?? [];
  const [datesOpen, setDatesOpen] = React.useState(false);
  const set = (patch: ActivityFilters) => {
    const next = { ...filters, ...patch };
    for (const key of Object.keys(next) as (keyof ActivityFilters)[]) {
      if (!next[key]) delete next[key];
    }
    onChange(next);
  };
  const from = parseDay(filters.from);
  const to = parseDay(filters.to);
  const dateLabel = from
    ? format.dateTimeRange(from, to ?? from, { dateStyle: "medium" })
    : t("anyDate");

  return (
    <>
      <PersonPicker
        people={people}
        value={filters.actor ?? null}
        onChange={(id) => set({ actor: id ?? undefined })}
        noneLabel={t("anyone")}
        placeholder={t("anyone")}
        aria-label={t("actor")}
        className="w-48"
      />
      <Select
        value={filters.area ?? ALL_AREAS}
        onValueChange={(value: string | null) =>
          set({
            area:
              value && value !== ALL_AREAS
                ? (value as ActivityArea)
                : undefined,
          })
        }
      >
        <SelectTrigger aria-label={t("area")} className="w-44">
          <SelectValue>
            {(value: string) =>
              value === ALL_AREAS
                ? t("allAreas")
                : t(`areas.${value as ActivityArea}`)
            }
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL_AREAS}>{t("allAreas")}</SelectItem>
          {ACTIVITY_AREAS.map((area) => (
            <SelectItem key={area} value={area}>
              {t(`areas.${area}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Popover open={datesOpen} onOpenChange={setDatesOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="outline"
              aria-label={t("dates")}
              className="font-normal"
            />
          }
        >
          <CalendarRange data-icon="inline-start" />
          {dateLabel}
        </PopoverTrigger>
        <PopoverContent className="w-auto overflow-hidden p-0" align="start">
          <Calendar
            mode="range"
            selected={from ? { from, to } : undefined}
            defaultMonth={from}
            disabled={{ after: new Date() }}
            locale={getDateFnsLocale(locale)}
            onSelect={(range) =>
              set({
                from: range?.from ? dayString(range.from) : undefined,
                to: range?.to ? dayString(range.to) : undefined,
              })
            }
          />
        </PopoverContent>
      </Popover>
      {Object.values(filters).some(Boolean) ? (
        <Button variant="ghost" onClick={() => onChange({})}>
          <X data-icon="inline-start" />
          {t("clear")}
        </Button>
      ) : null}
    </>
  );
}

/** A server.command row's outcome (rows before it was recorded: timedOut). */
function commandOutcome(d: Record<string, unknown>): string {
  if (d.outcome === "timedOut" || d.outcome === "unknown") return d.outcome;
  return d.timedOut === "true" ? "timedOut" : "done";
}
