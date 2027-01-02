import { existsSync, globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The pages: TanStack file routes, where each page's guard and gating live.
const APP = "web/routes/$locale/_app";

// Cross-project reads must filter to the caller's projects. The DB lookups are
// thin, so the cheapest durable check is structural: each listed function must
// mention one of the scope helpers. Add a function here when you add a
// cross-project read.
const SCOPED_READS: Record<string, string[]> = {
  "server/services/project-catalog.ts": [
    "listProjects",
    "listProjectsWithEnvironments",
    "getProject",
    "getProjectWithEnvironments",
    "getProjectByKeyWithEnvironments",
  ],
  // The group list (listGroupsFor, SCOPE_CORES below) lists every group, but
  // its count covers visible projects only.
  // listEnvironments and getEnvironmentById are session wrappers of scope
  // cores (SCOPE_CORES below).
  "server/services/environments.ts": ["getEnvironmentsLastOpened"],
  // getIssueDetail, listAllIssues and listIssues are session wrappers of
  // scope cores (SCOPE_CORES below).
  "server/services/issues.ts": ["getOpenIssueCounts", "getAssignedIssueCounts"],
  "server/services/runs.ts": [
    "getEnvironmentsLastActivity",
    "getActiveRuns",
    "getRunningSnapshot",
    "getEnvironmentRuns",
  ],
  // notifications are deliberately absent: they're per-user rows with no
  // project column, written only to their recipient; a link into a project the
  // user has since lost resolves to the 404 page.
  // listPeople is the session wrapper of listPeopleFor (SCOPE_CORES).
  "lib/people/queries.ts": [
    "getPersonProjects",
    "listPersonOpenIssues",
    "listPersonRecentRuns",
  ],
  // Assistant conversations are deliberately absent: they are per-user rows
  // read by their owner only (listConversationsOf(session.user.id)), behind
  // the global assistant gate; the project a question pins is checked when
  // it is sent and again when it runs (see the ownership tests below).
  // A draft's project: suggested, listed and shown among the caller's
  // visible projects only. The attachment picker's issue lookup is scoped by
  // the assistant viewer instead (see the structural test below).
  "server/services/assistant.ts": ["listDraftProjects", "getConversation"],
  "lib/home/queries.ts": [
    "getAttentionGroups",
    "listMyOpenIssues",
    "listRecentEnvironments",
    "listIssueProjects",
  ],
  // The release dialog's config pick (the environments of the source
  // environment's project only, behind release:create there) shares a core
  // with its scope variant: checked with the releases' writes below.
};

const SCOPE_HELPERS =
  /projectScope|projectIdsWhere|requireProjectPage|requireProjectPermission|getProjectRole|getProjectAccess/;

// Reads with an explicit access scope (lib/access-scope), for callers with no
// request session (the assistant worker). Each core takes the scope as its
// first parameter and checks it (pattern); its session wrapper only resolves
// the caller's scope and delegates, so page and worker share one rule.
const SCOPE_CORES: Record<
  string,
  Record<string, { check: RegExp; wrapper?: string }>
> = {
  "server/services/environments.ts": {
    listEnvironmentsFor: {
      check: /scopedProjectFilter\(scope, environments\.projectId\)/,
      wrapper: "listEnvironments",
    },
    getEnvironmentByIdFor: {
      check: /projectRoleIn\(scope, \{ environmentId: id \}\)/,
      wrapper: "getEnvironmentById",
    },
    listFavoriteEnvironmentsFor: {
      check: /scopedProjectFilter\(scope, environments\.projectId\)/,
      wrapper: "listFavoriteEnvironments",
    },
    setEnvironmentFavoriteFor: {
      check: /projectRoleIn\(scope, \{ environmentId \}\)/,
      wrapper: "setEnvironmentFavorite",
    },
    getEnvironmentRunningFor: {
      check:
        /requireProjectPermissionIn\(\s*scope,\s*\{ environmentId \},\s*\{ project: \["read"\] \}/,
      wrapper: "getEnvironmentRunning",
    },
    getProjectRunningFor: {
      check:
        /requireProjectPermissionIn\(\s*scope,\s*\{ projectId \},\s*\{ project: \["read"\] \}/,
      wrapper: "getProjectRunning",
    },
  },
  "server/services/services.ts": {
    getAllServiceStatusesFor: {
      check:
        /requireProjectPermissionIn\(\s*scope,\s*\{ environmentId \},\s*\{ project: \["read"\] \}/,
      wrapper: "getAllServiceStatuses",
    },
  },
  "server/services/runs.ts": {
    getRunSnapshotFor: {
      check:
        /projectRoleIn\(scope, \{ environmentId: row\.run\.environmentId \}\)/,
      wrapper: "getRunSnapshot",
    },
    getEnvironmentKpisFor: {
      check:
        /requireProjectPermissionIn\(\s*scope,\s*\{ environmentId \},\s*\{ project: \["read"\] \}/,
      wrapper: "getEnvironmentKpis",
    },
  },
  "server/services/deploys.ts": {
    listDeployTargetsFor: {
      check:
        /requireProjectPermissionIn\(\s*scope,\s*\{ environmentId \},\s*\{ deploy: \["view"\] \}/,
      wrapper: "listDeployTargets",
    },
    listConfigComponentKeysFor: {
      check:
        /requireProjectPermissionIn\(\s*scope,\s*\{ environmentId \},\s*\{ deploy: \["view"\] \}/,
      wrapper: "listConfigComponentKeysForPage",
    },
    getDeploymentFor: {
      check:
        /requireProjectPermissionIn\(\s*scope,\s*\{ environmentId: deployment\.environmentId \},\s*\{ deploy: \["view"\] \}/,
    },
  },
  "server/services/deploy-locks.ts": {
    getDeployLockStateFor: {
      check:
        /requireProjectPermissionIn\(\s*scope,\s*\{ environmentId \},\s*\{ deploy: \["view"\] \}/,
      wrapper: "getDeployLockState",
    },
  },
  "server/services/deploy-builds.ts": {
    listProjectBuildsFor: {
      check:
        /requireProjectPermissionIn\(scope, \{ projectId \}, \{ deploy: \["view"\] \}\)/,
    },
  },
  "server/services/issues.ts": {
    // The list and the board's counts share one WHERE, which scopes the
    // projects.
    issueListWhere: {
      check: /scopedProjectFilter\(scope, issues\.projectId\)/,
    },
    listAllIssuesFor: {
      check: /issueListWhere\(scope, query\)/,
      wrapper: "listAllIssues",
    },
    countIssuesByStatusFor: {
      check: /issueListWhere\(scope, query, false\)/,
      wrapper: "countIssuesByStatus",
    },
    listIssuesFor: {
      check:
        /requireProjectPermissionIn\(\s*scope,\s*\{ projectId \},\s*\{ project: \["read"\] \}/,
      wrapper: "listIssues",
    },
    getIssueDetailFor: {
      check: /roleOn\(scope, project\.id\)/,
      wrapper: "getIssueDetail",
    },
  },
  "lib/people/queries.ts": {
    listPeopleFor: {
      check:
        /Object\.keys\(scope\.projectRoles\)[\s\S]*requireProjectPermissionIn\(\s*scope,\s*\{ projectId \},\s*\{ project: \["read"\] \}/,
      wrapper: "listPeople",
    },
  },
  // Team chat: every read and write opens its conversation through
  // lib/chat/access.
  "server/services/chat.ts": {
    listConversationsFor: {
      check: /listOpenConversations\(scope\)/,
      wrapper: "listConversations",
    },
    getMessagesFor: {
      check: /await openConversation\(scope, conversationId\)/,
      wrapper: "getMessages",
    },
    getMessageFor: {
      check: /await openMessage\(scope, id\)/,
      wrapper: "getMessage",
    },
    getThreadFor: {
      check: /await openMessage\(scope, rootId\)/,
      wrapper: "getThread",
    },
    listThreadsFor: {
      check: /listFollowedThreads\(scope,/,
      wrapper: "listThreads",
    },
    listPeopleFor: {
      check: /await openConversation\(scope, conversationId\)/,
      wrapper: "listPeople",
    },
    // Everybody with an account may be written to; only what chat shows.
    listCandidatesFor: {
      check: /listActivePeople\(scope\.userId\)/,
      wrapper: "listCandidates",
    },
    startDirectFor: {
      check:
        /if \(!isOwnSession\(scope\)\) notFound\(\);[\s\S]*findOrStartDirect\(others\.add\(scope\.userId\)\)/,
      wrapper: "startDirect",
    },
    sendMessageFor: {
      check: /await openConversation\(scope, input\.conversationId\)/,
      wrapper: "sendMessage",
    },
    sendThroughAgentFor: {
      check: /await openConversation\(scope, input\.conversationId\)/,
    },
    editMessageFor: {
      check: /await openMessage\(scope, id\)/,
      wrapper: "editMessage",
    },
    deleteMessageFor: {
      check:
        /await openMessage\(scope, id\)[\s\S]*scope\.orgRole === "admin" && conversation\.kind !== "direct"/,
      wrapper: "deleteMessage",
    },
    addReactionFor: {
      check: /await openMessage\(scope, id\)/,
      wrapper: "addReaction",
    },
    removeReactionFor: {
      check: /await openMessage\(scope, id\)/,
      wrapper: "removeReaction",
    },
    markReadFor: {
      check: /await openConversation\(scope, conversationId\)/,
      wrapper: "markRead",
    },
    markThreadReadFor: {
      check: /await openMessage\(scope, rootId\)/,
      wrapper: "markThreadRead",
    },
    setMutedFor: {
      check: /await openConversation\(scope, conversationId\)/,
      wrapper: "setMuted",
    },
  },
  "lib/chat/store.ts": {
    listOpenConversations: { check: /openConversationsFilter\(scope\)/ },
    listFollowedThreads: { check: /openConversationsFilter\(scope\)/ },
  },
  // Every group is listed, but its count covers visible projects only.
  "server/services/project-groups.ts": {
    listGroupsFor: {
      check: /scopedProjectFilter\(scope, projects\.id\)/,
      wrapper: "listGroups",
    },
  },
  "server/services/project-members.ts": {
    listProjectMembersFor: {
      check:
        /requireProjectPermissionIn\(\s*scope,\s*\{ projectId \},\s*\{ member: \["manage"\] \}/,
      wrapper: "listProjectMembers",
    },
  },
};

// Org reads with an explicit scope: only the job role decides
// (requireOrgPermissionIn), so the cores take an OrgScope and org routes
// make no project lookups. The page wrapper resolves the session's role and
// delegates without naming the permission itself.
const ORG_SCOPE_CORES: Record<
  string,
  Record<string, { check: RegExp; wrapper?: string; wrapperCall?: string }>
> = {
  "server/services/servers.ts": {
    // The raw rows, behind the gate: the page shapes them with serverView,
    // the public cores with toSafeServer.
    serverRowsIn: {
      check: /requireOrgPermissionIn\(scope, \{ server: \["read"\] \}\)/,
    },
    getServersFor: {
      check: /serverRowsIn\(scope[\s\S]*toSafeServer/,
      wrapper: "getServers",
      wrapperCall: "serverRowsIn",
    },
    getServerFor: {
      check: /serverRowsIn\(\s*scope[\s\S]*toSafeServer/,
      wrapper: "getServerById",
      wrapperCall: "serverRowsIn",
    },
    getServerUsageFor: {
      check: /requireOrgPermissionIn\(scope, \{ server: \["read"\] \}\)/,
      wrapper: "getServerUsage",
    },
  },
  // Any job role that works with projects (staff refused), as the UI.
  "server/services/database-hosts.ts": {
    listDatabaseHostsFor: {
      check: /hasProjects\(scope\.orgRole\)/,
      wrapper: "listDatabaseHosts",
    },
  },
  "server/services/activity.ts": {
    listActivityFor: {
      check: /requireOrgPermissionIn\(scope, \{ audit: \["read"\] \}\)/,
      wrapper: "listActivity",
    },
  },
};

function body(source: string, name: string): string {
  const start = source.search(
    new RegExp(`(export )?(async )?function ${name}\\b`)
  );
  if (start < 0) throw new Error(`${name} not found`);
  const next = source
    .slice(start + 1)
    .search(/\n(export |async function |function |\/\/|\/\*\*)/);
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
}

// Knowledge writes with an explicit actor (the CLI import has no session).
// Each core takes the actor first and states its permission through the
// actor's role; its session wrapper only resolves the actor and delegates.
// The collection/document visibility rule runs inside the cores (the
// scratch tests in knowledge-writes-scratch.test.ts cover it).
const KNOWLEDGE_CORES: Record<string, "write" | "manage"> = {
  createCollectionFor: "manage",
  updateCollectionFor: "manage",
  moveCollectionFor: "manage",
  deleteCollectionFor: "manage",
  createDocumentFor: "write",
  updateDocumentFor: "write",
  moveDocumentFor: "write",
  deleteDocumentFor: "manage",
  restoreRevisionFor: "write",
};

describe("knowledge write cores take an actor and check it", () => {
  const source = readFileSync("server/services/knowledge.ts", "utf8");
  for (const [core, action] of Object.entries(KNOWLEDGE_CORES)) {
    it(core, () => {
      const fn = body(source, core);
      expect(fn).toMatch(
        new RegExp(`function ${core}\\(\\s*actor: KnowledgeActor[,)\\s]`)
      );
      expect(fn).toMatch(
        new RegExp(
          `requireOrgPermissionIn\\(\\{ orgRole: actor\\.role \\}, \\{\\s*knowledge: \\["${action}"\\],?\\s*\\}\\)`
        )
      );
      expect(fn).not.toMatch(
        /requireSession|getServerSession|requireOrgPermission\(|currentViewer/
      );
    });
    const wrapper = core.replace(/For$/, "");
    it(`${wrapper} delegates with the session's actor`, () => {
      const fn = body(source, wrapper);
      expect(fn).toMatch(
        new RegExp(`return ${core}\\(await sessionActor\\(\\)`)
      );
      expect(fn).not.toMatch(/requireOrgPermission/);
    });
  }
  it("sessionActor resolves the session's id and role", () => {
    expect(body(source, "sessionActor")).toMatch(
      /await requireSession\(\)[\s\S]*role: normalizeOrgRole\(session\.user\.role\)/
    );
  });
});

describe("scope cores take a scope and check it", () => {
  for (const [file, cores] of Object.entries(SCOPE_CORES)) {
    const source = readFileSync(file, "utf8");
    for (const [core, { check, wrapper }] of Object.entries(cores)) {
      it(`${file} ${core}`, () => {
        const fn = body(source, core);
        expect(fn).toMatch(
          new RegExp(`function ${core}\\(\\s*scope: AccessScope[,)\\s]`)
        );
        expect(fn).toMatch(check);
        // The core never reads the request's session.
        expect(fn).not.toMatch(
          /requireSession|getServerSession|accessScopeFromSession|getProjectAccess/
        );
      });
      if (wrapper) {
        it(`${file} ${wrapper} delegates with the session's scope`, () => {
          // Directly, or through a local (listEnvironments keeps its
          // empty-list fallback for a failed lookup).
          const fn = body(source, wrapper);
          expect(fn).toMatch(/await accessScopeFromSession\(\)/);
          expect(fn).toMatch(new RegExp(`return ${core}\\(`));
          expect(fn).not.toMatch(/requireProjectPermission\(|getProjectRole\(/);
        });
      }
    }
  }
  for (const [file, cores] of Object.entries(ORG_SCOPE_CORES)) {
    const source = readFileSync(file, "utf8");
    for (const [core, { check, wrapper, wrapperCall }] of Object.entries(
      cores
    )) {
      it(`${file} ${core}`, () => {
        const fn = body(source, core);
        expect(fn).toMatch(
          new RegExp(`function ${core}\\(\\s*scope: OrgScope[,)\\s]`)
        );
        expect(fn).toMatch(check);
        expect(fn).not.toMatch(
          /requireSession|getServerSession|accessScopeFromSession|getProjectAccess/
        );
      });
      if (wrapper) {
        it(`${file} ${wrapper} delegates with the session's role`, () => {
          const fn = body(source, wrapper);
          expect(fn).toMatch(
            /await requireSession\(\)[\s\S]*orgRole: normalizeOrgRole\(session\.user\.role\)/
          );
          expect(fn).toMatch(
            new RegExp(`(return|await)\\s+${wrapperCall ?? core}\\(`)
          );
          // The core owns the permission; the wrapper names none.
          expect(fn).not.toMatch(
            /requireOrgPermission|accessScopeFromSession|\{ (server|audit): \[/
          );
        });
      }
    }
  }
  it("server cores hand out no credentials or keys", () => {
    const source = readFileSync("server/services/servers.ts", "utf8");
    for (const core of ["getServersFor", "getServerFor"]) {
      expect(body(source, core)).toMatch(/toSafeServer/);
    }
  });
  it("accessScopeFromSession resolves the session", () => {
    const fn = body(
      readFileSync("lib/access-scope.ts", "utf8"),
      "accessScopeFromSession"
    );
    expect(fn).toMatch(/requireSession\(\)[\s\S]*getProjectAccess\(\)/);
  });
  it("the assistant viewer carries the scope accessScopeForUser built", () => {
    const fn = body(
      readFileSync("lib/assistant/viewer.ts", "utf8"),
      "loadAssistantViewer"
    );
    expect(fn).toMatch(
      /buildAssistantViewer\(await accessScopeForUser\(userId\)\)/
    );
  });
});

describe("cross-project reads are scoped", () => {
  for (const [file, fns] of Object.entries(SCOPED_READS)) {
    const source = readFileSync(file, "utf8");
    for (const fn of fns) {
      it(`${file} ${fn}`, () => {
        expect(body(source, fn)).toMatch(SCOPE_HELPERS);
      });
    }
  }
});

// Every project-scoped mutation must state the permission it needs.
const SCOPED_WRITES: Record<string, Record<string, RegExp>> = {
  "server/services/home.ts": {
    acknowledgeAttentionGroup:
      /return acknowledgeAttentionGroupFor\(\s*await accessScopeFromSession\(\)/,
    unacknowledgeRuns:
      /return unacknowledgeRunsFor\(\s*await accessScopeFromSession\(\)/,
    acknowledgeAttentionGroupFor:
      /requireProjectPermissionIn\([\s\S]*run: \["acknowledge"\]/,
    unacknowledgeRunsFor:
      /requireProjectPermissionIn\([\s\S]*run: \["acknowledge"\]/,
  },
  "server/services/issues.ts": {
    // The session wrappers hand the caller's scope to the scope-taking cores
    // (the MCP tools call the cores directly), which own the guard.
    addComment: /return addCommentFor\(\s*await accessScopeFromSession\(\)/,
    createIssue: /return createIssueFor\(await accessScopeFromSession\(\)/,
    updateIssue: /return updateIssueFor\(await accessScopeFromSession\(\)/,
    addCommentFor: /requireProjectPermissionIn\([\s\S]*issue: \["write"\]/,
    // Reactions need only read access; reactableComment owns the check.
    addCommentReaction:
      /return addCommentReactionFor\(\s*await accessScopeFromSession\(\)/,
    removeCommentReaction:
      /return removeCommentReactionFor\(\s*await accessScopeFromSession\(\)/,
    addCommentReactionFor: /await reactableComment\(scope,/,
    removeCommentReactionFor: /await reactableComment\(scope,/,
    reactableComment: /can\(scope, row\.projectId, \{ project: \["read"\] \}\)/,
    // Comment edit/delete: writableComment owns the issue-write check (and
    // the author-only rule, commentWriteAccess).
    updateComment:
      /return updateCommentFor\(\s*await accessScopeFromSession\(\)/,
    // Retrying a comment's Jira push: issue writers (not only the author).
    retryCommentPush:
      /return retryCommentPushFor\(await accessScopeFromSession\(\)/,
    retryCommentPushFor:
      /requireProjectPermissionIn\([\s\S]*issue: \["write"\]/,
    deleteComment: /return deleteCommentFor\(await accessScopeFromSession\(\)/,
    updateCommentFor: /await writableComment\(scope,/,
    deleteCommentFor: /await writableComment\(scope,/,
    writableComment:
      /requireProjectPermissionIn\([\s\S]*issue: \["write"\][\s\S]*commentWriteAccess\(scope,/,
    createIssueFor: /requireProjectPermissionIn\([\s\S]*issue: \["write"\]/,
    updateIssueFor: /requireProjectPermissionIn\([\s\S]*issue: \["write"\]/,
    // setIssueStatus delegates to updateIssue, which owns the guard.
    setIssueStatus: /return updateIssue\(/,
    bulkSetStatus: /return bulkSetStatusFor\(await accessScopeFromSession\(\)/,
    bulkSetAssignee:
      /return bulkSetAssigneeFor\(await accessScopeFromSession\(\)/,
    bulkSetStatusFor:
      /requireProjectPermissionForAllIn\([\s\S]*issue: \["write"\]/,
    bulkSetAssigneeFor:
      /requireProjectPermissionForAllIn\([\s\S]*issue: \["write"\]/,
    bulkDeleteIssues:
      /return bulkDeleteIssuesFor\(await accessScopeFromSession\(\)/,
    deleteIssue: /return deleteIssueFor\(await accessScopeFromSession\(\)/,
    bulkDeleteIssuesFor:
      /requireProjectPermissionForAllIn\([\s\S]*issue: \["delete"\]/,
    deleteIssueFor: /requireProjectPermissionIn\([\s\S]*issue: \["delete"\]/,
    setIssueStatusFor: /return updateIssueFor\(scope,/,
    getIssueFormOptions: /issue: \["write"\]/,
  },
  "server/services/comment-attachments.ts": {
    uploadDraftAttachmentFor:
      /requireProjectPermissionIn\([\s\S]*issue: \["write"\]/,
  },
  "server/services/issue-attachments.ts": {
    listIssueAttachments:
      /return listIssueAttachmentsFor\(await accessScopeFromSession\(\)/,
    deleteIssueAttachment:
      /return deleteIssueAttachmentFor\(await accessScopeFromSession\(\)/,
    listIssueAttachmentsFor:
      /requireProjectPermissionIn\([\s\S]*project: \["read"\]/,
    deleteIssueAttachmentFor:
      /requireProjectPermissionIn\([\s\S]*issue: \["write"\]/,
    readIssueAttachmentTextFor:
      /requireProjectPermissionIn\([\s\S]*project: \["read"\]/,
  },
  "server/services/labels.ts": {
    setIssueLabels:
      /return setIssueLabelsFor\(await accessScopeFromSession\(\)/,
    setIssueLabelsFor: /requireProjectPermissionIn\([\s\S]*issue: \["write"\]/,
  },
  // Org-wide, not project-scoped: the right that creates projects (admin).
  "server/services/project-groups.ts": {
    createGroupFor: /requireManageGroups\(scope\)/,
    renameGroupFor: /requireManageGroups\(scope\)/,
    reorderGroupFor: /requireManageGroups\(scope\)/,
    mergeGroupsFor: /requireManageGroups\(scope\)/,
    deleteGroupFor: /requireManageGroups\(scope\)/,
    requireManageGroups:
      /requireOrgPermissionIn\(scope, \{ project: \["create"\] \}\)/,
  },
  "server/services/project-catalog.ts": {
    addProjectFor: /canCreateProject\(scope\.orgRole\)/,
    editProjectFor:
      /requireProjectPermissionIn\([\s\S]*environment: \["update"\]/,
    removeProjectFor:
      /requireStrongOrgPermissionIn\([\s\S]*project: \["delete"\]/,
  },
  "server/services/test-runs.ts": {
    listIssueTestRuns:
      /return listIssueTestRunsFor\(\s*await accessScopeFromSession\(\)/,
    listIssueTestRunsFor:
      /requireProjectPermissionIn\([\s\S]*project: \["read"\]/,
    recordTestRun:
      /return recordTestRunFor\(\s*await accessScopeFromSession\(\)/,
    recordTestRunFor: /requireProjectPermissionIn\([\s\S]*issue: \["write"\]/,
  },
  "server/services/services.ts": {
    controlService:
      /return requestServiceControl\(\s*await accessScopeFromSession\(\)/,
    controlServiceFor: /return requestServiceControl\(/,
    requestServiceControl:
      /requireAnyProjectPermissionIn\([\s\S]*service: \["control"\]/,
  },
  // The target writes: the session routes and the agents' scope cores share
  // one core each, which states the permission (database-actor's actors).
  "server/services/deploys.ts": {
    createDeployTarget: /return createTarget\(sessionActor,/,
    createDeployTargetFor: /return createTarget\(scopeActor\(scope, via\),/,
    createTarget: /actor\.require\([\s\S]*deploy: \["configure"\]/,
    updateDeployTarget: /return updateTarget\(sessionActor,/,
    updateDeployTargetFor: /return updateTarget\(scopeActor\(scope, via\),/,
    updateTarget: /actor\.require\([\s\S]*deploy: \["configure"\]/,
    deleteDeployTarget: /return removeTarget\(sessionActor,/,
    deleteDeployTargetFor: /return removeTarget\(scopeActor\(scope, via\),/,
    removeTarget: /actor\.require\([\s\S]*deploy: \["configure"\]/,
    deployTag: /return deployTagFor\(await accessScopeFromSession\(\)/,
    rollbackTarget:
      /return rollbackTargetFor\(await accessScopeFromSession\(\)/,
    deployTagFor: /requireProjectPermissionIn\([\s\S]*deploy: \["run"\]/,
    rollbackTargetFor:
      /requireProjectPermissionIn\([\s\S]*deploy: \["rollback"\]/,
  },
  // Import repository: deploy:configure on the environment's project and
  // canRegisterApp (registration's own role gate), both before any read.
  "server/services/deploys-import.ts": {
    importRepository: /return importInto\(sessionActor,/,
    importRepositoryFor: /return importInto\(scopeActor\(scope, via\),/,
    importInto: /requireImporter\(actor, environmentId\)/,
    requireImporter:
      /actor\.require\(\s*\{ environmentId \},\s*\{ deploy: \["configure"\] \}[\s\S]*canRegisterApp\(orgRole\)/,
    getImportOptions: /return importOptions\(sessionActor,/,
    getImportOptionsFor: /return importOptions\(scopeActor\(scope\),/,
    importOptions:
      /actor\.require\(\s*\{ environmentId \},\s*\{ deploy: \["view"\] \}[\s\S]*canProject\(role, \{ deploy: \["configure"\] \}\) && canRegisterApp\(orgRole\)/,
    listImportableReposFor:
      /requireImporter\(scopeActor\(scope\), environmentId\)/,
  },
  "server/services/releases.ts": {
    createRelease: /return markRelease\(sessionActor,/,
    createReleaseFor: /return markRelease\(scopeActor\(scope, via\),/,
    markRelease: /actor\.require\([\s\S]*release: \["create"\]/,
    updateReleaseNotes: /return changeNotes\(sessionActor,/,
    updateReleaseNotesFor: /return changeNotes\(scopeActor\(scope, via\),/,
    changeNotes: /actor\.require\([\s\S]*release: \["create"\]/,
    deleteRelease: /requireOrgPermission\(RELEASE_DELETE\)/,
    deleteReleaseFor:
      /requireApprovedOrgPermissionIn\(scope, RELEASE_DELETE, via\)/,
    listReleaseConfigEnvironments: /return configEnvironments\(sessionActor,/,
    listReleaseConfigEnvironmentsFor:
      /return configEnvironments\(scopeActor\(scope\),/,
    configEnvironments: /actor\.require\([\s\S]*release: \["create"\]/,
    releaseDownloadFor:
      /scopeActor\(scope\)\.require\([\s\S]*release: \["download"\]/,
  },
  "server/services/backups.ts": {
    getBackupList: /return listBackups\(sessionActor,/,
    getBackupListFor: /return listBackups\(scopeActor\(scope\),/,
    listBackups:
      /actor\.requireAny\([^)]*database: \["backup"\][^)]*database: \["restore"\]/s,
    createDatabaseBackup:
      /return requestDatabaseBackup\(\s*await accessScopeFromSession\(\)/,
    createDatabaseBackupFor: /return requestDatabaseBackup\(/,
    requestDatabaseBackup:
      /requireProjectPermissionIn\([\s\S]*database: \["backup"\]/,
    setBackupNote:
      /return writeBackupNote\(\s*await accessScopeFromSession\(\)/,
    setBackupNoteFor: /return writeBackupNote\(/,
    writeBackupNote:
      /requireProjectPermissionIn\([\s\S]*database: \["backup"\]/,
    // The session routes and the agents' scope cores share one core each,
    // which states the permission (server/services/database-actor).
    deleteBackups: /return removeBackups\(sessionActor,/,
    deleteBackupsFor: /return removeBackups\(scopeActor\(scope, via\),/,
    removeBackups: /actor\.require\([\s\S]*database: \["backup"\]/,
    restoreDatabaseBackup: /return requestRestore\(sessionActor,/,
    restoreDatabaseBackupFor:
      /return requestRestore\(scopeActor\(scope, via\),/,
    requestRestore: /actor\.require\([\s\S]*database: \["restore"\]/,
  },
  "server/services/databases.ts": {
    getDatabaseList: /return listDatabases\(sessionActor,/,
    getDatabaseListFor: /return listDatabases\(scopeActor\(scope\),/,
    listDatabases: /actor\.require\([\s\S]*project: \["read"\]/,
    createDatabase:
      /return requestDatabaseCreate\(\s*await accessScopeFromSession\(\)/,
    createDatabaseFor: /return requestDatabaseCreate\(/,
    requestDatabaseCreate:
      /requireProjectPermissionIn\([\s\S]*database: \["create"\]/,
    dropDatabase: /return requestDatabaseDrop\(sessionActor,/,
    dropDatabaseFor: /return requestDatabaseDrop\(scopeActor\(scope, via\),/,
    requestDatabaseDrop: /actor\.require\([\s\S]*database: \["drop"\]/,
    renameDatabase: /return requestDatabaseRename\(sessionActor,/,
    renameDatabaseFor:
      /return requestDatabaseRename\(scopeActor\(scope, via\),/,
    requestDatabaseRename: /actor\.require\([\s\S]*database: \["rename"\]/,
  },
  "server/services/previous-copies.ts": {
    getPreviousCopyFor: /return previousCopyView\(sessionActor,/,
    previousCopyViewFor: /return previousCopyView\(scopeActor\(scope\),/,
    previousCopyView:
      /actor\.requireAny\([^)]*database: \["restore"\][^)]*database: \["backup"\][^)]*database: \["drop"\]/s,
    undoRestore: /return requestUndo\(sessionActor,/,
    undoRestoreFor: /return requestUndo\(scopeActor\(scope, via\),/,
    requestUndo: /actor\.require\([\s\S]*database: \["restore"\]/,
    deletePreviousCopy: /return removePreviousCopy\(sessionActor,/,
    deletePreviousCopyFor:
      /return removePreviousCopy\(scopeActor\(scope, via\),/,
    removePreviousCopy:
      /actor\.requireAny\([^)]*database: \["drop"\][^)]*database: \["backup"\]/s,
    adoptPreviousCopy: /return recordFoundCopy\(sessionActor,/,
    adoptPreviousCopyFor: /return recordFoundCopy\(scopeActor\(scope, via\),/,
    recordFoundCopy: /actor\.require\([\s\S]*database: \["drop"\]/,
  },
  // The session wrappers and the agents' scope cores share one core each.
  "server/services/mailpit-settings.ts": {
    getMailpitSettings:
      /return getMailpitSettingsFor\(\s*await accessScopeFromSession\(\)/,
    getMailpitSettingsFor: /environment: \["update"\]/,
    saveMailpitSettings:
      /return saveMailpitSettingsFor\(\s*await accessScopeFromSession\(\)/,
    saveMailpitSettingsFor: /environment: \["update"\]/,
    testMailpitConnection:
      /return testMailpitConnectionFor\(\s*await accessScopeFromSession\(\)/,
    testMailpitConnectionFor: /environment: \["update"\]/,
  },
  "server/services/mail.ts": {
    listMail: /return listMailFor\(await accessScopeFromSession\(\)/,
    getMail: /return getMailFor\(await accessScopeFromSession\(\)/,
    getMailSource:
      /return getMailSourceFor\(\s*await accessScopeFromSession\(\)/,
    deleteMail: /return deleteMailFor\(await accessScopeFromSession\(\)/,
    listMailFor: /requireMail\(scope, environmentId\)/,
    getMailFor: /requireMail\(scope, environmentId\)/,
    getMailSourceFor: /requireMail\(scope, environmentId\)/,
    deleteMailFor:
      /requireMail\(scope, environmentId, \{ mail: \["delete"\] \}\)/,
  },
  // The session routes and the agents' scope cores share one core each
  // (database-actor's actors; an agent's org rights and strong sign-in
  // stand on its consumed approval, approvedScopeActor).
  "server/services/environments.ts": {
    // The placement policy of the bound servers decides (canPlaceEnvironment),
    // checked by validateNewEnvironment (below).
    createEnvironment: /return createEnvironmentAs\(sessionActor,/,
    createEnvironmentFor:
      /return createEnvironmentAs\(await approvedScopeActor\(scope, via\),/,
    createEnvironmentAs: /validateNewEnvironment\(/,
    updateEnvironment: /return updateEnvironmentAs\(sessionActor,/,
    updateEnvironmentFor:
      /return updateEnvironmentAs\(await approvedScopeActor\(scope, via\),/,
    updateEnvironmentAs: /actor\.require\([\s\S]*environment: \["update"\]/,
    deleteEnvironment: /return removeEnvironmentAs\(sessionActor,/,
    deleteEnvironmentFor:
      /return removeEnvironmentAs\(await approvedScopeActor\(scope, via\),/,
    removeEnvironmentAs:
      /environment: \["delete"\][\s\S]*user\.org\.require\(\{ server: \["manage"\] \}\)/,
  },
  "server/services/environment-teardown.ts": {
    startTeardown: /return startTeardownAs\(sessionActor,/,
    startTeardownFor: /return startTeardownAs\(\s*await approvedScopeActor\(/,
    startTeardownAs: /actor\.require\([\s\S]*environment: \["delete"\]/,
    retryTeardown: /return retryTeardownAs\(sessionActor,/,
    retryTeardownFor: /return retryTeardownAs\(\s*await approvedScopeActor\(/,
    retryTeardownAs: /actor\.require\([\s\S]*environment: \["delete"\]/,
    cancelTeardown: /return cancelTeardownAs\(sessionActor,/,
    cancelTeardownFor: /return cancelTeardownAs\(\s*await approvedScopeActor\(/,
    cancelTeardownAs: /actor\.require\([\s\S]*environment: \["delete"\]/,
    getTeardown: /return teardownStatusAs\(sessionActor,/,
    getTeardownFor: /return teardownStatusAs\(scopeActor\(scope\),/,
    teardownStatusAs: /project: \["read"\]/,
  },
  "server/services/project-members.ts": {
    listMemberCandidatesFor: /member: \["manage"\]/,
    addProjectMemberFor: /member: \["manage"\]/,
    removeProjectMemberFor: /member: \["manage"\]/,
  },
  "server/services/project-sources.ts": {
    listProjectSourcesFor: /environment: \["update"\]/,
    addProjectSourceFor: /environment: \["create"\]/,
    removeProjectSourceFor: /environment: \["create"\]/,
    setComponentBranchFor: /environment: \["update"\]/,
  },
  "server/services/environment-setup.ts": {
    // authorize() asks SETUP_PERMISSIONS (below) of the target project.
    previewEnvironmentSetup:
      /return previewEnvironmentSetupFor\(await accessScopeFromSession\(\)/,
    previewEnvironmentSetupFor:
      /checkSetup\(\s*\{ scope, via, mode \},\s*input,\s*"collect"\s*\)/,
    createEnvironmentSetup:
      /return createEnvironmentSetupFor\(await accessScopeFromSession\(\)/,
    createEnvironmentSetupFor:
      /checkSetup\(\s*\{ scope, via, mode: "write" \},\s*input,\s*"throw"\s*\)/,
    getCopySource: /return getCopySourceFor\(await accessScopeFromSession\(\)/,
    getCopySourceFor: /project: \["read"\]/,
    getSetupOptions:
      /return getSetupOptionsFor\(await accessScopeFromSession\(\)/,
    getSetupOptionsFor: /environment: \["create"\]/,
  },
  "server/services/provisioning.ts": {
    getProvisioning:
      /return getProvisioningFor\(await accessScopeFromSession\(\)/,
    startProvisioning:
      /return startProvisioningFor\(await accessScopeFromSession\(\)/,
    // provisioningContext asks deploy:run of the environment.
    provisioningContext: /deploy: \["run"\]/,
  },
  // The scope cores the routes and the agent actions share.
  "server/services/variables.ts": {
    listVariablesFor: /variable: \["read"\]/,
    putVariableFor: /variable: \["write"\]/,
    deleteVariableFor: /variable: \["write"\]/,
    regenerateVariableFor: /variable: \["write"\]/,
    applyTemplateFor: /variable: \["write"\]/,
    setEnvFileManagedFor: /variable: \["write"\], deploy: \["configure"\]/,
    previewEnvFile: /variable: \["read"\], deploy: \["configure"\]/,
  },
  "server/services/assistant.ts": {
    // Not project-scoped: the global gate (on, a key, ≥ 1 visible project).
    createConversation: /requireAssistantGate\(/,
    // The conversation's owner, then the question's pinned project or
    // environment with assistant:use.
    sendMessage: /ownConversation\([\s\S]*resolveQuestionContext\(/,
    // The draft's owner, then a chosen project the caller may use.
    saveDraft:
      /ownDraft\([\s\S]*requireProjectPermission\(\{ projectId \}, \{ assistant: \["use"\] \}\)/,
    createJiraIssue:
      /ownDraft\([\s\S]*\{ projectId: draft\.projectId \},\s*\{ issue: \["write"\] \}/,
  },
  "server/services/jira.ts": {
    getJiraLink: /return getJiraLinkFor\(await accessScopeFromSession\(\)/,
    getJiraLinkFor: /requireProjectPermissionIn\([\s\S]*project: \["read"\]/,
    getJiraAttachmentCopy:
      /return getJiraAttachmentCopyFor\(await accessScopeFromSession\(\)/,
    getJiraAttachmentCopyFor:
      /requireProjectPermissionIn\([\s\S]*project: \["read"\]/,
    saveJiraLink: /return saveJiraLinkFor\(await accessScopeFromSession\(\)/,
    unlinkJiraProject:
      /return unlinkJiraProjectFor\(await accessScopeFromSession\(\)/,
    refreshJiraStatusMap:
      /return refreshJiraStatusMapFor\(await accessScopeFromSession\(\)/,
    refreshJiraStatusMapFor:
      /requireProjectPermissionIn\([\s\S]*environment: \["update"\]/,
    syncJiraProjectNow:
      /return syncJiraProjectNowFor\(await accessScopeFromSession\(\)/,
    saveJiraLinkFor:
      /requireProjectPermissionIn\([\s\S]*environment: \["update"\]/,
    unlinkJiraProjectFor:
      /requireProjectPermissionIn\([\s\S]*environment: \["update"\]/,
    syncJiraProjectNowFor:
      /requireProjectPermissionIn\([\s\S]*environment: \["update"\]/,
    importJiraHistory:
      /return importJiraHistoryFor\(await accessScopeFromSession\(\)/,
    importJiraHistoryFor:
      /requireProjectPermissionIn\([\s\S]*environment: \["update"\]/,
  },
};

describe("project-scoped writes state their permission", () => {
  for (const [file, fns] of Object.entries(SCOPED_WRITES)) {
    const source = readFileSync(file, "utf8");
    for (const [fn, pattern] of Object.entries(fns)) {
      it(`${file} ${fn}`, () => {
        expect(body(source, fn)).toMatch(pattern);
      });
    }
  }
});

describe("issue writes validate their references", () => {
  const source = readFileSync("server/services/issues.ts", "utf8");
  for (const fn of ["createIssueFor", "updateIssueFor"]) {
    it(`${fn} checks assignee and same-project references`, () => {
      expect(body(source, fn)).toMatch(/canAssignTo/);
      expect(body(source, fn)).toMatch(/referencesInProject/);
    });
  }
  it("canAssignTo reuses the shared assignable-users predicate", () => {
    expect(source).toMatch(/assignableUsersWhere\(/);
    expect(source).not.toMatch(/"infra"/);
  });
});

describe("environment writes validate their owner", () => {
  const source = readFileSync("server/services/environments.ts", "utf8");
  for (const fn of ["validateNewEnvironment", "updateEnvironmentAs"]) {
    it(`${fn} checks owner eligibility`, () => {
      expect(body(source, fn)).toMatch(/ownerIdToVerify\(/);
      expect(body(source, fn)).toMatch(/requireEligibleOwner\(/);
    });
  }
  it("the owner check reuses the shared assignable-users predicate", () => {
    expect(source).toMatch(/assignableUsersWhere\(/);
  });
});

// A notification carries the issue's key and title, so recipients must be able
// to see the project. Every notifyIssueMention call site must draw its
// recipients from projectVisibleUsersWhere: the one call is notifyMentions,
// over the candidates mentionContext selects.
describe("mention notifications only reach users who can see the project", () => {
  const source = readFileSync("server/services/issues.ts", "utf8");
  it("mentionContext selects mention candidates with projectVisibleUsersWhere", () => {
    expect(body(source, "mentionContext")).toMatch(
      /projectVisibleUsersWhere\(\s*eq\(projectMembers\.projectId, issue\.projectId\)/
    );
    expect(body(source, "notifyMentions")).toMatch(
      /mentionedUsers\(body, context\.users\)[\s\S]*notifyIssueMention\(/
    );
    expect(body(source, "updateCommentFor")).toMatch(
      /await notifyNewMentions\(scope, comment, trimmed\)/
    );
    for (const fn of ["addCommentFor", "notifyNewMentions"]) {
      expect(body(source, fn), fn).toMatch(
        /await mentionContext\([\s\S]*await notifyMentions\(context,/
      );
    }
  });
  it("notifyIssueMention is only called from notifyMentions", () => {
    const files = Array.from(
      globSync("**/*.{ts,tsx}", { cwd: "server/services" }),
      (f) => `server/services/${f}`
    );
    const callers = files.filter((f) =>
      /notifyIssueMention\(/.test(readFileSync(f, "utf8"))
    );
    expect(callers).toEqual(["server/services/issues.ts"]);
    expect(source.match(/notifyIssueMention\(/g)?.length).toBe(1);
  });
  it("visible roles include observer; assignee roles do not", () => {
    const helpers = readFileSync("lib/assignees.ts", "utf8");
    expect(helpers).toMatch(
      /ORG_WIDE_VISIBLE_ROLES = \["admin", "infra", "observer"\]/
    );
    expect(helpers).toMatch(/ORG_WIDE_ASSIGNEE_ROLES = \["admin", "infra"\]/);
  });
});

describe("lookups by client-supplied id check the caller first", () => {
  it("assistant conversations are their owner's, behind the global gate", () => {
    const source = readFileSync("server/services/assistant.ts", "utf8");
    expect(source).toMatch(
      /conversation\.userId !== session\.user\.id\) notFound\(\)/
    );
    // The owner check runs behind the gate.
    expect(source).toMatch(
      /async function requireOwnConversation\([\s\S]*?requireAssistantGate\(\)[\s\S]*?conversation\.userId !== session\.user\.id/
    );
    for (const fn of [
      "getConversation",
      "sendMessage",
      "renameConversation",
      "deleteConversation",
      "pinConversation",
      "editQuestion",
    ]) {
      expect(body(source, fn)).toMatch(/ownConversation\(/);
    }
    // The rows go only after the owner check passed.
    const deletion = body(source, "deleteConversation");
    expect(deletion.indexOf("ownConversation(")).toBeLessThan(
      deletion.indexOf("deleteConversationRows(")
    );
    // A rating is written or cleared only after the owner check passed.
    const rating = body(source, "rateAnswer");
    const ownerCheck = rating.indexOf("await requireOwnConversation(");
    expect(ownerCheck).toBeGreaterThan(-1);
    for (const write of ["setRating(", "clearRating("]) {
      expect(rating.indexOf(write), write).toBeGreaterThan(ownerCheck);
    }
    // The live answer opens only for the chat's owner.
    expect(
      body(
        readFileSync("server/services/assistant-stream.ts", "utf8"),
        "openAnswerStream"
      )
    ).toMatch(/ownConversation\(/);
    expect(body(source, "listConversations")).toMatch(
      /requireAssistantGate\(\)[\s\S]*listConversationsOf\(session\.user\.id[,)]/
    );
  });
  it("a shared chat is its owner's to share, and opens through openShare only", () => {
    const service = readFileSync("server/services/assistant-shares.ts", "utf8");
    for (const fn of [
      "getShare",
      "shareConversation",
      "removeShareRecipient",
      "updateShare",
      "stopSharing",
    ]) {
      expect(body(service, fn), fn).toMatch(
        /^[^;]*\{\s*const \{[^}]*\} = await ownConversation\(/
      );
    }
    for (const fn of [
      "listShared",
      "getShared",
      "leaveShare",
      "downloadSharedFile",
    ]) {
      expect(body(service, fn), fn).toMatch(
        /^[^;]*\{\s*const \{ user \} = await requireAssistantGate\(\)/
      );
    }
    expect(body(service, "listShared")).toMatch(/openableShares\(\s*user\.id,/);
    expect(body(service, "getShared")).toMatch(
      /openShare\(user\.id, shareId\)[\s\S]*if \(!share\) notFound\(\)/
    );
    expect(body(service, "downloadSharedFile")).toMatch(
      /openShare\(user\.id, found\.shareId\)[\s\S]*share\?\.files\.find\([\s\S]*if \(!file\) notFound\(\);\s*return fileDownload\(file\)/
    );
  });

  it("assistant uploads are their uploader's, behind the global gate", () => {
    const service = readFileSync("server/services/assistant-files.ts", "utf8");
    // The gate runs before the body limit reads the request, and again
    // in the service before the body is parsed.
    expect(readFileSync("server/routes/assistant.ts", "utf8")).toMatch(
      /"\/upload",\s*uploadGate,\s*bodyLimit\(/
    );
    expect(service).toMatch(
      /export const uploadGate = createMiddleware\(async \(_c, next\) => \{\s*await requireAssistantGate\(\);\s*await next\(\);/
    );
    const upload = body(service, "uploadFile");
    expect(upload).toMatch(
      /requireAssistantGate\(\)[\s\S]*await readFile\(\)[\s\S]*sniffUpload\(/
    );
    expect(upload).toMatch(/storageKey = `assistant\/\$\{userId\}\/\$\{id\}`/);
    expect(body(service, "deleteUpload")).toMatch(
      /requireAssistantGate\(\)[\s\S]*deleteUnsentUpload\(session\.user\.id, fileId\)[\s\S]*if \(!storageKey\) notFound\(\)/
    );
    const store = readFileSync("lib/assistant/file-store.ts", "utf8");
    // A download is the owner's file, looked up behind the gate, and always
    // an attachment.
    expect(body(service, "downloadFile")).toMatch(
      /requireAssistantGate\(\)[\s\S]*findOwnFile\(session\.user\.id, fileId\)[\s\S]*if \(!file\) notFound\(\);\s*return fileDownload\(file\)/
    );
    expect(body(service, "fileDownload")).toMatch(
      /getObject\(file\.storageKey\)[\s\S]*attachmentDisposition\(file\.filename\)/
    );
    expect(body(store, "findOwnFile")).toMatch(
      /eq\(assistantFiles\.id, fileId\)[\s\S]*eq\(assistantFiles\.userId, userId\)/
    );
    for (const fn of ["deleteUnsentUpload", "attachUploads"]) {
      expect(body(store, fn), fn).toMatch(
        /eq\(assistantFiles\.userId, (userId|params\.userId)\)[\s\S]*isNull\(assistantFiles\.messageId\)/
      );
    }
    expect(body(store, "uploadsOfConversation")).toMatch(
      /eq\(assistantMessages\.conversationId, conversationId\)[\s\S]*eq\(assistantFiles\.userId, ownerId\)/
    );
    // The Assistant stores a file on its own running answer in a chat of the
    // user, and removes only files of that answer, its parts before an
    // approval included.
    expect(body(store, "insertMadeFile")).toMatch(
      /eq\(assistantMessages\.id, values\.messageId\)[\s\S]*eq\(assistantMessages\.conversationId, values\.conversationId\)[\s\S]*eq\(assistantMessages\.status, "streaming"\)[\s\S]*eq\(assistantConversations\.userId, values\.userId\)/
    );
    const remove = body(store, "deleteMadeFile");
    expect(remove).toMatch(
      /eq\(assistantMessages\.role, "assistant"\),\s*lte\(assistantMessages\.id, values\.messageId\),\s*gt\(assistantMessages\.id, question\)/
    );
    expect(
      remove.match(
        /eq\(assistantMessages\.conversationId, values\.conversationId\)/g
      )
    ).toHaveLength(2);
    expect(remove).toMatch(
      /eq\(assistantFiles\.userId, values\.userId\),\s*inArray\(assistantFiles\.messageId, parts\)/
    );
    // A question carries files of its chat's owner only, in its transaction.
    expect(
      body(
        readFileSync("lib/assistant/conversation-store.ts", "utf8"),
        "insertTurn"
      )
    ).toMatch(/attachUploads\(tx, \{\s*userId: conversation\.userId,/);
    expect(
      body(readFileSync("server/services/assistant.ts", "utf8"), "sendMessage")
    ).toMatch(
      /ownConversation\([\s\S]*fileIds,[\s\S]*if \(turn === "files_gone"\) notFound\(\)/
    );
    // A turn reads the files of its own chat's earlier questions only.
    expect(
      body(readFileSync("lib/assistant/turn-store.ts", "utf8"), "loadTurn")
    ).toMatch(
      /uploadsOfConversation\(\s*row\.conversationId,\s*row\.userId,\s*row\.id\s*\)/
    );
    expect(
      body(
        readFileSync("lib/assistant/tools/uploads.ts", "utf8"),
        "readUploadTool"
      )
    ).toMatch(/uploads\.find\(\(u\) => u\.id === id\)[\s\S]*if \(!file\)/);
    // A new workbook copies from the same files only.
    expect(
      body(
        readFileSync("lib/assistant/tools/spreadsheets.ts", "utf8"),
        "loadSources"
      )
    ).toMatch(
      /uploads\.find\(\(u\) => u\.id === copy\.file_id\)[\s\S]*if \(!file\)[\s\S]*getObjectBytes\(file\.storageKey/
    );
  });
  it("the attachment picker finds the issue among the caller's visible projects", () => {
    const fn = body(
      readFileSync("server/services/assistant.ts", "utf8"),
      "listIssueAttachmentsForPicker"
    );
    expect(fn).toMatch(
      /requireAssistantGate\(\)[\s\S]*loadAssistantViewer\(session\.user\.id\)[\s\S]*visibleIssueByKey\(viewer, key\)[\s\S]*if \(!visible\) notFound\(\)/
    );
  });
  it("a pinned assistant context needs assistant:use on its project or environment", () => {
    const fn = body(
      readFileSync("server/services/assistant.ts", "utf8"),
      "resolveQuestionContext"
    );
    expect(fn).toMatch(
      /requireProjectPermission\(\s*\{ projectId: input\.projectId \},\s*\{ assistant: \["use"\] \}/
    );
    expect(fn).toMatch(
      /requireProjectPermission\(\s*\{ environmentId: input\.environmentId \},\s*\{ assistant: \["use"\] \}/
    );
  });
  it("recordEnvironmentAccess only records visible environments", () => {
    const fn = body(
      readFileSync("server/services/environments.ts", "utf8"),
      "recordEnvironmentAccess"
    );
    expect(fn).toMatch(/getProjectRole\(\{ environmentId \}\)/);
    expect(fn.indexOf("getProjectRole(")).toBeLessThan(fn.indexOf(".insert("));
  });
  it("getRunSnapshotFor rejects a non-uuid run id before querying", () => {
    const fn = body(
      readFileSync("server/services/runs.ts", "utf8"),
      "getRunSnapshotFor"
    );
    expect(fn).toMatch(/uuidSchema\.safeParse\(runId\)/);
    expect(fn.indexOf("uuidSchema.safeParse(runId)")).toBeLessThan(
      fn.indexOf(".select(")
    );
  });
  it("deleteIssueAttachment requires a session before its lookup", () => {
    const source = readFileSync("server/services/issue-attachments.ts", "utf8");
    // The session's scope (accessScopeFromSession requires the session) is
    // built before the scope core looks the id up.
    expect(body(source, "deleteIssueAttachment")).toMatch(
      /return deleteIssueAttachmentFor\(await accessScopeFromSession\(\)/
    );
    const core = body(source, "deleteIssueAttachmentFor");
    expect(core.indexOf("findFirst(")).toBeGreaterThan(-1);
  });
});

// Org-level access changes leave an audit trail (entityType "access"), and the
// activity page renders each action.
const ACCESS_AUDIT: Record<string, string> = {
  deleteUserFor: "user.deleted",
  bulkDeleteUsersFor: "user.deleted",
  // The one-and-many revokes share the recording helper.
  recordRevoked: "user.invitationRevoked",
  resendInvitationFor: "user.invitationResent",
};

describe("access changes are recorded in the activity log", () => {
  const source = readFileSync("server/services/users.ts", "utf8");
  const page = readFileSync(
    `${APP}/-components/admin/activity-feed.tsx`,
    "utf8"
  );
  for (const [fn, action] of Object.entries(ACCESS_AUDIT)) {
    it(`${fn} records ${action}`, () => {
      const code = body(source, fn);
      expect(code).toContain(`action: "${action}"`);
      expect(code).toContain('entityType: "access"');
      expect(page).toContain(`case "${action}":`);
    });
  }
});

// Revealing secret values leaves a trail the activity page can render.
describe("revealing variables is recorded in the activity log", () => {
  it("listVariablesFor records variables.revealed and the page renders it", () => {
    const code = body(
      readFileSync("server/services/variables.ts", "utf8"),
      "listVariablesFor"
    );
    expect(code).toMatch(/if \(reveal\) \{\s*await recordActivity\(/);
    expect(code).toContain('action: "variables.revealed"');
    expect(
      readFileSync(`${APP}/-components/admin/activity-feed.tsx`, "utf8")
    ).toContain('case "variables.revealed":');
  });
});

// The old catch-all helpers have been removed. Everything under server, lib,
// components and web is scanned to ensure no legacy helper calls remain.
describe("no legacy authorization helpers outside lib/auth-session", () => {
  const LEGACY =
    /\b(requireAdmin|isAdmin|requireCapability|getEffectiveRole|roleHasCapability|useCanRunOps)\(/;
  // Bun's glob can't nest a "/" inside braces, so scan the roots separately.
  const roots = [
    "server/services",
    "server/routes",
    "lib",
    "components",
    "web",
  ];
  const files = roots.flatMap((root) => [
    ...Array.from(
      globSync("**/*.{ts,tsx}", { cwd: root }),
      (f) => `${root}/${f}`
    ),
  ]);
  it("scans a plausible number of files", () => {
    expect(files.length).toBeGreaterThan(50);
  });
  it("scans at least one file in every root", () => {
    for (const root of roots) {
      expect(files.some((f) => f.startsWith(`${root}/`))).toBe(true);
    }
  });
  for (const file of files) {
    it(file, () => {
      expect(readFileSync(file, "utf8")).not.toMatch(LEGACY);
    });
  }
});

// Binding an environment to infrastructure is fleet-level power (service
// control, database drop/restore and logs run against whatever it points at),
// so it needs org server:manage, not just a project role.
// The setup wizard creates environments, targets, variables and domains in
// one request: it must ask the target project for every right the single-row
// APIs ask for, and run their checks rather than its own.
describe("environment setup reuses the existing rules", () => {
  const source = readFileSync("server/services/environment-setup.ts", "utf8");
  it("asks environment:create, deploy configure/run and variable:write", () => {
    expect(readFileSync("lib/permissions.ts", "utf8")).toMatch(
      /SETUP_PERMISSIONS = \{\s*environment: \["create"\],\s*deploy: \["configure", "run"\],\s*variable: \["write"\],\s*\}/
    );
    expect(source).toMatch(/SETUP_PERMISSIONS,\n\} from "@\/lib\/permissions"/);
    expect(source).toMatch(
      /requireProjectPermissionIn\(\s*scope,\s*\{ projectId: input\.projectId \},\s*SETUP_PERMISSIONS\s*\)/
    );
  });
  it("runs the environment, variable and domain checks of the other APIs", () => {
    for (const check of [
      "validateNewEnvironment(",
      "planEnvironmentVariables(",
      "validateDomainBinding(",
      "deployDirInUse(",
    ]) {
      expect(source).toContain(check);
    }
  });
});

describe("environment infrastructure bindings need server:manage", () => {
  const source = readFileSync("server/services/environments.ts", "utf8");
  // Restricted servers keep the server:manage rule; open ones admit project
  // maintainers (tests/placement.test.ts). The check must run before the try
  // block, so ForbiddenError propagates.
  it("createEnvironment checks the placement of every bound server", () => {
    const check = body(source, "validateNewEnvironment");
    expect(check).toMatch(
      /createdBindings\([\s\S]*requireEnvironmentPlacement\(/
    );
    expect(check).toMatch(/requireNoSharedDbOverlap\(/);
    const fn = body(source, "createEnvironmentAs");
    expect(fn.indexOf("validateNewEnvironment(")).toBeGreaterThan(-1);
    expect(fn.indexOf("validateNewEnvironment(")).toBeLessThan(
      fn.indexOf("try {")
    );
    expect(source).toMatch(/canPlaceEnvironment\(/);
  });
  it("updateEnvironment checks placement on a project move or binding change", () => {
    const fn = body(source, "updateEnvironmentAs");
    expect(fn).toMatch(
      /targetProjectId !== stored\.projectId[\s\S]*requireEnvironmentPlacement\([\s\S]*changesBindings\([\s\S]*requireEnvironmentPlacement\(/
    );
    expect(fn.lastIndexOf("requireEnvironmentPlacement(")).toBeLessThan(
      fn.indexOf("try {")
    );
  });
  it("updateEnvironment requires server:manage when an infra field changes", () => {
    const fn = body(source, "updateEnvironmentAs");
    expect(fn).toMatch(
      /changedInfraFields\([\s\S]*user\.org\.requirePermission\(\{ server: \["manage"\] \}\)/
    );
    // The check must run before the try block, so ForbiddenError propagates.
    expect(fn.indexOf("changedInfraFields(")).toBeLessThan(fn.indexOf("try {"));
  });
  // The New environment page places through the setup service, whose
  // placement rules admit engineers on open and default servers only.
  it("the new-environment page asks the setup's project permissions", () => {
    const page = readFileSync(
      `${APP}/$projectKey.environments.new.tsx`,
      "utf8"
    );
    expect(page).toMatch(
      /requireProjectRole\(queryClient, project\.id, SETUP_PERMISSIONS\)/
    );
    expect(page).not.toMatch(/@\/components\/environment-form/);
  });
  it("the new-environment page survives a failing sources fetch", () => {
    const page = readFileSync(
      `${APP}/$projectKey.environments.new.tsx`,
      "utf8"
    );
    expect(page).toMatch(
      /loaderQuery\(queryClient, listProjectSourcesQuery\(projectId\)\)\.catch\(/
    );
  });
  it("the settings page only fetches servers for server:manage", () => {
    const page = readFileSync(
      `${APP}/$projectKey.$envSlug.settings.tsx`,
      "utf8"
    );
    expect(page).toMatch(
      /canOrg\(me\?\.orgRole, \{ server: \["manage"\] \}\)\s*\?\s*loaderQuery\(queryClient, getServersQuery\(\)\)/
    );
    expect(page).toMatch(/enabled: canManageServers/);
  });
  it("listServerOptions is gone", () => {
    expect(readFileSync("server/services/servers.ts", "utf8")).not.toMatch(
      /listServerOptions/
    );
  });
});

// Pages any project role can open must not call an action that throws for
// some of those roles while rendering; that would crash to the error boundary.
describe("render-time permissioned reads are gated", () => {
  it("the databases page lists backups for database:backup or database:restore", () => {
    const page = readFileSync(
      `${APP}/$projectKey.$envSlug.databases.tsx`,
      "utf8"
    );
    expect(page).toMatch(
      /canAnyProject\(role, \[\s*\{ database: \["backup"\] \},\s*\{ database: \["restore"\] \},?\s*\]\)\s*\)\s*\{\s*void queryClient\.prefetchQuery\(getBackupListQuery\(/
    );
    expect(page).toMatch(/canListBackups \? getBackupListQuery\(/);
    expect(page.match(/getBackupListQuery\(/g)?.length).toBe(2);
  });
});

// Observers can read servers, storage and tunnels but not manage them; the
// pages must hide controls that would only throw ForbiddenError.
const ORG_READ_PAGES: Record<string, RegExp[]> = {
  [`${APP}/servers.index.tsx`]: [
    /server: \["manage"\]/,
    /server: \["terminal"\]/,
    /server: \["files"\]/,
  ],
  [`${APP}/servers.$id.index.tsx`]: [
    /server: \["manage"\]/,
    /readOnly=\{!canManage\}/,
  ],
  // Zones and local tunnels are sections of the Cloudflare page.
  [`${APP}/admin.cloudflare.index.tsx`]: [/tunnel: \["manage"\]/],
  [`${APP}/admin.cloudflare.local-tunnels.$id.index.tsx`]: [
    /tunnel: \["manage"\]/,
  ],
};

describe("org read pages gate their management controls", () => {
  for (const [file, patterns] of Object.entries(ORG_READ_PAGES)) {
    it(file, () => {
      const source = readFileSync(file, "utf8");
      expect(source).toMatch(/canOrg\(/);
      for (const pattern of patterns) expect(source).toMatch(pattern);
    });
  }
});

describe("old role module is gone", () => {
  it("lib/roles.ts no longer exists", () => {
    expect(existsSync("lib/roles.ts")).toBe(false);
  });
  it("nothing imports @/lib/roles", () => {
    const files = Array.from(
      globSync("{server,lib,components,web,tests}/**/*.{ts,tsx}", {
        cwd: ".",
      })
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      if (file === "tests/authz-guards.test.ts") continue;
      expect(readFileSync(file, "utf8")).not.toContain('@/lib/roles"');
    }
  });
});

describe("home acknowledgement actions", () => {
  const source = readFileSync("server/services/home.ts", "utf8");
  for (const fn of ["acknowledgeAttentionGroupFor", "unacknowledgeRunsFor"]) {
    it(`${fn} validates input before the permission lookup`, () => {
      const b = body(source, fn);
      expect(b.indexOf("safeParse")).toBeGreaterThan(-1);
      expect(b.indexOf("safeParse")).toBeLessThan(
        b.indexOf("requireProjectPermissionIn(")
      );
    });
  }
  it("undo only clears acknowledgements the caller made", () => {
    expect(body(source, "unacknowledgeRunsFor")).toMatch(
      /eq\(runs\.acknowledgedById, scope\.userId\)/
    );
  });
});

// Home's attention groups key on runs.kind; a run created without one falls
// back to its per-run description and never groups or auto-resolves.
describe("ops runs record their kind", () => {
  // Each call's argument object runs to the first "});" after it.
  function runInserts(source: string): string[] {
    const calls: string[] = [];
    const re = /createRun(?:OrRefuse)?\(\{|\.insert\(runs\)\.values\(\{/g;
    for (const m of source.matchAll(re)) {
      const end = source.indexOf("});", m.index);
      calls.push(source.slice(m.index, end));
    }
    return calls;
  }
  for (const file of [
    "server/services/backups.ts",
    "server/services/mock-time.ts",
  ]) {
    it(`${file} sets kind on every run it creates`, () => {
      const calls = runInserts(readFileSync(file, "utf8"));
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call).toMatch(/\bkind: "/);
    });
  }
  it("covers every run-creation site in both files", () => {
    const count = (file: string) =>
      runInserts(readFileSync(file, "utf8")).length;
    expect(count("server/services/backups.ts")).toBe(2);
    expect(count("server/services/mock-time.ts")).toBe(4);
  });
});

// Assignment does not imply issue:write: a viewer assigned an issue must see a
// read-only status, not a StatusSelect whose change would be refused.
describe("Home my-issues gates status changes on issue:write", () => {
  it("listMyOpenIssues computes canWrite from issue:write", () => {
    const fn = body(
      readFileSync("lib/home/queries.ts", "utf8"),
      "listMyOpenIssues"
    );
    expect(fn).toMatch(/canWrite: canProject\([\s\S]*issue: \["write"\]/);
  });
  it("the list renders StatusSelect only when canWrite", () => {
    const list = readFileSync(
      "web/routes/$locale/_app/-components/home/my-issues-list.tsx",
      "utf8"
    );
    expect(list).toMatch(/i\.canWrite \? \(\s*<StatusSelect/);
    expect(list.match(/<StatusSelect/g)?.length).toBe(1);
  });
});

// /admin/access was merged into /admin/users (Project access tab). The old
// route only redirects; the users page owns the guard and gates the matrix.
describe("users and access live on one guarded page", () => {
  const page = readFileSync(`${APP}/admin.users.tsx`, "utf8");
  it("the users page requires user:list", () => {
    expect(page).toMatch(
      /requireOrgRole\(queryClient, \{ user: \["list"\] \}\)/
    );
  });
  it("the users page fetches the access matrix only for audit:read", () => {
    expect(page).toMatch(
      /canOrg\(role, \{ audit: \["read"\] \}\)\s*\?\s*loaderQuery\(queryClient, getAccessMatrixQuery\(\)\)/
    );
    expect(page).toMatch(/enabled: canViewAccess/);
  });
  it("the users page fetches invitations only for user:invite", () => {
    expect(page).toMatch(
      /canOrg\(role, \{ user: \["invite"\] \}\)\s*\?\s*loaderQuery\(queryClient, listPendingInvitationsQuery\(\)\)/
    );
    expect(page).toMatch(/enabled: canInvite/);
  });
  it("the old access page only redirects to the users page", () => {
    const old = readFileSync(`${APP}/admin.access.tsx`, "utf8");
    expect(old).not.toMatch(/requireOrgRole|getAccessMatrix/);
    expect(old).toMatch(/redirect\("\/admin\/users\?tab=access", locale\)/);
  });
  it("the admin landing picks users for user:list, else activity", () => {
    const landing = readFileSync(`${APP}/admin.index.tsx`, "utf8");
    expect(landing).toMatch(/canOrg\([^)]*\{ user: \["list"\] \}\)/);
    expect(landing).toMatch(/"\/admin\/users"/);
    expect(landing).toMatch(/"\/admin\/activity"/);
    expect(landing).not.toMatch(/\/admin\/access/);
  });
  it("nothing links to /admin/access any more", () => {
    // A quoted route, so the better-auth "plugins/admin/access" import and
    // prose comments don't count.
    const LINK = /["'`]\/admin\/access\b/;
    const roots = [
      "server/services",
      "server/routes",
      "lib",
      "components",
      "web",
    ];
    const offenders = roots.flatMap((root) =>
      Array.from(
        globSync("**/*.{ts,tsx}", { cwd: root }),
        (f) => `${root}/${f}`
      ).filter((f) => LINK.test(readFileSync(f, "utf8")))
    );
    expect(offenders).toEqual([]);
  });
  it("access and user reads state their guard first", () => {
    const access = readFileSync("server/services/access.ts", "utf8");
    const users = readFileSync("server/services/users.ts", "utf8");
    const first = (code: string, guard: RegExp) => {
      const at = code.search(guard);
      expect(at).toBeGreaterThan(-1);
      const query = code.search(/\bdb\s*\./);
      expect(query).toBeGreaterThan(-1);
      expect(at).toBeLessThan(query);
    };
    first(
      body(access, "getAccessMatrixFor"),
      /requireOrgPermissionIn\(scope, \{ audit: \["read"\] \}\)/
    );
    first(
      body(access, "offboardUserFor"),
      /requireStrongOrgPermissionIn\(\s*scope,\s*\{ user: \["offboard"\] \}/
    );
    first(
      body(users, "listUsersFor"),
      /requireOrgPermissionIn\(scope, \{ user: \["list"\] \}\)/
    );
    first(
      body(users, "listPendingInvitationsFor"),
      /requireStrongOrgPermissionIn\(scope, \{ user: \["invite"\] \}/
    );
    // The session wrappers hand their scope to the cores.
    expect(body(users, "listUsers")).toMatch(
      /return listUsersFor\(await accessScopeFromSession\(\)\)/
    );
    expect(body(access, "offboardUser")).toMatch(
      /offboardUserFor\(await accessScopeFromSession\(\)/
    );
  });
});

// Routers decide "signed in or not" once, through the two factories in
// server/router.ts; finer permissions come from the service they call, or from
// the route itself when it reads lib/ directly (page data).
describe("API routers reach a guard", () => {
  const files = Array.from(
    globSync("*.ts", { cwd: "server/routes" }),
    (f) => `server/routes/${f}`
  );
  // Everything reachable without a session. Adding a route here is a security
  // decision: it must be safe for an anonymous caller.
  const PUBLIC: Record<string, string[]> = {
    "server/routes/session.ts": ["GET /bootstrap", "GET /me"],
    "server/routes/users.ts": [
      "GET /has-any-user",
      "POST /create-initial-user",
      "GET /get-invitation-by-token",
      "POST /accept-invitation",
    ],
    // Jira calls the webhook with no session; the unguessable path token is
    // its credential, and the payload only names an issue to re-fetch.
    "server/routes/jira.ts": ["POST /:token"],
    // CI posts build notifications with no session; a per-app HMAC of the raw
    // body is the credential.
    "server/routes/deploy-hooks.ts": ["POST /builds"],
    // The instance logo and favicon, shown by the signed-out sign-in, 404
    // and error pages; sandbox CSP + nosniff on every answer.
    // /pwa/:file: the installed app's PNG icons, drawn from the same mark
    // or logo.
    "server/routes/brand.ts": [
      "GET /logo",
      "GET /icon.svg",
      "GET /icon.png",
      "GET /pwa/:file",
    ],
    // The web app manifest: the instance name, accent and icon URLs, all of
    // which the signed-out pages already show.
    "server/routes/pwa.ts": ["GET /manifest.webmanifest"],
    // The OAuth discovery documents MCP agents read before they hold a
    // token; built by better-auth, 404 while the MCP switch is off.
    "server/routes/well-known.ts": [
      "GET /oauth-protected-resource",
      "GET /oauth-protected-resource/api/mcp",
      "GET /oauth-authorization-server",
      "GET /oauth-authorization-server/api/auth",
      "GET /oauth-authorization-server",
    ],
    // The MCP endpoint authenticates every request by OAuth bearer token
    // (lib/mcp/gate), never by session; GET and DELETE only answer 405.
    "server/routes/mcp.ts": ["POST /", "GET /", "DELETE /"],
  };
  // A router's routes: from its factory call up to the next exported router.
  function routesOf(source: string, factory: string): string[] {
    return source
      .split(/\nexport const /)
      .filter((chunk) => chunk.includes(`= ${factory}()`))
      .flatMap((chunk) =>
        Array.from(
          chunk.matchAll(/\.(get|post|put|patch|delete)\(\s*"([^"]+)"/g),
          (m) => `${m[1]?.toUpperCase()} ${m[2]}`
        )
      );
  }

  it("scans the route files", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  for (const file of files) {
    const source = readFileSync(file, "utf8");
    it(`${file} builds its routers from the factories`, () => {
      expect(source).not.toMatch(/new Hono\b/);
      expect(source).toMatch(/\b(sessionRouter|publicRouter)\(\)/);
    });
    it(`${file} exposes only the pinned public routes`, () => {
      expect(routesOf(source, "publicRouter")).toEqual(PUBLIC[file] ?? []);
    });
    it(`${file} is mounted in server/app.ts`, () => {
      const name = file.slice("server/routes/".length, -".ts".length);
      expect(readFileSync("server/app.ts", "utf8")).toContain(
        `from "@/server/routes/${name}"`
      );
    });
  }

  it("knowledge page data applies the page's guard before loading", () => {
    const source = readFileSync("server/routes/knowledge.ts", "utf8");
    const handlers = source.split(/\n {2}\.(?:get|post)\(/).slice(1);
    const loading = handlers.filter((h) => /\bload\w+\(/.test(h));
    // The four page reads and the asset download (routeOrgGuard, since it
    // answers plain responses).
    expect(loading.length).toBe(5);
    for (const h of loading) {
      const guard = h.search(
        /(?:requireOrgPermission|routeOrgGuard)\(\{ knowledge: \["(read|write)"\] \}\)/
      );
      expect(guard).toBeGreaterThan(-1);
      expect(guard).toBeLessThan(h.search(/\bload\w+\(/));
    }
    const revisions = handlers.find((h) =>
      h.startsWith('"/documents/:slug/revisions"')
    );
    expect(revisions).toMatch(/knowledge: \["write"\]/);
  });

  // The environment pages resolved their URL and applied a project guard
  // before rendering; the endpoints that replace those reads must too.
  it("environment page data applies the page's guard", () => {
    const resolve = readFileSync("server/routes/environments.ts", "utf8");
    const handler = resolve.slice(resolve.indexOf('"/resolve"'));
    expect(handler).toMatch(
      /resolveEnvByKeySlug\([\s\S]*requireProjectPage\(\{ environmentId \}\)/
    );
    const route = readFileSync("server/routes/mail.ts", "utf8");
    expect(route.slice(route.indexOf('"/configured"'))).toMatch(
      /isMailConfiguredFor\(\s*await accessScopeFromSession\(\)/
    );
    const configured = body(
      readFileSync("server/services/mail.ts", "utf8"),
      "isMailConfiguredFor"
    );
    const guard = configured.search(
      /requireProjectPermissionIn\(\s*scope,\s*\{ environmentId \},\s*\{ mail: \["read"\] \}/
    );
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(configured.indexOf("loadMailpitConfig("));
  });

  // Server rows carry the encrypted SSH password and host key blobs; the API
  // returns serverView's projection (tests/servers-ssh-api checks its fields).
  it("server reads strip the password", () => {
    // The page reads shape their rows in the service; create in the route.
    const service = readFileSync("server/services/servers.ts", "utf8");
    for (const fn of ["getServers", "getServerById"]) {
      expect(body(service, fn)).toMatch(/\bserverView\b/);
    }
    const source = readFileSync("server/routes/servers.ts", "utf8");
    const handler = source
      .slice(source.indexOf('"/create-server"'))
      .split(/\n {2}\./)[0];
    expect(handler).toMatch(/\bserverView\b/);
  });
});

// The deploy job runs as the system, outside any request: it reads managed
// variables through lib/variables, never through a request-scoped service.
describe("the deploy job does not import server services", () => {
  it("lib/jobs/deploy.ts imports nothing from @/server/services", () => {
    expect(readFileSync("lib/jobs/deploy.ts", "utf8")).not.toMatch(
      /from "@\/server\/services\//
    );
  });
});
