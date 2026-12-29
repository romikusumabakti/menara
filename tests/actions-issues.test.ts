import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { ActionDefinition } from "@/lib/actions/types";
import type { ProjectRole } from "@/lib/permissions";

// The issue areas for agents (batch 12a Task 12): deleting issues (one or
// many), the status shortcut, the person's saved views, the workspace
// labels, a project's Jira link (link, unlink, sync) and an issue's
// attachments (list, read as text, delete). The session-only cores gained
// `…For(scope, …, via?)` variants that run the UI's checks on the scope
// (no session exists on an agent path: requireSession throws here) and
// record the agent's via on their activity rows. Deletes are irreversible
// (approval); everything else is a plain write or a read. Storage, Jira and
// the database are stand-ins; the session routes keep their own suites.

const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const ISSUE_ID = "0197f3a0-1b2c-7def-8000-0123456789b1";
const ISSUE_2_ID = "0197f3a0-1b2c-7def-8000-0123456789b2";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const VIEW_ID = "0197f3a0-1b2c-7def-8000-0123456789d1";
const ATTACHMENT_ID = "0197f3a0-1b2c-7def-8000-0123456789d2";
const CONNECTION_ID = "0197f3a0-1b2c-7def-8000-0123456789d3";
const PROJECT_2_ID = "0197f3a0-1b2c-7def-8000-0123456789f2";
const ISSUE_3_ID = "0197f3a0-1b2c-7def-8000-0123456789b3";
const COMMENT_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
const APPROVED = { ...VIA, approvalId: "approval-7" };
const SECRET = "s3cr3t-value";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  activity: [] as Record<string, unknown>[],
  rows: {} as Record<string, Row[]>,
  // The relational API (db.query.<table>.findFirst), by property name.
  found: {} as Record<string, Row | undefined>,
  deleted: [] as string[],
  inserted: [] as { table: string; values: Row }[],
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
vi.mock("@/lib/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const rowsOf = (table: unknown) =>
    state.rows[getTableName(table as never)] ?? [];
  const query = (rows: () => unknown[]) => {
    const q: Record<string, unknown> = {};
    for (const m of [
      "where",
      "limit",
      "orderBy",
      "innerJoin",
      "leftJoin",
      "leftJoinLateral",
      "returning",
      "onConflictDoUpdate",
      "onConflictDoNothing",
    ]) {
      q[m] = () => q;
    }
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      Promise.resolve(rows()).then(resolve, reject);
    return q;
  };
  const handle: Record<string, unknown> = {
    select: () => ({ from: (table: unknown) => query(() => rowsOf(table)) }),
    insert: (table: unknown) => ({
      values: (values: Row) => {
        state.inserted.push({ table: getTableName(table as never), values });
        return query(() => [{ id: VIEW_ID, created: true, ...values }]);
      },
    }),
    delete: (table: unknown) => {
      state.deleted.push(getTableName(table as never));
      return query(() => rowsOf(table));
    },
    update: (table: unknown) => ({ set: () => query(() => rowsOf(table)) }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
    query: new Proxy(
      {},
      {
        get: (_target, name: string) => ({
          findFirst: async () => state.found[name] ?? undefined,
        }),
      }
    ),
  };
  return { db: handle, pgClient: vi.fn() };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/lib/activity-names", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/activity-names")>()),
  issueKeyOf: async () => "ACME-12",
  issueKeysOf: async (refs: unknown[]) => refs.map((_, i) => `ACME-${12 + i}`),
  projectNameOf: async () => "Acme",
  jiraConnectionNameOf: async () => "ACME Jira",
}));
vi.mock("@/lib/notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications")>()),
  notifyIssueAssigned: vi.fn(async () => {}),
  notifyIssueStatusChanged: vi.fn(async () => {}),
  createBulkNotifications: vi.fn(async () => {}),
}));
const jobs = vi.hoisted(() => ({
  enqueue: vi.fn(async () => {}),
  scheduleJiraSweep: vi.fn(async () => {}),
  unscheduleJiraSweep: vi.fn(async () => {}),
  jiraWorkPending: vi.fn(async (_projectId: string) => false),
}));
vi.mock("@/lib/queue", () => jobs);
const jira = vi.hoisted(() => ({
  getProject: vi.fn(async () => ({ key: "KST" })),
  downloadAttachment: vi.fn(async () => ({ bytes: new Uint8Array() })),
  syncEnabled: true,
}));
vi.mock("@/lib/jira/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/client")>()),
  JiraClient: class {
    getProject = jira.getProject;
    downloadAttachment = jira.downloadAttachment;
  },
}));
vi.mock("@/lib/jira/sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/sync")>()),
  credentialsFor: () => ({}),
  refreshStatusMap: async () => null,
  resolveLink: async () => ({
    link: { enabled: jira.syncEnabled },
    credentials: {},
  }),
}));
const storage = vi.hoisted(() => ({
  deleteObject: vi.fn(async () => {}),
  deleteStoredObjects: vi.fn(async () => {}),
  getObjectBytes: vi.fn(async () => new Uint8Array()),
}));
vi.mock("@/lib/storage", () => storage);

const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => null
  ),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async () => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(
    async (): Promise<{ status: string; id?: string }> => ({ status: "none" })
  ),
  peekApproval: vi.fn(async () => "none"),
}));
vi.mock("@/lib/approvals/store", () => approvals);

// The project an agent's input names.
vi.mock("@/lib/assistant/viewer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/viewer")>()),
  loadProjectEntries: vi.fn(async () => [
    {
      id: PROJECT_ID,
      key: "ACME",
      name: "Acme",
      group: null,
      description: null,
    },
    {
      id: PROJECT_2_ID,
      key: "BETA",
      name: "Beta",
      group: null,
      description: null,
    },
  ]),
}));

