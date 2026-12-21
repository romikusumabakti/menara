// @vitest-environment happy-dom
// The issue list's status cell shows what the issue page shows: for a synced
// issue whose project link has a status map, the Jira status (with the dot
// of the Menara status it maps to), picked by Jira status id; otherwise the
// four Menara statuses.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider, useTranslations } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueTableColumns } from "@/components/issue-table-columns";
import { STATUS_DOT } from "@/components/issues-board";
import type { JiraStatusMapEntry } from "@/lib/db/schema";
import en from "@/messages/en.json";
import type { GlobalIssue } from "@/web/api/issues";

vi.mock("@/i18n/navigation", () => ({
  Link: ({ children }: { children: React.ReactNode }) => (
    <span>{children}</span>
  ),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const MAPS: Record<string, JiraStatusMapEntry[]> = {
  p1: [
    {
      id: "1",
      name: "To Do",
      category: "new",
      status: "open",
      isDefault: true,
    },
    {
      id: "10",
      name: "UAT",
      category: "indeterminate",
      status: "in_progress",
      isDefault: false,
    },
    {
      id: "11",
      name: "In review",
      category: "indeterminate",
      status: "in_progress",
      isDefault: false,
    },
  ],
};

const ROW = {
  id: "i1",
  projectId: "p1",
  number: 1,
  title: "Synced",
  status: "in_progress",
  priority: "medium",
  type: "task",
  jiraKey: null,
  jiraStatusId: "10",
  jiraStatusName: "UAT",
  project: { id: "p1", name: "ACME", key: "ACME" },
  assignee: null,
  labels: [],
} as unknown as GlobalIssue;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

type Handlers = {
  onStatusChange?: (id: string, status: string) => void;
  onJiraStatusChange?: (
    id: string,
    jiraStatusId: string,
    projectId: string
  ) => void;
};

function StatusCell({
  row,
  maps,
  handlers,
}: {
  row: GlobalIssue;
  maps: Record<string, JiraStatusMapEntry[]>;
  handlers: Handlers;
}) {
  const t = useTranslations("issues");
  const column = issueTableColumns({
    t,
    usersFor: () => [],
    onStatusChange: handlers.onStatusChange ?? (() => {}),
    onPriorityChange: () => {},
    onAssigneeChange: () => {},
    jiraStatusMaps: maps,
    onJiraStatusChange: handlers.onJiraStatusChange ?? (() => {}),
  }).find((c) => c.id === "status");
  const cell = column?.cell;
  if (typeof cell !== "function") throw new Error("no status cell");
  return <>{cell({ row: { original: row } } as never)}</>;
}

async function render(
  row: GlobalIssue,
  maps: Record<string, JiraStatusMapEntry[]>,
  handlers: Handlers = {}
) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <StatusCell row={row} maps={maps} handlers={handlers} />
      </IntlProvider>
    );
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0 })
    );
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    el.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, button: 0 })
    );
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
  });
}

describe("issue list status cell", () => {
  it("status cell shows the Jira status name for a mapped row", async () => {
    await render(ROW, MAPS);
    const trigger = container.querySelector("button");
    expect(trigger?.textContent).toContain("UAT");
    expect(trigger?.textContent).not.toContain("In progress");
    expect(
      trigger?.querySelector(`.${STATUS_DOT.in_progress.replace(/ /g, ".")}`)
    ).not.toBeNull();
  });

  it("picking a Jira status calls onJiraStatusChange with its id", async () => {
    const onJiraStatusChange = vi.fn();
    const onStatusChange = vi.fn();
    await render(ROW, MAPS, { onJiraStatusChange, onStatusChange });
    const trigger = container.querySelector("button");
    if (!trigger) throw new Error("no trigger");
    await click(trigger);
    const groups = Array.from(
      document.querySelectorAll('[data-slot="select-label"]')
    ).map((g) => g.textContent);
    expect(groups).toEqual(["Open", "In progress"]);
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]')
    ).find((o) => o.textContent?.includes("In review"));
    if (!option) throw new Error("no In review option");
    await click(option);
    expect(onJiraStatusChange).toHaveBeenCalledWith("i1", "11", ROW.projectId);
    expect(onStatusChange).not.toHaveBeenCalled();
  });

  it("falls back to the Menara status picker without a map", async () => {
    await render(ROW, {});
    const trigger = container.querySelector("button");
    expect(trigger?.textContent).toContain("In progress");
    expect(trigger?.textContent).not.toContain("UAT");
  });

  it("shows the Jira name read-only when the map lacks the row's status id", async () => {
    await render(
      { ...ROW, jiraStatusId: "99", jiraStatusName: "Blocked" },
      MAPS
    );
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toContain("Blocked");
    expect(
      container.querySelector(`.${STATUS_DOT.in_progress.replace(/ /g, ".")}`)
    ).not.toBeNull();
  });

  it("keeps the Menara picker for an unsynced row in a mapped project", async () => {
    await render({ ...ROW, jiraStatusId: null, jiraStatusName: null }, MAPS);
    expect(container.querySelector("button")?.textContent).toContain(
      "In progress"
    );
  });
});
