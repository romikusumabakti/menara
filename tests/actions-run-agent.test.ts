import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import { canonicalInputHash } from "@/lib/actions/input-hash";
import type {
  ActionContext,
  ActionDefinition,
  ActionVia,
  EnvironmentKind,
} from "@/lib/actions/types";
import type { OrgRole, ProjectPermissions } from "@/lib/permissions";
import { CodedHTTPException } from "@/server/errors";

// The agent runner (spec Goals 1, 3, 5): one path every agent call takes —
// the action, its channel, its input, the person's permission, the agent
// environment rule, the approval (consumed before a new one is asked for),
// the core, then the output filter. The approval store is an in-memory fake
// with the real store's answers (tests/approvals-scratch covers its SQL).

type Row = {
  id: string;
  userId: string;
  channel: string;
  bindingKey: string;
  actionId: string;
  inputHash: string;
  status: "pending" | "approved" | "denied" | "expired" | "consumed";
  reasons: string[];
  strong: boolean;
  environmentId: string | null;
};

const rows: Row[] = [];
let nextId = 1;
const matches = (
  row: Row,
  b: Omit<Row, "id" | "status" | "reasons" | "strong" | "environmentId">
) =>
  row.userId === b.userId &&
  row.channel === b.channel &&
  row.bindingKey === b.bindingKey &&
  row.actionId === b.actionId &&
  row.inputHash === b.inputHash;

const requestApproval = vi.fn(
  async (input: {
    scope: AccessScope;
    via: ActionVia;
    action: ActionDefinition;
    inputHash: string;
    reasons: string[];
    strong: boolean;
    environmentId?: string;
  }) => {
    const bindingKey =
      input.via.channel === "mcp"
        ? (input.via.clientId as string)
        : (input.via.conversationId as string);
    const binding = {
      userId: input.scope.userId,
      channel: input.via.channel,
      bindingKey,
      actionId: input.action.id,
      inputHash: input.inputHash,
    };
    const open = rows.find(
      (row) =>
        matches(row, binding) &&
        (row.status === "pending" || row.status === "approved")
    );
    const expiresAt = new Date("2026-12-07T10:10:00Z");
    if (open) {
      return {
        id: open.id,
        url: `https://ops.example.com/approvals/${open.id}`,
        expiresAt,
        reused: true,
      };
    }
    const id = `approval-${nextId++}`;
    rows.push({
      id,
      ...binding,
      status: "pending",
      reasons: input.reasons,
      strong: input.strong,
      environmentId: input.environmentId ?? null,
    });
    return {
      id,
      url: `https://ops.example.com/approvals/${id}`,
      expiresAt,
      reused: false,
    };
  }
);

const consumeApproval = vi.fn(
  async (
    binding: {
      userId: string;
      channel: string;
      bindingKey: string;
      actionId: string;
      inputHash: string;
    },
    reasons: readonly string[]
  ) => {
    const approved = rows.find(
      (row) => matches(row, binding) && row.status === "approved"
    );
    // An approval covers the reasons it was asked for, no more.
    if (approved && !reasons.every((r) => approved.reasons.includes(r))) {
      approved.status = "expired";
      return { status: "stale" as const, id: approved.id };
    }
    if (approved) {
      approved.status = "consumed";
      return { status: "consumed" as const, id: approved.id };
    }
    const latest = rows.filter((row) => matches(row, binding)).at(-1);
    if (
      !latest ||
      latest.status === "consumed" ||
      !reasons.every((r) => latest.reasons.includes(r))
    )
      return { status: "none" as const };
    return {
      status: latest.status as "pending" | "denied" | "expired",
      id: latest.id,
    };
  }
);

// No session and no auth server: the runner works on a scope.
vi.mock("@/lib/auth-session", () => ({ requireSession: vi.fn() }));

vi.mock("@/lib/approvals/store", () => ({ requestApproval, consumeApproval }));

