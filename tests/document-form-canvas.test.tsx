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
}));

vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/web/api/knowledge", () => ({
  createDocument: vi.fn(),
  updateDocument: vi.fn(),
  deleteDocument: vi.fn(),
}));
vi.mock("@/components/markdown-editor", () => ({
  MarkdownEditor: (props: {
    ref?: React.Ref<{ focus: () => boolean; flush: () => string }>;
  }) => {
    editor.props = props as Record<string, unknown>;
    useImperativeHandle(props.ref, () => ({
      focus: editor.focus,
      flush: () => "",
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
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("canvas title", () => {
  it("is a labelled textarea styled like the read view heading", async () => {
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
