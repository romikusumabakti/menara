// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueRowMenu } from "@/components/issue-row-menu";
import { IssueBoard, STATUS_DOT } from "@/components/issues-board";
import { DataTable } from "@/components/ui/data-table";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { RowActions } from "@/components/ui/row-actions";
import { ROW_LINK, RowContextMenu } from "@/components/ui/row-context-menu";
import en from "@/messages/en.json";
import type { GlobalIssue } from "@/web/api/issues";
import { columnsOf } from "./support/board-columns";

vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
  Link: ({
    href,
    children,
    ...props
  }: React.ComponentProps<"a"> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        {node}
      </IntlProvider>
    );
  });
}

/** Right-clicks `selector`; true when the browser's own menu would open. */
async function rightClick(selector: string, pointerType = "mouse") {
  const el = document.querySelector(selector);
  if (!el) throw new Error(`${selector} not found`);
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: 10,
    clientY: 10,
  });
  await act(async () => {
    if (pointerType === "touch") {
      const press = new MouseEvent("pointerdown", { bubbles: true });
      Object.defineProperty(press, "pointerType", { value: "touch" });
      el.dispatchEvent(press);
    }
    el.dispatchEvent(event);
  });
  await settle();
  return !event.defaultPrevented;
}

const items = () =>
  [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].map((el) =>
    el.textContent?.trim()
  );
const item = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(
    (el) => el.textContent?.trim() === label
  );
async function choose(label: string) {
  const el = item(label);
  if (!el) throw new Error(`${label} not found in ${items().join(", ")}`);
  await act(async () => el.click());
  await settle();
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  window.getSelection()?.removeAllRanges();
  await act(async () => root.unmount());
  container.remove();
});

