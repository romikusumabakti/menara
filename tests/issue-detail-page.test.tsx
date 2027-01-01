// @vitest-environment happy-dom
// The issue page (Linear pattern): a main column with a borderless title and
// description that save on blur (title also on Enter) with the `updatedAt` the
// page last saw, inline Saved / error feedback, a "Changed by someone else"
// banner on 409 that reloads the server version and keeps the user's text to
// copy; a properties sidebar from `lg` and a chip row below it. Without
// `issue: write` everything is read-only (no pickers, no editors).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueDetail } from "@/web/api/issues";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
  useRouter: () => ({ refresh: vi.fn() }),
}));

const updateIssue = vi.fn();
const addComment = vi.fn();
// It reads its own data (tests/chat-cards.test.tsx).
const discussions = vi.fn((_: { hold?: boolean }) => null);
vi.mock("@/web/components/chat/issue-discussions", () => ({
  IssueDiscussions: (props: { hold?: boolean }) => discussions(props),
}));
// It reads its own data (tests/chat-discuss.test.tsx).
vi.mock("@/web/components/chat/discuss-in-chat", () => ({
  DiscussInChatButton: () => null,
  useDiscussInChat: () => null,
}));
vi.mock("@/web/api/issues", () => ({
  updateIssue: (...args: unknown[]) => updateIssue(...args),
  addComment: (...args: unknown[]) => addComment(...args),
}));
const setIssueLabels = vi.fn();
vi.mock("@/web/api/labels", () => ({
  setIssueLabels: (...args: unknown[]) => setIssueLabels(...args),
}));
vi.mock("@/web/api/test-runs", () => ({ recordTestRun: vi.fn() }));
vi.mock("@/web/api/issue-attachments", () => ({
  deleteIssueAttachment: vi.fn(),
}));
vi.mock("@/web/api/knowledge", () => ({
  listTreeNodesQuery: () => ({
    queryKey: ["knowledge", "listTreeNodes", []],
    queryFn: async () => [],
  }),
}));

const { IssueDetailClient } = await import(
  "../web/routes/$locale/_app/-components/project/issue-detail-client"
);

const ISSUE_ID = "00000000-0000-4000-8000-0000000000a1";
const PROJECT = "00000000-0000-4000-8000-0000000000b1";
const ENV = "00000000-0000-4000-8000-0000000000e1";
const USER = "00000000-0000-4000-8000-0000000000f1";
const LABEL = "00000000-0000-4000-8000-0000000000c1";
const OTHER = "00000000-0000-4000-8000-0000000000d1";

const T0 = "2026-11-19T08:00:00.000Z";
const T1 = "2026-11-19T08:05:00.000Z";
const T2 = "2026-11-19T08:06:00.000Z";

function issueFixture(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: ISSUE_ID,
    number: 12,
    title: "Checkout total off by one",
    description: "Seen on staging",
    status: "open",
    priority: "medium",
    type: "bug",
    projectId: PROJECT,
    environmentId: null,
    assigneeId: null,
    parentId: null,
    jiraKey: null,
    createdAt: T0,
    updatedAt: T0,
    project: { id: PROJECT, name: "Storefront", key: "SHOP" },
    environment: null,
    assignee: null,
    createdBy: { id: USER, name: "Rina Hartono", image: null },
    comments: [],
    labels: [],
    parent: null,
    children: [],
    events: [],
    ...over,
  } as unknown as IssueDetail;
}

/** What updateIssue returns: the updated row with its new `updatedAt`. */
function saved(row: Partial<Record<string, unknown>>, updatedAt: string) {
  return {
    success: true,
    data: { ...issueFixture(), ...row, updatedAt },
  };
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  updateIssue.mockReset();
  setIssueLabels.mockReset();
  setIssueLabels.mockResolvedValue({ success: true });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

type Props = React.ComponentProps<typeof IssueDetailClient>;

function ui(props: Partial<Props>) {
  return (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <IssueDetailClient
          issue={issueFixture()}
          users={[{ id: USER, name: "Rina Hartono", image: null }]}
          environments={[{ id: ENV, name: "Staging" }]}
          siblings={[]}
          attachments={[]}
          testRuns={[]}
          allLabels={[{ id: LABEL, name: "regression", color: "#dc2626" }]}
          canEdit
          onReload={async () => issueFixture()}
          {...props}
        />
      </IntlProvider>
    </QueryClientProvider>
  );
}

async function mount(props: Partial<Props> = {}) {
  await act(async () => {
    root.render(ui(props));
  });
  if (props.canEdit !== false) {
    await vi.waitFor(() => {
      if (!document.querySelector(".ProseMirror")) throw new Error("no editor");
    });
  }
  await act(async () => {});
}

const titleInput = () =>
  document.querySelector('textarea[aria-label="Title"]') as HTMLTextAreaElement;
const editorDom = () => document.querySelector(".ProseMirror") as HTMLElement;
const editor = () => (editorDom() as HTMLElement & { editor: Editor }).editor;
const sidebar = () =>
  document.querySelector('aside[aria-label="Properties"]') as HTMLElement;
const chipRow = () =>
  document.querySelector('[role="group"][aria-label="Properties"]') as
    | HTMLElement
    | undefined;
const text = () => document.body.textContent ?? "";

/** Text a screen reader gets (aria-hidden parts out). */
function spoken(el: Element) {
  const copy = el.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) {
    hidden.remove();
  }
  return (copy.textContent ?? "").replace(/\s+/g, " ").trim();
}

