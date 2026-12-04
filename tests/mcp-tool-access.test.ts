import { describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { buildAssistantViewer } from "@/lib/assistant/viewer";
import type { McpCaller } from "@/lib/mcp/gate";
import {
  mayList,
  missingScopes,
  requiredScope,
  TOOL_REQUIREMENTS,
  TOOL_SCOPES,
  WRITE_TOOL_SCOPES,
} from "@/lib/mcp/tool-access";

// Which tools a caller is offered (by role) and which scope each call needs
// (lib/mcp/tool-access). Pure: no database is reached.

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

  it("keeps the write scopes and the requirements on the same tools", () => {
    for (const [name, scope] of Object.entries(WRITE_TOOL_SCOPES)) {
      expect(TOOL_SCOPES[name]).toBe(scope);
    }
    expect(Object.keys(TOOL_REQUIREMENTS).sort()).toEqual(
      Object.keys(WRITE_TOOL_SCOPES).sort()
    );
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

  it("lists read tools by the Assistant catalog's role filter", () => {
    const engineer = callerAs("engineer", { [ACME_ID]: "engineer" });
    const qa = callerAs("qa", { [ACME_ID]: "qa" });
    expect(mayList(engineer, "list_issues")).toBe(true);
    expect(mayList(engineer, "query_database")).toBe(true);
    expect(mayList(qa, "list_issues")).toBe(true);
    expect(mayList(qa, "query_database")).toBe(false);
    expect(mayList(engineer, "no_such_tool")).toBe(false);
  });
});