describe("RowContextMenu", () => {
  const open = vi.fn();
  const rename = vi.fn();
  const remove = vi.fn();
  beforeEach(() => vi.clearAllMocks());

  const row = (extra?: React.ReactNode, disabled = false) => (
    <RowContextMenu render={<div id="row" />}>
      <span id="text">Row text</span>
      {extra}
      <RowActions
        label="Row actions"
        primary={{ label: "Open", onSelect: open }}
        items={[
          {
            label: "Delete",
            destructive: true,
            onSelect: remove,
          },
          { label: "Rename", onSelect: rename },
        ]}
        disabled={disabled}
      />
    </RowContextMenu>
  );

  it("offers the primary action and the ⋯ items, and runs the chosen one", async () => {
    await render(row());
    expect(await rightClick("#text")).toBe(false);
    expect(items()).toEqual(["Open", "Rename", "Delete"]);
    await choose("Rename");
    expect(rename).toHaveBeenCalledTimes(1);
    expect(items()).toEqual([]);
  });

  it("keeps the ⋯ menu's press, drag and release working inside a row", async () => {
    await render(row());
    const trigger = document.querySelector('[aria-label="Row actions"]');
    const fire = (el: Element | null | undefined, type: string) =>
      act(async () => {
        el?.dispatchEvent(
          new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 })
        );
      });
    await fire(trigger, "mousedown");
    // Base UI takes a release for a plain click during the first 200 ms.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await fire(item("Rename"), "mouseup");
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it("works on a DataTable row through its RowActions column", async () => {
    await render(
      <DataTable
        countLabel={(count) => `${count} rows`}
        data={[{ id: "a", name: "Alpha" }]}
        columns={[
          { accessorKey: "name", header: "Name" },
          {
            id: "actions",
            header: "",
            cell: () => (
              <RowActions
                label="Row actions"
                items={[{ label: "Rename", onSelect: rename }]}
              />
            ),
          },
        ]}
      />
    );
    expect(await rightClick("tbody td")).toBe(false);
    expect(items()).toEqual(["Rename"]);
    expect(
      document.querySelector("tbody tr")?.hasAttribute("data-popup-open")
    ).toBe(true);
    await choose("Rename");
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it("puts the row's link first, and prefers the link under the pointer", async () => {
    await render(
      row(
        <>
          <a id="main" href="https://example.com/main" {...ROW_LINK}>
            main
          </a>
          <a id="other" href="https://example.com/other">
            other
          </a>
        </>
      )
    );
    await rightClick("#text");
    expect(items()).toEqual([
      en.common.openInNewTab,
      en.common.copyLink,
      "Open",
      "Rename",
      "Delete",
    ]);
    expect(item(en.common.openInNewTab)?.getAttribute("href")).toBe(
      "https://example.com/main"
    );
    await rightClick("#other");
    expect(item(en.common.openInNewTab)?.getAttribute("href")).toBe(
      "https://example.com/other"
    );
  });

  it("copies the link", async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue();
    await render(
      row(
        <a id="main" href="https://example.com/main">
          main
        </a>
      )
    );
    await rightClick("#main");
    await choose(en.common.copyLink);
    expect(writeText).toHaveBeenCalledWith("https://example.com/main");
  });

  it("leaves the browser's menu over selected text, but not over a word the right-click itself selected", async () => {
    await render(row());
    const text = document.querySelector("#text") as HTMLElement;
    const press = () =>
      act(async () => {
        text.dispatchEvent(
          new MouseEvent("pointerdown", { bubbles: true, button: 2 })
        );
      });
    const select = () =>
      window.getSelection()?.setBaseAndExtent(text, 0, text, 1);

    await press();
    select();
    expect(await rightClick("#text")).toBe(false);
    expect(items()).toHaveLength(3);
    await choose("Rename");

    select();
    await press();
    expect(await rightClick("#text")).toBe(true);
    expect(items()).toEqual([]);
  });

  it("leaves the browser's menu in a text field, on touch, and without actions", async () => {
    await render(row(<input id="field" />));
    expect(await rightClick("#field")).toBe(true);
    expect(await rightClick("#text", "touch")).toBe(true);
    await render(row(undefined, true));
    expect(await rightClick("#text")).toBe(true);
    await render(
      <RowContextMenu render={<div />}>
        <span id="text">No actions</span>
      </RowContextMenu>
    );
    expect(await rightClick("#text")).toBe(true);
    expect(items()).toEqual([]);
  });

  it("ignores a right-click in a dialog the row opened", async () => {
    await render(
      row(
        <Dialog open>
          <DialogContent>
            <DialogTitle id="title">Title</DialogTitle>
          </DialogContent>
        </Dialog>
      )
    );
    expect(await rightClick("#title")).toBe(true);
    expect(items()).toEqual([]);
  });
});

describe("issue menus", () => {
  it("a board card offers its link and Move to", async () => {
    await render(
      <IssueBoard
        columns={columnsOf([
          {
            id: "i1",
            number: 1,
            title: "Fix the export",
            status: "open",
            keyPrefix: "ACME",
          },
        ])}
        onStatusChange={vi.fn()}
      />
    );
    await rightClick("[data-board-card]");
    expect(items()).toEqual([
      en.common.openInNewTab,
      en.common.copyLink,
      en.issues.board.moveTo,
    ]);
    expect(item(en.common.openInNewTab)?.getAttribute("href")).toMatch(
      /\/ACME\/issues\/1$/
    );
  });

  const issue = {
    id: "i1",
    projectId: "p1",
    status: "open",
    jiraStatusId: null,
    jiraStatusName: null,
  } as GlobalIssue;
  const map = [
    { id: "10", name: "To Do", status: "open" },
    { id: "20", name: "Checking", status: "in_review" },
  ] as React.ComponentProps<typeof IssueRowMenu>["statusMap"];
  const table = (
    props: Partial<React.ComponentProps<typeof IssueRowMenu>> = {}
  ) => (
    <RowContextMenu
      render={<div id="row" />}
      menu={
        <IssueRowMenu
          issue={issue}
          statusMap={undefined}
          onStatusChange={vi.fn()}
          onJiraStatusChange={vi.fn()}
          {...props}
        />
      }
    />
  );

  it("a table row sets the status", async () => {
    const onStatusChange = vi.fn();
    await render(table({ onStatusChange }));
    await rightClick("#row");
    await choose(en.issues.columnStatus);
    await choose(en.issues.status.resolved);
    expect(onStatusChange).toHaveBeenCalledWith("i1", "resolved");
    expect(items()).toEqual([]);
  });

  it("the Status item shows the status the row has now", async () => {
    await render(table({ issue: { ...issue, status: "in_progress" } }));
    await rightClick("#row");
    const dot = item(en.issues.columnStatus)?.querySelector("span");
    expect(dot?.className).toContain(STATUS_DOT.in_progress);
  });

  it("choosing the current status changes nothing", async () => {
    const onStatusChange = vi.fn();
    await render(table({ onStatusChange }));
    await rightClick("#row");
    await choose(en.issues.columnStatus);
    await choose(en.issues.status.open);
    expect(onStatusChange).not.toHaveBeenCalled();
  });

  it("a synced row sets a Jira status, and is read-only when its own is not mapped", async () => {
    const onJiraStatusChange = vi.fn();
    const synced = { ...issue, jiraStatusId: "10", jiraStatusName: "To Do" };
    await render(table({ issue: synced, statusMap: map, onJiraStatusChange }));
    await rightClick("#row");
    await choose(en.issues.columnStatus);
    await choose("Checking");
    expect(onJiraStatusChange).toHaveBeenCalledWith("i1", "20", "p1");

    await render(
      table({ issue: { ...synced, jiraStatusId: "99" }, statusMap: map })
    );
    await rightClick("#row");
    expect(item(en.issues.columnStatus)?.getAttribute("aria-disabled")).toBe(
      "true"
    );
  });
});
