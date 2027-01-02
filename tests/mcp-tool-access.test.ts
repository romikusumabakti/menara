import { describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import { buildAssistantViewer } from "@/lib/assistant/viewer";
import type { McpCaller } from "@/lib/mcp/gate";
import {
  actionScope,
  isWriteCall,
  mayList,
  missingScopes,
  requiredScope,
} from "@/lib/mcp/tool-access";

// Which tools a caller is offered (by role) and which scope each call needs
// (lib/mcp/tool-access), both from the action registry. Pure: no database
// is reached.

vi.mock("@/lib/db", () => ({ db: {}, pgClient: vi.fn() }));

const ACME_ID = "01900000-0000-7000-8000-000000000001";

function callerAs(
  orgRole: AccessScope["orgRole"],
  projectRoles: AccessScope["projectRoles"],
  seesAllProjects = false
): McpCaller {
  return {
    viewer: buildAssistantViewer({
      userId: "01900000-0000-7000-8000-0000000000a1",
      orgRole,
      projectRoles,
      seesAllProjects,
    }),
    clientId: "client",
    clientName: "Acme Agent",
    scopes: new Set(["read"]),
    tokenScopes: new Set(["read"]),
  };
}

describe("MCP tool access", () => {
  it("names the scope each tool needs", () => {
    expect(requiredScope("create_issue")).toBe("issues:write");
    expect(requiredScope("deploy")).toBe("deploys:write");
    expect(requiredScope("list_projects")).toBe("read");
    expect(requiredScope("query_database")).toBe("database:read");
    expect(requiredScope("list_tables")).toBe("database:read");
    expect(requiredScope("no_such_tool")).toBe("read");
  });

  it("reads team chat with a scope of its own, and the bell with read", () => {
    for (const name of [
      "list_chat_channels",
      "read_chat_channel",
      "read_chat_thread",
      "search_chat",
    ]) {
      expect(requiredScope(name), name).toBe("chat:read");
      expect(missingScopes([name], new Set(["read"])), name).toEqual([
        "chat:read",
      ]);
      // Sending does not include reading.
      expect(missingScopes([name], new Set(["read", "chat:write"]))).toEqual([
        "chat:read",
      ]);
    }
    expect(requiredScope("send_chat_message")).toBe("chat:write");
    for (const name of [
      "list_notifications",
      "get_unread_notification_count",
    ]) {
      expect(requiredScope(name), name).toBe("read");
    }
  });

  it("gives every write tool its area's scope", () => {
    const expected = {
      create_issue: "issues:write",
      update_issue: "issues:write",
      add_issue_comment: "issues:write",
      bulk_update_issues: "issues:write",
      record_test_run: "issues:write",
      create_document: "knowledge:write",
      update_document: "knowledge:write",
      move_document: "knowledge:write",
      deploy: "deploys:write",
      rollback: "deploys:write",
      lock_deploys: "deploys:write",
      unlock_deploys: "deploys:write",
      create_backup: "databases:write",
      set_backup_note: "databases:write",
      create_database: "databases:write",
      control_service: "services:write",
      set_mock_time: "clock:write",
    };
    for (const [name, scope] of Object.entries(expected)) {
      expect(requiredScope(name), name).toBe(scope);
      expect(isWriteCall(name), name).toBe(true);
    }
    expect(isWriteCall("list_issues")).toBe(false);
    expect(isWriteCall("query_database")).toBe(false);
    expect(isWriteCall("no_such_tool")).toBe(false);
    // Assistant-only tools do not exist over MCP.
    expect(requiredScope("read_upload")).toBe("read");
    expect(
      mayList(callerAs("admin", { [ACME_ID]: "engineer" }), "read_upload")
    ).toBe(false);
  });

  it("maps a DB client action by level and an environment action to environments:write", () => {
    const def = (
      area: AnyActionDefinition["area"],
      risk: AnyActionDefinition["risk"]
    ) => ({ id: "x.y", area, risk }) as unknown as AnyActionDefinition;
    expect(actionScope(def("dbClient", "read"))).toBe("database:read");
    expect(actionScope(def("dbClient", "write"))).toBe("databases:write");
    expect(actionScope(def("dbClient", () => "read"))).toBe("databases:write");
    expect(actionScope(def("environments", "destructive"))).toBe(
      "environments:write"
    );
    expect(actionScope(def("environments", "read"))).toBe("read");
    expect(() => actionScope(def("assistant", "write"))).toThrow(/no scope/);
  });

  it("lists the missing scopes once each", () => {
    expect(
      missingScopes(["create_issue", "list_projects"], new Set(["read"]))
    ).toEqual(["issues:write"]);
    expect(
      missingScopes(
        ["deploy", "create_issue", "update_issue", "query_database"],
        new Set(["read", "database:read"])
      )
    ).toEqual(["issues:write", "deploys:write"]);
    expect(
      missingScopes(["create_issue"], new Set(["read", "issues:write"]))
    ).toEqual([]);
  });

  it("lists a write tool for a role that may use it in some visible project", () => {
    const engineer = callerAs("engineer", { [ACME_ID]: "engineer" });
    const qa = callerAs("qa", { [ACME_ID]: "qa" });
    const viewer = callerAs("observer", { [ACME_ID]: "viewer" }, true);
    expect(mayList(engineer, "create_issue")).toBe(true);
    expect(mayList(qa, "create_issue")).toBe(true);
    expect(mayList(viewer, "create_issue")).toBe(false);

    expect(mayList(engineer, "deploy")).toBe(true);
    expect(mayList(engineer, "rollback")).toBe(true);
    expect(mayList(qa, "deploy")).toBe(false);

    // A role with the statement set but no visible project uses nothing.
    expect(mayList(callerAs("engineer", {}), "create_issue")).toBe(false);
  });

  it("lists read tools by their action's permission", () => {
    const engineer = callerAs("engineer", { [ACME_ID]: "engineer" });
    const qa = callerAs("qa", { [ACME_ID]: "qa" });
    expect(mayList(engineer, "list_issues")).toBe(true);
    expect(mayList(engineer, "query_database")).toBe(true);
    expect(mayList(qa, "list_issues")).toBe(true);
    // A DB client read: database:query, which the QA set holds too.
    expect(mayList(qa, "query_database")).toBe(true);
    expect(mayList(qa, "execute_sql")).toBe(true);
    const observer = callerAs("observer", { [ACME_ID]: "viewer" }, true);
    expect(mayList(observer, "query_database")).toBe(false);
    expect(mayList(engineer, "no_such_tool")).toBe(false);
  });
});
