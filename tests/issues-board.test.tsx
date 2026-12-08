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
        <IssueBoard issues={issues} onStatusChange={onStatusChange} />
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
