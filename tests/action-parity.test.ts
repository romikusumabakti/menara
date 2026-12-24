import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { createSpreadsheetCalls } from "@/lib/assistant/tools/spreadsheets";
import { createUploadReading } from "@/lib/assistant/upload-reader";
import type { AssistantViewer } from "@/lib/assistant/viewer";
import type { McpCaller } from "@/lib/mcp/gate";
import {
  ORG_ROLES,
  type OrgRole,
  projectRoleForOrgRole,
} from "@/lib/permissions";

// Agent parity (spec Goal 3): every route of the app is either the UI side
// of a registered action (lib/actions/route-map) or excluded with a reason
// (lib/actions/exclusions); the MCP and Assistant adapters expose the same
// actions to every role; every action has a title in every locale. The
// route list is the production app's own (`app.routes`), so a new route
// fails here until it is mapped or excluded.

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: async () => {},
        onConflictDoUpdate: async () => {},
        returning: async () => [],
      }),
    }),
    select: () => ({
      from: () => {
        const query = {
          where: () => query,
          limit: () => query,
          // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve([]).then(resolve),
        };
        return query;
      },
    }),
  },
  pgClient: vi.fn(),
}));

const { app } = await import("@/server/app");
const { listActions } = await import("@/lib/actions/registry");
const { routeActionMap } = await import("@/lib/actions/route-map");
const { adapterToolExclusions, exclusionFor, routeExclusions } = await import(
  "@/lib/actions/exclusions"
);
const { registerActionTools } = await import("@/lib/mcp/action-tools");
const { assistantToolName, buildTools } = await import(
  "@/lib/assistant/action-tools"
);
const { DATA_READ_TOOLS, toolLabelKey } = await import(
  "@/web/components/assistant/message-sources"
);
const { createDataTurn } = await import("@/lib/assistant/tools/data");

/** Handler routes as "METHOD /path", once each; middleware (ALL) left out. */
function routeKeys(routes: readonly { method: string; path: string }[]) {
  const keys = routes
    .filter((route) => route.method !== "ALL")
    .map((route) => `${route.method} ${route.path}`);
  return [...new Set(keys)].sort();
}

/** Every handler route of the app. */
const appRoutes = (): string[] => routeKeys(app.routes);

/** The routes neither mapped to an action nor excluded. */
const unmappedOf = (keys: readonly string[]): string[] =>
  keys.filter((key) => !(key in routeActionMap) && !exclusionFor(key));

const actionIds = new Set<string>(listActions().map((def) => def.id));

