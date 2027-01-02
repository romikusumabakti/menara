import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import type { ActionContext, EnvironmentKind } from "@/lib/actions/types";
import { CodedHTTPException } from "@/server/errors";

// The agent tools that exist today (41 MCP tools, of which 23 reads are the
// Assistant's automatic-context catalog, plus the Assistant's 4 chat-only
// tools) registered as actions (lib/actions/index): every tool name resolves
// to one action, the descriptions and input schemas are exactly the ones
// clients were given before (tests/fixtures/agent-tools-2026-12-07.json,
// dumped from the MCP server and the Assistant tool set before the
// migration), and the classification follows the approval rule: only a
// service stop asks on dev. list_tables and query_database have
// since become DB client actions (Ruling 3): same names, new descriptions,
// inputs and classification. The cores the actions call are the
// MCP tools' (their own suites cover them); here they are stubbed where a
// call runs.

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  tables: new Map<unknown, Row[]>(),
  /** Tool names whose catalog core answers an empty result here. */
  stubbedTools: new Set<string>(),
}));

// list_people and get_overview read through many queries this database
// stand-in cannot answer; where a test only needs "the core ran", it answers
// for them.
vi.mock("@/lib/assistant/tool-defs", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/assistant/tool-defs")>();
  return {
    ...actual,
    runTool: vi.fn(async (name: string, ...rest: [unknown, never]) =>
      state.stubbedTools.has(name)
        ? { ok: true, data: { empty: name }, meta: {} }
        : actual.runTool(name, ...rest)
    ),
  };
});

// A table-keyed stand-in for the database: a select resolves to the rows the
// test put under its table, filters ignored.
vi.mock("@/lib/db", () => {
  const selectFrom = (table: unknown) => {
    const query = {
      innerJoin: () => query,
      leftJoin: () => query,
      where: () => query,
      orderBy: () => query,
      limit: () => query,
      // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
        Promise.resolve(state.tables.get(table) ?? []).then(resolve, reject),
    };
    return query;
  };
  // Writes are only better-auth's startup seeding (lib/auth, imported on the
  // way): accepted and dropped.
  const insert = () => ({
    values: () => ({
      onConflictDoNothing: async () => {},
      onConflictDoUpdate: async () => {},
      returning: async () => [],
    }),
  });
  return {
    db: { select: () => ({ from: selectFrom }), insert },
    pgClient: vi.fn(),
  };
});

const ACME_ID = "01900000-0000-7000-8000-000000000001";
const ENV_ID = "01900000-0000-7000-8000-000000001001";
const USER_ID = "01900000-0000-7000-8000-0000000000a1";

vi.mock("@/lib/assistant/viewer", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/assistant/viewer")>();
  return {
    ...actual,
    loadProjectEntries: vi.fn(async () => [
      {
        id: ACME_ID,
        key: "ACME",
        name: "Acme",
        group: null,
        description: null,
      },
    ]),
  };
});

vi.mock("@/lib/environment-slug", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environment-slug")>()),
  resolveEnvironmentBySlug: vi.fn(async (projectId: string, slug: string) =>
    projectId === ACME_ID && slug === "qa"
      ? {
          environment: { id: ENV_ID, projectId: ACME_ID, slug: "qa" },
          canonicalSlug: "qa",
          viaAlias: false,
        }
      : null
  ),
}));

const serviceCores = vi.hoisted(() => ({ controlServiceFor: vi.fn() }));
vi.mock("@/server/services/services", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/services")>()),
  ...serviceCores,
}));

const issueCores = vi.hoisted(() => ({ createIssueFor: vi.fn() }));
vi.mock("@/server/services/issues", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/issues")>()),
  ...issueCores,
}));

const runCores = vi.hoisted(() => ({ getRunSnapshotFor: vi.fn() }));
vi.mock("@/server/services/runs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/runs")>()),
  ...runCores,
}));

const schema = await import("@/lib/db/schema");
const { AGENT_ACTIONS } = await import("@/lib/actions/index");
const { actionByToolName, toolNamesOf } = await import(
  "@/lib/actions/registry"
);
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { WRITE_PERMISSIONS } = await import(
  "@/lib/actions/areas/write-permissions"
);