// Keys resolve by their project key and number (no Jira key in these rows).
vi.mock("@/server/services/issues", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/issues")>()),
  resolveIssueKeyFor: vi.fn(async () => null),
}));

const issuesService = await import("@/server/services/issues");
const savedViews = await import("@/server/services/saved-views");
const labelsService = await import("@/server/services/labels");
const jiraService = await import("@/server/services/jira");
const attachments = await import("@/server/services/issue-attachments");
const issuesTestRuns = await import("@/server/services/test-runs");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { permissionFor } = await import("@/lib/actions/permission");
const { offeredTo } = await import("@/lib/actions/offer");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");

function scopeOf(role: ProjectRole | null, orgRole = "engineer"): AccessScope {
  return {
    userId: USER_ID,
    orgRole: (role === "qa" ? "qa" : orgRole) as AccessScope["orgRole"],
    projectRoles: role ? { [PROJECT_ID]: role } : {},
    seesAllProjects: false,
  };
}
const engineer = scopeOf("engineer");
const admin = scopeOf("engineer", "admin");
const qa = scopeOf("qa");
const viewer = scopeOf("viewer");
const staff = scopeOf(null, "staff");

const issueRow = (extra: Row = {}) => ({
  id: ISSUE_ID,
  projectId: PROJECT_ID,
  number: 12,
  jiraKey: null,
  jiraIssueId: null,
  title: "Login fails",
  status: "open",
  createdById: USER_ID,
  assigneeId: null,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.activity = [];
  state.rows = { issues: [issueRow()], projects: [{ key: "ACME" }] };
  state.found = {};
  state.deleted = [];
  state.inserted = [];
  consumed.consumedApproval.mockResolvedValue(null);
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
});

const action = (id: string): ActionDefinition => {
  const def = getAction(id);
  if (!def) throw new Error(`no action ${id}`);
  return def;
};

// --- the scope cores ----------------------------------------------------------

