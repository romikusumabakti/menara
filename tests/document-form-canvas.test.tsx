// @vitest-environment happy-dom
// The edit/new form is a canvas: a borderless title that looks like the read
// view's heading, a properties row of chips, and a boxless editor.
import type * as React from "react";
import { act, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentForm } from "@/components/document-form";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const editor = vi.hoisted(() => ({
  focus: vi.fn(() => true),
  props: null as null | Record<string, unknown>,
  /** What flush() reports; null = the form's own value (nothing pending). */
  flushed: null as null | string,
}));

const nav = vi.hoisted(() => ({
  router: { back: vi.fn(), push: vi.fn(), replace: vi.fn() },
  blocker: null as null | {
    shouldBlockFn: () => Promise<boolean>;
    enableBeforeUnload: () => boolean;
  },
  confirm: vi.fn(async (_options: unknown) => false),
}));
const api = vi.hoisted(() => ({
  createDocument: vi.fn(),
  updateDocument: vi.fn(),
  deleteDocument: vi.fn(),
}));

// Stable identities: a mock that returned a fresh object per render would
// re-run effects forever.
vi.mock("@/i18n/navigation", () => ({ useRouter: () => nav.router }));
vi.mock("@tanstack/react-router", () => ({
  useBlocker: (opts: typeof nav.blocker) => {
    nav.blocker = opts;
  },
}));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: nav.confirm }),
}));
vi.mock("@/web/api/knowledge", () => api);
vi.mock("@/components/markdown-editor", () => ({
  MarkdownEditor: (props: {
    value: string;
    ref?: React.Ref<{ focus: () => boolean; flush: () => string }>;
  }) => {
    editor.props = props as Record<string, unknown>;
    useImperativeHandle(props.ref, () => ({
      focus: editor.focus,
      flush: () => editor.flushed ?? props.value,
    }));
    return <div data-testid="editor" />;
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const COL = "11111111-1111-4111-8111-111111111111";
const collections = [
  { id: COL, name: "Handbook", description: null, rank: "a0" },
] as never[];
const existing = {
  id: "d1",
  title: "Intro",
  content: "Body text",
  collectionId: COL,
  publishedAt: null,
  docType: "doc",
  version: 1,
} as never;

let container: HTMLDivElement;
let root: Root;

async function render(ui: React.ReactElement) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages}>
        {ui}
      </IntlProvider>
    );
  });
}

const edit = (
  <DocumentForm
    mode={{ type: "edit", canDelete: false, document: existing }}
    collections={collections}
  />
);
const create = (
  <DocumentForm mode={{ type: "create" }} collections={collections} />
);

const title = () => document.querySelector("#doc-title") as HTMLTextAreaElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  editor.focus.mockClear();
  editor.flushed = null;
  nav.router.back.mockClear();
  nav.blocker = null;
  nav.confirm.mockReset();
  nav.confirm.mockResolvedValue(false);
  nav.router.push.mockClear();
  api.updateDocument.mockReset();
  api.createDocument.mockReset();
  api.deleteDocument.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("canvas title", () => {
  it("is a labeled textarea styled like the read view heading", async () => {
    await render(edit);
    const el = title();
    expect(el.tagName).toBe("TEXTAREA");
    expect(el.getAttribute("aria-label")).toBe("Title");
    for (const cls of ["text-2xl", "font-semibold", "tracking-tight"]) {
      expect(el.className).toContain(cls);
    }
    expect(el.className).toContain("border-0");
    expect(el.className).toContain("field-sizing-content");
  });

  it("moves focus to the editor on Enter without adding a newline", async () => {
    await render(edit);
    const ev = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      title().dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(editor.focus).toHaveBeenCalledTimes(1);
    expect(editor.focus).toHaveBeenCalledWith("start");
  });

  it("puts the caret at the end when the body is empty", async () => {
    const empty = {
      ...(existing as object),
      content: "",
    } as never;
    await render(
      <DocumentForm
        mode={{ type: "edit", canDelete: false, document: empty }}
        collections={collections}
      />
    );
    await act(async () => {
      title().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
    });
    expect(editor.focus).toHaveBeenCalledWith("end");
  });

  it("does not hijack Enter during IME composition", async () => {
    await render(edit);
    const ev = new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      title().dispatchEvent(ev);
    });
    expect(editor.focus).not.toHaveBeenCalled();
  });

  it("flattens pasted line breaks into spaces", async () => {
    await render(create);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set?.call(title(), "First\nSecond\r\nThird");
      title().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(title().value).toBe("First Second Third");
  });
});