type Fixture = {
  mcp: Record<string, { description: string; inputSchema: unknown }>;
  assistantOnly: Record<string, { description: string }>;
  assistantNames: string[];
};
const fixture = JSON.parse(
  readFileSync("tests/fixtures/agent-tools-2026-12-07.json", "utf8")
) as Fixture;

const CHAT_ONLY = [
  "read_attachment",
  "read_upload",
  "propose_brd_draft",
  "propose_jira_draft",
];

/** Chat-only tools added since the fixture (tests/assistant-spreadsheet-tool). */
const NEW_CHAT_ONLY = ["create_spreadsheet"];

const jsonSchemaOf = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });

function actionFor(name: string) {
  const action = actionByToolName(name);
  if (!action) throw new Error(`no action answers to ${name}`);
  return action;
}

const engineer: AccessScope = {
  userId: USER_ID,
  orgRole: "engineer",
  projectRoles: { [ACME_ID]: "engineer" },
  seesAllProjects: false,
};

const ctx: ActionContext = {
  via: { channel: "mcp", client: "Acme Agent", clientId: "client-1" },
};

beforeEach(() => {
  vi.clearAllMocks();
  state.tables = new Map<unknown, Row[]>([
    // One environment row answers both the kind and the project lookups.
    [schema.environments, [{ kind: "dev", projectId: ACME_ID }]],
  ]);
});

/**
 * The DB client tools added with list_tables and query_database, which
 * became DB client actions (Ruling 3; tests/actions-db-client covers them).
 */
