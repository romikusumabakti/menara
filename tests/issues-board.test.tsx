// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BoardIssue,
  IssueBoard,
  type Status,
} from "@/components/issues-board";
import en from "@/messages/en.json";
import { columnsOf } from "./support/board-columns";

vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const issues: BoardIssue[] = [
  {
    id: "i1",
    number: 1,
    title: "Fix the export",
    status: "open",
    keyPrefix: "ACME",
  },
];

let container: HTMLDivElement;
let root: Root;
let onStatusChange: ReturnType<typeof vi.fn<(id: string, s: Status) => void>>;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("element not found");
  await act(async () => (el as HTMLElement).click());
  await settle();
}

async function press(target: Element | null | undefined, key: string) {
  if (!target) throw new Error("element not found");
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
    );
  });
  await settle();
}

const menuItems = () =>
  [...document.querySelectorAll('[role="menuitem"]')] as HTMLElement[];
const menuItem = (label: string) =>
  menuItems().find((el) => el.textContent?.trim() === label);
const menuButton = () =>
  [...container.querySelectorAll("button")].find((b) =>
    /issue actions/i.test(b.getAttribute("aria-label") ?? "")
  );

beforeEach(async () => {
  onStatusChange = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <IssueBoard
          columns={columnsOf(issues)}
          onStatusChange={onStatusChange}
        />
      </IntlProvider>
    );
  });
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

describe("issue board card", () => {
  it("a card has no status select", () => {
    const card = container.querySelector("[data-board-card]");
    expect(card).not.toBeNull();
    expect(card?.querySelector('[data-slot="select-trigger"]')).toBeNull();
    expect(card?.querySelector('[role="combobox"]')).toBeNull();
  });

  it("Move to lists the other statuses and moves the issue", async () => {
    const button = menuButton();
    expect(button?.getAttribute("aria-label")).toContain("ACME-1");
    await click(button);
    await click(menuItem(en.issues.board.moveTo));
    // Every status the column drop would take: all but the card's own.
    const offered = menuItems()
      .map((el) => el.textContent?.trim())
      .filter((label) => label !== en.issues.board.moveTo);
    expect(offered).toEqual([
      en.issues.status.in_progress,
      en.issues.status.resolved,
      en.issues.status.closed,
    ]);

    await click(menuItem(en.issues.status.resolved));
    // The drop's own call shape: (issue id, new status).
    expect(onStatusChange).toHaveBeenCalledExactlyOnceWith("i1", "resolved");
    const live = container.querySelector('[role="status"]');
    expect(live?.getAttribute("aria-live") ?? "polite").toBe("polite");
    expect(live?.textContent).toBe("Moved to Resolved");
  });

  it("the menu opens from the keyboard", async () => {
    const card = container.querySelector("[data-board-card]");
    // The menu button is a real, tabbable button right after the card's key
    // link, so one Tab from the card reaches it.
    const focusables = [
      ...(card?.querySelectorAll("a[href], button") ?? []),
    ] as HTMLElement[];
    expect(focusables[1]).toBe(menuButton());
    expect(menuButton()?.tabIndex).toBe(0);

    menuButton()?.focus();
    await press(menuButton(), "ArrowDown");
    expect(menuItem(en.issues.board.moveTo)).toBeDefined();
    await press(menuItem(en.issues.board.moveTo), "ArrowRight");
    expect(menuItem(en.issues.status.closed)).toBeDefined();
    await press(menuItem(en.issues.status.closed), "Enter");
    expect(onStatusChange).toHaveBeenCalledExactlyOnceWith("i1", "closed");
  });
});

describe("issue board columns", () => {
  async function show(props: Partial<React.ComponentProps<typeof IssueBoard>>) {
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={en} timeZone="UTC">
          <IssueBoard
            columns={columnsOf(issues)}
            onStatusChange={onStatusChange}
            {...props}
          />
        </IntlProvider>
      );
    });
    await settle();
  }
  const header = (status: Status) =>
    container.querySelector(`[data-board-header="${status}"]`);

  it("the header shows the server's count, not the loaded cards", async () => {
    const columns = columnsOf(issues);
    columns.open = { ...columns.open, total: 44, hasNextPage: true };
    await show({ columns });
    expect(
      container.querySelectorAll('[data-board-column="open"] [data-board-card]')
    ).toHaveLength(1);
    expect(header("open")?.textContent).toContain("44");
  });

  it("a collapsed column is a strip with its name and count and no cards", async () => {
    const onToggleCollapsed = vi.fn();
    const columns = columnsOf(issues);
    columns.resolved = { issues: [], total: 12 };
    await show({
      columns,
      collapsed: new Set<Status>(["resolved", "closed"]),
      onToggleCollapsed,
    });
    const strip = container.querySelector(
      '[data-board-collapsed="resolved"]'
    ) as HTMLElement | null;
    expect(strip?.textContent).toContain(en.issues.status.resolved);
    expect(strip?.textContent).toContain("12");
    expect(strip?.querySelector("[data-board-card]")).toBeNull();
    expect(container.querySelector('[data-board-collapsed="open"]')).toBeNull();
    const expand = strip?.querySelector("button");
    expect(expand?.getAttribute("aria-expanded")).toBe("false");
    // The accessible name carries the count, not only the status.
    expect(expand?.getAttribute("aria-label")).toBe(
      `Expand ${en.issues.status.resolved} (12)`
    );
    await click(expand);
    expect(onToggleCollapsed).toHaveBeenCalledExactlyOnceWith("resolved");
  });

  it("with swimlanes the headers keep the status totals", async () => {
    const columns = columnsOf(issues);
    columns.open = { ...columns.open, total: 44 };
    await show({ columns, swimlane: "assignee" });
    expect(header("open")?.textContent).toContain("44");
  });
});

describe("board truncation notice", () => {
  it("is gone from every language and from the page", async () => {
    const { readFileSync } = await import("node:fs");
    for (const l of ["en", "id", "es", "zh", "ar"]) {
      expect(readFileSync(`messages/${l}.json`, "utf8")).not.toContain(
        "boardTruncated"
      );
    }
    expect(
      readFileSync("components/global-issues-client.tsx", "utf8")
    ).not.toContain("boardTruncated");
    expect(readFileSync("lib/issue-query.ts", "utf8")).not.toContain(
      "BOARD_LIMIT"
    );
  });
});