// The project pre-check (Ruling 2) reads the target's project from the
// database; the fake knows the environments' projects and decides like
// requireProjectPermissionIn (missing or invisible → 404, refused → 403).
const ENV_PROJECT: Record<string, string> = {
  "env-dev": "project-a",
  "env-demo": "project-a",
  "env-prod": "project-a",
  "env-other": "project-b",
};
vi.mock("@/lib/access-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/access-scope")>();
  const { canProject } = await import("@/lib/permissions");
  return {
    ...actual,
    requireProjectPermissionIn: async (
      scope: AccessScope,
      target: { environmentId?: string; projectId?: string },
      perms: ProjectPermissions
    ) => {
      const projectId =
        target.projectId ?? ENV_PROJECT[target.environmentId ?? ""] ?? null;
      const role = projectId ? scope.projectRoles[projectId] : undefined;
      if (!projectId || !role) {
        throw new HTTPException(404, { message: "Not Found" });
      }
      if (!canProject(role, perms)) throw new actual.ForbiddenError();
      return { role, projectId };
    },
  };
});

const { runAgentAction } = await import("@/lib/actions/run-agent");
const { registerActions } = await import("@/lib/actions/registry");

function scope(
  orgRole: OrgRole,
  projectRoles: AccessScope["projectRoles"] = { "project-a": "engineer" }
): AccessScope {
  return {
    userId: "user-1",
    orgRole,
    projectRoles,
    seesAllProjects: orgRole === "admin" || orgRole === "infra",
  };
}

const mcpCaller = (s: AccessScope) => ({
  scope: s,
  via: { channel: "mcp" as const, client: "ACME Agent", clientId: "client-1" },
  bindingKey: "client-1",
});
const assistantCaller = (s: AccessScope) => ({
  scope: s,
  via: { channel: "assistant" as const, conversationId: "conversation-1" },
  bindingKey: "conversation-1",
});

const KINDS: Record<string, EnvironmentKind | null> = {
  "env-dev": "dev",
  "env-demo": "demo",
  "env-prod": "prod",
  "env-other": "dev",
};

const deployRun = vi.fn(
  async (
    _scope: AccessScope,
    input: { environment: string },
    _ctx: ActionContext
  ) => ({
    deployId: "deploy-1",
    environment: input.environment,
  })
);

const deploy = defineAction({
  id: "deploy.start",
  area: "deploys",
  titleKey: "actions.deploy",
  description: "Deploys an environment.",
  input: z.object({ environment: z.string() }),
  permission: { project: { deploy: ["run"] } },
  strong: false,
  environment: "agentRule",
  risk: "write",
  mcpName: "deploy",
  environmentOf: async (input) =>
    input.environment in KINDS
      ? { id: input.environment, kind: KINDS[input.environment] ?? null }
      : null,
  summary: (input) => ({
    titleKey: "actions.deploy",
    params: { environment: input.environment },
  }),
  run: deployRun,
});

const chatOnly = defineAction({
  id: "assistant.readUpload",
  area: "assistant",
  titleKey: "actions.readUpload",
  description: "Reads a chat upload.",
  input: z.object({}),
  permission: { project: { project: ["read"] } },
  strong: false,
  environment: "none",
  risk: "read",
  channels: ["assistant"],
  channelReason: "Uploads belong to an Assistant conversation.",
  projectOf: async () => null,
  summary: () => ({ titleKey: "actions.readUpload", params: {} }),
  run: async () => ({ ok: true }),
});

const readLogs = defineAction({
  id: "service.readLogs",
  area: "services",
  titleKey: "actions.readLogs",
  description: "Reads a service log.",
  input: z.object({}),
  permission: { project: { project: ["read"] } },
  strong: false,
  environment: "none",
  risk: "read",
  outputFilter: { secretLines: ["log", "lines"], pii: ["log", "author"] },
  projectOf: async () => null,
  summary: () => ({ titleKey: "actions.readLogs", params: {} }),
  run: async () => ({
    id: "DB_PASSWORD=not-a-filtered-field",
    log: "starting\nDB_PASSWORD=s3cr3t-value-123\nmail jane@example.com",
    nested: {
      lines: ["ok", "API_TOKEN=abcdef0123456789abcdef"],
      author: "jane@example.com",
      count: 3,
    },
    note: "jane@example.com",
  }),
});

