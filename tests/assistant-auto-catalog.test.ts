import { describe, expect, it, vi } from "vitest";
import {
  ALWAYS_ON_ACTIONS,
  assistantActions,
  buildTools as buildAllTools,
} from "@/lib/assistant/action-tools";
import { createAutoToolContext } from "@/lib/assistant/auto-context";
import { autoToolCatalog } from "@/lib/assistant/tool-defs";
import type { AssistantViewer } from "@/lib/assistant/viewer";

vi.mock("@/lib/assistant/viewer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/viewer")>()),
  loadProjectEntries: async () => [],
}));

// The catalog the MCP server registers: the Assistant's auto-mode read tools,
// from the same definitions and inputs, for one viewer.

const viewerAs = (orgRole: AssistantViewer["orgRole"]): AssistantViewer => ({
  userId: "u1",
  orgRole,
  projectIds: ["p1"],
  canManageKnowledge: false,
  scope: {
    userId: "u1",
    orgRole,
    projectRoles: {
      p1: orgRole === "engineer" || orgRole === "admin" ? "engineer" : "qa",
    },
    seesAllProjects: false,
  },
});

/**
 * The Assistant's own tools (its reads, sent with their model-facing
 * schemas): the registry's other actions and find_actions are covered by
 * tests/assistant-action-tools.test.ts.
 */
const buildTools = (...args: Parameters<typeof buildAllTools>) => {
  const [context] = args;
  const own = new Set(
    assistantActions(context.viewer.scope, context.mode)
      .filter((action) => action.strictReady)
      .map((action) => action.name)
  );
  return Object.fromEntries(
    Object.entries(buildAllTools(...args)).filter(([name]) => own.has(name))
  ) as ReturnType<typeof buildAllTools>;
};

const catalogNames = (viewer: AssistantViewer) =>
  autoToolCatalog(viewer).map((entry) => entry.name);

describe("autoToolCatalog", () => {
  it.each(["admin", "engineer", "qa"] as const)(
    "lists the same auto tools buildTools offers, minus the chat-only tools (%s)",
    async (role) => {
      const viewer = viewerAs(role);
      const ctx = await createAutoToolContext(viewer, { timeZone: "UTC" });
      const offered = Object.keys(
        buildTools({ ...ctx, conversationId: "conversation-1" }, async () => {})
      ).filter(
        (name) =>
          ![
            "read_upload",
            "create_spreadsheet",
            "read_attachment",
            "propose_brd_draft",
            "propose_jira_draft",
          ].includes(name)
      );
      // buildTools sends a tool found with find_actions after the others.
      const names = catalogNames(viewer);
      const found = names.filter((name) => !ALWAYS_ON_ACTIONS.includes(name));
      expect(found).toEqual(["compare_code"]);
      expect([
        ...names.filter((name) => !found.includes(name)),
        ...found,
      ]).toEqual(offered);
    }
  );

  it("leaves list_tables/query_database to the DB client actions", () => {
    for (const role of ["admin", "engineer", "qa"] as const) {
      expect(catalogNames(viewerAs(role))).not.toContain("query_database");
      expect(catalogNames(viewerAs(role))).not.toContain("list_tables");
    }
  });

  it("leaves read_attachment out: its core reads only attachments ticked on a chat message", () => {
    expect(catalogNames(viewerAs("admin"))).not.toContain("read_attachment");
  });

  it("gives every entry a description and a zod input that accepts empty input only where it takes none", () => {
    for (const entry of autoToolCatalog(viewerAs("admin"))) {
      expect(entry.description.length, entry.name).toBeGreaterThan(0);
      expect(typeof entry.input.safeParse, entry.name).toBe("function");
    }
    const list = autoToolCatalog(viewerAs("admin")).find(
      (e) => e.name === "list_projects"
    );
    expect(list?.input.safeParse({}).success).toBe(true);
    expect(list?.input.safeParse({ extra: 1 }).success).toBe(false);
  });
});

describe("createAutoToolContext", () => {
  it("builds an auto context with no attachments or uploads", async () => {
    const ctx = await createAutoToolContext(viewerAs("qa"), {
      timeZone: "UTC",
    });
    expect(ctx.mode).toBe("auto");
    expect(ctx.attachments).toEqual([]);
    expect(ctx.uploads).toEqual([]);
    expect(ctx.nativeFiles).toBe(false);
  });
});