const NEW_DB_CLIENT_TOOLS = [
  "get_db_client_access",
  "execute_sql",
  "read_table",
  "fetch_more_rows",
  "apply_table_edits",
  "commit_transaction",
  "rollback_transaction",
  "cancel_query",
];
/** The Databases area's new tools (tests/actions-databases covers them). */
const NEW_DATABASE_TOOLS = [
  "list_databases",
  "list_backups",
  "list_previous_copies",
  "drop_database",
  "rename_database",
  "restore_database",
  "delete_backups",
  "undo_restore",
  "adopt_previous_copy",
  "delete_previous_copy",
];
/** The Deploys area's new tools (tests/actions-deploys covers them). */
const NEW_DEPLOY_TOOLS = [
  "list_deploy_targets",
  "create_deploy_target",
  "update_deploy_target",
  "delete_deploy_target",
  "force_unlock_deploys",
  "list_releases",
  "create_release",
  "get_release_download",
  "import_repository",
  "list_config_components",
  "get_deploy_lock",
  "list_release_config_environments",
  "update_release_notes",
  "delete_release",
  "list_importable_repositories",
];
const NEW_ENVIRONMENT_TOOLS = [
  "create_environment",
  "update_environment",
  "delete_environment",
  "get_teardown",
  "start_teardown",
  "retry_teardown",
  "cancel_teardown",
  "get_environment_domain",
  "list_domain_access_policies",
  "set_environment_domain",
  "remove_environment_domain",
  "get_environment_storage",
  "set_environment_storage",
  "remove_environment_storage",
  "enable_assistant_db_access",
  "disable_assistant_db_access",
  "enable_db_client_access",
  "disable_db_client_access",
  "adopt_environment_domain",
  "test_environment_storage",
];
const NEW_ISSUE_AREA_TOOLS = [
  "delete_issue",
  "bulk_delete_issues",
  "set_issue_status",
  "list_saved_views",
  "create_saved_view",
  "delete_saved_view",
  "list_labels",
  "get_jira_link",
  "refresh_jira_status_map",
  "link_jira_project",
  "unlink_jira_project",
  "sync_jira_project",
  "import_jira_history",
  "list_issue_attachments",
  "list_issue_test_runs",
  "read_issue_attachment",
  "delete_issue_attachment",
  "list_environment_runs",
  "acknowledge_failed_runs",
  "unacknowledge_runs",
  "get_mock_time",
  "add_comment_reaction",
  "remove_comment_reaction",
  "update_issue_comment",
  "delete_issue_comment",
  "retry_comment_push",
];
const NEW_KNOWLEDGE_TOOLS = [
  "list_knowledge_collections",
  "get_knowledge_tree",
  "list_recent_knowledge",
  "list_knowledge_backlinks",
  "list_document_revisions",
  "create_knowledge_collection",
  "update_knowledge_collection",
  "move_knowledge_collection",
  "restore_document_revision",
  "delete_knowledge_collection",
  "delete_document",
];
const NEW_VARIABLE_TOOLS = [
  "list_variables",
  "set_variable",
  "regenerate_variable",
  "apply_variable_templates",
  "import_variables",
  "set_env_file_managed",
  "delete_variable",
  "list_variable_templates",
  "set_variable_template",
  "delete_variable_template",
];
const NEW_PROFILE_MAIL_TOOLS = [
  "favorite_environment",
  "unfavorite_environment",
  "list_favorite_environments",
  "list_notifications",
  "get_unread_notification_count",
  "mark_notification_read",
  "mark_all_notifications_read",
  "get_notification_preferences",
  "set_notification_preferences",
  "get_my_profile",
  "update_my_profile",
  "set_my_status",
  "clear_my_status",
  "set_my_accent_color",
  "set_my_motif",
  "set_my_time_zone",
  "set_my_locale",
  "remove_my_avatar",
  "is_mail_configured",
  "list_mail",
  "get_mail",
  "get_mail_source",
  "delete_mail",
  "get_mailpit_settings",
  "save_mailpit_settings",
  "test_mailpit_connection",
  "list_db_client_history",
  "list_saved_queries",
  "create_saved_query",
  "update_saved_query",
  "delete_saved_query",
];
const NEW_CHAT_TOOLS = [
  "list_chat_channels",
  "read_chat_channel",
  "read_chat_thread",
  "search_chat",
  "send_chat_message",
];
const NEW_PEOPLE_TOOLS = [
  "list_users",
  "get_access_matrix",
  "list_invitations",
  "invite_user",
  "resend_invitation",
  "revoke_invitation",
  "bulk_revoke_invitations",
  "update_user_role",
  "update_user_profile",
  "remove_user_avatar",
  "offboard_user",
  "delete_user",
  "bulk_delete_users",
];
const NEW_PROJECT_TOOLS = [
  "create_project",
  "update_project",
  "delete_project",
  "list_project_groups",
  "create_project_group",
  "rename_project_group",
  "reorder_project_group",
  "merge_project_groups",
  "delete_project_group",
  "list_project_members",
  "list_member_candidates",
  "add_project_member",
  "remove_project_member",
  "list_project_sources",
  "add_project_source",
  "remove_project_source",
  "set_component_branch",
];
const NEW_SERVER_TOOLS = [
  "get_server_usage",
  "get_server_authorized_line",
  "suggest_server_entry_port",
  "get_server_preflight",
  "run_server_preflight",
  "check_server_disk",
  "check_server_key_login",
  "move_server_to_key",
  "reinstall_server_key",
  "trust_server_host_key",
  "test_server_connection",
  "create_server",
  "update_server",
  "delete_server",
  "bulk_delete_servers",
  "list_database_hosts",
  "create_database_host",
  "set_database_host_network",
  "delete_database_host",
];
const NEW_PROXMOX_TOOLS = [
  "list_proxmox_connections",
  "preview_proxmox_connection",
  "test_proxmox_connection",
  "list_discovered_proxmox_guests",
  "suggest_proxmox_links",
  "get_proxmox_adopt_defaults",
  "create_proxmox_connection",
  "update_proxmox_connection",
  "trust_proxmox_certificate",
  "delete_proxmox_connection",
  "sync_proxmox",
  "adopt_proxmox_guest",
  "hide_proxmox_guest",
  "unhide_proxmox_guest",
  "link_server_to_proxmox_guest",
  "unlink_server_from_proxmox_guest",
  "update_server_address_from_proxmox",
];
const NEW_TUNNEL_TOOLS = [
  "list_tunnels",
  "get_tunnel",
  "get_tunnel_routes",
  "list_tunnel_origin_candidates",
  "list_cloudflare_zones",
  "get_s3_connection_location",
  "list_remote_tunnels",
  "get_cloudflare_account",
  "verify_cloudflare_account",
  "list_cloudflare_account_tunnels",
  "list_cloudflare_access_policies",
  "list_cloudflare_identity_providers",
  "test_cloudflare_zone",
  "create_tunnel",
  "update_tunnel",
  "create_tunnel_route",
  "attach_tunnel_network",
  "create_cloudflare_zone",
  "update_cloudflare_zone",
  "register_remote_tunnel",
  "save_cloudflare_account",
  "delete_tunnel",
  "delete_tunnel_route",
  "delete_cloudflare_zone",
  "delete_remote_tunnel",
];
const NEW_FILE_TOOLS = [
  "list_server_files",
  "get_server_folder_stats",
  "read_server_file",
  "save_server_file",
  "create_server_folder",
  "rename_server_file",
  "move_server_file",
  "copy_server_file",
  "compress_server_files",
  "delete_server_file",
  "run_command",
];
const NEW_SETUP_CATALOG_TOOLS = [
  "get_provisioning",
  "start_provisioning",
  "detect_setup_repository",
  "search_setup_repositories",
  "get_setup_options",
  "list_setup_access_policies",
  "get_setup_copy_source",
  "preview_environment_setup",
  "create_environment_setup",
  "preview_new_environment",
  "create_new_environment",
  "list_service_catalog",
  "get_service_catalog_overview",
  "get_catalog_service",
  "preview_service_pipeline",
  "get_active_service_build",
  "list_build_pipelines",
  "get_build_pipeline",
  "get_build_step_log",
  "register_services",
  "start_service_build",
  "cancel_build_pipeline",
  "restart_build_pipeline",
  "commit_service_pipeline_file",
  "rotate_service_notify_secret",
];
const NEW_ADMIN_TOOLS = [
  "get_instance_backup_attention",
  "get_instance_backups",
  "run_instance_backup",
  "acknowledge_instance_backup",
  "save_instance_backup_settings",
  "get_backup_destination",
  "save_backup_destination",
  "test_backup_destination",
  "clear_backup_destination",
  "get_instance_updates",
  "check_instance_updates",
  "save_instance_update_settings",
  "get_instance_ssh_key",
  "get_instance_ssh_key_authorized_line",
  "rotate_instance_ssh_key",
  "move_all_servers_to_key",
  "get_branding",
  "save_branding",
  "remove_brand_logo",
  "get_mcp_settings",
  "set_mcp_enabled",
  "list_environment_archives",
  "get_assistant_settings",
  "save_assistant_settings",
  "get_assistant_usage",
  "list_assistant_ratings",
  "test_assistant_connection",
  "list_ci_connections",
  "list_ci_connection_options",
  "list_ci_repositories",
  "list_ci_repo_branches",
  "verify_ci_connection",
  "update_ci_connection",
  "list_jira_connections",
  "get_jira_connection",
  "create_jira_connection",
  "update_jira_connection",
  "delete_jira_connection",
  "test_jira_connection",
];
/** Replaced by DB client actions: new descriptions and inputs (Ruling 3). */
const REPLACED = new Set(["list_tables", "query_database"]);