async function typeTitle(value: string) {
  const input = titleInput();
  await act(async () => {
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function blurTitle() {
  await act(async () => {
    titleInput().blur();
  });
  await act(async () => {});
}

/** Replaces the description and leaves the editor, as a user would. */
async function editDescription(markdown: string) {
  await act(async () => {
    editor().commands.focus();
    editor().commands.setContent(markdown, { contentType: "markdown" });
  });
  await act(async () => {
    editor().commands.blur();
    editorDom().blur();
  });
  await act(async () => {});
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

const button = (name: string) =>
  Array.from(document.querySelectorAll("button")).find(
    (b) => spoken(b) === name
  ) as HTMLButtonElement | undefined;

describe("issue page layout", () => {
  it("has a main column and a properties sidebar from lg, a chip row below lg", async () => {
    await mount();
    const layout = document.querySelector(
      '[data-slot="issue-layout"]'
    ) as HTMLElement;
    expect(layout.className).toContain("@3xl/page:grid-cols-");
    expect(sidebar().className).toContain("hidden");
    expect(sidebar().className).toContain("@3xl/page:flex");
    expect(chipRow()?.className).toContain("@3xl/page:hidden");
    // Title and description sit in the main column, borderless.
    const main = document.querySelector('[data-slot="issue-main"]');
    expect(main?.contains(titleInput())).toBe(true);
    expect(main?.contains(editorDom())).toBe(true);
    expect(titleInput().className).not.toContain("border");
    // Borderless but still shows keyboard focus (WCAG 2.4.7).
    expect(titleInput().className).toMatch(/focus-visible:ring-/);
  });

  it("shows Updated under the chip row below lg", async () => {
    await mount();
    const line = document.querySelector(
      '[data-slot="issue-dates-inline"]'
    ) as HTMLElement;
    expect(line.className).toContain("@3xl/page:hidden");
    expect(line.className).toContain("text-muted-foreground");
    expect(spoken(line)).toMatch(/^Updated .+$/);
    expect(line.querySelectorAll("time")).toHaveLength(1);
    // Right after the chip row, not inside it.
    expect(chipRow()?.nextElementSibling).toBe(line);
  });

  it("lists the properties in the sidebar with read-only dates", async () => {
    await mount();
    const rows = spoken(sidebar());
    for (const part of [
      "Status: Open",
      "Priority: Medium",
      "Assignee: Unassigned",
      "Type: Bug",
      "Labels: No labels",
      "Environment: None",
      "Updated",
    ]) {
      expect(rows).toContain(part);
    }
    // No parent and no candidates: no Parent row (as before).
    expect(rows).not.toContain("Parent");
    // Created is in the meta line under the title, not here.
    expect(rows).not.toContain("Created");
    // The dates are text, not pickers.
    const created = sidebar().querySelector('[data-slot="issue-dates"]');
    expect(created?.querySelector("button")).toBeNull();
  });

  it("keeps the title's save status beside the title, reserving no row under it", async () => {
    await mount();
    const input = document.querySelector(
      'textarea[aria-label="Title"]'
    ) as HTMLElement;
    const status = document.querySelector(
      '[data-slot="save-status"][data-field="title"]'
    ) as HTMLElement;
    // The input sits in the h1, which shares the row with the status.
    expect(status.parentElement).toBe(input.parentElement?.parentElement);
    expect(status.parentElement?.className).not.toContain("flex-col");
    expect(status.className).not.toContain("min-h-");
  });

  it("shows the Parent row when there are candidates", async () => {
    await mount({
      siblings: [
        { id: OTHER, number: 3, jiraKey: null, title: "Checkout epic" },
      ],
    });
    expect(spoken(sidebar())).toContain("Parent: No parent");
  });
});

describe("saving the title and description", () => {
  it("saves the title on blur with the updatedAt it saw, then shows Saved", async () => {
    updateIssue.mockResolvedValue(saved({ title: "Checkout total wrong" }, T1));
    await mount();
    await typeTitle("Checkout total wrong");
    await blurTitle();
    expect(updateIssue).toHaveBeenCalledWith(ISSUE_ID, {
      title: "Checkout total wrong",
      expectedUpdatedAt: T0,
    });
    await vi.waitFor(() =>
      expect(
        document.querySelector('[data-slot="save-status"][data-field="title"]')
          ?.textContent
      ).toBe("Saved")
    );
  });

  it("Enter in the title saves it", async () => {
    updateIssue.mockResolvedValue(saved({ title: "Refund email" }, T1));
    await mount();
    await typeTitle("Refund email");
    await act(async () => {
      titleInput().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
    });
    await act(async () => {});
    expect(updateIssue).toHaveBeenCalledTimes(1);
  });

  it("does not save when nothing changed", async () => {
    await mount();
    await act(async () => {
      titleInput().focus();
    });
    await blurTitle();
    await act(async () => {
      editor().commands.focus();
    });
    await act(async () => {
      editor().commands.blur();
      editorDom().blur();
    });
    await act(async () => {});
    expect(updateIssue).not.toHaveBeenCalled();
  });

  it("saves the description on blur and sends the next updatedAt after each save", async () => {
    updateIssue
      .mockResolvedValueOnce(saved({ title: "Renamed" }, T1))
      .mockResolvedValueOnce(
        saved({ title: "Renamed", description: "Steps then result" }, T2)
      );
    await mount();
    await typeTitle("Renamed");
    await blurTitle();
    await editDescription("Steps then result");
    expect(updateIssue).toHaveBeenCalledTimes(2);
    expect(updateIssue.mock.calls[1]).toEqual([
      ISSUE_ID,
      { description: "Steps then result", expectedUpdatedAt: T1 },
    ]);
    await vi.waitFor(() =>
      expect(
        document.querySelector(
          '[data-slot="save-status"][data-field="description"]'
        )?.textContent
      ).toBe("Saved")
    );
  });

  it("takes updatedAt from a property change before the next text save", async () => {
    updateIssue
      .mockResolvedValueOnce(saved({ priority: "high" }, T1))
      .mockResolvedValueOnce(saved({ title: "After priority" }, T2));
    await mount();
    const trigger = Array.from(sidebar().querySelectorAll("button")).find((b) =>
      spoken(b).startsWith("Priority")
    ) as HTMLElement;
    await act(async () => {
      trigger.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0 })
      );
      trigger.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 0 })
      );
    });
    if (trigger.getAttribute("aria-expanded") !== "true") await click(trigger);
    const option = await vi.waitFor(() => {
      const found = Array.from(
        document.querySelectorAll<HTMLElement>('[role="option"]')
      ).find((o) => (o.textContent ?? "").includes("High"));
      if (!found) throw new Error("no High option");
      return found;
    });
    await click(option);
    await vi.waitFor(() => expect(updateIssue).toHaveBeenCalledTimes(1));
    expect(updateIssue.mock.calls[0]).toEqual([ISSUE_ID, { priority: "high" }]);
    await typeTitle("After priority");
    await blurTitle();
    await vi.waitFor(() => expect(updateIssue).toHaveBeenCalledTimes(2));
    expect(updateIssue.mock.calls[1]?.[1]).toEqual({
      title: "After priority",
      expectedUpdatedAt: T1,
    });
  });

  it("adopts a refetched version only when it changes no text edited here", async () => {
    updateIssue.mockResolvedValue(saved({ title: "Edited" }, T2));
    await mount();
    // Someone changed a property: same text, newer updatedAt — safe to adopt.
    await act(async () => {
      root.render(
        ui({ issue: issueFixture({ status: "resolved", updatedAt: T1 }) })
      );
    });
    await typeTitle("Edited");
    await blurTitle();
    expect(updateIssue.mock.calls[0]?.[1]).toEqual({
      title: "Edited",
      expectedUpdatedAt: T1,
    });

    // Someone changed the description while the user's own edit is still
    // unsaved: not adopted, so the save is refused (409) instead of
    // overwriting theirs.
    await act(async () => {
      editor().commands.focus();
      editor().commands.setContent("Mine", { contentType: "markdown" });
    });
    await act(() => new Promise((r) => setTimeout(r, 400)));
    await act(async () => {
      root.render(
        ui({
          issue: issueFixture({
            title: "Edited",
            description: "Rewritten by Bayu",
            updatedAt: "2026-11-19T08:09:00.000Z",
          }),
        })
      );
    });
    expect(editorDom().textContent).toBe("Mine");
    await act(async () => {
      editor().commands.blur();
      editorDom().blur();
    });
    await act(async () => {});
    expect(updateIssue.mock.calls[1]?.[1]).toEqual({
      description: "Mine",
      expectedUpdatedAt: T2,
    });
  });

  it("shows a failed save inline with Retry", async () => {
    updateIssue
      .mockResolvedValueOnce({ success: false, message: "Failed to update" })
      .mockResolvedValueOnce(saved({ title: "Second try" }, T1));
    await mount();
    await typeTitle("Second try");
    await blurTitle();
    const status = () =>
      document.querySelector(
        '[data-slot="save-status"][data-field="title"]'
      ) as HTMLElement;
    await vi.waitFor(() => expect(status().textContent).toContain("Not saved"));
    // The text stays.
    expect(titleInput().value).toBe("Second try");
    const retry = status().querySelector("button") as HTMLButtonElement;
    await click(retry);
    await vi.waitFor(() => expect(updateIssue).toHaveBeenCalledTimes(2));
    expect(updateIssue.mock.calls[1]?.[1]).toEqual({
      title: "Second try",
      expectedUpdatedAt: T0,
    });
    await vi.waitFor(() => expect(status().textContent).toBe("Saved"));
  });

  it("on 409 keeps the user's text, offers Reload, and keeps it copyable after", async () => {
    updateIssue.mockResolvedValue({
      success: false,
      message: "Someone else changed this issue",
      code: "issueChanged",
    });
    const onReload = vi.fn(async () =>
      issueFixture({
        description: "Their version from Bayu",
        updatedAt: T2,
      })
    );
    await mount({ onReload });
    await editDescription("My careful repro steps");
    await vi.waitFor(() => expect(text()).toContain("Changed by someone else"));
    // Nothing discarded: the editor still holds the user's text.
    expect(editorDom().textContent).toContain("My careful repro steps");

    const reload = button("Reload") as HTMLButtonElement;
    expect(reload).toBeDefined();
    await click(reload);
    await vi.waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(editorDom().textContent).toContain("Their version from Bayu")
    );
    expect(text()).not.toContain("Changed by someone else");
    // The user's text is still on the page to copy.
    const kept = document.querySelector(
      '[data-slot="kept-text"] textarea'
    ) as HTMLTextAreaElement;
    expect(kept.value).toBe("My careful repro steps");
    expect(kept.readOnly).toBe(true);
    // Focus lands on the kept text, where the user continues.
    await vi.waitFor(() => expect(document.activeElement).toBe(kept));

    // The next save goes out against the reloaded version.
    updateIssue.mockResolvedValue(
      saved({ description: "Merged by hand" }, "2026-11-19T08:07:00.000Z")
    );
    await editDescription("Merged by hand");
    await vi.waitFor(() =>
      expect(updateIssue).toHaveBeenLastCalledWith(ISSUE_ID, {
        description: "Merged by hand",
        expectedUpdatedAt: T2,
      })
    );
  });
});