describe("route parity", () => {
  it("finds the app's routes", () => {
    expect(appRoutes().length).toBeGreaterThan(100);
  });

  it("maps or excludes every route", () => {
    expect(unmappedOf(appRoutes())).toEqual([]);
  });

  it("flags a new route until it is mapped or excluded, never middleware", () => {
    const probe = new Hono()
      .use("/api/widgets/*", async (_c, next) => next())
      .get("/api/widgets", (c) => c.json([]))
      .get("/api/widgets", (c) => c.json([]))
      .post("/api/widgets/:id/shred", (c) => c.json({}))
      .post("/api/issues/create-issue", (c) => c.json({}));
    expect(unmappedOf(routeKeys(probe.routes))).toEqual([
      "GET /api/widgets",
      "POST /api/widgets/:id/shred",
    ]);
  });

  it("maps a route to a registered action, never also excluding it", () => {
    const routes = new Set(appRoutes());
    for (const [key, actionId] of Object.entries(routeActionMap)) {
      expect(routes.has(key), `${key} is not a route`).toBe(true);
      expect(actionIds.has(actionId), `${key} → ${actionId}`).toBe(true);
      expect(exclusionFor(key), `${key} is mapped and excluded`).toBe(
        undefined
      );
    }
  });

  it("gives every exclusion a reason and a route it matches", () => {
    const routes = appRoutes();
    const keys = routeExclusions.map((e) => `${e.method} ${e.path}`);
    expect(new Set(keys).size, "duplicate exclusions").toBe(keys.length);
    for (const exclusion of routeExclusions) {
      expect(exclusion.reason.trim().length, exclusion.path).toBeGreaterThan(
        20
      );
      const matched = routes.some((key) => exclusionFor(key) === exclusion);
      expect(
        matched,
        `stale exclusion ${exclusion.method} ${exclusion.path}`
      ).toBe(true);
    }
  });

  it("brings the 12b areas to agents and keeps the permanent exclusions permanent", () => {
    // Every exclusion is permanent: none carries a pending marker.
    const permanent = (key: string) => {
      const exclusion = exclusionFor(key);
      return exclusion !== undefined && !("until" in exclusion);
    };
    expect(
      routeExclusions.filter((e) => "until" in e).map((e) => e.path)
    ).toEqual([]);
    // Admin and instance (batch 12b): actions now.
    for (const key of [
      "PUT /api/instance/branding",
      "POST /api/instance/backups/:id/acknowledge",
      "GET /api/integrations/jira/get-jira-connections",
    ]) {
      expect(routeActionMap[key], key).toMatch(/^admin\./);
    }
    // Permanent (batch 12b): the instance restore and update requests, the
    // secrets-key check and the Jira webhook URL.
    for (const key of [
      "POST /api/instance/backups/:id/restore",
      "POST /api/instance/updates/apply",
      "POST /api/instance/updates/restore-safety-backup",
      "POST /api/instance/backups/verify-key",
      "GET /api/integrations/jira/get-jira-webhook-url",
    ]) {
      expect(permanent(key), key).toBe(true);
    }
    // Permanent: sign-in and sessions, OAuth consent, approval decisions,
    // push devices, inbound webhooks, the terminal ticket, binary uploads
    // and downloads, secret values, archive file reads.
    for (const key of [
      "POST /api/auth/*",
      "POST /api/users/reset-two-factor",
      "GET /api/oauth/consent-info",
      "POST /api/approvals/:id/decide",
      "POST /api/notifications/subscriptions",
      "POST /api/jira/webhook/:token",
      // Live feeds and the Microsoft photo import (batch 12b).
      "GET /api/notifications/stream",
      "GET /api/environments/:environmentId/mail/events",
      "POST /api/avatars/microsoft",
      // The old-link redirect helper (batch 12b).
      "GET /api/service-catalog/legacy-apps/:appKey",
      "POST /api/deploy-hooks/builds",
      "POST /api/terminal/ticket",
      "POST /api/issues/:id/attachments",
      "GET /api/releases/:id/download",
      "GET /api/environments/:id/env-file/preview",
      "GET /api/instance/environment-archives/:id/files/:name",
    ]) {
      expect(permanent(key), key).toBe(true);
    }
  });
});

const PROJECT = "01900000-0000-7000-8000-000000000001";

function viewerAs(orgRole: OrgRole): AssistantViewer {
  const scope: AccessScope = {
    userId: "01900000-0000-7000-8000-0000000000a1",
    orgRole,
    projectRoles: { [PROJECT]: projectRoleForOrgRole(orgRole) },
    seesAllProjects: false,
  };
  return {
    userId: scope.userId,
    orgRole,
    projectIds: [PROJECT],
    canManageKnowledge: false,
    scope,
  };
}

/** The action ids behind the MCP tools listed for the role. */
function mcpActionIds(orgRole: OrgRole): Set<string> {
  const names: string[] = [];
  const server = {
    registerTool: (name: string) => {
      names.push(name);
    },
  } as unknown as McpServer;
  const caller: McpCaller = {
    viewer: viewerAs(orgRole),
    clientId: "https://agent.example.com/oauth/client.json",
    clientName: "Acme Agent",
    scopes: new Set(),
    tokenScopes: new Set(),
  };
  registerActionTools(server, caller);
  return new Set(names.map((name) => actionOfTool(name, "mcp")));
}