/** Reads added to the Assistant's catalog (tests/assistant-compare-tool). */
const NEW_CATALOG_TOOLS = ["compare_code"];

/** The pinned-context reads, registered as Assistant-only variants. */
const PINNED_VARIANTS = [
  "list_files",
  "search_code",
  "read_file",
  "list_commits",
  "get_commit",
  "compare_code",
];

describe("the existing agent tools as actions", () => {
  it("answers every MCP tool name and every Assistant tool name", () => {
    const names = new Set([
      ...Object.keys(fixture.mcp),
      ...fixture.assistantNames,
    ]);
    expect(names.size).toBe(45);
    for (const name of names) {
      expect(actionFor(name).mcpName, name).toBe(name);
    }
    // The 45, the new DB client, database, deploy, environment, issue, run,
    // clock, knowledge, variable, people, project, server, Proxmox, tunnel, file,
    // command, setup, provisioning, service catalog, admin and chat tools, and the
    // pinned-context variants of six Assistant reads.
    expect(AGENT_ACTIONS).toHaveLength(
      45 +
        NEW_DB_CLIENT_TOOLS.length +
        NEW_DATABASE_TOOLS.length +
        NEW_DEPLOY_TOOLS.length +
        NEW_ENVIRONMENT_TOOLS.length +
        NEW_ISSUE_AREA_TOOLS.length +
        NEW_KNOWLEDGE_TOOLS.length +
        NEW_VARIABLE_TOOLS.length +
        NEW_PROFILE_MAIL_TOOLS.length +
        NEW_CHAT_TOOLS.length +
        NEW_PEOPLE_TOOLS.length +
        NEW_PROJECT_TOOLS.length +
        NEW_SERVER_TOOLS.length +
        NEW_PROXMOX_TOOLS.length +
        NEW_TUNNEL_TOOLS.length +
        NEW_FILE_TOOLS.length +
        NEW_SETUP_CATALOG_TOOLS.length +
        NEW_ADMIN_TOOLS.length +
        NEW_CATALOG_TOOLS.length +
        NEW_CHAT_ONLY.length +
        PINNED_VARIANTS.length
    );
  });

  it("registers the pinned-context reads as Assistant-only variants under the same Assistant names", () => {
    const pinned = AGENT_ACTIONS.filter((a) =>
      a.assistant?.modes?.includes("pinned")
    );
    expect(pinned.map((a) => a.assistant?.name)).toEqual(PINNED_VARIANTS);
    for (const action of pinned) {
      expect(action.channels, action.id).toEqual(["assistant"]);
      expect(action.channelReason, action.id).toMatch(/\S/);
      expect(action.mcpName, action.id).toBeUndefined();
      expect(action.risk, action.id).toBe("read");
    }
  });

  /** The code tools and list_commits also read another version since then. */
  const VERSION_TOOLS = new Set([
    "list_files",
    "search_code",
    "read_file",
    "list_commits",
  ]);

  it("keeps every MCP tool's description and input schema", () => {
    for (const [name, tool] of Object.entries(fixture.mcp)) {
      if (REPLACED.has(name)) continue;
      const action = actionFor(name);
      expect(action.description, name).toBe(tool.description);
      const schema = structuredClone(jsonSchemaOf(action.input)) as {
        properties?: Record<string, unknown>;
      };
      if (VERSION_TOOLS.has(name)) {
        // Optional, so a client that does not know them is not affected.
        const optional = {
          type: ["string", "null"],
          description: expect.stringMatching(/\S/),
        };
        for (const added of ["environment", "branch"]) {
          expect(schema.properties?.[added], `${name}.${added}`).toEqual(
            optional
          );
          delete schema.properties?.[added];
        }
      }
      expect(schema, name).toEqual(tool.inputSchema);
    }
  });

  it("tells MCP clients what the version inputs accept", () => {
    const describe = (tool: string, input: string) => {
      const { properties } = jsonSchemaOf(actionFor(tool).input) as {
        properties: Record<string, { description?: string }>;
      };
      return properties[input]?.description ?? "";
    };
    for (const tool of VERSION_TOOLS) {
      expect(describe(tool, "environment"), tool).toContain(
        "list_environments"
      );
      expect(describe(tool, "branch"), tool).toContain("Exact name");
      for (const input of ["environment", "branch"]) {
        const text = describe(tool, input);
        expect(text, tool).toContain(
          "a call with both environment and branch is refused"
        );
        // One call opens one version: the limit of a question says nothing.
        expect(text, tool).not.toMatch(/at most \d+ versions|each call/);
      }
    }
    for (const side of ["from", "to"]) {
      for (const kind of ["environment", "branch"]) {
        const text = describe("compare_code", `${side}_${kind}`);
        expect(text).toContain(`"${side}" side`);
        expect(text).toContain(
          `a call with both ${side}_environment and ${side}_branch is refused`
        );
      }
    }
  });

  it("keeps the chat-only tools to the Assistant, each with a reason", () => {
    const chatOnly = [...CHAT_ONLY, ...NEW_CHAT_ONLY];
    for (const name of chatOnly) {
      const action = actionFor(name);
      expect(action.channels, name).toEqual(["assistant"]);
      expect(action.channelReason, name).toMatch(/\S/);
    }
    for (const name of CHAT_ONLY) {
      expect(actionFor(name).description, name).toBe(
        fixture.assistantOnly[name]?.description
      );
    }
    const restricted = AGENT_ACTIONS.filter(
      (a) => a.channels && !a.assistant?.modes?.includes("pinned")
    ).map((a) => a.mcpName);
    expect(restricted.sort()).toEqual(chatOnly.sort());
  });

  it("gives every action exactly the tool names it had (deploy and rollback keep theirs)", () => {
    expect(toolNamesOf(actionFor("deploy"))).toEqual(["deploy", "run_deploy"]);
    expect(toolNamesOf(actionFor("rollback"))).toEqual([
      "rollback",
      "rollback_deploy",
    ]);
  });

  it("keeps the MCP permission of every write tool", () => {
    for (const [name, permission] of Object.entries(WRITE_PERMISSIONS)) {
      expect(actionFor(name).permission, name).toEqual(permission);
    }
  });
});