const failing = defineAction({
  id: "deploy.failing",
  area: "deploys",
  titleKey: "actions.failing",
  description: "Fails.",
  input: z.object({ kind: z.enum(["coded", "plain", "unknown"]) }),
  permission: { project: { project: ["read"] } },
  strong: false,
  environment: "none",
  risk: "read",
  projectOf: async () => null,
  summary: () => ({ titleKey: "actions.failing", params: {} }),
  run: async (_scope, input) => {
    if (input.kind === "coded") {
      throw new CodedHTTPException(409, "deployLocked", "Locked", {
        lockedBy: "user-2",
      });
    }
    if (input.kind === "plain")
      throw new HTTPException(403, { message: "Forbidden" });
    throw new Error("boom");
  },
});

const deleteIssue = defineAction({
  id: "issue.delete",
  area: "issues",
  titleKey: "actions.deleteIssue",
  description: "Deletes an issue.",
  input: z.object({ projectId: z.string() }),
  permission: { project: { issue: ["delete"] } },
  strong: false,
  environment: "none",
  risk: "destructive",
  projectOf: async (input) =>
    input.projectId === "missing" ? null : { projectId: input.projectId },
  summary: () => ({ titleKey: "actions.deleteIssue", params: {} }),
  run: async () => ({ deleted: true }),
});

const manageServers = defineAction({
  id: "server.update",
  area: "servers",
  titleKey: "actions.updateServer",
  description: "Updates a server.",
  input: z.object({}),
  permission: { org: { server: ["manage"] } },
  strong: false,
  environment: "none",
  risk: "write",
  summary: () => ({ titleKey: "actions.updateServer", params: {} }),
  run: async () => ({ updated: true }),
});

registerActions([
  deploy,
  chatOnly,
  readLogs,
  failing,
  deleteIssue,
  manageServers,
]);
const run = runAgentAction;

beforeEach(() => {
  rows.length = 0;
  nextId = 1;
  vi.clearAllMocks();
});

const approve = (id: string) => {
  const row = rows.find((r) => r.id === id);
  if (!row) throw new Error(`no row ${id}`);
  row.status = "approved";
};

