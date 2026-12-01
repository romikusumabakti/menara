import { describe, expect, it } from "vitest";
import { openToAuditors } from "@/lib/activity-names";
import { canOrg, ORG_ROLES } from "@/lib/permissions";

describe("openToAuditors", () => {
  // admin holds audit:read but knowledge:manage too: it sees every collection
  // without being listed (a list never names admin), so it is not required.
  const auditRoles = ORG_ROLES.filter(
    (role) =>
      canOrg(role, { audit: ["read"] }) &&
      !canOrg(role, { knowledge: ["manage"] })
  );

  it("derives its roles from the permission table", () => {
    expect(auditRoles).toEqual(["infra", "observer"]);
  });

  it("treats an empty list (every role) as open", () => {
    expect(openToAuditors([])).toBe(true);
  });

  it("is open only when the list names every audit role", () => {
    expect(openToAuditors(auditRoles)).toBe(true);
    expect(openToAuditors([...auditRoles, "qa"])).toBe(true);
    for (const missing of auditRoles) {
      expect(openToAuditors(auditRoles.filter((r) => r !== missing))).toBe(
        false
      );
    }
    expect(openToAuditors(["qa"])).toBe(false);
  });
});