// risk, environment rule, interrupts — per tool name.
const CLASSIFICATION: Record<
  string,
  {
    risk: "read" | "write";
    environment: "none" | "agentRule" | "dbClient";
  }
> = {
  ...Object.fromEntries(
    [
      "list_projects",
      "list_files",
      "search_code",
      "read_file",
      "get_issue",
      "search_knowledge",
      "read_knowledge",
      "list_commits",
      "get_commit",
      "list_environments",
      "get_environment_status",
      "get_service_logs",
      "list_deploys",
      "get_deploy",
      "list_builds",
      "list_issues",
      "list_people",
      "get_overview",
      "list_servers",
      "get_server",
      "recent_activity",
      "get_run",
      ...CHAT_ONLY,
      ...NEW_CHAT_ONLY,
    ].map((name) => [name, { risk: "read", environment: "none" }])
  ),
  ...Object.fromEntries(
    ["list_tables", "query_database"].map((name) => [
      name,
      { risk: "read", environment: "dbClient" },
    ])
  ),
  ...Object.fromEntries(
    [
      "create_issue",
      "update_issue",
      "add_issue_comment",
      "bulk_update_issues",
      "record_test_run",
      "create_document",
      "update_document",
      "move_document",
    ].map((name) => [name, { risk: "write", environment: "none" }])
  ),
  ...Object.fromEntries(
    [
      "deploy",
      "rollback",
      "lock_deploys",
      "unlock_deploys",
      "create_backup",
      "set_backup_note",
      "create_database",
      "control_service",
      "set_mock_time",
    ].map((name) => [name, { risk: "write", environment: "agentRule" }])
  ),
};