describe("runAgentAction: before the core", () => {
  it("refuses an unknown action", async () => {
    expect(await run(mcpCaller(scope("engineer")), "nope.nothing", {})).toEqual(
      {
        status: "refused",
        code: "actionNotFound",
        params: { name: "nope.nothing" },
        message: "Unknown action",
      }
    );
  });

  it("treats an action restricted to the Assistant as unknown over MCP", async () => {
    expect(
      await run(mcpCaller(scope("engineer")), "assistant.readUpload", {})
    ).toEqual({
      status: "refused",
      code: "actionNotFound",
      params: { name: "assistant.readUpload" },
      message: expect.any(String),
    });
    expect(
      await run(assistantCaller(scope("engineer")), "assistant.readUpload", {})
    ).toEqual({
      status: "ok",
      output: { ok: true },
    });
  });

  it("refuses invalid input with a code and the issues, without running", async () => {
    const result = await run(mcpCaller(scope("engineer")), "deploy.start", {
      environment: 42,
    });
    expect(result).toMatchObject({ status: "refused", code: "invalidInput" });
    if (result.status !== "refused") throw new Error("unreachable");
    expect(result.params.issues).toEqual([
      { path: "environment", message: expect.any(String) },
    ]);
    expect(deployRun).not.toHaveBeenCalled();
  });

  it("refuses a non-admin's write on prod before the core, asking nothing", async () => {
    expect(
      await run(mcpCaller(scope("engineer")), "deploy.start", {
        environment: "env-prod",
      })
    ).toEqual({
      status: "refused",
      code: "agentEnvironmentReadOnly",
      params: { kind: "prod" },
      message: expect.any(String),
    });
    expect(deployRun).not.toHaveBeenCalled();
    expect(requestApproval).not.toHaveBeenCalled();
    expect(consumeApproval).not.toHaveBeenCalled();
  });

  it.each(["engineer", "admin"] as const)(
    "refuses an environment that does not resolve as not found (%s), asking nothing",
    async (role) => {
      expect(
        await run(mcpCaller(scope(role)), "deploy.start", {
          environment: "env-missing",
        })
      ).toEqual({
        status: "refused",
        code: "notFound",
        params: {},
        message: "Not Found",
      });
      expect(consumeApproval).not.toHaveBeenCalled();
      expect(requestApproval).not.toHaveBeenCalled();
      expect(deployRun).not.toHaveBeenCalled();
    }
  );

  it("refuses without an approval row when the person may not do it on the target's project (Ruling 2)", async () => {
    // A viewer on project-a may not deploy; the demo deploy would ask.
    const viewer = scope("engineer", { "project-a": "viewer" });
    expect(
      await run(mcpCaller(viewer), "deploy.start", { environment: "env-demo" })
    ).toMatchObject({
      status: "refused",
      code: "forbidden",
    });
    // An invisible project answers not found.
    expect(
      await run(mcpCaller(scope("engineer")), "deploy.start", {
        environment: "env-other",
      })
    ).toMatchObject({
      status: "refused",
      code: "notFound",
    });
    // A declared project target is checked the same way.
    expect(
      await run(mcpCaller(viewer), "issue.delete", { projectId: "project-a" })
    ).toMatchObject({
      status: "refused",
      code: "forbidden",
    });
    // A write whose project does not resolve is not found, unasked.
    expect(
      await run(mcpCaller(scope("admin")), "issue.delete", {
        projectId: "missing",
      })
    ).toEqual({
      status: "refused",
      code: "notFound",
      params: {},
      message: "Not Found",
    });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(deployRun).not.toHaveBeenCalled();
  });

  it("leaves a read to its core: no pre-check, even without visible projects (Ruling 12)", async () => {
    // Staff see no project: the read's core answers (empty), not a refusal.
    const staff = scope("staff", {});
    expect(await run(mcpCaller(staff), "service.readLogs", {})).toMatchObject({
      status: "ok",
    });
    // A write is still pre-checked for the same person.
    expect(
      await run(mcpCaller(staff), "issue.delete", { projectId: "project-a" })
    ).toMatchObject({ status: "refused" });
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("pre-checks an org permission on the job role", async () => {
    expect(
      await run(mcpCaller(scope("qa")), "server.update", {})
    ).toMatchObject({
      status: "refused",
      code: "forbidden",
    });
  });

  it("refuses a caller whose binding key is not its client or conversation", async () => {
    await expect(
      run(
        { ...mcpCaller(scope("engineer")), bindingKey: "client-2" },
        "deploy.start",
        { environment: "env-dev" }
      )
    ).rejects.toThrow(/binding/i);
  });
});

describe("runAgentAction: approvals", () => {
  it("runs a dev deploy at once, without touching approvals", async () => {
    expect(
      await run(mcpCaller(scope("engineer")), "deploy.start", {
        environment: "env-dev",
      })
    ).toEqual({
      status: "ok",
      output: { deployId: "deploy-1", environment: "env-dev" },
    });
    expect(consumeApproval).not.toHaveBeenCalled();
    expect(requestApproval).not.toHaveBeenCalled();
    expect(deployRun.mock.calls[0]?.[2]).toEqual({
      via: { channel: "mcp", client: "ACME Agent", clientId: "client-1" },
      approvalId: undefined,
      signal: undefined,
      // Ruling 11: the environment the rule checked, to act on.
      environment: { id: "env-dev", kind: "dev" },
    });
  });

  it("asks for a demo deploy, then runs the approved retry once with the approval id", async () => {
    const caller = mcpCaller(scope("engineer"));
    const first = await run(caller, "deploy.start", {
      environment: "env-demo",
    });
    expect(first).toEqual({
      status: "approvalRequired",
      approvalId: "approval-1",
      url: "https://ops.example.com/approvals/approval-1",
      expiresAt: new Date("2026-12-07T10:10:00Z"),
    });
    expect(consumeApproval.mock.invocationCallOrder[0]).toBeLessThan(
      requestApproval.mock.invocationCallOrder[0] ?? 0
    );
    expect(requestApproval.mock.calls[0]?.[0]).toMatchObject({
      reasons: ["demo"],
      strong: false,
      environmentId: "env-demo",
      input: { environment: "env-demo" },
    });

    // Asked again while pending: the same approval, no second row.
    expect(
      await run(caller, "deploy.start", { environment: "env-demo" })
    ).toMatchObject({
      status: "approvalRequired",
      approvalId: "approval-1",
    });
    expect(rows).toHaveLength(1);
    expect(deployRun).not.toHaveBeenCalled();

    approve("approval-1");
    const signal = new AbortController().signal;
    expect(
      await run(caller, "deploy.start", { environment: "env-demo" }, { signal })
    ).toMatchObject({
      status: "ok",
    });
    expect(deployRun).toHaveBeenCalledTimes(1);
    expect(deployRun.mock.calls[0]?.[2]).toEqual({
      via: caller.via,
      approvalId: "approval-1",
      // The proof a core checks against the store: this call's action and
      // input hash (lib/approvals/consumed).
      approval: {
        id: "approval-1",
        actionId: "deploy.start",
        inputHash: canonicalInputHash("deploy.start", {
          environment: "env-demo",
        }),
      },
      signal,
      environment: { id: "env-demo", kind: "demo" },
    });

    // The approval was used: the next identical call asks afresh.
    expect(
      await run(caller, "deploy.start", { environment: "env-demo" })
    ).toMatchObject({
      status: "approvalRequired",
      approvalId: "approval-2",
    });
    expect(deployRun).toHaveBeenCalledTimes(1);
  });

  it("binds the approval to the input: a changed value asks anew", async () => {
    const caller = mcpCaller(scope("admin"));
    await run(caller, "deploy.start", { environment: "env-demo" });
    approve("approval-1");
    expect(
      await run(caller, "deploy.start", { environment: "env-prod" })
    ).toMatchObject({
      status: "approvalRequired",
      approvalId: "approval-2",
    });
    expect(requestApproval.mock.calls[1]?.[0]).toMatchObject({
      reasons: ["elevated"],
    });
    expect(deployRun).not.toHaveBeenCalled();
  });

  it("refuses a denied call and an expired one", async () => {
    const caller = mcpCaller(scope("engineer"));
    await run(caller, "deploy.start", { environment: "env-demo" });
    (rows[0] as Row).status = "denied";
    expect(
      await run(caller, "deploy.start", { environment: "env-demo" })
    ).toEqual({
      status: "refused",
      code: "approvalDenied",
      params: { approvalId: "approval-1" },
      message: expect.any(String),
    });
    (rows[0] as Row).status = "expired";
    expect(
      await run(caller, "deploy.start", { environment: "env-demo" })
    ).toEqual({
      status: "refused",
      code: "approvalExpired",
      params: { approvalId: "approval-1" },
      message: expect.any(String),
    });
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(deployRun).not.toHaveBeenCalled();
  });

  it("an Assistant continuation consumes its decided approval and never opens another", async () => {
    const caller = assistantCaller(scope("engineer"));
    const asked = await run(caller, "deploy.start", {
      environment: "env-demo",
    });
    expect(asked).toMatchObject({
      status: "approvalRequired",
      approvalId: "approval-1",
    });

    approve("approval-1");
    expect(
      await run(
        caller,
        "deploy.start",
        { environment: "env-demo" },
        { preApproved: "approval-1" }
      )
    ).toMatchObject({ status: "ok" });
    expect(deployRun.mock.calls[0]?.[2]).toMatchObject({
      approvalId: "approval-1",
    });

    // Replayed: already used, nothing new is asked.
    expect(
      await run(
        caller,
        "deploy.start",
        { environment: "env-demo" },
        { preApproved: "approval-1" }
      )
    ).toEqual({
      status: "refused",
      code: "approvalAlreadyUsed",
      params: { approvalId: "approval-1" },
      message: expect.any(String),
    });
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(deployRun).toHaveBeenCalledTimes(1);
  });

  it("refuses an approval given before the environment became production; nothing runs", async () => {
    const caller = mcpCaller(scope("admin"));
    const asked = await run(caller, "deploy.start", {
      environment: "env-demo",
    });
    expect(asked).toMatchObject({ status: "approvalRequired" });
    expect(rows[0]?.reasons).toEqual(["demo"]);
    approve("approval-1");
    KINDS["env-demo"] = "prod";
    try {
      expect(
        await run(caller, "deploy.start", { environment: "env-demo" })
      ).toEqual({
        status: "refused",
        code: "approvalStale",
        params: { approvalId: "approval-1" },
        message: expect.any(String),
      });
      expect(consumeApproval).toHaveBeenLastCalledWith(expect.anything(), [
        "elevated",
      ]);
      expect(deployRun).not.toHaveBeenCalled();
      // The next call asks afresh, with the reasons it has now.
      expect(
        await run(caller, "deploy.start", { environment: "env-demo" })
      ).toMatchObject({ status: "approvalRequired", approvalId: "approval-2" });
      expect(rows[1]?.reasons).toEqual(["elevated"]);
    } finally {
      KINDS["env-demo"] = "demo";
    }
  });

  it("an Assistant continuation naming another approval than the one consumed is refused", async () => {
    const caller = assistantCaller(scope("engineer"));
    await run(caller, "deploy.start", { environment: "env-demo" });
    approve("approval-1");
    expect(
      await run(
        caller,
        "deploy.start",
        { environment: "env-demo" },
        { preApproved: "approval-9" }
      )
    ).toEqual({
      status: "refused",
      code: "approvalMismatch",
      params: { approvalId: "approval-9" },
      message: expect.any(String),
    });
    expect(deployRun).not.toHaveBeenCalled();
  });
});

describe("runAgentAction: the core's answer", () => {
  it("redacts secret lines and personal data in the declared free-text fields only", async () => {
    const result = await run(
      mcpCaller(scope("engineer")),
      "service.readLogs",
      {}
    );
    if (result.status !== "ok")
      throw new Error(`expected ok, got ${result.status}`);
    const output = result.output as {
      id: string;
      log: string;
      nested: { lines: string[]; author: string; count: number };
      note: string;
    };
    expect(output.log).not.toContain("s3cr3t");
    expect(output.log).not.toContain("jane@example.com");
    expect(output.log.split("\n")[0]).toBe("starting");
    expect(output.nested.lines[0]).toBe("ok");
    expect(output.nested.lines[1]).not.toContain("abcdef0123456789");
    expect(output.nested.author).not.toContain("jane@example.com");
    expect(output.nested.count).toBe(3);
    // Undeclared fields stay exactly as the core returned them.
    expect(output.id).toBe("DB_PASSWORD=not-a-filtered-field");
    expect(output.note).toBe("jane@example.com");
  });

  it("answers a coded refusal of the core with its code and params", async () => {
    expect(
      await run(mcpCaller(scope("engineer")), "deploy.failing", {
        kind: "coded",
      })
    ).toEqual({
      status: "refused",
      code: "deployLocked",
      params: { lockedBy: "user-2" },
      message: expect.any(String),
    });
    expect(
      await run(mcpCaller(scope("engineer")), "deploy.failing", {
        kind: "plain",
      })
    ).toEqual({
      status: "refused",
      code: "forbidden",
      params: {},
      message: expect.any(String),
    });
  });

  it("lets an unexpected failure through to the adapter", async () => {
    await expect(
      run(mcpCaller(scope("engineer")), "deploy.failing", { kind: "unknown" })
    ).rejects.toThrow("boom");
  });
});
