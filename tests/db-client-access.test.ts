import { describe, expect, it } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import {
  confirmAccessOf,
  dbClientAccess,
  dbClientOffersDatabase,
  isAdminInfra,
  isElevated,
  loginKindFor,
  planRun,
} from "@/lib/db-client/access";
import {
  type OrgRole,
  projectRoleForOrgRole,
  seesAllProjects,
} from "@/lib/permissions";

// Who gets which DB client access level (spec Goal 3, ruling 9): `full` for
// the engineer set on disposable kinds, `data` for the qa set (qa, ba, pm)
// there, `read` on release/prod/unset for every holder of database:query,
// and `full` behind the typed confirm for org admin/infra there. Viewers,
// observers, staff and non-members get `none`. Plus the run plan the cores
// and the SQL tab share: which statements need the typed confirm.

const PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a1";

function scope(orgRole: OrgRole, member = true): AccessScope {
  const all = seesAllProjects(orgRole);
  return {
    userId: "00000000-0000-7000-8000-00000000a001",
    orgRole,
    projectRoles:
      orgRole === "staff" || !(all || member)
        ? {}
        : { [PROJECT]: projectRoleForOrgRole(orgRole) },
    seesAllProjects: all,
  };
}

const KINDS = [
  "dev",
  "qa",
  "sandbox",
  "demo",
  "release",
  "prod",
  null,
] as const;

// biome-ignore format: one row per role, columns in KINDS order
const MATRIX: [OrgRole, string[]][] = [
  ["admin",    ["full", "full", "full", "full", "full", "full", "full"]],
  ["infra",    ["full", "full", "full", "full", "full", "full", "full"]],
  ["engineer", ["full", "full", "full", "full", "read", "read", "read"]],
  ["qa",       ["data", "data", "data", "data", "read", "read", "read"]],
  ["ba",       ["data", "data", "data", "data", "read", "read", "read"]],
  ["pm",       ["data", "data", "data", "data", "read", "read", "read"]],
  ["observer", ["none", "none", "none", "none", "none", "none", "none"]],
  ["staff",    ["none", "none", "none", "none", "none", "none", "none"]],
];

describe("dbClientAccess", () => {
  for (const [role, levels] of MATRIX) {
    KINDS.forEach((kind, i) => {
      it(`${role} on ${kind ?? "unset"} → ${levels[i]}`, () => {
        expect(dbClientAccess(scope(role), { projectId: PROJECT, kind })).toBe(
          levels[i]
        );
      });
    });
  }

  it("is none on a project the user can't see", () => {
    for (const role of ["engineer", "qa", "ba", "pm"] as const) {
      expect(
        dbClientAccess(scope(role, false), { projectId: PROJECT, kind: "dev" })
      ).toBe("none");
    }
  });

  it("admin/infra are elevated only outside the disposable kinds", () => {
    for (const role of ["admin", "infra"] as const) {
      expect(isAdminInfra(scope(role))).toBe(true);
      for (const kind of KINDS) {
        const elevated = !["dev", "qa", "sandbox", "demo"].includes(
          kind as string
        );
        expect(
          isElevated(scope(role), { projectId: PROJECT, kind }),
          `${role} ${kind}`
        ).toBe(elevated);
      }
    }
    for (const role of ["engineer", "qa", "ba", "pm", "observer"] as const) {
      expect(isAdminInfra(scope(role))).toBe(false);
      expect(
        isElevated(scope(role), { projectId: PROJECT, kind: "prod" })
      ).toBe(false);
    }
  });
});

describe("loginKindFor", () => {
  it("maps each level to its login; data on a shared binding falls back to read", () => {
    expect(loginKindFor("full", false)).toBe("full");
    expect(loginKindFor("full", true)).toBe("full");
    expect(loginKindFor("data", false)).toBe("data");
    expect(loginKindFor("data", true)).toBe("read");
    expect(loginKindFor("read", false)).toBe("read");
    expect(loginKindFor("read", true)).toBe("read");
    expect(loginKindFor("none", false)).toBeNull();
  });

  it("confirms data like full, read like read", () => {
    expect(confirmAccessOf("full")).toBe("full");
    expect(confirmAccessOf("data")).toBe("full");
    expect(confirmAccessOf("read")).toBe("read");
  });
});