/** A valid-enough input per tool for the rule (it reads `action` only). */
const inputFor = (name: string, action = "restart") =>
  name === "control_service" ? { action } : {};

describe("the classification of the 45 tools", () => {
  it.each(Object.entries(CLASSIFICATION))("%s", (name, expected) => {
    const action = actionFor(name);
    expect(action.risk).toBe(expected.risk);
    expect(action.environment).toBe(expected.environment);
    expect(action.strong).toBe(false);
    for (const kind of ["dev"] satisfies EnvironmentKind[]) {
      expect(
        needsApproval(action, inputFor(name), { kind }, engineer),
        `${name} on ${kind}`
      ).toEqual({ needed: false, reasons: [] });
    }
    // Every environment write waits for the person on a demo environment.
    expect(
      needsApproval(action, inputFor(name), { kind: "demo" }, engineer).needed
    ).toBe(expected.environment === "agentRule");
  });

  it("asks before a service stop, on any environment", () => {
    const action = actionFor("control_service");
    expect(
      needsApproval(action, { action: "stop" }, { kind: "dev" }, engineer)
    ).toEqual({ needed: true, reasons: ["stop"] });
    expect(
      needsApproval(action, { action: "start" }, { kind: "dev" }, engineer)
        .needed
    ).toBe(false);
  });

  it("covers every action", () => {
    expect(Object.keys(CLASSIFICATION).sort()).toEqual(
      AGENT_ACTIONS.filter(
        (a) =>
          a.mcpName &&
          !NEW_DB_CLIENT_TOOLS.includes(a.mcpName) &&
          !NEW_DATABASE_TOOLS.includes(a.mcpName) &&
          !NEW_DEPLOY_TOOLS.includes(a.mcpName) &&
          !NEW_ENVIRONMENT_TOOLS.includes(a.mcpName) &&
          !NEW_ISSUE_AREA_TOOLS.includes(a.mcpName) &&
          !NEW_KNOWLEDGE_TOOLS.includes(a.mcpName) &&
          !NEW_VARIABLE_TOOLS.includes(a.mcpName) &&
          !NEW_PROFILE_MAIL_TOOLS.includes(a.mcpName) &&
          !NEW_CHAT_TOOLS.includes(a.mcpName) &&
          !NEW_PEOPLE_TOOLS.includes(a.mcpName) &&
          !NEW_PROJECT_TOOLS.includes(a.mcpName) &&
          !NEW_SERVER_TOOLS.includes(a.mcpName) &&
          !NEW_PROXMOX_TOOLS.includes(a.mcpName) &&
          !NEW_TUNNEL_TOOLS.includes(a.mcpName) &&
          !NEW_FILE_TOOLS.includes(a.mcpName) &&
          !NEW_SETUP_CATALOG_TOOLS.includes(a.mcpName) &&
          !NEW_ADMIN_TOOLS.includes(a.mcpName) &&
          !NEW_CATALOG_TOOLS.includes(a.mcpName)
      )
        .map((a) => a.mcpName)
        .sort()
    );
  });
});