describe("after Reload with nothing to keep", () => {
  it("moves focus to the title", async () => {
    updateIssue.mockResolvedValue({
      success: false,
      message: "Someone else changed this issue",
      code: "issueChanged",
    });
    // The server already has the very text the user typed.
    const onReload = vi.fn(async () =>
      issueFixture({ description: "Same words", updatedAt: T2 })
    );
    await mount({ onReload });
    await editDescription("Same words");
    await vi.waitFor(() => expect(text()).toContain("Changed by someone else"));
    await click(button("Reload") as HTMLButtonElement);
    await vi.waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(document.activeElement).toBe(titleInput()));
    expect(document.querySelector('[data-slot="kept-text"]')).toBeNull();
  });
});

describe("label toggles", () => {
  const SECOND = "00000000-0000-4000-8000-0000000000c2";
  const twoLabels = [
    { id: LABEL, name: "regression", color: "#dc2626" },
    { id: SECOND, name: "checkout", color: "#2563eb" },
  ];

  async function toggle(name: string) {
    const trigger = Array.from(sidebar().querySelectorAll("button")).find((b) =>
      spoken(b).startsWith("Labels")
    ) as HTMLElement;
    if (trigger.getAttribute("aria-expanded") !== "true") await click(trigger);
    const option = await vi.waitFor(() => {
      const found = Array.from(
        document.querySelectorAll<HTMLElement>('[role="option"]')
      ).find((o) => (o.textContent ?? "").includes(name));
      if (!found) throw new Error(`no label ${name}`);
      return found;
    });
    await click(option);
    await act(async () => {});
  }

  const pressed = (name: string) =>
    Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
      .find((o) => (o.textContent ?? "").includes(name))
      ?.getAttribute("aria-selected");

  it("on failure reverts to the last set the server confirmed", async () => {
    let failFirst: (v: { success: false }) => void = () => {};
    setIssueLabels
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            failFirst = resolve;
          })
      )
      .mockResolvedValueOnce({ success: false });
    await mount({
      allLabels: twoLabels,
      issue: issueFixture({ labels: [] }),
    });
    // The second toggle waits in the queue behind the first.
    await toggle("regression");
    expect(pressed("regression")).toBe("true");
    await toggle("checkout");
    expect(setIssueLabels).toHaveBeenCalledTimes(1);
    expect(pressed("checkout")).toBe("true");
    // The first fails while the second still waits: no flicker yet.
    await act(async () => failFirst({ success: false }));
    await vi.waitFor(() => expect(setIssueLabels).toHaveBeenCalledTimes(2));
    expect(setIssueLabels.mock.calls[1]?.[1]).toEqual([LABEL, SECOND]);
    // Both failed: the server never confirmed "regression" either, so back
    // to none, not to the ["regression"] the second toggle started from.
    await vi.waitFor(() => expect(pressed("checkout")).toBe("false"));
    expect(pressed("regression")).toBe("false");
  });

  it("keeps a confirmed set when a later toggle fails (control)", async () => {
    setIssueLabels
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false });
    await mount({ allLabels: twoLabels, issue: issueFixture({ labels: [] }) });
    await toggle("regression");
    await vi.waitFor(() => expect(setIssueLabels).toHaveBeenCalledTimes(1));
    await act(async () => {});
    await toggle("checkout");
    await vi.waitFor(() => expect(setIssueLabels).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(pressed("checkout")).toBe("false"));
    expect(pressed("regression")).toBe("true");
  });
});