describe("planRun", () => {
  it("lists only the destructive statements for full and data sessions", () => {
    const script =
      "select 1;\nupdate t set a = 1 where id = 2;\ndrop table t;\ndelete from u";
    for (const login of ["full", "data"] as const) {
      const plan = planRun("postgres", script, { login, elevated: false });
      expect(plan.statements.map((s) => s.kind)).toEqual([
        "read",
        "write",
        "destructive",
        "destructive",
      ]);
      expect(plan.confirm).toEqual([2, 3]);
      expect(plan.units).toHaveLength(4);
    }
  });

  it("asks nothing of a read session: the read-only login is the barrier", () => {
    const plan = planRun("postgres", "insert into t values (1); drop table t", {
      login: "read",
      elevated: false,
    });
    expect(plan.confirm).toEqual([]);
  });

  it("asks admin/infra outside the disposable kinds to confirm every non-read statement", () => {
    const plan = planRun(
      "postgres",
      "select 1; insert into t values (1); select 2",
      { login: "full", elevated: true }
    );
    expect(plan.confirm).toEqual([1]);
  });

  it("runs SQL Server batches as one unit each, GO repeats included", () => {
    const script = "declare @a int = 1\nselect @a\ngo 2\nselect 2";
    const plan = planRun("mssql", script, { login: "full", elevated: false });
    expect(plan.units.map((u) => u.text)).toEqual([
      "declare @a int = 1\nselect @a",
      "declare @a int = 1\nselect @a",
      "select 2",
    ]);
    expect(plan.units.map((u) => u.statements)).toEqual([[0], [1], [2]]);
    expect(plan.units.map((u) => u.batch)).toEqual([0, 1, 2]);
  });

  it("takes the highest class of a SQL Server batch for the unit", () => {
    const plan = planRun("mssql", "select 1; drop table t", {
      login: "full",
      elevated: false,
    });
    expect(plan.units).toHaveLength(1);
    expect(plan.units[0]?.kind).toBe("destructive");
    expect(plan.confirm).toEqual([1]);
  });

  it("is empty for a script of comments only", () => {
    const plan = planRun("mysql", "-- nothing\n/* here */", {
      login: "full",
      elevated: false,
    });
    expect(plan).toEqual({ statements: [], units: [], confirm: [] });
  });
});

describe("dbClientOffersDatabase", () => {
  it("hides other environments' databases on the same server, as the engine compares names", () => {
    const scope = { only: null, others: ["Harrier_QA"] };
    expect(dbClientOffersDatabase("postgres", "acme_reports", scope)).toBe(
      true
    );
    expect(dbClientOffersDatabase("postgres", "harrier_qa", scope)).toBe(true);
    expect(dbClientOffersDatabase("postgres", "Harrier_QA", scope)).toBe(false);
    expect(dbClientOffersDatabase("mssql", "harrier_qa", scope)).toBe(false);
    expect(dbClientOffersDatabase("mysql", "HARRIER_QA", scope)).toBe(false);
  });

  it("offers only the binding's own database on a shared host", () => {
    const scope = { only: "acme_qa", others: [] };
    expect(dbClientOffersDatabase("postgres", "acme_qa", scope)).toBe(true);
    expect(dbClientOffersDatabase("postgres", "acme_reports", scope)).toBe(
      false
    );
    expect(dbClientOffersDatabase("postgres", "ACME_QA", scope)).toBe(false);
    expect(dbClientOffersDatabase("mssql", "ACME_QA", scope)).toBe(true);
    expect(dbClientOffersDatabase("mysql", "Acme_Qa", scope)).toBe(true);
  });
});