describe("running the actions", () => {
  it("resolves an environment action's target and kind", async () => {
    const action = actionFor("control_service");
    state.tables.set(schema.environments, [{ kind: "demo" }]);
    await expect(
      action.environmentOf?.(
        {
          project: "acme",
          environment: "qa",
          service: "backend",
          action: "stop",
        },
        engineer
      )
    ).resolves.toEqual({ id: ENV_ID, kind: "demo" });
  });

  it("refuses an unknown environment with the valid names, coded", async () => {
    const action = actionFor("deploy");
    const refusal = await action
      .environmentOf?.(
        {
          projectKey: "ACME",
          environmentSlug: "nope",
          component: "acme-api",
          tag: "t",
        },
        engineer
      )
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CodedHTTPException);
    expect(refusal).toMatchObject({ code: "unknownEnvironment" });
  });

  it("runs the core with the via and the consumed approval, without the MCP rule", async () => {
    serviceCores.controlServiceFor.mockResolvedValue({ runId: "run-1" });
    const action = actionFor("control_service");
    const output = await action.run(
      engineer,
      {
        project: "ACME",
        environment: "qa",
        service: "backend",
        action: "stop",
      },
      { ...ctx, approvalId: "approval-1" }
    );
    expect(output).toEqual({ runId: "run-1", runUrl: expect.any(String) });
    expect(serviceCores.controlServiceFor).toHaveBeenCalledWith(
      engineer,
      ENV_ID,
      "backend",
      "stop",
      {
        channel: "mcp" as const,
        client: "Acme Agent",
        clientId: "client-1",
        approvalId: "approval-1",
      }
    );
  });

  it("names a project action's target, refusing an unknown project coded", async () => {
    const action = actionFor("create_issue");
    await expect(
      action.projectOf?.({ projectKey: "acme", title: "T" }, engineer)
    ).resolves.toEqual({ projectId: ACME_ID });
    await expect(
      action.projectOf?.({ projectKey: "NOPE", title: "T" }, engineer)
    ).rejects.toMatchObject({
      code: "unknownProject",
      params: { name: "NOPE", valid: ["ACME"] },
    });
  });

  it("answers a read core's refusal as a coded refusal", async () => {
    runCores.getRunSnapshotFor.mockResolvedValue(null);
    await expect(
      actionFor("get_run").run(engineer, { runId: "run-9" }, ctx)
    ).rejects.toMatchObject({
      code: "runNotFound",
      params: { runId: "run-9" },
    });
  });

  it("runs a catalog read with the Assistant turn's context", async () => {
    const projects = [{ key: "ACME", name: "Acme" }];
    const toolContext = {
      mode: "auto",
      listProjects: vi.fn(async () => projects),
    } as unknown as NonNullable<ActionContext["toolContext"]>;
    await expect(
      actionFor("list_projects").run(engineer, {}, { ...ctx, toolContext })
    ).resolves.toEqual({ projects });
  });

  it("answers a catalog read's failed result as toolRefused with its guidance", async () => {
    const toolContext = {
      mode: "auto",
      viewer: { scope: engineer },
      snapshotsFor: vi.fn(async () => ({ error: "unknown_project" })),
    } as unknown as NonNullable<ActionContext["toolContext"]>;
    await expect(
      actionFor("list_files").run(
        engineer,
        { project: "NOPE", glob: "**/*" },
        { ...ctx, toolContext }
      )
    ).rejects.toMatchObject({
      code: "toolRefused",
      params: {
        tool: "list_files",
        message: "Unknown project NOPE. Call list_projects.",
      },
    });
  });

  it("has no chat-only action outside a chat turn", async () => {
    await expect(
      actionFor("read_upload").run(engineer, { file_id: "f" }, ctx)
    ).rejects.toMatchObject({ code: "actionNotFound" });
    await expect(
      actionFor("create_spreadsheet").run(
        engineer,
        { filename: "cases.xlsx", sheets: [] },
        ctx
      )
    ).rejects.toMatchObject({ code: "actionNotFound" });
  });
});

