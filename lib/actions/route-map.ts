// The UI route behind each agent action (spec Goal 3, Ruling 1): one central
// map from "METHOD /path" (the path as the app registers it) to the action
// id the MCP and Assistant adapters expose for the same capability.
// tests/action-parity.test.ts enumerates every route of the app and requires
// each one here or in lib/actions/exclusions.ts, so a new route fails the
// suite until someone decides what agents may do with it.
//
// Several routes may map to one action (a page, its card and its counts read
// the same data). A route that serves two actions by its body maps to the
// first and names the other in a comment.

export const routeActionMap: Readonly<Record<string, string>> = {
  // --- Projects, people, activity (reads) ---------------------------------
  "GET /api/project-catalog/list-projects": "projects.list",
  "GET /api/project-catalog/list-projects-with-environments": "projects.list",
  "GET /api/project-catalog/get-project": "projects.list",
  "GET /api/project-catalog/get-project-with-environments": "projects.list",
  "GET /api/project-catalog/get-project-by-key-with-environments":
    "projects.list",
  "GET /api/home/issue-projects": "projects.list",
  "GET /api/users/people": "people.list",
  // Partial: the person page adds their open issues (list_issues by
  // assignee) and recent runs (docs/agents.md, known gaps).
  "GET /api/users/:id/person": "people.list",
  // Partial: the card adds the bio, status, time zone and working hours,
  // which list_people does not return (docs/agents.md, known gaps).
  "GET /api/users/:id/card": "people.list",
  "GET /api/users/list-assignable-users": "people.list",
  "GET /api/users/list-assignable-users-across-projects": "people.list",
  "GET /api/activity/list-activity": "activity.recent",
  "GET /api/servers/get-servers": "servers.list",
  "GET /api/servers/get-server-by-id": "server.get",
  "GET /api/runs/get-active-runs": "overview.get",
  "GET /api/runs/running/stream": "overview.get",
  "GET /api/runs/get-environments-last-activity": "overview.get",

  // --- Issues ---------------------------------------------------------------
  "GET /api/issues/list-issues": "issues.list",
  "GET /api/issues/list-all-issues": "issues.list",
  "GET /api/issues/count-issues-by-status": "issues.list",
  "GET /api/issues/get-open-issue-counts": "issues.list",
  "GET /api/issues/get-assigned-issue-counts": "issues.list",
  // The list's status cell: each visible project's Jira status map (link
  // config; list_issues returns each row's Jira status name).
  "GET /api/issues/list-jira-status-maps": "issues.list",
  "GET /api/home/my-open-issues": "issues.list",
  "GET /api/issues/get-issue-detail": "issue.get",
  "GET /api/issues/get-issue-card": "issue.get",
  "GET /api/issues/resolve-issue-key": "issue.get",
  "POST /api/issues/create-issue": "issue.create",
  "POST /api/issues/update-issue": "issue.update",
  // Labels are set through update_issue's labels field.
  "POST /api/labels/set-issue-labels": "issue.update",
  "POST /api/issues/add-comment": "issueComment.add",
  "POST /api/issues/add-comment-reaction": "issues.addReaction",
  "POST /api/issues/remove-comment-reaction": "issues.removeReaction",
  "POST /api/issues/update-comment": "issues.updateComment",
  "POST /api/issues/delete-comment": "issues.deleteComment",
  "POST /api/issues/retry-comment-push": "issues.retryCommentPush",
  "POST /api/issues/set-issue-status": "issues.setStatus",
  "POST /api/issues/bulk-set-status": "issues.bulkUpdate",
  "POST /api/issues/bulk-set-assignee": "issues.bulkUpdate",
  "POST /api/issues/delete-issue": "issues.delete",
  "POST /api/issues/bulk-delete-issues": "issues.bulkDelete",
  "GET /api/labels/list-labels": "labels.list",
  "GET /api/saved-views/list-saved-views": "savedViews.list",
  "POST /api/saved-views/create-saved-view": "savedViews.create",
  "POST /api/saved-views/delete-saved-view": "savedViews.delete",
  "GET /api/issue-attachments/list-issue-attachments": "attachments.list",
  "POST /api/issue-attachments/delete-issue-attachment": "attachments.delete",
  "POST /api/test-runs/record-test-run": "testRun.record",
  "GET /api/test-runs/list-issue-test-runs": "issueTestRuns.list",
  "GET /api/integrations/jira/get-jira-link": "jira.get",
  "GET /api/integrations/jira/get-jira-attachment-copy": "jira.get",
  "POST /api/integrations/jira/save-jira-link": "jira.link",
  "POST /api/integrations/jira/unlink-jira-project": "jira.unlink",
  "POST /api/integrations/jira/sync-jira-project-now": "jira.sync",
  "POST /api/integrations/jira/import-jira-history": "jira.importHistory",
  "POST /api/integrations/jira/refresh-jira-status-map":
    "jira.refreshStatusMap",

  // --- Knowledge ---------------------------------------------------------------
  "GET /api/knowledge/collections": "knowledge.listCollections",
  "GET /api/knowledge/tree": "knowledge.tree",
  "GET /api/knowledge/recent": "knowledge.recent",
  "GET /api/knowledge/get-backlinks": "knowledge.backlinks",
  "GET /api/knowledge/documents/:slug/revisions": "knowledge.revisions",
  "POST /api/knowledge/create-collection": "knowledge.createCollection",
  "POST /api/knowledge/update-collection": "knowledge.updateCollection",
  "POST /api/knowledge/move-collection": "knowledge.moveCollection",
  "POST /api/knowledge/delete-collection": "knowledge.deleteCollection",
  "POST /api/knowledge/delete-document": "knowledge.deleteDocument",
  "POST /api/knowledge/restore-revision": "knowledge.restoreRevision",
  "GET /api/knowledge/search-knowledge": "knowledge.search",
  "GET /api/knowledge/documents/:slug": "knowledge.read",
  "POST /api/knowledge/create-document": "document.create",
  "POST /api/knowledge/update-document": "document.update",
  "POST /api/knowledge/move-document": "document.move",

  // --- Variables (write-only) -------------------------------------------------
  // The listing without its reveal=1: list_variables never takes the switch
  // and answers no value (the reveal stays the UI's, lib/actions/exclusions).
  "GET /api/environments/:id/variables": "variables.list",
  "PUT /api/environments/:id/variables/:name": "variables.set",
  "DELETE /api/environments/:id/variables/:name": "variables.delete",
  "POST /api/environments/:id/variables/:name/regenerate":
    "variables.regenerate",
  "POST /api/environments/:id/variables/apply-template":
    "variables.applyTemplate",
  // The text source only: a server-source save needs the server review,
  // which shows values read from servers (excluded for good).
  "POST /api/environments/:id/variables/import": "variables.import",
  "PATCH /api/environments/:id/env-file-managed": "variables.setEnvFileManaged",
  "GET /api/service-catalog/:componentKey/variable-templates":
    "variableTemplates.list",
  "PUT /api/service-catalog/:componentKey/variable-templates/:name":
    "variableTemplates.put",
  "DELETE /api/service-catalog/:componentKey/variable-templates/:name":
    "variableTemplates.delete",

  // --- Notifications and the person's own profile --------------------------
  "GET /api/notifications/list-notifications": "notifications.list",
  "GET /api/notifications/get-unread-notification-count":
    "notifications.unreadCount",
  "POST /api/notifications/mark-notification-read": "notifications.markRead",
  "POST /api/notifications/mark-all-notifications-read":
    "notifications.markAllRead",
  "GET /api/notifications/preferences": "notifications.getPreferences",
  "PUT /api/notifications/preferences": "notifications.setPreferences",
  "GET /api/profile/account": "profile.account",
  "POST /api/profile/update-profile": "profile.update",
  "POST /api/profile/set-status": "profile.setStatus",
  "POST /api/profile/clear-status": "profile.clearStatus",
  "POST /api/profile/set-accent-color": "profile.setAccentColor",
  "POST /api/profile/set-motif": "profile.setMotif",
  "POST /api/profile/set-my-time-zone": "profile.setTimeZone",
  "PUT /api/profile/locale": "profile.setLocale",
  "DELETE /api/avatars": "profile.removeAvatar",

  // --- People, invitations and access (the admin's) -------------------------
  "GET /api/users/list-users": "people.listUsers",
  "GET /api/users/list-pending-invitations": "people.listInvitations",
  "POST /api/users/invite-user": "people.invite",
  "POST /api/users/resend-invitation": "people.resendInvitation",
  "POST /api/users/revoke-invitation": "people.revokeInvitation",
  "POST /api/users/bulk-revoke-invitations": "people.bulkRevokeInvitations",
  "POST /api/users/update-user-role": "people.updateRole",
  "POST /api/users/delete-user": "people.delete",
  "POST /api/users/bulk-delete-users": "people.bulkDelete",
  "GET /api/access/get-access-matrix": "people.accessMatrix",
  "POST /api/access/offboard-user": "people.offboard",
  "POST /api/profile/admin-update-profile": "people.adminUpdateProfile",
  "POST /api/profile/admin-remove-avatar": "people.adminRemoveAvatar",

  // --- Projects, groups, members and sources -------------------------------
  "POST /api/project-catalog/add-project": "projects.add",
  "POST /api/project-catalog/edit-project": "projects.edit",
  "POST /api/project-catalog/remove-project": "projects.remove",
  "GET /api/project-groups/list-groups": "projectGroups.list",
  "POST /api/project-groups/create-group": "projectGroups.create",
  "POST /api/project-groups/rename-group": "projectGroups.rename",
  "POST /api/project-groups/reorder-group": "projectGroups.reorder",
  "POST /api/project-groups/merge-groups": "projectGroups.merge",
  "POST /api/project-groups/delete-group": "projectGroups.delete",
  "GET /api/project-members/list-project-members": "projectMembers.list",
  "GET /api/project-members/list-member-candidates":
    "projectMembers.candidates",
  "POST /api/project-members/add-project-member": "projectMembers.add",
  "POST /api/project-members/remove-project-member": "projectMembers.remove",
  "GET /api/project-sources/list-project-sources": "projectSources.list",
  "POST /api/project-sources/add-project-source": "projectSources.add",
  "POST /api/project-sources/remove-project-source": "projectSources.remove",
  "POST /api/project-sources/set-component-branch":
    "projectSources.setComponentBranch",

  // --- Servers and database hosts --------------------------------------------
  "GET /api/servers/get-server-usage": "servers.usage",
  "GET /api/servers/:id/authorized-line": "servers.authorizedLine",
  "GET /api/servers/:id/free-port": "servers.freePort",
  "GET /api/servers/:id/preflight": "servers.preflight",
  "POST /api/servers/:id/preflight": "servers.runPreflight",
  "POST /api/servers/:id/check-disk": "servers.checkDisk",
  "POST /api/servers/:id/check-key-login": "servers.checkKeyLogin",
  "POST /api/servers/:id/move-to-key": "servers.moveToKey",
  "POST /api/servers/:id/reinstall-key": "servers.reinstallKey",
  "POST /api/servers/:id/trust-host-key": "servers.trustHostKey",
  "POST /api/servers/create-server": "servers.create",
  "POST /api/servers/update-server": "servers.update",
  "POST /api/servers/delete-server": "servers.delete",
  "POST /api/servers/bulk-delete-servers": "servers.bulkDelete",
  "POST /api/servers/test-server-connection": "servers.testConnection",
  "GET /api/database-hosts": "databaseHosts.list",
  "POST /api/database-hosts": "databaseHosts.create",
  "PATCH /api/database-hosts/:id": "databaseHosts.updateNetwork",
  "DELETE /api/database-hosts/:id": "databaseHosts.delete",

  // --- Proxmox ---------------------------------------------------------------
  "GET /api/proxmox/connections": "proxmox.listConnections",
  "POST /api/proxmox/connections": "proxmox.createConnection",
  "POST /api/proxmox/connections/preview": "proxmox.previewConnection",
  "PATCH /api/proxmox/connections/:id": "proxmox.updateConnection",
  "DELETE /api/proxmox/connections/:id": "proxmox.deleteConnection",
  "POST /api/proxmox/connections/:id/test": "proxmox.testConnection",
  "POST /api/proxmox/connections/:id/trust-certificate":
    "proxmox.trustCertificate",
  "GET /api/proxmox/discovered": "proxmox.discovered",
  "GET /api/proxmox/suggestions": "proxmox.suggestions",
  "GET /api/proxmox/guests/:id/adopt-defaults": "proxmox.adoptDefaults",
  "POST /api/proxmox/guests/:id/adopt": "proxmox.adoptGuest",
  "POST /api/proxmox/guests/:id/hide": "proxmox.hideGuest",
  "POST /api/proxmox/guests/:id/unhide": "proxmox.unhideGuest",
  "POST /api/proxmox/servers/:id/link": "proxmox.linkServer",
  "POST /api/proxmox/servers/:id/unlink": "proxmox.unlinkServer",
  "POST /api/proxmox/servers/:id/update-address": "proxmox.updateServerAddress",
  "POST /api/proxmox/sync": "proxmox.sync",

  // --- Tunnels, Cloudflare and S3 --------------------------------------------
  "GET /api/tunnels/get-tunnels": "tunnels.list",
  "GET /api/tunnels/get-tunnel": "tunnels.get",
  "GET /api/tunnels/get-tunnel-routes": "tunnels.routes",
  "GET /api/tunnels/get-origin-candidates": "tunnels.originCandidates",
  "GET /api/tunnels/get-cloudflare-zones": "tunnels.cloudflareZones",
  "POST /api/tunnels/create-tunnel": "tunnels.create",
  "POST /api/tunnels/update-tunnel": "tunnels.update",
  "POST /api/tunnels/delete-tunnel": "tunnels.delete",
  "POST /api/tunnels/create-tunnel-route": "tunnels.createRoute",
  "POST /api/tunnels/delete-tunnel-route": "tunnels.deleteRoute",
  "POST /api/tunnels/attach-tunnel-network": "tunnels.attachNetwork",
  "POST /api/tunnels/create-cloudflare-zone": "tunnels.createCloudflareZone",
  "POST /api/tunnels/update-cloudflare-zone": "tunnels.updateCloudflareZone",
  "POST /api/tunnels/delete-cloudflare-zone": "tunnels.deleteCloudflareZone",
  "POST /api/tunnels/test-cloudflare-zone": "tunnels.testCloudflareZone",
  "GET /api/remote-tunnels": "remoteTunnels.list",
  "POST /api/remote-tunnels": "remoteTunnels.register",
  "DELETE /api/remote-tunnels/:id": "remoteTunnels.delete",
  "GET /api/cloudflare-account": "cloudflareAccount.get",
  "PUT /api/cloudflare-account": "cloudflareAccount.save",
  "POST /api/cloudflare-account/verify": "cloudflareAccount.verify",
  "GET /api/cloudflare-account/tunnels": "cloudflareAccount.tunnels",
  "GET /api/cloudflare-account/access-policies":
    "cloudflareAccount.accessPolicies",
  "GET /api/cloudflare-account/identity-providers":
    "cloudflareAccount.identityProviders",
  "GET /api/s3-connections/get-s3-connection-location": "s3.connectionLocation",

  // --- Server and storage files (the file explorer) ---------------------------
  // run_command (commands.run) has no route: the UI's terminal is
  // interactive (excluded).
  "GET /api/explorer/list-entries": "serverFiles.list",
  "GET /api/explorer/folder-stats": "serverFiles.folderStats",
  "GET /api/explorer/read-file-text": "serverFiles.read",
  "POST /api/explorer/save-file-text": "serverFiles.save",
  "POST /api/explorer/create-folder": "serverFiles.createFolder",
  "POST /api/explorer/rename-entry": "serverFiles.rename",
  "POST /api/explorer/move-entry": "serverFiles.move",
  "POST /api/explorer/copy-entry": "serverFiles.copy",
  "POST /api/explorer/delete-entry": "serverFiles.delete",
  "POST /api/explorer/compress-entries": "serverFiles.compress",

  // --- Provisioning and the setup wizard --------------------------------------
  "GET /api/environments/:id/provisioning": "provisioning.get",
  "POST /api/environments/:id/provisioning": "provisioning.start",
  "GET /api/setup/detect": "setup.detect",
  "GET /api/setup/repos": "setup.repos",
  "GET /api/setup/options": "setup.options",
  "GET /api/setup/access-policies": "setup.accessPolicies",
  "GET /api/setup/environments/copy-source/:id": "setup.copySource",
  "POST /api/setup/environments/preview": "setup.preview",
  "POST /api/setup/environments": "setup.create",
  "POST /api/setup/new-environment/preview": "setup.newEnvironmentPreview",
  "POST /api/setup/new-environment": "setup.newEnvironment",

  // --- The service catalog ---------------------------------------------------
  "GET /api/service-catalog": "serviceCatalog.list",
  "GET /api/service-catalog/overview": "serviceCatalog.overview",
  "GET /api/service-catalog/pipeline-preview": "serviceCatalog.pipelinePreview",
  "GET /api/service-catalog/:componentKey": "serviceCatalog.get",
  "GET /api/service-catalog/:componentKey/builds/active":
    "serviceCatalog.activeBuild",
  "GET /api/service-catalog/:componentKey/pipelines": "builds.pipelines",
  "GET /api/service-catalog/:componentKey/pipelines/:number": "builds.pipeline",
  "GET /api/service-catalog/:componentKey/pipelines/:number/steps/:stepId/log":
    "builds.stepLog",
  "POST /api/service-catalog/:componentKey/pipelines/:number/cancel":
    "builds.cancel",
  "POST /api/service-catalog/:componentKey/pipelines/:number/restart":
    "builds.restart",
  "POST /api/service-catalog": "serviceCatalog.register",
  "POST /api/service-catalog/:componentKey/build": "serviceCatalog.build",
  "POST /api/service-catalog/:componentKey/commit-pipeline-file":
    "serviceCatalog.commitPipelineFile",
  "POST /api/service-catalog/:componentKey/rotate-secret":
    "serviceCatalog.rotateSecret",

  // --- Environment mail (Mailpit) --------------------------------------------
  "GET /api/mail/configured": "mail.configured",
  "GET /api/mail/list-mail": "mail.list",
  "GET /api/mail/get-mail": "mail.get",
  "GET /api/mail/get-mail-source": "mail.source",
  "POST /api/mail/delete-mail": "mail.delete",
  "GET /api/mailpit-settings/get-mailpit-settings": "mailpitSettings.get",
  "POST /api/mailpit-settings/save-mailpit-settings": "mailpitSettings.save",
  "POST /api/mailpit-settings/test-mailpit-connection": "mailpitSettings.test",

  // --- Environments ---------------------------------------------------------
  "GET /api/environments/list-environments": "environments.list",
  "GET /api/environments/get-environment-by-id": "environments.list",
  "GET /api/environments/list-favorite-environments":
    "environments.listFavorites",
  "POST /api/environments/set-environment-favorite": "environments.favorite",
  "GET /api/environments/:id/running": "environmentStatus.get",
  "GET /api/environments/project-running": "environmentStatus.get",
  "GET /api/services/get-all-service-statuses": "environmentStatus.get",
  "POST /api/environments/create-environment": "environments.create",
  "POST /api/environments/update-environment": "environments.update",
  "DELETE /api/environments/:id": "environments.delete",
  "GET /api/environments/:id/teardown": "teardown.get",
  "POST /api/environments/:id/teardown": "teardown.start",
  "POST /api/environments/:id/teardown/retry": "teardown.retry",
  "POST /api/environments/:id/teardown/cancel": "teardown.cancel",
  "GET /api/environments/:id/domain": "domains.get",
  "GET /api/environments/:id/domain/access-policies": "domains.accessPolicies",
  "PUT /api/environments/:id/domain": "domains.add",
  "POST /api/environments/:id/domain/adopt": "domains.adopt",
  "DELETE /api/environments/:id/domain": "domains.remove",
  "GET /api/environments/:id/storage": "storage.get",
  "PUT /api/environments/:id/storage": "storage.update",
  "POST /api/environments/:id/storage/test": "storage.test",
  "DELETE /api/environments/:id/storage": "storage.remove",
  // One switch: also assistantDb.disable (enabled: false).
  "POST /api/environments/:id/assistant-db-access": "assistantDb.enable",
  // One switch: also dbClient.disableAccess (enabled: false).
  "POST /api/environments/:id/db-client-access": "dbClient.enableAccess",

  // --- Services, logs, mock time, runs ---------------------------------------
  "POST /api/services/control-service": "service.control",
  "GET /api/environments/:environmentId/services/:role/logs/stream":
    "serviceLogs.get",
  "GET /api/mock-time/get-clock-state": "clock.get",
  "GET /api/mock-time/get-clock-state-legacy": "clock.get",
  "POST /api/mock-time/travel-clock": "mockTime.set",
  "POST /api/mock-time/freeze-clock": "mockTime.set",
  "POST /api/mock-time/advance-clock": "mockTime.set",
  "POST /api/mock-time/reset-clock": "mockTime.set",
  "POST /api/mock-time/mock-project-time-legacy": "mockTime.set",
  "POST /api/mock-time/advance-clock-legacy": "mockTime.set",
  "POST /api/mock-time/reset-clock-legacy": "mockTime.set",
  "GET /api/runs/get-run-snapshot": "run.get",
  "GET /api/runs/:id/stream": "run.get",
  "GET /api/runs/:id": "run.get",
  "GET /api/runs/get-environment-runs": "runs.listForEnvironment",
  "GET /api/runs/list-environment-runs-page": "runs.listForEnvironment",
  // Partial: Home groups unacknowledged failures across environments;
  // agents read them per environment (status failed, acknowledged false).
  "GET /api/home/attention-groups": "runs.listForEnvironment",
  "POST /api/home/acknowledge-attention-group": "runs.acknowledge",
  "POST /api/home/unacknowledge-runs": "runs.unacknowledge",

  // --- Deploys and releases --------------------------------------------------
  "POST /api/deploys/deploy": "deploy.run",
  "POST /api/deploys/rollback": "deploy.rollback",
  "GET /api/deploys/targets": "deployTargets.list",
  "POST /api/deploys/targets": "deployTargets.create",
  "PATCH /api/deploys/targets/:id": "deployTargets.update",
  "DELETE /api/deploys/targets/:id": "deployTargets.delete",
  "GET /api/deploys/config-components": "deployTargets.configComponents",
  "GET /api/deploys/import-options": "repositories.importOptions",
  "POST /api/deploys/import-repository": "repositories.import",
  "GET /api/environments/:id/deploy-lock": "deploys.lockState",
  "PUT /api/environments/:id/deploy-lock": "deploys.lock",
  "DELETE /api/environments/:id/deploy-lock": "deploys.unlock",
  "POST /api/environments/:id/deploy-lock/force-unlock": "deploys.forceUnlock",
  "GET /api/projects/:projectId/releases": "releases.list",
  "POST /api/environments/:environmentId/releases": "releases.create",
  "GET /api/environments/:environmentId/releases/config-environments":
    "releases.configEnvironments",
  "PATCH /api/releases/:id": "releases.updateNotes",
  "DELETE /api/releases/:id": "releases.delete",

  // --- Databases and backups -------------------------------------------------
  "GET /api/databases/get-database-list": "databases.list",
  "POST /api/databases/create-database": "database.create",
  "POST /api/databases/drop-database": "databases.drop",
  "POST /api/databases/rename-database": "databases.rename",
  "GET /api/backups/get-backup-list": "databases.listBackups",
  "POST /api/backups/create-database-backup": "backup.create",
  "POST /api/backups/set-backup-note": "backupNote.set",
  "POST /api/backups/delete-backups": "backups.delete",
  "POST /api/backups/restore-database-backup": "databases.restore",
  "GET /api/environments/:id/databases/:database/previous":
    "databases.listPreviousCopies",
  "POST /api/environments/:id/databases/:database/previous/undo":
    "previousCopies.undo",
  "POST /api/environments/:id/databases/:database/previous/adopt":
    "previousCopies.adopt",
  "DELETE /api/environments/:id/databases/:database/previous":
    "previousCopies.delete",

  // --- DB client ---------------------------------------------------------------
  "GET /api/db-client/access": "dbClient.access",
  "GET /api/db-client/objects": "dbClient.listObjects",
  // One editor for every statement: dbClient.query is its read-only
  // variant (query_database), dbClient.execute runs any plan.
  "POST /api/db-client/run": "dbClient.execute",
  "POST /api/db-client/table": "dbClient.readTable",
  "POST /api/db-client/more": "dbClient.fetchMore",
  "POST /api/db-client/edits/apply": "dbClient.applyEdits",
  "POST /api/db-client/edits/commit": "dbClient.commit",
  "POST /api/db-client/edits/rollback": "dbClient.rollback",
  "POST /api/db-client/cancel": "dbClient.cancel",
  // The person's editor data: run history and saved queries.
  "GET /api/db-client/history": "dbClient.history",
  "GET /api/db-client/saved-queries": "dbClient.listSavedQueries",
  "POST /api/db-client/saved-queries": "dbClient.createSavedQuery",
  "PATCH /api/db-client/saved-queries/:id": "dbClient.updateSavedQuery",
  "DELETE /api/db-client/saved-queries/:id": "dbClient.deleteSavedQuery",

  // --- Team chat: channels only, for an agent (lib/chat/agents) ------------------
  "GET /api/chat/list-conversations": "chat.channels",
  "GET /api/chat/get-messages": "chat.read",
  "GET /api/chat/get-message": "chat.read",
  "GET /api/chat/get-thread": "chat.thread",
  "GET /api/chat/search": "chat.search",
  "POST /api/chat/send-message": "chat.send",

  // --- Admin and instance, CI connections, Jira sites ----------------------------
  "GET /api/home/instance-backup-attention": "admin.backupAttention",
  "GET /api/instance/backups": "admin.backups",
  "POST /api/instance/backups/run": "admin.runBackup",
  "POST /api/instance/backups/:id/acknowledge": "admin.acknowledgeBackup",
  "PUT /api/instance/backups/settings": "admin.saveBackupSettings",
  "GET /api/instance/backups/destination": "admin.backupDestination",
  "PUT /api/instance/backups/destination": "admin.saveBackupDestination",
  "DELETE /api/instance/backups/destination": "admin.clearBackupDestination",
  "POST /api/instance/backups/destination/test": "admin.testBackupDestination",
  "GET /api/instance/updates": "admin.updates",
  "POST /api/instance/updates/check": "admin.checkUpdates",
  "PUT /api/instance/updates/settings": "admin.saveUpdateSettings",
  "GET /api/instance/ssh-key": "admin.sshKey",
  "GET /api/instance/ssh-key/authorized-line": "admin.sshKeyAuthorizedLine",
  "POST /api/instance/ssh-key/rotate": "admin.rotateSshKey",
  "POST /api/instance/ssh-key/move-all": "admin.moveAllToKey",
  "GET /api/instance/branding": "admin.branding",
  "PUT /api/instance/branding": "admin.saveBranding",
  "DELETE /api/instance/branding/logo": "admin.removeBrandLogo",
  "GET /api/instance/mcp": "admin.mcp",
  "PUT /api/instance/mcp": "admin.setMcpEnabled",
  "GET /api/instance/environment-archives": "admin.environmentArchives",
  "GET /api/assistant-settings": "admin.assistantSettings",
  "PUT /api/assistant-settings": "admin.saveAssistantSettings",
  "GET /api/assistant-settings/usage": "admin.assistantUsage",
  "GET /api/assistant-settings/ratings": "admin.assistantRatings",
  "POST /api/assistant-settings/test": "admin.testAssistant",
  "GET /api/ci-connections": "admin.ciConnections",
  "GET /api/ci-connections/options": "admin.ciConnectionOptions",
  "GET /api/ci-connections/:id/repos": "admin.ciRepos",
  "GET /api/ci-connections/:id/branches": "admin.ciRepoBranches",
  "PATCH /api/ci-connections/:id": "admin.updateCiConnection",
  "POST /api/ci-connections/:id/verify": "admin.verifyCiConnection",
  // Without the webhook URL (a credential): hasWebhook instead.
  "GET /api/integrations/jira/get-jira-connections": "admin.jiraConnections",
  "GET /api/integrations/jira/get-jira-connection": "admin.jiraConnection",
  "POST /api/integrations/jira/create-jira-connection":
    "admin.createJiraConnection",
  "POST /api/integrations/jira/update-jira-connection":
    "admin.updateJiraConnection",
  "POST /api/integrations/jira/delete-jira-connection":
    "admin.deleteJiraConnection",
  "POST /api/integrations/jira/test-jira-connection":
    "admin.testJiraConnection",
};
