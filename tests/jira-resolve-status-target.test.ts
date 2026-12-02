import { describe, expect, it } from "vitest";
import type { JiraStatusMapEntry } from "@/lib/db/schema";
import { resolveStatusTarget, statusEditColumns } from "@/lib/jira/mapping";

const entry = (
  id: string,
  name: string,
  status: JiraStatusMapEntry["status"],
  isDefault: boolean
): JiraStatusMapEntry => ({ id, name, category: "x", status, isDefault });

const map = [
  entry("1", "Open", "open", true),
  entry("3", "Doing", "in_progress", true),
  entry("4", "Ready", "resolved", false),
  entry("6", "Done", "resolved", true),
  entry("5", "Cancelled", "closed", true),
];

describe("resolveStatusTarget", () => {
  it("returns null when neither field is given", () => {
    expect(
      resolveStatusTarget({}, { status: "open", jiraStatusId: "1" }, map)
    ).toBeNull();
  });

  it("targets the exact Jira status when an id is given", () => {
    expect(
      resolveStatusTarget(
        { jiraStatusId: "5" },
        { status: "open", jiraStatusId: "1" },
        map
      )
    ).toEqual({ status: "closed", jiraStatusId: "5" });
  });

  it("rejects an id that is not in this link's map", () => {
    expect(
      resolveStatusTarget(
        { jiraStatusId: "99" },
        { status: "open", jiraStatusId: "1" },
        map
      )
    ).toBe("invalid");
  });

  it("picks the default Jira status for a status-only edit", () => {
    expect(
      resolveStatusTarget(
        { status: "resolved" },
        { status: "open", jiraStatusId: "1" },
        map
      )
    ).toEqual({ status: "resolved", jiraStatusId: "6" });
  });

  it("keeps the current Jira status when it already maps to the target", () => {
    expect(
      resolveStatusTarget(
        { status: "resolved" },
        { status: "in_progress", jiraStatusId: "4" },
        map
      )
    ).toEqual({ status: "resolved", jiraStatusId: "4" });
  });

  it("yields a null id when the status has no default in the map", () => {
    expect(
      resolveStatusTarget(
        { status: "resolved" },
        { status: "open", jiraStatusId: "1" },
        map.filter((e) => e.status !== "resolved")
      )
    ).toEqual({ status: "resolved", jiraStatusId: null });
  });

  it("without a map, a status edit keeps the stored id (v0.12.1 behaviour)", () => {
    expect(
      resolveStatusTarget(
        { status: "closed" },
        { status: "open", jiraStatusId: "1" },
        null
      )
    ).toEqual({ status: "closed", jiraStatusId: "1" });
  });

  it("without a map, an id edit is invalid", () => {
    expect(
      resolveStatusTarget(
        { jiraStatusId: "5" },
        { status: "open", jiraStatusId: null },
        null
      )
    ).toBe("invalid");
  });
});

describe("statusEditColumns", () => {
  it("writes the badge from the map entry", () => {
    expect(
      statusEditColumns({ status: "resolved", jiraStatusId: "4" }, map)
    ).toEqual({
      status: "resolved",
      jiraStatusId: "4",
      jiraStatusName: "Ready",
      jiraStatusCategory: "x",
    });
  });

  it("without a map writes only status and leaves the badge columns alone", () => {
    const columns = statusEditColumns(
      { status: "closed", jiraStatusId: "1" },
      null
    );
    expect(columns).toEqual({ status: "closed" });
    expect("jiraStatusName" in columns).toBe(false);
  });
});