describe("through the agent runner (fix round 1)", () => {
  const staff: AccessScope = {
    userId: USER_ID,
    orgRole: "staff",
    projectRoles: {},
    seesAllProjects: false,
  };
  const caller = (scope: AccessScope) => ({
    scope,
    via: {
      channel: "mcp" as const,
      client: "Acme Agent",
      clientId: "client-1",
    },
    bindingKey: "client-1",
  });

  it.each([
    ["list_projects", { projects: [] }],
    ["list_people", { empty: "list_people" }],
    ["get_overview", { empty: "get_overview" }],
  ])(
    "answers %s for a person without visible projects with the core's result (Ruling 12)",
    async (name, expected) => {
      state.stubbedTools = new Set(["list_people", "get_overview"]);
      const { runAgentAction } = await import("@/lib/actions/run-agent");
      const result = await runAgentAction(
        caller(staff),
        actionFor(name).id,
        {}
      );
      expect(result, JSON.stringify(result)).toEqual({
        status: "ok",
        output: expected,
      });
    }
  );

  it("still pre-checks a write for that person", async () => {
    const { runAgentAction } = await import("@/lib/actions/run-agent");
    const result = await runAgentAction(
      caller(staff),
      actionFor("create_issue").id,
      { projectKey: "ACME", title: "T" }
    );
    expect(result.status).toBe("refused");
  });

  it("acts on the environment the runner checked (Ruling 11)", async () => {
    serviceCores.controlServiceFor.mockResolvedValue({ runId: "run-1" });
    const { runAgentAction } = await import("@/lib/actions/run-agent");
    const result = await runAgentAction(
      caller(engineer),
      actionFor("control_service").id,
      {
        project: "acme",
        environment: "qa",
        service: "backend",
        action: "restart",
      }
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: "ok" });
    expect(serviceCores.controlServiceFor).toHaveBeenCalledWith(
      engineer,
      ENV_ID,
      "backend",
      "restart",
      { channel: "mcp" as const, client: "Acme Agent", clientId: "client-1" }
    );
  });

  it("runs an environment action on ctx.environment without resolving again", async () => {
    const { resolveEnvironmentBySlug } = await import("@/lib/environment-slug");
    serviceCores.controlServiceFor.mockResolvedValue({ runId: "run-2" });
    const checked = "01900000-0000-7000-8000-000000001009";
    const output = await actionFor("control_service").run(
      engineer,
      { project: "acme", environment: "qa", service: "db", action: "start" },
      { ...ctx, environment: { id: checked, kind: "dev" } }
    );
    expect(resolveEnvironmentBySlug).not.toHaveBeenCalled();
    expect(serviceCores.controlServiceFor).toHaveBeenCalledWith(
      engineer,
      checked,
      "db",
      "start",
      { channel: "mcp" as const, client: "Acme Agent", clientId: "client-1" }
    );
    expect(output).toEqual({
      runId: "run-2",
      runUrl: expect.stringMatching(/\/ACME\/qa\/history\/run-2$/),
    });
  });

  it("keeps a write core's refusal message in the runner's answer", async () => {
    issueCores.createIssueFor.mockResolvedValue({
      success: false,
      message: "Title too long",
    });
    const { runAgentAction } = await import("@/lib/actions/run-agent");
    expect(
      await runAgentAction(caller(engineer), actionFor("create_issue").id, {
        projectKey: "ACME",
        title: "T",
      })
    ).toEqual({
      status: "refused",
      code: "invalidRequest",
      params: { message: "Title too long" },
      message: expect.any(String),
    });
  });

  it("puts the message next to a refusal's own params", async () => {
    const { codedRefusal } = await import("@/lib/actions/areas/shared");
    const { ToolRefusal } = await import("@/lib/mcp/tool-kit");
    expect(
      codedRefusal(new ToolRefusal("invalidRequest", "Comment not added"))
        .params
    ).toEqual({ message: "Comment not added" });
    expect(
      codedRefusal(
        new ToolRefusal("unknownProject", "No project", {
          name: "X",
          valid: ["ACME"],
        })
      ).params
    ).toEqual({ message: "No project", name: "X", valid: ["ACME"] });
  });
});
