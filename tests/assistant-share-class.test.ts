import { describe, expect, it, vi } from "vitest";

// Every action the Assistant offers has a class that decides whether a chat
// that used it may be shared (lib/assistant/share-class.ts). The whole list
// is a snapshot, so a new tool's class shows in review.

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: {}, pgClient: vi.fn() }));

const { assistantToolName, FIND_ACTIONS } = await import(
  "@/lib/assistant/action-tools"
);
const { listActions } = await import("@/lib/actions/registry");
const { shareClassOf } = await import("@/lib/assistant/share-class");

const tools = [
  ...new Set(
    listActions()
      .filter((def) => !def.channels || def.channels.includes("assistant"))
      .map(assistantToolName)
  ),
].sort();

describe("shareClassOf", () => {
  it.each([
    "query_database",
    "read_table",
    "get_service_logs",
    "list_mail",
    "list_variables",
    "set_variable",
  ])("%s is protected", (tool) => {
    expect(shareClassOf(tool, {}).kind).toBe("protected");
  });

  it.each([
    "read_server_file",
    "run_command",
    "list_servers",
    "list_users",
    "list_invitations",
    "get_tunnel",
  ])("%s is not shareable", (tool) => {
    expect(shareClassOf(tool, {})).toEqual({ kind: "unshareable" });
  });

  it.each([
    "list_issues",
    "deploy",
    "get_deploy",
    "read_file",
    "list_databases",
    "create_spreadsheet",
    "recent_activity",
    "get_build_step_log",
    FIND_ACTIONS,
  ])("%s is plain", (tool) => {
    expect(shareClassOf(tool, {})).toEqual({ kind: "plain" });
  });

  it("asks the permission of what was read", () => {
    expect(shareClassOf("query_database", {})).toEqual({
      kind: "protected",
      permissions: [{ database: ["query"] }],
    });
    expect(shareClassOf("get_service_logs", {})).toEqual({
      kind: "protected",
      permissions: [{ service: ["logs"] }],
    });
  });

  it("asks the right behind what a read shows only to its holders", () => {
    expect(shareClassOf("get_setup_copy_source", {})).toEqual({
      kind: "protected",
      permissions: [{ variable: ["read"] }],
    });
    expect(shareClassOf("list_importable_repositories", {})).toEqual({
      kind: "protected",
      permissions: [{ deploy: ["configure"] }],
    });
  });

  it("follows the input where the action does", () => {
    expect(
      shareClassOf("get_build_step_log", { asIntegrationManager: true })
    ).toEqual({ kind: "unshareable" });
    expect(
      shareClassOf("set_variable", {
        escrow: false,
        confirmEscrowRemoval: true,
      })
    ).toEqual({ kind: "unshareable" });
  });

  it("counts an input it cannot judge as the strictest", () => {
    // An answer from before parts keeps no input.
    expect(shareClassOf("get_build_step_log", undefined)).toEqual({
      kind: "unshareable",
    });
    // The input summary drops `advanced`, whose pipelines need a strong
    // sign-in.
    const input = { projectId: "p", name: "Dev", needsDatabase: false };
    expect(shareClassOf("create_new_environment", input)).toEqual({
      kind: "unshareable",
    });
    expect(shareClassOf("preview_new_environment", input)).toEqual({
      kind: "unshareable",
    });
  });

  it("does not share a chat with a tool that is unknown now", () => {
    expect(shareClassOf("retired_tool", {})).toEqual({ kind: "unshareable" });
  });

  it("gives every Assistant tool a class", () => {
    expect(tools.length).toBeGreaterThan(300);
    const classes = tools.map((tool) => {
      const found = shareClassOf(tool, {});
      const permissions =
        found.kind === "protected"
          ? ` ${found.permissions.map((p) => JSON.stringify(p)).join(" ")}`
          : "";
      return `${tool}: ${found.kind}${permissions}`;
    });
    expect(classes).toMatchSnapshot();
  });
});