describe("without issue: write", () => {
  it("shows everything read-only: no pickers, no title field, no editor", async () => {
    await mount({ canEdit: false });
    expect(titleInput()).toBeNull();
    expect(editorDom()).toBeNull();
    expect(text()).toContain("Checkout total off by one");
    expect(text()).toContain("Seen on staging");
    // The read-only title shares the title row: it must shrink and wrap.
    const heading = [...document.querySelectorAll("h1")].find(
      (h) => h.textContent === "Checkout total off by one"
    );
    expect(heading?.className).toContain("min-w-0");
    expect(heading?.className).toContain("flex-1");
    expect(sidebar().querySelector("button")).toBeNull();
    expect(chipRow()?.querySelector("button")).toBeNull();
    expect(
      sidebar().querySelectorAll('[data-readonly=""]').length
    ).toBeGreaterThanOrEqual(6);
    expect(spoken(sidebar())).toContain("Status: Open");
    // Writes the server would refuse are not offered either.
    expect(button("Attach file")).toBeUndefined();
    expect(button("Comment")).toBeUndefined();
  });
});

describe("a description the editor would rewrite", () => {
  it("is not saved (nor pushed to Jira) when only clicked and left", async () => {
    // Jira wiki markup lists and a compact table at the end.
    const description = "Steps\n\n* open cart\n* pay\n\n|a|b|\n|-|-|\n|1|2|";
    await mount({ issue: issueFixture({ description }) });
    await act(async () => {
      editor().chain().focus().setTextSelection(2).run();
    });
    await act(() => new Promise((r) => setTimeout(r, 400)));
    await act(async () => {
      editor().commands.blur();
      editorDom().blur();
    });
    await act(async () => {});
    expect(updateIssue).not.toHaveBeenCalled();
    expect(
      document.querySelector(
        '[data-slot="save-status"][data-field="description"]'
      )?.textContent ?? ""
    ).toBe("");
  });
});

