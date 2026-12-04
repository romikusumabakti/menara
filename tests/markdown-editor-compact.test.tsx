// @vitest-environment happy-dom
import type { Editor } from "@tiptap/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "@/components/markdown-editor";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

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
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

async function mount(
  props: Partial<React.ComponentProps<typeof MarkdownEditor>> & {
    value: string;
  }
) {
  const onChange = props.onChange ?? vi.fn();
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages}>
        <MarkdownEditor {...props} onChange={onChange} />
      </IntlProvider>
    );
  });
  await vi.waitFor(() => {
    if (!container.querySelector(".ProseMirror")) throw new Error("no editor");
  });
  const dom = container.querySelector(".ProseMirror") as HTMLElement & {
    editor: Editor;
  };
  const editor = dom.editor;
  await act(async () => {
    editor.commands.focus("end");
  });
  return { editor, dom, onChange };
}

/** Type text at the caret the way the keyboard would (one transaction per
 *  character, so the suggestion plugin sees each step). */
async function type(editor: Editor, text: string) {
  for (const ch of text) {
    await act(async () => {
      const { state, view } = editor;
      view.dispatch(state.tr.insertText(ch));
    });
  }
}

async function key(target: Element, init: KeyboardEventInit) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })
    );
  });
}

const PEOPLE = [
  { id: "u1", name: "Alice Example", image: null },
  { id: "u2", name: "Bob Example", image: null },
  { id: "u3", name: "Ana", image: null },
  { id: "u4", name: "Ana Maria", image: null },
];

const mentionList = () =>
  document.querySelector<HTMLElement>('[role="listbox"][aria-label="People"]');

describe("compact markdown editor", () => {
  it("has no block handle", async () => {
    await mount({ value: "", compact: true });
    expect(document.querySelector('[data-slot="block-handle"]')).toBeNull();
    expect(container.querySelector(".ProseMirror")?.className).not.toContain(
      "min-h-[24rem]"
    );
    // No handle, so no inline-start gutter reserved for it.
    expect(container.querySelector(".ProseMirror")?.className).not.toContain(
      "ps-9"
    );
  });

  it("posts with Ctrl+Enter", async () => {
    const onSubmit = vi.fn();
    const { editor, dom } = await mount({ value: "", compact: true, onSubmit });
    await type(editor, "Done");
    await key(dom, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("Done");
  });

  it("inserts a mention picked from the @ list as @Name", async () => {
    const onChange = vi.fn();
    const { editor, dom } = await mount({
      value: "",
      compact: true,
      mentionPeople: PEOPLE,
      onChange,
    });
    await type(editor, "Hi @al");
    await vi.waitFor(() => {
      if (!mentionList()) throw new Error("no mention list");
    });
    expect(
      [...(mentionList()?.querySelectorAll('[role="option"]') ?? [])].map(
        (o) => o.querySelector(".truncate")?.textContent
      )
    ).toEqual(["Alice Example"]);
    await key(dom, { key: "Enter" });
    await vi.waitFor(() => {
      const last = onChange.mock.calls.at(-1)?.[0] as string | undefined;
      if (!last?.includes("@Alice Example")) throw new Error(String(last));
    });
  });

  it("offers no mention list without people", async () => {
    const { editor } = await mount({ value: "", compact: true });
    await type(editor, "@al");
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(mentionList()).toBeNull();
  });
});

describe("MarkdownEditor ariaLabel", () => {
  it("names the editing surface when given a label", async () => {
    const { dom } = await mount({ value: "Text", ariaLabel: "Content" });
    expect(dom.getAttribute("aria-label")).toBe("Content");
  });

  it("leaves the surface unnamed for callers that pass none", async () => {
    const { dom } = await mount({ value: "Text" });
    expect(dom.hasAttribute("aria-label")).toBe(false);
  });
});
