import { describe, expect, it } from "vitest";
import type { JiraStatusMapEntry } from "@/lib/db/schema";
import {
  buildStatusMap,
  defaultJiraStatusFor,
  mapPriority,
  mapStatus,
  mapType,
  normalizeOverrides,
  pickStatusTransition,
  pickTransitionTo,
  priorityNameCandidates,
  targetCategoryFor,
} from "@/lib/jira/mapping";

const ENUMS = {
  status: ["open", "in_progress", "resolved", "closed"],
  type: ["bug", "task", "story", "epic"],
  priority: ["low", "medium", "high", "urgent"],
} as const;

describe("mapStatus", () => {
  it("maps by status category, not by name", () => {
    expect(mapStatus({ name: "To Do", categoryKey: "new" })).toBe("open");
    expect(
      mapStatus({ name: "Sedang dikerjakan", categoryKey: "indeterminate" })
    ).toBe("in_progress");
    expect(mapStatus({ name: "已完成", categoryKey: "done" })).toBe("closed");
  });

  it("falls back to open — visible — for an unknown or missing category", () => {
    expect(mapStatus({ name: "Whatever" })).toBe("open");
    expect(mapStatus({ name: "X", categoryKey: "mystery" })).toBe("open");
    expect(mapStatus(null)).toBe("open");
    expect(mapStatus(undefined)).toBe("open");
  });

  it("lets a name override beat the category default", () => {
    const overrides = { status: { "ready for qa": "resolved" as const } };
    expect(
      mapStatus(
        { name: "Ready for QA", categoryKey: "indeterminate" },
        overrides
      )
    ).toBe("resolved");
    // A status the override doesn't mention still uses the category.
    expect(
      mapStatus(
        { name: "In Progress", categoryKey: "indeterminate" },
        overrides
      )
    ).toBe("in_progress");
  });

  it("matches override keys case-insensitively", () => {
    const overrides = { status: { "in review": "resolved" as const } };
    expect(
      mapStatus(
        { name: "  IN REVIEW ", categoryKey: "indeterminate" },
        overrides
      )
    ).toBe("resolved");
  });
});

describe("mapType", () => {
  it("maps the common Jira issue types", () => {
    expect(mapType("Bug")).toBe("bug");
    expect(mapType("Sub-task")).toBe("task");
    expect(mapType("Story")).toBe("story");
    expect(mapType("Epic")).toBe("epic");
    expect(mapType("New Feature")).toBe("story");
  });

  it("treats an unknown or missing type as ordinary work", () => {
    expect(mapType("Spike")).toBe("task");
    expect(mapType(null)).toBe("task");
  });

  it("honors an override", () => {
    expect(mapType("Spike", { type: { spike: "story" } })).toBe("story");
  });
});

describe("mapPriority", () => {
  it("collapses Jira's priority names onto four levels", () => {
    expect(mapPriority("Highest")).toBe("urgent");
    expect(mapPriority("Blocker")).toBe("urgent");
    expect(mapPriority("Major")).toBe("high");
    expect(mapPriority("Normal")).toBe("medium");
    expect(mapPriority("Trivial")).toBe("low");
  });

  it("defaults an unset or unknown priority to medium", () => {
    expect(mapPriority(null)).toBe("medium");
    expect(mapPriority("Spicy")).toBe("medium");
  });

  it("honors an override", () => {
    expect(mapPriority("Spicy", { priority: { spicy: "urgent" } })).toBe(
      "urgent"
    );
  });
});

describe("targetCategoryFor", () => {
  it("pins the ambiguous direction: resolved and closed both mean done", () => {
    expect(targetCategoryFor("open")).toBe("new");
    expect(targetCategoryFor("in_progress")).toBe("indeterminate");
    expect(targetCategoryFor("resolved")).toBe("done");
    expect(targetCategoryFor("closed")).toBe("done");
  });
});

describe("pickStatusTransition", () => {
  const to = (id: string, name: string, key: string) => ({
    id,
    name,
    statusCategory: { key },
  });
  // A common workflow shape: shortcuts to On Hold and
  // Cancelled come before To Do and Done.
  const workflow = [
    { id: "2", name: "Any", to: to("102", "In Progress", "indeterminate") },
    {
      id: "3",
      name: "In review",
      to: to("104", "In review", "indeterminate"),
    },
    { id: "4", name: "On Hold", to: to("105", "On Hold", "new") },
    { id: "5", name: "Cancelled", to: to("106", "Cancelled", "done") },
    { id: "11", name: "To Do", to: to("101", "To Do", "new") },
    {
      id: "21",
      name: "In Progress",
      to: to("102", "In Progress", "indeterminate"),
    },
    { id: "31", name: "Done", to: to("103", "Done", "done") },
  ];

  it("prefers Jira's default status of the category over earlier siblings", () => {
    expect(pickStatusTransition(workflow, "closed")).toEqual({ id: "31" });
    expect(pickStatusTransition(workflow, "resolved")).toEqual({ id: "31" });
    expect(pickStatusTransition(workflow, "open")).toEqual({ id: "11" });
    expect(pickStatusTransition(workflow, "in_progress")).toEqual({ id: "2" });
  });

  it("matches the default name case-insensitively", () => {
    const upper = [
      { id: "9", name: "Cancel", to: to("1", "CANCEL", "done") },
      { id: "8", name: "Finish", to: to("2", "DONE", "done") },
    ];
    expect(pickStatusTransition(upper, "closed")).toEqual({ id: "8" });
  });

  it("lets a link's status override pick the target, in reverse", () => {
    const overrides = { status: { "in review": "resolved" as const } };
    expect(pickStatusTransition(workflow, "resolved", overrides)).toEqual({
      id: "3",
    });
    // An override for another status does not change this one.
    expect(pickStatusTransition(workflow, "closed", overrides)).toEqual({
      id: "31",
    });
  });

  it("takes the only target status of the category when names differ", () => {
    const custom = [
      { id: "7", name: "Ship", to: to("1", "Selesai", "done") },
      { id: "6", name: "Hold", to: to("2", "Tertunda", "new") },
    ];
    expect(pickStatusTransition(custom, "closed")).toEqual({ id: "7" });
  });

  it("refuses to guess between several non-default target statuses", () => {
    const custom = [
      { id: "7", name: "Cancel", to: to("1", "Batal", "done") },
      { id: "6", name: "Ship", to: to("2", "Selesai", "done") },
    ];
    expect(pickStatusTransition(custom, "closed")).toEqual({
      ambiguous: ["Batal", "Selesai"],
    });
  });

  it("returns null when no transition lands in the category", () => {
    expect(
      pickStatusTransition(
        [{ id: "4", name: "x", to: to("1", "Hold", "new") }],
        "closed"
      )
    ).toBeNull();
  });
});