describe("issue keys of related issues", () => {
  it("shows a mirrored child by its Jira key and a Menara-only one by its own", async () => {
    await mount({
      issue: issueFixture({
        children: [
          {
            id: "c1",
            number: 7,
            jiraKey: "BETA-7",
            title: "Mirrored child",
            status: "open",
            type: "task",
          },
          {
            id: "c2",
            number: 12,
            jiraKey: null,
            title: "Menara child",
            status: "open",
            type: "task",
          },
        ],
      }),
    });
    expect(text()).toContain("BETA-7");
    expect(text()).not.toContain("SHOP-7");
    expect(text()).toContain("SHOP-12");
  });
});

describe("following a link to another issue", () => {
  const CHILD = "00000000-0000-4000-8000-0000000000a2";
  const SECOND = "00000000-0000-4000-8000-0000000000c2";
  const twoLabels = [
    { id: LABEL, name: "regression", color: "#dc2626" },
    { id: SECOND, name: "checkout", color: "#2563eb" },
  ];
  const parent = issueFixture({
    labels: [{ id: LABEL, name: "regression", color: "#dc2626" }],
    children: [
      {
        id: CHILD,
        number: 13,
        title: "Rounding",
        status: "open",
        type: "task",
      },
    ],
  });
  const child = issueFixture({
    id: CHILD,
    number: 13,
    title: "Rounding in the cart total",
    description: "Only for discounted items",
    labels: [],
    updatedAt: T1,
  });

  it("shows the new issue's text and labels and saves against it", async () => {
    await mount({ issue: parent, allLabels: twoLabels });
    // Same route, new params: the router re-renders the page with the child.
    await act(async () => {
      root.render(ui({ issue: child, allLabels: twoLabels }));
    });
    await act(async () => {});
    expect(titleInput().value).toBe("Rounding in the cart total");
    expect(editorDom().textContent).toContain("Only for discounted items");

    const trigger = Array.from(sidebar().querySelectorAll("button")).find((b) =>
      spoken(b).startsWith("Labels")
    ) as HTMLElement;
    await click(trigger);
    const option = await vi.waitFor(() => {
      const found = Array.from(
        document.querySelectorAll<HTMLElement>('[role="option"]')
      ).find((o) => (o.textContent ?? "").includes("checkout"));
      if (!found) throw new Error("no checkout label");
      return found;
    });
    expect(
      Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((o) => (o.textContent ?? "").includes("regression"))
        ?.getAttribute("aria-selected")
    ).toBe("false");
    await click(option);
    await vi.waitFor(() => expect(setIssueLabels).toHaveBeenCalledTimes(1));
    expect(setIssueLabels).toHaveBeenCalledWith(CHILD, [SECOND]);

    updateIssue.mockResolvedValue(saved({ id: CHILD, title: "Rounding" }, T2));
    await typeTitle("Rounding");
    await blurTitle();
    expect(updateIssue).toHaveBeenCalledWith(CHILD, {
      title: "Rounding",
      expectedUpdatedAt: T1,
    });
  });
});