describe("properties row", () => {
  it("offers Collection and Type chips in edit mode, no form labels", async () => {
    await render(edit);
    const row = document.querySelector('[data-slot="doc-properties"]');
    expect(row).not.toBeNull();
    expect(row?.querySelector("#doc-collection")).not.toBeNull();
    expect(row?.querySelector("#doc-type")).not.toBeNull();
    expect(row?.textContent).toContain("Handbook");
    expect(document.querySelector("label[for=doc-title]")).toBeNull();
  });

  it("names each chip with its label and current value", async () => {
    await render(edit);
    expect(
      document.querySelector("#doc-collection")?.getAttribute("aria-label")
    ).toBe("Collection: Handbook");
    const type = document
      .querySelector("#doc-type")
      ?.getAttribute("aria-label");
    expect(type).toMatch(/^Type: \S/);
    expect(type).toBe(
      `${type?.split(":")[0]}: ${messages.knowledge.docType.doc}`
    );
  });

  it("omits Collection in create mode", async () => {
    await render(create);
    const row = document.querySelector('[data-slot="doc-properties"]');
    expect(row?.querySelector("#doc-collection")).toBeNull();
    expect(row?.querySelector("#doc-type")).not.toBeNull();
  });

  it("sits below the title in the same column as the read view", async () => {
    await render(edit);
    const column = title().closest("div.max-w-\\[46rem\\]");
    expect(column).not.toBeNull();
    const row = column?.querySelector('[data-slot="doc-properties"]');
    expect(row?.className).toContain("text-xs");
    expect(
      title().compareDocumentPosition(row as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });
});

describe("boxless editor", () => {
  it("renders the editor borderless with the read view typography", async () => {
    await render(edit);
    expect(editor.props?.borderless).toBe(true);
    expect(String(editor.props?.contentClassName)).toContain("text-base");
  });
});

function typeTitle(value: string) {
  return act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(title(), value);
    title().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(
  target: EventTarget,
  init: KeyboardEventInit = { ctrlKey: true }
) {
  const ev = new KeyboardEvent("keydown", {
    key: "s",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    target.dispatchEvent(ev);
  });
  return ev;
}

const indicator = () =>
  document.querySelector('[data-slot="unsaved-indicator"]');
/** The status text; the live region itself stays mounted. */
const indicatorText = () => indicator()?.textContent ?? null;
// A save that stays in flight until `finish()` ends it as a failure. Leaving
// an async transition pending would bleed into the next test's render.
function holdSave() {
  let end: (v: { success: boolean }) => void = () => {};
  api.updateDocument.mockReturnValue(new Promise((r) => (end = r)));
  return () => act(async () => end({ success: false }));
}
const saved = { success: true, data: { slug: "intro" } };

describe("unsaved-changes indicator", () => {
  it("shows only while the form differs from what was loaded", async () => {
    await render(edit);
    expect(indicatorText()).toBe("");
    await typeTitle("Intro 2");
    expect(indicatorText()).toBe("Unsaved changes");
    await typeTitle("Intro");
    expect(indicatorText()).toBe("");
  });

  it("keeps the status element mounted so screen readers hear the change", async () => {
    await render(edit);
    const el = indicator();
    expect(el?.getAttribute("role")).toBe("status");
    await typeTitle("Intro 2");
    expect(indicator()).toBe(el);
    await typeTitle("Intro");
    expect(indicator()).toBe(el);
  });

  it("counts a new document with only a title as dirty", async () => {
    await render(create);
    expect(indicatorText()).toBe("");
    await typeTitle("Draft");
    expect(indicatorText()).toBe("Unsaved changes");
    expect(nav.blocker?.enableBeforeUnload()).toBe(true);
  });
});

describe("Ctrl/Cmd+S", () => {
  it("saves from the title, swallowing the browser's save dialog", async () => {
    api.updateDocument.mockResolvedValue(saved);
    await render(edit);
    await typeTitle("Changed");
    const ev = await press(title());
    expect(ev.defaultPrevented).toBe(true);
    expect(api.updateDocument).toHaveBeenCalledTimes(1);
  });

  it("accepts Cmd+S and ignores other chords", async () => {
    api.updateDocument.mockResolvedValue(saved);
    await render(edit);
    await typeTitle("Changed");
    await press(title(), { metaKey: true });
    expect(api.updateDocument).toHaveBeenCalledTimes(1);
    const plain = await press(title(), {});
    const shifted = await press(title(), { ctrlKey: true, shiftKey: true });
    expect(plain.defaultPrevented).toBe(false);
    expect(shifted.defaultPrevented).toBe(false);
    expect(api.updateDocument).toHaveBeenCalledTimes(1);
  });

  it("does not start a second save while one is in flight", async () => {
    const finish = holdSave();
    await render(edit);
    await typeTitle("Changed");
    await press(title());
    const again = await press(title());
    expect(again.defaultPrevented).toBe(true);
    expect(api.updateDocument).toHaveBeenCalledTimes(1);
    await finish();
  });

  it("saves on the physical S key under a non-Latin layout", async () => {
    api.updateDocument.mockResolvedValue(saved);
    await render(edit);
    await typeTitle("Changed");
    const ev = await press(title(), {
      ctrlKey: true,
      key: "ы",
      code: "KeyS",
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(api.updateDocument).toHaveBeenCalledTimes(1);
  });

  it("ignores Ctrl+O typed on the S key of a Latin layout like Dvorak", async () => {
    await render(edit);
    await typeTitle("Changed");
    const ev = await press(title(), {
      ctrlKey: true,
      key: "o",
      code: "KeyS",
    });
    expect(ev.defaultPrevented).toBe(false);
    expect(api.updateDocument).not.toHaveBeenCalled();
  });

  it("swallows the browser dialog but writes nothing when an edit is clean", async () => {
    await render(edit);
    const ev = await press(title());
    expect(ev.defaultPrevented).toBe(true);
    expect(api.updateDocument).not.toHaveBeenCalled();
  });

  it("does not save an untitled document", async () => {
    await render(create);
    const ev = await press(title());
    expect(ev.defaultPrevented).toBe(true);
    expect(api.createDocument).not.toHaveBeenCalled();
  });

  it("leaves the key alone inside dialogs, menus and an open slash list", async () => {
    await render(edit);
    for (const attrs of [
      'role="dialog"',
      'role="alertdialog"',
      'role="menu"',
      'role="listbox"',
      'aria-autocomplete="list"',
    ]) {
      const host = document.createElement("div");
      host.innerHTML = `<div ${attrs}><button type="button">x</button></div>`;
      document.body.appendChild(host);
      const ev = await press(host.querySelector("button") as Element);
      host.remove();
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(api.updateDocument).not.toHaveBeenCalled();
  });
});

describe("leaving with unsaved edits", () => {
  it("lets a clean form navigate without asking", async () => {
    await render(edit);
    expect(await nav.blocker?.shouldBlockFn()).toBe(false);
    expect(nav.confirm).not.toHaveBeenCalled();
    expect(nav.blocker?.enableBeforeUnload()).toBe(false);
  });

  it("asks once and blocks on Keep editing, passes on Discard", async () => {
    await render(edit);
    await typeTitle("Changed");
    nav.confirm.mockResolvedValueOnce(false);
    expect(await nav.blocker?.shouldBlockFn()).toBe(true);
    nav.confirm.mockResolvedValueOnce(true);
    expect(await nav.blocker?.shouldBlockFn()).toBe(false);
    expect(nav.confirm).toHaveBeenCalledTimes(2);
    expect(nav.confirm.mock.calls[0]?.[0]).toMatchObject({
      title: "Discard unsaved changes?",
      confirmText: "Leave",
      cancelText: "Stay",
    });
  });

  it("leaves beforeunload to the router blocker", async () => {
    await render(edit);
    await typeTitle("Changed");
    const ev = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(nav.blocker?.enableBeforeUnload()).toBe(true);
  });

  it("does not ask after a successful save navigates on", async () => {
    api.updateDocument.mockImplementation(async () => {
      // The redirect runs the blocker; it must already be released by then.
      nav.router.push.mockImplementationOnce(() => {
        nav.confirm.mockClear();
      });
      return saved;
    });
    await render(edit);
    await typeTitle("Changed");
    await press(title());
    expect(nav.router.push).toHaveBeenCalledWith("/knowledge/intro");
    expect(await nav.blocker?.shouldBlockFn()).toBe(false);
    expect(nav.confirm).not.toHaveBeenCalled();
    expect(nav.blocker?.enableBeforeUnload()).toBe(false);
  });

  it("blocks silently while a save is in flight", async () => {
    const finish = holdSave();
    await render(edit);
    await typeTitle("Changed");
    await press(title());
    expect(await nav.blocker?.shouldBlockFn()).toBe(true);
    expect(nav.confirm).not.toHaveBeenCalled();
    await finish();
  });

  it("does not ask after a confirmed delete navigates away", async () => {
    api.deleteDocument.mockResolvedValue({ success: true });
    await render(
      <DocumentForm
        mode={{ type: "edit", canDelete: true, document: existing }}
        collections={collections}
      />
    );
    await typeTitle("Changed");
    await act(async () => {
      (
        document.querySelector('[aria-label="More"]') as HTMLElement
      ).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(
      (n) => n.textContent === "Delete"
    ) as HTMLElement;
    await act(async () => item.click());
    const confirmBtn = [...document.querySelectorAll("button")]
      .reverse()
      .find((b) => b.textContent === "Delete") as HTMLElement;
    await act(async () => confirmBtn.click());
    expect(nav.router.push).toHaveBeenCalledWith("/knowledge");
    expect(await nav.blocker?.shouldBlockFn()).toBe(false);
    expect(nav.confirm).not.toHaveBeenCalled();
  });

  it("keeps asking when the save fails", async () => {
    api.updateDocument.mockResolvedValue({ success: false, message: "boom" });
    await render(edit);
    await typeTitle("Changed");
    await press(title());
    expect(nav.router.push).not.toHaveBeenCalled();
    await act(async () => {}); // let the transition settle back to idle
    expect(await nav.blocker?.shouldBlockFn()).toBe(true);
    expect(nav.confirm).toHaveBeenCalledTimes(1);
  });
});

describe("body edits still inside the editor's debounce", () => {
  it("Ctrl+S saves the flushed body, not the last reported one", async () => {
    api.updateDocument.mockResolvedValue(saved);
    await render(edit);
    // The title is untouched and onChange has not fired: only flush() knows.
    editor.flushed = "Body text, typed just now";
    await press(title());
    expect(api.updateDocument).toHaveBeenCalledTimes(1);
    expect(api.updateDocument.mock.calls[0]?.[1]).toMatchObject({
      content: "Body text, typed just now",
    });
  });

  it("the Save button also sends the flushed body", async () => {
    api.updateDocument.mockResolvedValue(saved);
    await render(edit);
    editor.flushed = "Newest";
    const save = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Save"
    ) as HTMLElement;
    await act(async () => save.click());
    expect(api.updateDocument.mock.calls[0]?.[1]).toMatchObject({
      content: "Newest",
    });
  });

  it("a flushed body that equals the original is still clean", async () => {
    await render(edit);
    editor.flushed = "Body text";
    const ev = await press(title());
    expect(ev.defaultPrevented).toBe(true);
    expect(api.updateDocument).not.toHaveBeenCalled();
  });

  it("leaving asks when only the pending body differs", async () => {
    await render(edit);
    editor.flushed = "Body text, typed just now";
    expect(nav.blocker?.enableBeforeUnload()).toBe(true);
    expect(await nav.blocker?.shouldBlockFn()).toBe(true);
    expect(nav.confirm).toHaveBeenCalledTimes(1);
  });
});

describe("editor accessible name", () => {
  it("labels the body with the Content message", async () => {
    await render(edit);
    expect(editor.props?.ariaLabel).toBe("Content");
  });
});

describe("Cancel", () => {
  it("clears the guard, then goes back without asking", async () => {
    await render(edit);
    await typeTitle("Changed");
    const cancel = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Cancel"
    ) as HTMLElement;
    await act(async () => cancel.click());
    expect(nav.router.back).toHaveBeenCalledTimes(1);
    expect(await nav.blocker?.shouldBlockFn()).toBe(false);
    expect(nav.confirm).not.toHaveBeenCalled();
    expect(nav.blocker?.enableBeforeUnload()).toBe(false);
  });
});

describe("edit column", () => {
  it("is centerd together with a TOC-width spacer, like the read view", async () => {
    await render(edit);
    const column = title().closest("div.max-w-\\[46rem\\]") as HTMLElement;
    expect(column.className).toContain("min-w-0");
    const row = column.parentElement as HTMLElement;
    for (const cls of ["flex", "justify-center", "gap-10"]) {
      expect(row.className).toContain(cls);
    }
    const spacer = row.querySelector(":scope > [aria-hidden]") as HTMLElement;
    expect(spacer.className).toContain("w-56");
    expect(spacer.className).toContain("@5xl/page:block");
    expect(spacer.className).toContain("hidden");
  });
});