describe("priorityNameCandidates", () => {
  it("offers the aliases a project might use, best first", () => {
    expect(priorityNameCandidates("urgent")[0]).toBe("Highest");
    expect(priorityNameCandidates("urgent")).toContain("Blocker");
    expect(priorityNameCandidates("medium")).toEqual(["Medium", "Normal"]);
  });
});

describe("normalizeOverrides", () => {
  it("lowercases keys and drops values outside the target enums", () => {
    expect(
      normalizeOverrides(
        {
          status: { "Ready For QA": "resolved", Broken: "not_a_status" },
          priority: { Spicy: "urgent" },
        },
        ENUMS
      )
    ).toEqual({
      status: { "ready for qa": "resolved" },
      type: undefined,
      priority: { spicy: "urgent" },
    });
  });

  it("returns null when nothing survives validation", () => {
    expect(normalizeOverrides({ status: { a: "nope" } }, ENUMS)).toBeNull();
    expect(normalizeOverrides({}, ENUMS)).toBeNull();
    expect(normalizeOverrides(null, ENUMS)).toBeNull();
    expect(normalizeOverrides("not an object", ENUMS)).toBeNull();
  });
});

const REMOTE = [
  { id: "1", name: "To Do", category: "new" },
  { id: "2", name: "On Hold", category: "new" },
  { id: "3", name: "In Progress", category: "indeterminate" },
  { id: "4", name: "In review", category: "indeterminate" },
  { id: "5", name: "Done", category: "done" },
  { id: "6", name: "Cancelled", category: "done" },
];
const OVERRIDES = { status: { "in review": "resolved" as const } };

describe("buildStatusMap", () => {
  it("seeds a map with one default per Menara status", () => {
    const map = buildStatusMap(REMOTE, null, OVERRIDES);
    const byId = Object.fromEntries(map.map((e) => [e.id, e]));
    expect(byId["4"]?.status).toBe("resolved");
    expect(byId["6"]?.status).toBe("closed");
    const defaults = map.filter((e) => e.isDefault).map((e) => e.id);
    expect(defaults.sort()).toEqual(["1", "3", "4", "5"]);
    expect(byId["2"]?.isDefault).toBe(false);
    expect(byId["6"]?.isDefault).toBe(false);
  });

  it("keeps previous choices, refreshes names, adds and drops ids", () => {
    const previous: JiraStatusMapEntry[] = [
      ...buildStatusMap(REMOTE, null, OVERRIDES).map((e) =>
        e.id === "6" ? { ...e, status: "open" as const } : e
      ),
      {
        id: "99",
        name: "Gone",
        category: "new",
        status: "open",
        isDefault: false,
      },
    ];
    const remote = REMOTE.map((r) =>
      r.id === "4" ? { ...r, name: "Review" } : r
    ).concat([{ id: "7", name: "UAT", category: "indeterminate" }]);
    const map = buildStatusMap(remote, previous, OVERRIDES);
    const byId = Object.fromEntries(map.map((e) => [e.id, e]));
    expect(byId["6"]?.status).toBe("open");
    expect(byId["4"]).toMatchObject({ name: "Review", status: "resolved" });
    expect(byId["7"]).toMatchObject({
      status: "in_progress",
      isDefault: false,
    });
    expect(byId["99"]).toBeUndefined();
    expect(
      map.filter((e) => e.status === "closed" && e.isDefault)
    ).toHaveLength(1);
  });
});

describe("mapStatus with a status map", () => {
  const map = buildStatusMap(REMOTE, null, OVERRIDES).map((e) =>
    e.id === "6" ? { ...e, status: "open" as const } : e
  );
  it("prefers the entry by id", () => {
    expect(
      mapStatus({ id: "6", name: "Cancelled", categoryKey: "done" }, null, map)
    ).toBe("open");
  });
  it("falls back to category for unknown ids and null maps", () => {
    expect(
      mapStatus({ id: "99", name: "X", categoryKey: "done" }, null, map)
    ).toBe("closed");
    expect(
      mapStatus({ id: "6", name: "Cancelled", categoryKey: "done" }, null, null)
    ).toBe("closed");
  });
});

describe("defaultJiraStatusFor / pickTransitionTo", () => {
  it("finds the default entry per status", () => {
    expect(
      defaultJiraStatusFor(buildStatusMap(REMOTE, null, OVERRIDES), "resolved")
        ?.id
    ).toBe("4");
  });
  it("picks the transition by target status id", () => {
    const transitions = [{ id: "31", to: { id: "5", name: "Done" } }];
    expect(pickTransitionTo(transitions, "5")).toEqual({ id: "31" });
    expect(pickTransitionTo(transitions, "9")).toBeNull();
  });
});
