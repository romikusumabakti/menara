import { describe, expect, it } from "vitest";
import type { JiraStatusMapEntry } from "@/lib/db/schema";
import { applyStatusMapEdits } from "@/lib/jira/mapping";

const entry = (
  id: string,
  name: string,
  status: JiraStatusMapEntry["status"],
  isDefault: boolean
): JiraStatusMapEntry => ({
  id,
  name,
  category: "indeterminate",
  status,
  isDefault,
});

const stored: JiraStatusMapEntry[] = [
  entry("1", "To Do", "open", true),
  entry("2", "Selected", "open", false),
  entry("3", "Doing", "in_progress", true),
  entry("4", "Done", "resolved", true),
];

describe("applyStatusMapEdits", () => {
  it("changes a status and moves the default to the new group's first pick", () => {
    const next = applyStatusMapEdits(stored, [
      { id: "2", status: "in_progress", isDefault: true },
    ]);
    const byId = new Map(next.map((e) => [e.id, e]));
    expect(byId.get("2")).toMatchObject({
      status: "in_progress",
      isDefault: true,
    });
    // The earlier default of that group loses it: exactly one per status.
    expect(byId.get("3")?.isDefault).toBe(false);
    expect(byId.get("1")).toMatchObject({ status: "open", isDefault: true });
  });

  it("keeps the first chosen default when two claim the same status", () => {
    const next = applyStatusMapEdits(stored, [
      { id: "1", status: "open", isDefault: true },
      { id: "2", status: "open", isDefault: true },
    ]);
    expect(next.find((e) => e.id === "1")?.isDefault).toBe(true);
    expect(next.find((e) => e.id === "2")?.isDefault).toBe(false);
  });

  it("ignores ids that are not in the stored map", () => {
    const next = applyStatusMapEdits(stored, [
      { id: "999", status: "closed", isDefault: true },
    ]);
    expect(next).toEqual(stored);
  });

  it("never touches names or categories, and re-elects an emptied group's default", () => {
    const next = applyStatusMapEdits(stored, [
      { id: "1", status: "closed", isDefault: false },
    ]);
    expect(next.find((e) => e.id === "1")).toMatchObject({
      name: "To Do",
      category: "indeterminate",
      status: "closed",
      isDefault: true,
    });
    expect(next.find((e) => e.id === "2")?.isDefault).toBe(true);
  });
});