/** The action ids behind the Assistant's tools for the role, both modes. */
function assistantActionIds(orgRole: OrgRole): Set<string> {
  const viewer = viewerAs(orgRole);
  const base = {
    viewer,
    attachments: [],
    data: createDataTurn(viewer, { projects: async () => [], cores: {} }),
    uploads: [],
    nativeFiles: true,
    reading: createUploadReading(),
    made: new Set<string>(),
    making: createSpreadsheetCalls(),
    conversationId: "01900000-0000-7000-8000-00000000c001",
  };
  const auto = buildTools(
    {
      ...base,
      mode: "auto",
      snapshotsFor: async () => ({ error: "unknown_project" as const }),
      sourcesFor: async () => ({ error: "unknown_project" as const }),
      versionsFor: () => ({ error: "unknown_project" }) as const,
      listProjects: async () => [],
    },
    async () => {}
  );
  const pinned = buildTools(
    { ...base, mode: "pinned", snaps: [], sources: [], versions: {} as never },
    async () => {}
  );
  return new Set(
    [...Object.keys(auto), ...Object.keys(pinned)]
      .filter((name) => !adapterToolExclusions.some((e) => e.tool === name))
      .map((name) => actionOfTool(name, "assistant"))
  );
}

function actionOfTool(name: string, channel: "mcp" | "assistant"): string {
  const def = listActions().find(
    (action) =>
      action.mcpName === name ||
      action.assistant?.name === name ||
      `${action.id}` === name ||
      toolName(action.id) === name
  );
  if (!def) throw new Error(`${channel} tool ${name} has no action`);
  return def.id;
}

function toolName(id: string): string {
  const [noun = "", verb = ""] = id.split(".");
  const snake = (s: string) =>
    s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return `${snake(verb)}_${snake(noun)}`;
}

describe("secret values stay out of agent inputs", () => {
  // The variables listing (batch 12b) reveals values with reveal=1 in the
  // UI; an agent action must never take that switch (spec Goal 4).
  it("lets no action take a reveal input", () => {
    const revealing = listActions()
      .filter((def) => {
        const schema = z.toJSONSchema(def.input as z.ZodType, {
          unrepresentable: "any",
        }) as { properties?: Record<string, unknown> };
        return Object.keys(schema.properties ?? {}).some((key) =>
          /reveal/i.test(key)
        );
      })
      .map((def) => def.id);
    expect(revealing).toEqual([]);
  });
});

describe("adapter parity", () => {
  it.each(ORG_ROLES)(
    "offers %s the same actions over MCP and the Assistant",
    (role) => {
      const unrestricted = (id: string) =>
        listActions().find((def) => def.id === id)?.channels === undefined;
      const mcp = [...mcpActionIds(role)].filter(unrestricted).sort();
      const assistant = [...assistantActionIds(role)]
        .filter(unrestricted)
        .sort();
      expect(mcp).toEqual(assistant);
    }
  );

  it("offers an admin every unrestricted action in both adapters", () => {
    const all = listActions()
      .filter((def) => def.channels === undefined)
      .map((def) => def.id)
      .sort();
    expect([...mcpActionIds("admin")].sort()).toEqual(
      expect.arrayContaining(all)
    );
    expect([...assistantActionIds("admin")].sort()).toEqual(
      expect.arrayContaining(all)
    );
  });

  it("offers editing and deleting one's own comment in both adapters, delete approved", () => {
    expect(routeActionMap["POST /api/issues/update-comment"]).toBe(
      "issues.updateComment"
    );
    expect(routeActionMap["POST /api/issues/delete-comment"]).toBe(
      "issues.deleteComment"
    );
    for (const id of ["issues.updateComment", "issues.deleteComment"]) {
      expect(mcpActionIds("engineer").has(id), id).toBe(true);
      expect(assistantActionIds("engineer").has(id), id).toBe(true);
    }
    const byId = (id: string) => listActions().find((def) => def.id === id);
    expect(byId("issues.updateComment")?.risk).toBe("write");
    // Irreversible: the agent waits for the person's approval.
    expect(byId("issues.deleteComment")?.risk).toBe("destructive");
  });

  it("offers retrying a comment's Jira push in both adapters, without approval", () => {
    expect(routeActionMap["POST /api/issues/retry-comment-push"]).toBe(
      "issues.retryCommentPush"
    );
    expect(mcpActionIds("engineer").has("issues.retryCommentPush")).toBe(true);
    expect(assistantActionIds("engineer").has("issues.retryCommentPush")).toBe(
      true
    );
    const retry = listActions().find(
      (def) => def.id === "issues.retryCommentPush"
    );
    expect(retry?.risk).toBe("write");
    expect(retry?.mcpName).toBe("retry_comment_push");
    // Agents cannot upload files, so the comment-file upload is excluded.
    expect(
      exclusionFor("POST /api/issues/:id/comment-attachments")
    ).toBeDefined();
  });

  it("leaves downloading a file of an Assistant chat to the person", () => {
    expect(exclusionFor("GET /api/assistant/files/:id")?.reason).toMatch(
      /^Binary uploads and downloads/
    );
  });

  it("names find_actions as the Assistant's one adapter meta-tool", () => {
    expect(adapterToolExclusions.map((e) => e.tool)).toEqual(["find_actions"]);
    expect(adapterToolExclusions[0]?.reason.length).toBeGreaterThan(20);
  });

  it("keeps channel-restricted actions to their channel with a reason", () => {
    for (const def of listActions().filter((d) => d.channels)) {
      expect(def.channelReason?.length, def.id).toBeGreaterThan(10);
      if (!def.channels?.includes("mcp")) {
        expect(mcpActionIds("admin").has(def.id), def.id).toBe(false);
      }
    }
  });
});

