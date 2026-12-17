// @vitest-environment happy-dom
// A synced issue shows its Jira status (name + the Menara status dot) and, when
// the link has a status map, picks among the Jira statuses grouped by Menara
// status; the board card shows the Jira name as a badge.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatusProperty } from "@/components/issue-property-trigger";
import { IssueBoard } from "@/components/issues-board";
import en from "@/messages/en.json";
import { columnsOf } from "./support/board-columns";

vi.mock("@/i18n/navigation", () => ({
  Link: ({ children }: { children: React.ReactNode }) => (
    <span>{children}</span>
  ),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const MAP = [
  {
    id: "1",
    name: "To Do",
    category: "new",
    status: "open" as const,
    isDefault: true,
  },
  {
    id: "3",
    name: "Doing",
    category: "indeterminate",
    status: "in_progress" as const,
    isDefault: true,
  },
  {
    id: "4",
    name: "In review",
    category: "indeterminate",
    status: "in_progress" as const,
    isDefault: false,
  },
  {
    id: "9",
    name: "Shipped",
    category: "done",
    status: "closed" as const,
    isDefault: true,
  },
];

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

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        {node}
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

async function open() {
  const trigger = container.querySelector<HTMLElement>("button");
  if (!trigger) throw new Error("no trigger");
  await click(trigger);
  return trigger;
}

describe("StatusProperty with a Jira status", () => {
  it("shows the Jira name and picks by Jira status id", async () => {
    const onChange = vi.fn();
    const onJiraChange = vi.fn();
    await render(
      <StatusProperty
        variant="row"
        value="in_progress"
        onChange={onChange}
        jira={{ id: "3", name: "Doing", statusMap: MAP }}
        onJiraChange={onJiraChange}
      />
    );
    const trigger = container.querySelector("button");
    expect(trigger?.textContent).toContain("Doing");
    expect(trigger?.textContent).not.toContain("In progress");

    await open();
    const groups = Array.from(
      document.querySelectorAll('[data-slot="select-label"]')
    ).map((g) => g.textContent);
    expect(groups).toEqual(["Open", "In progress", "Closed"]);
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]')
    ).find((o) => o.textContent?.includes("In review"));
    if (!option) throw new Error("no In review option");
    await click(option);
    expect(onJiraChange).toHaveBeenCalledWith("4");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("without a map keeps the four Menara statuses and shows the Jira name as a suffix", async () => {
    const onChange = vi.fn();
    await render(
      <StatusProperty
        variant="row"
        value="in_progress"
        onChange={onChange}
        jira={{ id: "3", name: "Doing", statusMap: null }}
      />
    );
    const trigger = await open();
    expect(trigger.textContent).toContain("In progress");
    expect(trigger.textContent).toContain("Doing");
    const labels = Array.from(document.querySelectorAll('[role="option"]')).map(
      (o) => o.textContent
    );
    expect(labels).toEqual(["Open", "In progress", "Resolved", "Closed"]);
  });

  it("an unsynced issue shows only the Menara status", async () => {
    await render(
      <StatusProperty variant="row" value="open" onChange={() => {}} />
    );
    expect(container.querySelector("button")?.textContent).toContain("Open");
  });
});

describe("issue board card Jira badge", () => {
  const card = (
    jiraStatusName: string | null,
    jiraStatusIsDefault: boolean | undefined
  ) =>
    renderToString(
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <IssueBoard
          columns={columnsOf([
            {
              id: "i1",
              number: 1,
              title: "Synced",
              status: "open",
              keyPrefix: "ACME",
              jiraStatusName,
              jiraStatusIsDefault,
            },
          ])}
          onStatusChange={() => {}}
          swimlane="none"
        />
      </IntlProvider>
    );

  it("hides the chip for the project's default status, whatever its name", () => {
    expect(card("Backlog", true)).not.toContain('data-slot="jira-status"');
  });

  it("shows it for a mapped status that is not the default", () => {
    const html = card("Ready for QA", false);
    expect(html).toContain('data-slot="jira-status"');
    expect(html).toContain("Ready for QA");
  });

  it("shows none for an issue without a Jira status", () => {
    expect(card(null, false)).not.toContain('data-slot="jira-status"');
    expect(card(null, undefined)).not.toContain('data-slot="jira-status"');
  });
});
