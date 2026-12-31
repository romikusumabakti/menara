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
const { fieldsOf, ID_INPUTS, idInputsOf, namesTarget, shareClassOf } =
  await import("@/lib/assistant/share-class");
const { USER_ID_INPUTS } = await import("@/lib/assistant/share-content");
const definition = (tool: string) => {
  const def = listActions().find((d) => assistantToolName(d) === tool);
  if (!def) throw new Error(`no action ${tool}`);
  return def;
};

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

describe("ID_INPUTS", () => {
  it("decides every input of every action that looks like an id", () => {
    const found = new Set(listActions().flatMap(idInputsOf));
    expect(found.size).toBeGreaterThan(50);
    // A new one: does a project hold what it names ("target"), or not?
    expect([...found].filter((key) => !(key in ID_INPUTS))).toEqual([]);
    expect(Object.keys(ID_INPUTS).filter((key) => !found.has(key))).toEqual([]);
  });

  it("leaves every input that can hold a user's id out of a copy", () => {
    const people = Object.keys(ID_INPUTS).filter(
      (key) => ID_INPUTS[key] === "person"
    );
    expect(people).toEqual(expect.arrayContaining(["userId", "ownerId"]));
    // By name too: a person may be given as an id where a name also works
    // (list_issues). These name one, but never by id.
    const NEVER_AN_ID = new Set([
      "assigneeEmail",
      "dbUser",
      "forgeUsername",
      "username",
    ]);
    const PERSON =
      /user|owner|assignee|reporter|member|author|creator|approver|actor|person|people|recipient/i;
    const named = listActions()
      .filter((def) => !def.channels || def.channels.includes("assistant"))
      .flatMap((def) => fieldsOf(def).map(([key]) => key))
      .filter((key) => PERSON.test(key) && !NEVER_AN_ID.has(key));
    expect(named).toContain("reporter");
    expect(
      [...new Set([...people, ...named])].filter(
        (key) => !USER_ID_INPUTS.has(key)
      )
    ).toEqual([]);
  });

  it("tells an id that names a target from one that does not", () => {
    for (const [tool, input, expected] of [
      ["update_release_notes", { releaseId: "r", notes: "n" }, true],
      ["get_s3_connection_location", { connectionId: "c" }, true],
      ["check_server_disk", { serverId: "s" }, true],
      ["get_deploy", { id: "d" }, true],
      ["get_run", { runId: "r" }, true],
      // An optional one that was not given.
      ["create_issue", { title: "t", environmentSlug: null }, false],
      ["list_database_hosts", { serverId: "s" }, false],
      ["delete_saved_view", { id: "v" }, false],
      ["mark_notification_read", { id: "n" }, false],
      ["rename_project_group", { groupId: "g", name: "n" }, false],
      ["list_projects", {}, false],
      // Input not recorded: it may have named one.
      ["get_run", undefined, true],
      ["list_projects", undefined, false],
    ] as const) {
      expect(namesTarget(definition(tool), input), tool).toBe(expected);
    }
  });
});