const LOCALES = ["ar", "en", "es", "id", "zh"] as const;

function lookup(messages: unknown, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (node, part) =>
        node && typeof node === "object"
          ? (node as Record<string, unknown>)[part]
          : undefined,
      messages
    );
}

describe("action titles", () => {
  it.each(LOCALES)("titles every registered action in %s", (locale) => {
    const messages = JSON.parse(
      readFileSync(`messages/${locale}.json`, "utf8")
    ) as unknown;
    const missing = listActions()
      .filter((def) => {
        const title = lookup(messages, def.titleKey);
        return typeof title !== "string" || title.trim() === "";
      })
      .map((def) => `${def.id} (${def.titleKey})`);
    expect(missing).toEqual([]);
  });
});

// The reads the chat lists elsewhere (files, issues, knowledge, chat
// context), summarizes (overview, a run) or that read no data (a rollback,
// a cancel): every other read the Assistant offers is a "Menara data"
// source.
const NOT_DATA_SOURCES = new Set([
  "list_projects",
  "list_files",
  "search_code",
  "read_file",
  "list_commits",
  "get_commit",
  "compare_code",
  "get_issue",
  "list_issues",
  "search_knowledge",
  "read_knowledge",
  "get_overview",
  "get_run",
  "read_attachment",
  "read_upload",
  "create_spreadsheet",
  "propose_brd_draft",
  "propose_jira_draft",
  "rollback_transaction",
  "cancel_query",
]);

/** Every tool name the Assistant offers an admin, both modes. */
function assistantToolNames(): { name: string; read: boolean }[] {
  const all = listActions()
    .filter((def) => !def.channels || def.channels.includes("assistant"))
    .map((def) => ({
      name: assistantToolName(def),
      read: typeof def.risk !== "function" && def.risk === "read",
    }));
  return [...all, { name: "find_actions", read: false }];
}

describe("Assistant chat labels and sources", () => {
  it.each(LOCALES)("labels every Assistant tool in %s", (locale) => {
    const messages = JSON.parse(
      readFileSync(`messages/${locale}.json`, "utf8")
    ) as unknown;
    const missing = assistantToolNames()
      .map(({ name }) => name)
      .filter((name) => {
        const label = lookup(messages, `assistant.${toolLabelKey(name)}`);
        return typeof label !== "string" || label.trim() === "";
      });
    expect(missing).toEqual([]);
  });

  it("lists every data read under the answer's sources", () => {
    const missing = assistantToolNames()
      .filter(({ name, read }) => read && !NOT_DATA_SOURCES.has(name))
      .map(({ name }) => name)
      .filter((name) => !DATA_READ_TOOLS.has(name));
    expect(missing).toEqual([]);
  });
});