describe("a refetch with someone else's text", () => {
  it("is adopted while the page's own text is unedited", async () => {
    await mount();
    await act(async () => {
      root.render(
        ui({
          issue: issueFixture({
            title: "Total off by one cent",
            description: "Seen on staging and demo",
            updatedAt: T1,
          }),
        })
      );
    });
    await act(async () => {});
    expect(titleInput().value).toBe("Total off by one cent");
    expect(editorDom().textContent).toContain("Seen on staging and demo");
    updateIssue.mockResolvedValue(saved({ title: "Total off" }, T2));
    await typeTitle("Total off");
    await blurTitle();
    expect(updateIssue).toHaveBeenCalledWith(ISSUE_ID, {
      title: "Total off",
      expectedUpdatedAt: T1,
    });
  });

  it("is not adopted over the user's unsaved text", async () => {
    await mount();
    await typeTitle("My unsaved title");
    await act(async () => {
      root.render(
        ui({
          issue: issueFixture({ title: "Their title", updatedAt: T1 }),
        })
      );
    });
    await act(async () => {});
    expect(titleInput().value).toBe("My unsaved title");
    updateIssue.mockResolvedValue({ success: false, code: "issueChanged" });
    await blurTitle();
    // Based on the version it was typed over: refused, never overwrites.
    expect(updateIssue).toHaveBeenCalledWith(ISSUE_ID, {
      title: "My unsaved title",
      expectedUpdatedAt: T0,
    });
  });
});

describe("label saves", () => {
  async function openLabels() {
    const trigger = Array.from(sidebar().querySelectorAll("button")).find((b) =>
      spoken(b).startsWith("Labels")
    ) as HTMLElement;
    if (trigger.getAttribute("aria-expanded") !== "true") await click(trigger);
  }

  it("wait for an earlier update in the same queue", async () => {
    let finish: (v: unknown) => void = () => {};
    updateIssue.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    await mount();
    await editDescription("Steps then result");
    expect(updateIssue).toHaveBeenCalledTimes(1);
    await openLabels();
    const option = await vi.waitFor(() => {
      const found = document.querySelector<HTMLElement>('[role="option"]');
      if (!found) throw new Error("no label option");
      return found;
    });
    await click(option);
    await act(async () => {});
    expect(setIssueLabels).not.toHaveBeenCalled();
    await act(async () =>
      finish(saved({ description: "Steps then result" }, T1))
    );
    await vi.waitFor(() =>
      expect(setIssueLabels).toHaveBeenCalledWith(ISSUE_ID, [LABEL])
    );
  });

  it("follow the issue's labels on a refetch", async () => {
    await mount();
    await act(async () => {
      root.render(
        ui({
          issue: issueFixture({
            labels: [{ id: LABEL, name: "regression", color: "#dc2626" }],
            updatedAt: T1,
          }),
        })
      );
    });
    await act(async () => {});
    await openLabels();
    const option = await vi.waitFor(() => {
      const found = document.querySelector<HTMLElement>('[role="option"]');
      if (!found) throw new Error("no label option");
      return found;
    });
    expect(option.getAttribute("aria-selected")).toBe("true");
  });
});

describe("no labels in the instance", () => {
  it("hides the Labels row and chip when none is set", async () => {
    await mount({ allLabels: [] });
    expect(spoken(sidebar())).not.toContain("Labels");
    expect(spoken(chipRow() as HTMLElement)).not.toContain("Labels");
  });
});

describe("comments", () => {
  const COMMENT = {
    id: "c1",
    issueId: "i1",
    authorId: USER,
    author: { id: USER, name: "Rina Hartono", image: null },
    body: "**bold** and a [link](https://example.com/doc)\nnext line",
    createdAt: T0,
    jiraCommentId: null,
    reactions: [],
  };

  it("renders a comment as markdown", async () => {
    await mount({ issue: issueFixture({ comments: [COMMENT] }) });
    const card = [...document.querySelectorAll("li")].find((li) =>
      li.textContent?.includes("next line")
    );
    expect(card?.querySelector("strong")?.textContent).toBe("bold");
    expect(
      card?.querySelector('a[href="https://example.com/doc"]')?.textContent
    ).toBe("link");
    // A single newline stays a line break, as the old pre-wrap text showed.
    expect(card?.querySelector("br")).not.toBeNull();
    expect(card?.textContent).not.toContain("**");
  });
});