describe("deleting issues on a scope", () => {
  it("deletes an issue for an engineer and records the via and approval", async () => {
    await expect(
      issuesService.deleteIssueFor(engineer, ISSUE_ID, APPROVED)
    ).resolves.toEqual({ success: true });
    expect(state.deleted).toEqual(["issues"]);
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action: "issue.deleted",
        entityId: ISSUE_ID,
        data: expect.objectContaining({
          key: "ACME-12",
          viaClient: "ACME Agent",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it.each([
    ["qa", qa, 403],
    ["viewer", viewer, 403],
    ["no project", scopeOf(null), 404],
  ] as const)("refuses %s", async (_name, scope, status) => {
    await expect(
      issuesService.deleteIssueFor(scope, ISSUE_ID, VIA)
    ).rejects.toMatchObject({ status });
    expect(state.deleted).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("bulk-deletes for an engineer with the via, and refuses a QA", async () => {
    state.rows.issues = [issueRow(), issueRow({ id: ISSUE_2_ID, number: 13 })];
    await expect(
      issuesService.bulkDeleteIssuesFor(qa, [ISSUE_ID, ISSUE_2_ID], VIA)
    ).rejects.toMatchObject({ status: 403 });
    expect(state.deleted).toEqual([]);
    await expect(
      issuesService.bulkDeleteIssuesFor(
        engineer,
        [ISSUE_ID, ISSUE_2_ID],
        APPROVED
      )
    ).resolves.toEqual({ success: true });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "issue.bulkDeleted",
        data: expect.objectContaining({
          count: 2,
          viaClient: "ACME Agent",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("sets a status as QA (issue:write), never as a viewer", async () => {
    await expect(
      issuesService.setIssueStatusFor(viewer, ISSUE_ID, "resolved", VIA)
    ).rejects.toMatchObject({ status: 403 });
    state.rows.issues = [issueRow({ status: "resolved" })];
    await expect(
      issuesService.setIssueStatusFor(qa, ISSUE_ID, "resolved", VIA)
    ).resolves.toMatchObject({ success: true });
    expect(state.activity).toContainEqual(
      expect.objectContaining({
        action: "issue.status_changed",
        data: expect.objectContaining({
          status: "resolved",
          viaClient: "ACME Agent",
        }),
      })
    );
  });
});

describe("saved views and labels on a scope", () => {
  it("lists, creates and deletes the scope person's own views", async () => {
    state.rows.saved_views = [
      { id: VIEW_ID, userId: USER_ID, name: "Mine", params: { mine: "1" } },
    ];
    await expect(savedViews.listSavedViewsFor(staff)).resolves.toEqual([
      expect.objectContaining({ id: VIEW_ID, name: "Mine" }),
    ]);
    await expect(
      savedViews.createSavedViewFor(staff, "  Open bugs ", { status: "open" })
    ).resolves.toMatchObject({ success: true });
    expect(state.inserted).toEqual([
      {
        table: "saved_views",
        values: {
          userId: USER_ID,
          name: "Open bugs",
          params: { status: "open" },
        },
      },
    ]);
    await expect(
      savedViews.deleteSavedViewFor(staff, VIEW_ID)
    ).resolves.toMatchObject({ success: true });
    expect(state.deleted).toEqual(["saved_views"]);
  });

  it("lists the workspace labels without a session", async () => {
    state.rows.labels = [{ id: "l1", name: "bug", color: "red" }];
    await expect(labelsService.listLabelsFor(staff)).resolves.toEqual([
      { id: "l1", name: "bug", color: "red" },
    ]);
  });
});

describe("a project's Jira link on a scope", () => {
  const link = {
    projectId: PROJECT_ID,
    connectionId: CONNECTION_ID,
    jiraProjectKey: "KST",
    enabled: true,
    pushEnabled: false,
  };

  beforeEach(() => {
    state.rows.jira_connections = [
      { id: CONNECTION_ID, name: "ACME Jira", apiToken: SECRET },
    ];
  });

  it("links for an engineer (environment:update) with the via", async () => {
    await expect(
      jiraService.saveJiraLinkFor(engineer, link, VIA)
    ).resolves.toMatchObject({ success: true });
    expect(jobs.enqueue).toHaveBeenCalled();
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "jiraLink.saved",
        data: expect.objectContaining({
          connection: "ACME Jira",
          viaClient: "ACME Agent",
        }),
      }),
    ]);
    expect(JSON.stringify(state.activity)).not.toContain(SECRET);
  });

  it.each([
    ["qa", qa],
    ["viewer", viewer],
  ] as const)("refuses %s", async (_name, scope) => {
    await expect(
      jiraService.saveJiraLinkFor(scope, link, VIA)
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      jiraService.unlinkJiraProjectFor(scope, PROJECT_ID, VIA)
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      jiraService.syncJiraProjectNowFor(scope, PROJECT_ID, false, VIA)
    ).rejects.toMatchObject({ status: 403 });
    expect(state.activity).toEqual([]);
  });

  it("unlinks and syncs with the via", async () => {
    state.rows.jira_project_links = [
      {
        id: PROJECT_ID,
        jiraProjectKey: "KST",
        connection: "ACME Jira",
        enabled: true,
      },
    ];
    await expect(
      jiraService.unlinkJiraProjectFor(engineer, PROJECT_ID, VIA)
    ).resolves.toMatchObject({ success: true });
    await expect(
      jiraService.syncJiraProjectNowFor(engineer, PROJECT_ID, true, VIA)
    ).resolves.toMatchObject({ success: true });
    expect(state.activity.map((row) => row.action)).toEqual([
      "jiraLink.unlinked",
      "jiraLink.syncRequested",
    ]);
    for (const row of state.activity) {
      expect(row.data).toMatchObject({ viaClient: "ACME Agent" });
    }
  });

  it("refreshes the status map for an engineer (environment:update) only", async () => {
    await expect(
      jiraService.refreshJiraStatusMapFor(qa, PROJECT_ID)
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      jiraService.refreshJiraStatusMapFor(engineer, PROJECT_ID)
    ).resolves.toMatchObject({ success: false });
  });

  it("getJiraAttachmentCopyFor needs project read", async () => {
    state.rows.issue_jira_attachments = [{ total: 5, stored: 3 }];
    await expect(
      jiraService.getJiraAttachmentCopyFor(viewer, PROJECT_ID)
    ).resolves.toMatchObject({ total: 5, stored: 3 });
    await expect(
      jiraService.getJiraAttachmentCopyFor(staff, PROJECT_ID)
    ).rejects.toMatchObject({ status: 404 });
  });

  it("getJiraAttachmentCopyFor tells whether work is running and how the last sync ended", async () => {
    state.rows.jira_project_links = [{ status: "partial" }];
    jobs.jiraWorkPending.mockResolvedValueOnce(true);
    await expect(
      jiraService.getJiraAttachmentCopyFor(viewer, PROJECT_ID)
    ).resolves.toMatchObject({ running: true, lastSyncStatus: "partial" });
    expect(jobs.jiraWorkPending).toHaveBeenLastCalledWith(PROJECT_ID);
  });

  it("getJiraAttachmentCopyFor answers running null when the queue is unreachable or hangs", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    jobs.jiraWorkPending.mockRejectedValueOnce(new Error("no connection"));
    await expect(
      jiraService.getJiraAttachmentCopyFor(viewer, PROJECT_ID)
    ).resolves.toMatchObject({ running: null });

    vi.useFakeTimers();
    try {
      jobs.jiraWorkPending.mockReturnValueOnce(new Promise(() => {}));
      const answer = jiraService.getJiraAttachmentCopyFor(viewer, PROJECT_ID);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(answer).resolves.toMatchObject({ running: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds a connection by its name, any case", async () => {
    await expect(
      jiraService.jiraConnectionByName("acme jira")
    ).resolves.toEqual({ id: CONNECTION_ID, name: "ACME Jira" });
    await expect(jiraService.jiraConnectionByName("Other")).resolves.toBeNull();
  });
});

describe("an issue's attachments on a scope", () => {
  const upload = (extra: Row = {}) => ({
    id: ATTACHMENT_ID,
    issueId: ISSUE_ID,
    filename: "notes.txt",
    mime: "text/plain",
    sizeBytes: 42,
    storageKey: "issues/a/notes.txt",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    ...extra,
  });

  it("lists for a viewer, refuses an invisible project", async () => {
    state.rows.issue_attachments = [upload()];
    await expect(
      attachments.listIssueAttachmentsFor(viewer, ISSUE_ID)
    ).resolves.toEqual([
      expect.objectContaining({ id: ATTACHMENT_ID, source: "menara" }),
    ]);
    await expect(
      attachments.listIssueAttachmentsFor(scopeOf(null), ISSUE_ID)
    ).rejects.toMatchObject({ status: 404 });
  });

  it("deletes as QA (issue:write) with the via, never as a viewer", async () => {
    state.found.issueAttachments = upload();
    await expect(
      attachments.deleteIssueAttachmentFor(viewer, ATTACHMENT_ID, VIA)
    ).rejects.toMatchObject({ status: 403 });
    expect(storage.deleteObject).not.toHaveBeenCalled();
    await expect(
      attachments.deleteIssueAttachmentFor(qa, ATTACHMENT_ID, APPROVED)
    ).resolves.toEqual({ success: true });
    expect(storage.deleteObject).toHaveBeenCalledWith("issues/a/notes.txt");
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "issue.attachmentDeleted",
        data: expect.objectContaining({
          filename: "notes.txt",
          viaClient: "ACME Agent",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("deletes nothing when the attachment is not the one the call names", async () => {
    state.found.issueAttachments = upload();
    await expect(
      attachments.deleteIssueAttachmentFor(qa, ATTACHMENT_ID, VIA, {
        issueId: ISSUE_ID,
        filename: "other.txt",
      })
    ).resolves.toMatchObject({ success: false });
    await expect(
      attachments.deleteIssueAttachmentFor(qa, ATTACHMENT_ID, VIA, {
        issueId: ISSUE_2_ID,
        filename: "notes.txt",
      })
    ).resolves.toMatchObject({ success: false });
    expect(storage.deleteObject).not.toHaveBeenCalled();
    expect(state.deleted).toEqual([]);
  });

  it("reads an upload's text with secret lines redacted", async () => {
    state.rows.issue_attachments = [upload()];
    storage.getObjectBytes.mockResolvedValueOnce(
      new TextEncoder().encode(`steps\nDB_PASSWORD=${SECRET}\nthen fails`)
    );
    const read = await attachments.readIssueAttachmentTextFor(
      viewer,
      ISSUE_ID,
      ATTACHMENT_ID
    );
    expect(read).toMatchObject({ filename: "notes.txt", source: "menara" });
    expect(read.text).toContain("then fails");
    expect(read.text).not.toContain(SECRET);
  });

  it("refuses to read an image as text, coded", async () => {
    state.rows.issue_attachments = [
      upload({ filename: "shot.png", mime: "image/png" }),
    ];
    await expect(
      attachments.readIssueAttachmentTextFor(viewer, ISSUE_ID, ATTACHMENT_ID)
    ).rejects.toMatchObject({ code: "attachmentNotText" });
  });

  it("answers an attachment of another issue as not found", async () => {
    state.rows.issue_attachments = [upload({ issueId: ISSUE_2_ID })];
    state.rows.issue_jira_attachments = [];
    await expect(
      attachments.readIssueAttachmentTextFor(viewer, ISSUE_ID, ATTACHMENT_ID)
    ).rejects.toMatchObject({ code: "attachmentNotFound" });
  });

  describe("mirrored from Jira", () => {
    const COPY = "issues/0197f3a0-1b2c-7def-8000-0123456789c9";
    const mirror = (storageKey: string | null) => {
      state.rows.issue_attachments = [];
      state.rows.issue_jira_attachments = [
        {
          id: ATTACHMENT_ID,
          issueId: ISSUE_ID,
          jiraAttachmentId: "10001",
          filename: "notes.txt",
          mime: "text/plain",
          storageKey,
        },
      ];
    };
    const read = () =>
      attachments.readIssueAttachmentTextFor(viewer, ISSUE_ID, ATTACHMENT_ID);
    beforeEach(() => {
      jira.syncEnabled = true;
      jira.downloadAttachment.mockClear();
      storage.getObjectBytes.mockClear();
    });

    it("reads a copied file from storage with sync off", async () => {
      jira.syncEnabled = false;
      mirror(COPY);
      storage.getObjectBytes.mockResolvedValueOnce(
        new TextEncoder().encode("copied text")
      );
      await expect(read()).resolves.toMatchObject({
        source: "jira",
        text: "copied text",
      });
      expect(storage.getObjectBytes).toHaveBeenCalledWith(
        COPY,
        expect.any(Number)
      );
      expect(jira.downloadAttachment).not.toHaveBeenCalled();
    });

    it("reads a file without a copy through the Jira link", async () => {
      mirror(null);
      jira.downloadAttachment.mockResolvedValueOnce({
        bytes: new TextEncoder().encode("from Jira"),
      });
      await expect(read()).resolves.toMatchObject({ text: "from Jira" });
      expect(storage.getObjectBytes).not.toHaveBeenCalled();
    });

    it("refuses a file without a copy when sync is off", async () => {
      jira.syncEnabled = false;
      mirror(null);
      await expect(read()).rejects.toMatchObject({
        status: 502,
        code: "attachmentUnavailable",
      });
      expect(jira.downloadAttachment).not.toHaveBeenCalled();
    });

    it("names storage when a copied file cannot be read, without asking Jira", async () => {
      mirror(COPY);
      storage.getObjectBytes.mockRejectedValueOnce(new Error("no such key"));
      await expect(read()).rejects.toMatchObject({
        status: 502,
        code: "attachmentUnavailable",
        message: expect.stringContaining("storage"),
      });
      expect(jira.downloadAttachment).not.toHaveBeenCalled();
    });
  });
});

// --- the actions ----------------------------------------------------------------

type Expected = {
  tool: string;
  permission: unknown;
  risk: "read" | "write" | "destructive";
  input: Record<string, unknown>;
  params: Record<string, string | number>;
  /** The UI's strong sign-in (an approval reason for a write). */
  strong?: boolean;
};

const ISSUE_WRITE = { project: { issue: ["write"] } };
const ISSUE_DELETE = { project: { issue: ["delete"] } };
const PROJECT_READ = { project: { project: ["read"] } };
const INTEGRATION_MANAGE = { org: { integration: ["manage"] } };
const SIGNED_IN = { signedIn: true };

const ACTIONS: Record<string, Expected> = {
  "issues.delete": {
    tool: "delete_issue",
    permission: ISSUE_DELETE,
    risk: "destructive",
    input: { key: "ACME-12" },
    params: { issue: "ACME-12" },
  },
  "issues.bulkDelete": {
    tool: "bulk_delete_issues",
    permission: ISSUE_DELETE,
    risk: "destructive",
    input: { keys: ["ACME-12", "ACME-13", "acme-12 "] },
    params: { count: 2, issues: "ACME-12, ACME-13" },
  },
  "issues.setStatus": {
    tool: "set_issue_status",
    permission: ISSUE_WRITE,
    risk: "write",
    input: { key: "ACME-12", status: "resolved" },
    params: { issue: "ACME-12", status: "resolved" },
  },
  "savedViews.list": {
    tool: "list_saved_views",
    permission: SIGNED_IN,
    risk: "read",
    input: {},
    params: {},
  },
  "savedViews.create": {
    tool: "create_saved_view",
    permission: SIGNED_IN,
    risk: "write",
    input: { name: "Open bugs", filters: { status: "open" } },
    params: { name: "Open bugs" },
  },
  "savedViews.delete": {
    tool: "delete_saved_view",
    permission: SIGNED_IN,
    risk: "destructive",
    input: { id: VIEW_ID, name: "Mine" },
    params: { name: "Mine" },
  },
  "labels.list": {
    tool: "list_labels",
    permission: SIGNED_IN,
    risk: "read",
    input: {},
    params: {},
  },
  "jira.get": {
    tool: "get_jira_link",
    permission: INTEGRATION_MANAGE,
    risk: "read",
    input: { project: "ACME" },
    params: { project: "ACME" },
  },
  "jira.refreshStatusMap": {
    tool: "refresh_jira_status_map",
    permission: INTEGRATION_MANAGE,
    risk: "write",
    strong: true,
    input: { project: "ACME" },
    params: { project: "ACME" },
  },
  "jira.link": {
    tool: "link_jira_project",
    permission: INTEGRATION_MANAGE,
    risk: "write",
    strong: true,
    input: { project: "ACME", connection: "ACME Jira", jiraProjectKey: "KST" },
    params: { project: "ACME", connection: "ACME Jira", jiraProject: "KST" },
  },
  "jira.unlink": {
    tool: "unlink_jira_project",
    permission: INTEGRATION_MANAGE,
    risk: "write",
    strong: true,
    input: { project: "ACME" },
    params: { project: "ACME" },
  },
  "jira.sync": {
    tool: "sync_jira_project",
    permission: INTEGRATION_MANAGE,
    risk: "write",
    strong: true,
    input: { project: "ACME", full: true },
    params: { project: "ACME", full: "true" },
  },
  "jira.importHistory": {
    tool: "import_jira_history",
    permission: INTEGRATION_MANAGE,
    risk: "write",
    strong: true,
    input: { project: "ACME" },
    params: { project: "ACME" },
  },
  "attachments.list": {
    tool: "list_issue_attachments",
    permission: PROJECT_READ,
    risk: "read",
    input: { key: "ACME-12" },
    params: { issue: "ACME-12" },
  },
  "issueTestRuns.list": {
    tool: "list_issue_test_runs",
    permission: PROJECT_READ,
    risk: "read",
    input: { key: "ACME-12" },
    params: { issue: "ACME-12" },
  },
  "attachments.readText": {
    tool: "read_issue_attachment",
    permission: PROJECT_READ,
    risk: "read",
    input: { key: "ACME-12", attachmentId: ATTACHMENT_ID },
    params: { issue: "ACME-12" },
  },
  "issues.addReaction": {
    tool: "add_comment_reaction",
    permission: PROJECT_READ,
    risk: "write",
    input: { key: "ACME-12", commentId: COMMENT_ID, emoji: "👍" },
    params: { issue: "ACME-12", emoji: "👍" },
  },
  "issues.removeReaction": {
    tool: "remove_comment_reaction",
    permission: PROJECT_READ,
    risk: "write",
    input: { key: "ACME-12", commentId: COMMENT_ID, emoji: "👍" },
    params: { issue: "ACME-12", emoji: "👍" },
  },
  "issues.updateComment": {
    tool: "update_issue_comment",
    permission: ISSUE_WRITE,
    risk: "write",
    input: { key: "ACME-12", commentId: COMMENT_ID, body: "Fixed wording" },
    params: { issue: "ACME-12" },
  },
  "issues.deleteComment": {
    tool: "delete_issue_comment",
    permission: ISSUE_WRITE,
    risk: "destructive",
    input: { key: "ACME-12", commentId: COMMENT_ID },
    params: { issue: "ACME-12" },
  },
  "attachments.delete": {
    tool: "delete_issue_attachment",
    permission: ISSUE_WRITE,
    risk: "destructive",
    input: {
      key: "ACME-12",
      attachmentId: ATTACHMENT_ID,
      filename: "notes.txt",
    },
    params: { issue: "ACME-12", filename: "notes.txt" },
  },
};

describe("the issue actions", () => {
  it.each(Object.entries(ACTIONS))(
    "%s: tool name, permission, scope and classification",
    (id, expected) => {
      const def = action(id);
      expect(def.mcpName).toBe(expected.tool);
      expect(def.area).toBe("issues");
      expect(def.environment).toBe("none");
      expect(def.strong).toBe(expected.strong ?? false);
      expect(def.titleKey).toBe(`actions.${id}`);
      expect(def.mcpTitle).toMatch(/\S/);
      const input = def.input.parse(expected.input);
      expect(permissionFor(def, input)).toEqual(expected.permission);
      if ("project" in (expected.permission as object)) {
        expect(def.projectOf).toBeTypeOf("function");
      }
      expect(def.risk).toBe(expected.risk);
      expect(actionScope(def)).toBe(
        expected.risk === "read" ? "read" : "issues:write"
      );
      const reasons = [
        ...(expected.risk === "destructive" ? ["irreversible"] : []),
        ...(expected.strong ? ["strong"] : []),
      ];
      const caller =
        "org" in (expected.permission as object) ? admin : engineer;
      expect(needsApproval(def, input, null, caller)).toEqual({
        needed: reasons.length > 0,
        reasons,
      });
    }
  );

  it.each(Object.entries(ACTIONS))(
    "%s: the summary names what it acts on",
    (id, expected) => {
      const def = action(id);
      const summary = def.summary(def.input.parse(expected.input));
      expect(summary.titleKey).toBe(`actions.${id}`);
      expect(summary.params).toEqual(expected.params);
    }
  );

  it("titles every action in 5 locales", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as Record<string, Record<string, Record<string, string>>>;
      for (const id of Object.keys(ACTIONS)) {
        const [area = "", verb = ""] = id.split(".");
        expect(messages.actions?.[area]?.[verb], `${locale} ${id}`).toMatch(
          /\S/
        );
      }
    }
  });

  it("offers the personal actions to anyone signed in, deletes to engineers", () => {
    expect(offeredTo(staff, action("savedViews.create"))).toBe(true);
    expect(offeredTo(staff, action("labels.list"))).toBe(true);
    expect(offeredTo(qa, action("issues.delete"))).toBe(false);
    expect(offeredTo(engineer, action("issues.delete"))).toBe(true);
    expect(offeredTo(qa, action("attachments.delete"))).toBe(true);
  });

  it("says mirrored Jira attachments cannot be deleted here", () => {
    expect(action("attachments.delete").description).toContain(
      "Attachments mirrored from Jira cannot be deleted here"
    );
  });

  it("filters an attachment's text for secrets and personal data", () => {
    expect(action("attachments.readText").outputFilter).toEqual({
      secretLines: ["text"],
      pii: ["text"],
    });
  });
});

describe("running the issue actions", () => {
  const caller = (scope: AccessScope) => ({
    scope,
    via: VIA,
    bindingKey: "client-1",
  });

  it("asks an approval to delete an issue, then deletes it on the approved call", async () => {
    await expect(
      runAgentAction(caller(engineer), "issues.delete", { key: "ACME-12" })
    ).resolves.toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["irreversible"], strong: false })
    );
    expect(state.deleted).toEqual([]);

    approvals.consumeApproval.mockResolvedValueOnce({
      status: "consumed",
      id: "approval-7",
    });
    await expect(
      runAgentAction(caller(engineer), "issues.delete", { key: "ACME-12" })
    ).resolves.toEqual({ status: "ok", output: { deleted: "ACME-12" } });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "issue.deleted",
        data: expect.objectContaining({ approvalId: "approval-7" }),
      }),
    ]);
  });

  it("refuses a QA's delete before any approval", async () => {
    await expect(
      runAgentAction(caller(qa), "issues.delete", { key: "ACME-12" })
    ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("lists an issue's test runs with its key, as the issue page does", async () => {
    state.rows.runs = [
      {
        id: "0197f3a0-1b2c-7def-8000-0000000000f1",
        status: "failed",
        description: "Login still fails on Firefox",
        runAt: new Date("2026-12-02T03:04:05Z"),
      },
    ];
    await expect(
      runAgentAction(caller(viewer), "issueTestRuns.list", { key: "ACME-12" })
    ).resolves.toEqual({
      status: "ok",
      output: {
        issue: "ACME-12",
        testRuns: [
          {
            runId: "0197f3a0-1b2c-7def-8000-0000000000f1",
            status: "failed",
            description: "Login still fails on Firefox",
            runAt: "2026-12-02T03:04:05.000Z",
          },
        ],
      },
    });
    // The issue page's own check: a project the scope can't see is not found.
    await expect(
      issuesTestRuns.listIssueTestRunsFor(scopeOf(null), ISSUE_ID)
    ).rejects.toMatchObject({ status: 404 });
  });

  it("reacts to a comment for a viewer, without an approval or a notification", async () => {
    state.rows.issue_comments = [{ issueId: ISSUE_ID, projectId: PROJECT_ID }];
    state.rows.issue_comment_reactions = [
      {
        commentId: COMMENT_ID,
        emoji: "👍",
        userId: USER_ID,
        userName: "Ada",
        displayName: null,
      },
    ];
    await expect(
      runAgentAction(caller(viewer), "issues.addReaction", {
        key: "ACME-12",
        commentId: COMMENT_ID,
        emoji: "👍",
      })
    ).resolves.toEqual({
      status: "ok",
      output: {
        issue: "ACME-12",
        commentId: COMMENT_ID,
        reactions: [{ emoji: "👍", count: 1, mine: true, names: ["Ada"] }],
      },
    });
    expect(state.inserted).toEqual([
      {
        table: "issue_comment_reactions",
        values: { commentId: COMMENT_ID, userId: USER_ID, emoji: "👍" },
      },
    ]);
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("asks an approval before deleting a comment, and refuses someone else's", async () => {
    state.rows.issue_comments = [
      {
        id: COMMENT_ID,
        issueId: ISSUE_ID,
        projectId: PROJECT_ID,
        authorId: "0197f3a0-1b2c-7def-8000-0123456789a1",
        deletedAt: null,
        jiraCommentId: null,
        jiraIssueId: null,
      },
    ];
    await expect(
      runAgentAction(caller(engineer), "issues.deleteComment", {
        key: "ACME-12",
        commentId: COMMENT_ID,
      })
    ).resolves.toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["irreversible"], strong: false })
    );
    expect(state.deleted).toEqual([]);

    approvals.consumeApproval.mockResolvedValueOnce({
      status: "consumed",
      id: "approval-7",
    });
    await expect(
      runAgentAction(caller(engineer), "issues.deleteComment", {
        key: "ACME-12",
        commentId: COMMENT_ID,
      })
    ).resolves.toMatchObject({ status: "refused", code: "commentNotAuthor" });
    expect(state.deleted).toEqual([]);
  });

  it("edits the person's own comment without an approval", async () => {
    state.rows.issue_comments = [
      {
        id: COMMENT_ID,
        issueId: ISSUE_ID,
        projectId: PROJECT_ID,
        authorId: USER_ID,
        body: "Old wording",
        createdAt: new Date("2026-12-01T00:00:00Z"),
        editedAt: null,
        deletedAt: null,
        jiraCommentId: null,
        jiraIssueId: null,
      },
    ];
    await expect(
      runAgentAction(caller(engineer), "issues.updateComment", {
        key: "ACME-12",
        commentId: COMMENT_ID,
        body: "New wording",
      })
    ).resolves.toMatchObject({
      status: "ok",
      output: { issue: "ACME-12", commentId: COMMENT_ID },
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it.each([
    ["cut at get_issue's 4 KB", "x".repeat(5000)],
    ["with a redacted line", "Steps\npassword=hunter2"],
  ])(
    "refuses to rewrite a comment get_issue showed %s, coded commentBodyIncomplete",
    async (_case, body) => {
      state.rows.issue_comments = [
        {
          id: COMMENT_ID,
          issueId: ISSUE_ID,
          projectId: PROJECT_ID,
          authorId: USER_ID,
          body,
          createdAt: new Date("2026-12-01T00:00:00Z"),
          editedAt: null,
          deletedAt: null,
          jiraCommentId: null,
          jiraIssueId: null,
        },
      ];
      await expect(
        runAgentAction(caller(engineer), "issues.updateComment", {
          key: "ACME-12",
          commentId: COMMENT_ID,
          body: "Shorter wording",
        })
      ).resolves.toMatchObject({
        status: "refused",
        code: "commentBodyIncomplete",
      });
    }
  );

  it.each([
    ["issues.removeReaction", "abc"],
    ["issues.addReaction", ""],
    ["issues.addReaction", "👍".repeat(40)],
  ])(
    "%s refuses %j, coded invalidEmoji (not an input error)",
    async (id, emoji) => {
      state.rows.issue_comments = [
        { issueId: ISSUE_ID, projectId: PROJECT_ID },
      ];
      await expect(
        runAgentAction(caller(viewer), id, {
          key: "ACME-12",
          commentId: COMMENT_ID,
          emoji,
        })
      ).resolves.toMatchObject({ status: "refused", code: "invalidEmoji" });
    }
  );

  it("sets a status without an approval", async () => {
    state.rows.issues = [issueRow({ status: "resolved" })];
    await expect(
      runAgentAction(caller(qa), "issues.setStatus", {
        key: "ACME-12",
        status: "resolved",
      })
    ).resolves.toMatchObject({
      status: "ok",
      output: { key: "ACME-12", status: "resolved" },
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("saves a view for a person without projects", async () => {
    await expect(
      runAgentAction(caller(staff), "savedViews.create", {
        name: "Open bugs",
        filters: { status: "open", ignored: "x" },
      })
    ).resolves.toMatchObject({ status: "ok" });
    // Only the issues page's filter keys are kept.
    expect(state.inserted[0]?.values).toMatchObject({
      params: { status: "open" },
    });
  });

  it("deletes a view only when its id and name match the person's own", async () => {
    state.rows.saved_views = [
      { id: VIEW_ID, userId: USER_ID, name: "Mine", params: {} },
    ];
    approvals.consumeApproval.mockResolvedValue({
      status: "consumed",
      id: "approval-7",
    });
    await expect(
      runAgentAction(caller(staff), "savedViews.delete", {
        id: VIEW_ID,
        name: "Theirs",
      })
    ).resolves.toMatchObject({ status: "refused", code: "savedViewNotFound" });
    expect(state.deleted).toEqual([]);
    await expect(
      runAgentAction(caller(staff), "savedViews.delete", {
        id: VIEW_ID,
        name: "Mine",
      })
    ).resolves.toEqual({ status: "ok", output: { deleted: "Mine" } });
  });

  it("refuses a bulk delete with one issue of a project the person may not delete in, before any approval", async () => {
    state.rows.issues = [
      issueRow(),
      issueRow({ id: ISSUE_3_ID, projectId: PROJECT_2_ID, number: 3 }),
    ];
    const mixed = {
      ...engineer,
      projectRoles: { [PROJECT_ID]: "engineer", [PROJECT_2_ID]: "qa" },
    } as AccessScope;
    await expect(
      runAgentAction(caller(mixed), "issues.bulkDelete", {
        keys: ["ACME-12", "BETA-3"],
      })
    ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.deleted).toEqual([]);
  });

  describe("the Jira link (org integration:manage with a strong sign-in, as the UI's card)", () => {
    const linkInput = {
      project: "ACME",
      connection: "ACME Jira",
      jiraProjectKey: "KST",
    };
    const approved = () => {
      approvals.consumeApproval.mockResolvedValueOnce({
        status: "consumed",
        id: "approval-7",
      });
      consumed.consumedApproval.mockResolvedValueOnce({ strong: true });
    };

    beforeEach(() => {
      state.rows.jira_connections = [
        { id: CONNECTION_ID, name: "ACME Jira", apiToken: SECRET },
      ];
    });

    it.each([
      "jira.get",
      "jira.link",
      "jira.unlink",
      "jira.sync",
      "jira.refreshStatusMap",
    ])("%s refuses an engineer without integration:manage", async (id) => {
      const input = id === "jira.link" ? linkInput : { project: "ACME" };
      await expect(
        runAgentAction(caller(engineer), id, input)
      ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
      expect(approvals.requestApproval).not.toHaveBeenCalled();
      expect(jira.getProject).not.toHaveBeenCalled();
      expect(state.activity).toEqual([]);
    });

    it("asks an admin a strong approval, then links on it", async () => {
      await expect(
        runAgentAction(caller(admin), "jira.link", linkInput)
      ).resolves.toMatchObject({ status: "approvalRequired" });
      expect(approvals.requestApproval).toHaveBeenCalledWith(
        expect.objectContaining({ reasons: ["strong"], strong: true })
      );
      approved();
      const linked = await runAgentAction(
        caller(admin),
        "jira.link",
        linkInput
      );
      expect(linked).toMatchObject({ status: "ok" });
      expect(JSON.stringify(linked)).not.toContain(SECRET);
      expect(state.activity).toEqual([
        expect.objectContaining({
          action: "jiraLink.saved",
          data: expect.objectContaining({ approvalId: "approval-7" }),
        }),
      ]);
    });

    it("refuses a weak approval as a weak sign-in", async () => {
      approvals.consumeApproval.mockResolvedValueOnce({
        status: "consumed",
        id: "approval-7",
      });
      consumed.consumedApproval.mockResolvedValueOnce({ strong: false });
      await expect(
        runAgentAction(caller(admin), "jira.sync", { project: "ACME" })
      ).resolves.toMatchObject({
        status: "refused",
        code: "strong_sign_in_required",
      });
      expect(state.activity).toEqual([]);
    });

    it("refuses an unknown site name as it refuses no permission", async () => {
      approved();
      const unknown = await runAgentAction(caller(admin), "jira.link", {
        ...linkInput,
        connection: "Nope",
      });
      expect(unknown).toMatchObject({ status: "refused", code: "forbidden" });
      expect(JSON.stringify(unknown)).not.toContain("ACME Jira");
    });

    it("reads the link for an admin without its credentials", async () => {
      state.rows.jira_project_links = [
        {
          link: {
            projectId: PROJECT_ID,
            jiraProjectKey: "KST",
            jqlFilter: null,
            enabled: true,
            pushEnabled: false,
            lastSyncedAt: null,
            lastError: null,
          },
          connection: {
            id: CONNECTION_ID,
            name: "ACME Jira",
            baseUrl: "https://acme.example.com",
          },
        },
      ];
      const read = await runAgentAction(caller(admin), "jira.get", {
        project: "ACME",
      });
      expect(read).toMatchObject({
        status: "ok",
        output: {
          link: expect.objectContaining({
            connection: "ACME Jira",
            jiraProject: "KST",
            enabled: true,
          }),
        },
      });
      expect(JSON.stringify(read)).not.toContain(SECRET);
    });

    it("get_jira_link answers total, stored and running", async () => {
      state.rows.jira_project_links = [
        {
          link: { jiraProjectKey: "KST", enabled: true, pushEnabled: false },
          connection: { name: "ACME Jira" },
        },
      ];
      state.rows.issue_jira_attachments = [{ total: 5, stored: 3 }];
      jobs.jiraWorkPending.mockResolvedValueOnce(true);
      await expect(
        runAgentAction(caller(admin), "jira.get", { project: "ACME" })
      ).resolves.toMatchObject({
        status: "ok",
        output: {
          link: { attachments: { total: 5, stored: 3, running: true } },
        },
      });
    });
  });

  it("reads an attachment as text through the filters", async () => {
    state.rows.issue_attachments = [
      {
        id: ATTACHMENT_ID,
        issueId: ISSUE_ID,
        filename: "notes.txt",
        mime: "text/plain",
        sizeBytes: 42,
        storageKey: "k",
        createdAt: new Date(0),
      },
    ];
    storage.getObjectBytes.mockResolvedValueOnce(
      new TextEncoder().encode(
        `api_key: ${SECRET}\nmail ops@example.com about it`
      )
    );
    const read = await runAgentAction(caller(viewer), "attachments.readText", {
      key: "ACME-12",
      attachmentId: ATTACHMENT_ID,
    });
    expect(read).toMatchObject({ status: "ok" });
    expect(JSON.stringify(read)).not.toContain(SECRET);
    expect(JSON.stringify(read)).not.toContain("ops@example.com");
  });
});

describe("every refusal code the action areas throw", () => {
  it("has a message in all 5 locales", () => {
    const files = [
      ...readdirSync("lib/actions/areas").map((f) => `lib/actions/areas/${f}`),
      // The attachment read is the agents' only: its codes are theirs.
      "server/services/issue-attachments.ts",
    ];
    const codes = new Set<string>();
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const pattern of [
        /new CodedHTTPException\(\s*\d+,\s*"(\w+)"/g,
        /unknownName\(\s*"(\w+)"/g,
        /new ToolRefusal\(\s*"(\w+)"/g,
      ]) {
        for (const match of source.matchAll(pattern)) codes.add(match[1] ?? "");
      }
    }
    expect(codes.size).toBeGreaterThan(5);
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { actionErrors: Record<string, string> };
      for (const code of codes) {
        expect(messages.actionErrors[code], `${locale} ${code}`).toMatch(/\S/);
      }
    }
  });
});