describe("comment composer", () => {
  const commentEditor = () => {
    const editors = document.querySelectorAll<HTMLElement>(".ProseMirror");
    return editors[editors.length - 1] as HTMLElement & { editor: Editor };
  };

  async function write(text: string) {
    const { editor: e } = commentEditor();
    await act(async () => {
      e.commands.focus("end");
      e.commands.insertContent(text);
    });
  }

  async function ctrlEnter() {
    await act(async () => {
      commentEditor().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    await act(async () => {});
  }

  it("posts a comment written in the editor", async () => {
    addComment.mockResolvedValue({ success: true });
    await mount();
    expect(
      document.querySelector('textarea:not([aria-label="Title"])')
    ).toBeNull();
    await write("Looks good");
    await ctrlEnter();
    expect(addComment).toHaveBeenCalledWith(
      issueFixture().id,
      "Looks good",
      undefined,
      []
    );
    await vi.waitFor(() => {
      if (commentEditor().editor.getText() !== "") throw new Error("kept");
    });
  });

  it("keeps the text when posting fails", async () => {
    addComment.mockResolvedValue({ success: false });
    await mount();
    await write("Keep me");
    await ctrlEnter();
    expect(addComment).toHaveBeenCalled();
    expect(commentEditor().editor.getText()).toBe("Keep me");
  });
});

describe("reply composer", () => {
  const ROOT = "00000000-0000-4000-8000-0000000000c9";
  const withRoot = () =>
    issueFixture({
      comments: [
        {
          id: ROOT,
          issueId: ISSUE_ID,
          parentId: null,
          authorId: OTHER,
          author: { id: OTHER, name: "Bea Example", image: null },
          body: "Total is wrong",
          createdAt: T0,
          jiraCommentId: null,
          origin: "menara",
          reactions: [],
        },
      ],
    });

  async function openReply() {
    await act(async () => {
      (
        document.querySelector(
          'button[aria-label="Reply to Bea Example"]'
        ) as HTMLElement
      ).click();
    });
    let dom: (HTMLElement & { editor: Editor }) | null = null;
    await vi.waitFor(() => {
      dom = document.querySelector('[data-slot="reply-composer"] .ProseMirror');
      if (!dom?.editor) throw new Error("no reply editor");
    });
    return (dom as unknown as HTMLElement & { editor: Editor }).editor;
  }

  it("prefills a mention of the root's author", async () => {
    await mount({ issue: withRoot(), viewerId: USER });
    const editor = await openReply();
    expect(editor.getText()).toContain("@Bea Example");
  });

  it("leaves the reply empty when the viewer wrote the root", async () => {
    await mount({ issue: withRoot(), viewerId: OTHER });
    const editor = await openReply();
    expect(editor.getText().trim()).toBe("");
  });
});

describe("empty states", () => {
  it("an empty description shows Add description…", async () => {
    await mount({ issue: issueFixture({ description: "" }) });
    expect(
      editorDom()
        .querySelector("[data-placeholder]")
        ?.getAttribute("data-placeholder")
    ).toBe("Add description…");
  });

  it("no attachments: no Attachments heading; an editor sees an Attach file button", async () => {
    await mount();
    expect(text()).not.toContain("Attachments");
    expect(button("Attach file")).toBeDefined();
  });

  it("no attachments: a reader sees nothing", async () => {
    await mount({ canEdit: false });
    expect(text()).not.toContain("Attachments");
    expect(button("Attach file")).toBeUndefined();
  });

  it("no test runs and no environment: no Test runs section", async () => {
    await mount();
    expect(text()).not.toContain("Test runs");
  });

  it("no test runs with an environment and edit rights: the record form without a count", async () => {
    await mount({ issue: issueFixture({ environmentId: ENV }) });
    expect(text()).toContain("Test runs");
    expect(button("Pass")).toBeDefined();
    const heading = [...document.querySelectorAll("span")].find((s) =>
      s.textContent?.startsWith("Test runs")
    );
    expect(heading?.textContent).toBe("Test runs");
  });
});

describe("attachments", () => {
  const attachment = (over: Record<string, unknown>) => ({
    id: "a1",
    source: "menara",
    filename: "log.txt",
    mime: "text/plain",
    sizeBytes: 10,
    createdAt: T0,
    href: "/api/issues/attachments/a1",
    ...over,
  });

  it("lists Jira attachments with a badge and no delete", async () => {
    await mount({
      attachments: [
        attachment({}),
        attachment({
          id: "j1",
          source: "jira",
          filename: "shot.png",
          mime: "image/png",
          href: "/api/issues/jira-attachments/10001/content?issue=i1",
        }),
        attachment({
          id: "j2",
          source: "jira",
          filename: "vector.svg",
          mime: "image/svg+xml; charset=utf-8",
          href: "/api/issues/jira-attachments/10002/content",
        }),
      ] as unknown as Props["attachments"],
    });
    const items = [...document.querySelectorAll("li")].filter((li) =>
      li.querySelector('[aria-label="Download"]')
    );
    expect(items).toHaveLength(3);
    const [own, shot, svg] = items as unknown as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(own.textContent).not.toContain("Jira");
    expect(own.querySelector('button[aria-label="Delete"]')).not.toBeNull();
    expect(shot.textContent).toContain("Jira");
    expect(shot.querySelector('button[aria-label="Delete"]')).toBeNull();
    expect(own.querySelector('a[aria-label="Download"]')).not.toBeNull();
    // A Jira download is fetched, so a refusal can be shown.
    expect(shot.querySelector('button[aria-label="Download"]')).not.toBeNull();
    expect(shot.querySelector('button[aria-label="Preview"]')).not.toBeNull();
    expect(svg.querySelector('button[aria-label="Preview"]')).toBeNull();
    expect(own.querySelector('button[aria-label="Preview"]')).toBeNull();

    await act(async () => {
      (
        shot.querySelector('button[aria-label="Preview"]') as HTMLElement
      ).click();
    });
    const img = document.querySelector("img[alt='shot.png']");
    expect(img?.getAttribute("src")).toBe(
      "/api/issues/jira-attachments/10001/content?issue=i1&inline=1"
    );
  });

  const jiraRow = (over: Record<string, unknown> = {}) =>
    attachment({
      id: "j1",
      source: "jira",
      filename: "shot.png",
      mime: "image/png",
      href: "/api/issues/jira-attachments/10001/content?issue=i1",
      ...over,
    });

  const problem = (status: number, code: string) =>
    new Response(JSON.stringify({ code }), {
      status,
      headers: { "content-type": "application/problem+json" },
    });

  async function download() {
    const target = document.querySelector(
      'button[aria-label="Download"]'
    ) as HTMLElement;
    await act(async () => {
      target.click();
    });
    await act(async () => {});
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("downloads a Jira attachment through a fetched blob", async () => {
    const fetchMock = vi.fn(async () => new Response("bytes"));
    vi.stubGlobal("fetch", fetchMock);
    const createUrl = vi.fn(() => "blob:shot");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: createUrl }));
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      clicked.push(this);
    });
    await mount({
      attachments: [jiraRow()] as unknown as Props["attachments"],
    });
    await download();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/issues/jira-attachments/10001/content?issue=i1"
    );
    expect(createUrl).toHaveBeenCalled();
    expect(clicked[0]?.getAttribute("href")).toBe("blob:shot");
    expect(clicked[0]?.getAttribute("download")).toBe("shot.png");
  });

  it("names a Jira refusal in a toast", async () => {
    const { toast } = await import("sonner");
    vi.mocked(toast.error).mockClear();
    await mount({
      attachments: [jiraRow()] as unknown as Props["attachments"],
    });
    for (const [res, message] of [
      [
        problem(502, "jira_unavailable"),
        "Couldn't load this attachment from Jira.",
      ],
      [
        problem(413, "jira_attachment_too_large"),
        messages.issueDetail.attachmentJiraTooLarge,
      ],
      [
        new Response("Not found", { status: 404 }),
        messages.issueDetail.attachmentLoadFailed,
      ],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => res)
      );
      await download();
      expect(toast.error).toHaveBeenLastCalledWith(message);
    }
  });

  it("says so in the preview when the image cannot be loaded", async () => {
    await mount({
      attachments: [jiraRow()] as unknown as Props["attachments"],
    });
    await act(async () => {
      (
        document.querySelector('button[aria-label="Preview"]') as HTMLElement
      ).click();
    });
    const img = document.querySelector("img[alt='shot.png']") as HTMLElement;
    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });
    expect(text()).toContain("Couldn't load this attachment from Jira.");
    expect(document.querySelector("img[alt='shot.png']")).toBeNull();
  });

  it("offers Open in Jira instead of a download over the size cap", async () => {
    await mount({
      jiraUrl: "https://beta.example.com/browse/BETA-7",
      attachments: [
        jiraRow({ sizeBytes: 26 * 1024 * 1024 }),
      ] as unknown as Props["attachments"],
    });
    const open = [...document.querySelectorAll("li a")].find(
      (a) => a.textContent === "Open in Jira"
    );
    expect(open?.getAttribute("href")).toBe(
      "https://beta.example.com/browse/BETA-7"
    );
    expect(document.querySelector('[aria-label="Download"]')).toBeNull();
    expect(document.querySelector('button[aria-label="Preview"]')).toBeNull();
  });
});

describe("a link to a comment", () => {
  const COMMENT_ID = "00000000-0000-4000-8000-0000000000aa";
  const comment = {
    id: COMMENT_ID,
    issueId: ISSUE_ID,
    parentId: null,
    authorId: OTHER,
    author: { id: OTHER, name: "Bea Example", image: null },
    body: "Total is wrong",
    createdAt: T0,
    jiraCommentId: null,
    origin: "menara",
    reactions: [],
  };
  const held = () => discussions.mock.lastCall?.[0].hold;

  it("holds the discussions above it until it is there", async () => {
    await mount({ issue: issueFixture({ comments: [comment] }) });
    expect(held()).toBe(false);
    await mount({
      issue: issueFixture({ comments: [comment] }),
      focusCommentId: COMMENT_ID,
    });
    expect(held()).toBe(true);
    await vi.waitFor(() => expect(held()).toBe(false), { timeout: 4000 });
  });

  it("lets go of the discussions when the comment is never drawn", async () => {
    const find = document.getElementById.bind(document);
    const hidden = vi
      .spyOn(document, "getElementById")
      .mockImplementation((id) =>
        id.startsWith("comment-") ? null : find(id)
      );
    try {
      await mount({
        issue: issueFixture({ comments: [comment] }),
        focusCommentId: COMMENT_ID,
      });
      expect(held()).toBe(true);
      await vi.waitFor(() => expect(held()).toBe(false), { timeout: 4000 });
    } finally {
      hidden.mockRestore();
    }
  });

  it("is at it at once in a tab nobody sees: scrolling waits there", async () => {
    const scroll = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(() => {});
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      await mount({
        issue: issueFixture({ comments: [comment] }),
        focusCommentId: COMMENT_ID,
      });
      await vi.waitFor(() =>
        expect(scroll).toHaveBeenCalledWith({
          block: "center",
          behavior: "auto",
        })
      );
    } finally {
      scroll.mockRestore();
      hidden.mockRestore();
    }
  });
});
