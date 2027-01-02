// @vitest-environment happy-dom
import type { Editor } from "@tiptap/react";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorHandle } from "@/components/knowledge-editor";
import { MarkdownEditor } from "@/components/markdown-editor";
import * as editorExtensions from "@/lib/knowledge-editor-extensions";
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

describe("Enter in a box that sends with it", () => {
  const touch = (coarse: boolean) =>
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: coarse && query === "(pointer: coarse)",
        }) as MediaQueryList
    );
  const box = async (value = "") => {
    const onSubmit = vi.fn();
    const mounted = await mount({
      value,
      compact: true,
      submitOnEnter: true,
      mentionPeople: PEOPLE,
      onSubmit,
    });
    return { ...mounted, onSubmit };
  };

  it("sends", async () => {
    touch(false);
    const { editor, dom, onSubmit } = await box();
    await type(editor, "Hi");
    await key(dom, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("Hi");
  });

  it("breaks the line with Shift", async () => {
    touch(false);
    const { editor, dom, onSubmit } = await box();
    await type(editor, "Hi");
    await key(dom, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(editor.getHTML()).toContain("<br");
  });

  it("starts the next list item with Shift, and ends the list on an empty one", async () => {
    touch(false);
    const { editor, dom } = await box("- one");
    await key(dom, { key: "Enter", shiftKey: true });
    expect(dom.querySelectorAll("li")).toHaveLength(2);
    await key(dom, { key: "Enter", shiftKey: true });
    expect(dom.querySelectorAll("li")).toHaveLength(1);
    expect(editor.isActive("listItem")).toBe(false);
  });

  it("adds a line to a code block with Shift", async () => {
    touch(false);
    const { editor, dom } = await box("```\none\n```");
    await act(async () => {
      editor.commands.focus("start");
    });
    await key(dom, { key: "Enter", shiftKey: true });
    expect(dom.querySelectorAll("pre")).toHaveLength(1);
    expect(editor.getText()).toContain("\none");
  });

  const isCode = (editor: Editor) => editor.isActive("codeBlock");
  /** Presses Enter on what is typed, Shift+Enter between the lines. */
  const enterAfter = async (
    { editor, dom }: { editor: Editor; dom: Element },
    ...lines: string[]
  ) => {
    for (const [index, line] of lines.entries()) {
      if (index > 0) await key(dom, { key: "Enter", shiftKey: true });
      await type(editor, line);
    }
    await key(dom, { key: "Enter" });
  };

  it.each([
    [["```"], "", null],
    [["```ts"], "", "ts"],
    [["```c++"], "", "c++"],
    [["Look:", "```"], "Look:", null],
    [["Look:", "here", "```sql"], "Look:\nhere", "sql"],
  ])(
    "opens a code block on a line of fences: %j",
    async (lines, before, language) => {
      touch(false);
      const mounted = await box();
      const { editor, onSubmit } = mounted;
      await enterAfter(mounted, ...lines);
      expect(onSubmit).not.toHaveBeenCalled();
      expect(isCode(editor)).toBe(true);
      expect(editor.getAttributes("codeBlock").language).toBe(language);
      await type(editor, "x = 1");
      expect(
        editor.state.doc.children
          .filter((node) => node.textContent !== "")
          .map((node) => [
            node.type.name,
            node.textBetween(0, node.content.size, "\n", "\n"),
          ])
      ).toEqual([
        ...(before ? [["paragraph", before]] : []),
        ["codeBlock", "x = 1"],
      ]);
      // Its text is code, and Enter in it sends as before.
      await key(mounted.dom, { key: "Enter" });
      expect(onSubmit).toHaveBeenCalledTimes(1);
    }
  );

  const blocksOf = (editor: Editor) =>
    editor.state.doc.children.map((node) => [node.type.name, node.textContent]);

  it("leaves the code block on a last line of fences", async () => {
    touch(false);
    const mounted = await box();
    const { editor, dom, onSubmit } = mounted;
    await enterAfter(mounted, "```ts");
    await enterAfter(mounted, "x = 1", "```");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(isCode(editor)).toBe(false);
    await type(editor, "after");
    expect(blocksOf(editor).slice(0, 2)).toEqual([
      ["codeBlock", "x = 1"],
      ["paragraph", "after"],
    ]);
    await key(dom, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("leaves it also with spaces after the fences", async () => {
    touch(false);
    const mounted = await box();
    await enterAfter(mounted, "```");
    await enterAfter(mounted, "x", "```  ");
    expect(mounted.onSubmit).not.toHaveBeenCalled();
    expect(isCode(mounted.editor)).toBe(false);
  });

  it("keeps what is below the code block it leaves", async () => {
    touch(false);
    const mounted = await box("```\none\n```\n\nbelow");
    await act(async () => void mounted.editor.commands.setTextSelection(4));
    await key(mounted.dom, { key: "Enter", shiftKey: true });
    await type(mounted.editor, "```");
    await key(mounted.dom, { key: "Enter" });
    await type(mounted.editor, "between");
    expect(blocksOf(mounted.editor)).toEqual([
      ["codeBlock", "one"],
      ["paragraph", "between"],
      ["paragraph", "below"],
    ]);
  });

  it("drops a code block that is closed empty", async () => {
    touch(false);
    const mounted = await box();
    await enterAfter(mounted, "```");
    await enterAfter(mounted, "```");
    expect(mounted.onSubmit).not.toHaveBeenCalled();
    expect(
      blocksOf(mounted.editor).every(([type]) => type === "paragraph")
    ).toBe(true);
  });

  it.each([
    ["a language", ["x", "```ts"]],
    ["more on the line", ["x", "a ```"]],
    ["empty lines after the fences", ["x", "```", ""]],
  ])("sends from a code block with %s", async (_, lines) => {
    touch(false);
    const mounted = await box();
    await enterAfter(mounted, "```");
    await enterAfter(mounted, ...lines);
    expect(mounted.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("keeps the lines after the fences behind the code block", async () => {
    touch(false);
    const mounted = await box();
    const { editor, dom } = mounted;
    await type(editor, "before");
    await key(dom, { key: "Enter", shiftKey: true });
    await key(dom, { key: "Enter", shiftKey: true });
    await type(editor, "after");
    // Up to the empty line between them.
    await act(async () => void editor.commands.setTextSelection(8));
    await type(editor, "```");
    await key(dom, { key: "Enter" });
    await type(editor, "code");
    expect(
      editor.state.doc.children.slice(0, 3).map((node) => node.textContent)
    ).toEqual(["before", "code", "after"]);
  });

  it.each(["Look ```", "``` is a fence", "````", "``", "`x`"])(
    "sends a line that is not only fences: %s",
    async (text) => {
      touch(false);
      const mounted = await box();
      await enterAfter(mounted, text);
      expect(mounted.onSubmit).toHaveBeenCalledTimes(1);
      expect(isCode(mounted.editor)).toBe(false);
    }
  );

  it("leaves a composition alone on such a line too", async () => {
    touch(false);
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      const { editor, dom, onSubmit } = await box();
      await type(editor, "Look:");
      await key(dom, { key: "Enter", shiftKey: true });
      await type(editor, "```");
      await key(dom, { key: "Enter", ...init });
      expect(onSubmit).not.toHaveBeenCalled();
      expect(isCode(editor)).toBe(false);
    }
  });

  it("sends with Ctrl+Enter on such a line too", async () => {
    touch(false);
    const { editor, dom, onSubmit } = await box();
    await type(editor, "```");
    await key(dom, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(isCode(editor)).toBe(false);
  });

  it("does not send while an input method composes", async () => {
    touch(false);
    const { editor, dom, onSubmit } = await box();
    await type(editor, "Hi");
    await key(dom, { key: "Enter", isComposing: true });
    await key(dom, { key: "Enter", keyCode: 229 });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("picks from an open list instead of sending", async () => {
    touch(false);
    const { editor, dom, onSubmit } = await box();
    await type(editor, "Hi @al");
    await vi.waitFor(() => {
      if (!mentionList()) throw new Error("no mention list");
    });
    await key(dom, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(editor.getText()).toContain("@Alice Example");
  });

  it("breaks the line on a touch screen", async () => {
    touch(true);
    const { editor, dom, onSubmit } = await box();
    await type(editor, "Hi");
    await key(dom, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(dom.children.length).toBe(2);
  });

  it("is emptied without telling, whatever was typed last", async () => {
    touch(false);
    const ref = { current: null as EditorHandle | null };
    const onChange = vi.fn();
    const { editor } = await mount({
      value: "",
      compact: true,
      submitOnEnter: true,
      onChange,
      ref,
    });
    await type(editor, "Hi");
    await act(async () => ref.current?.clear());
    expect(editor.getText()).toBe("");
    await act(() => new Promise((r) => setTimeout(r, 350)));
    expect(onChange).not.toHaveBeenCalled();
    expect(ref.current?.flush()).toBe("");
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

const nested = `${"- ".repeat(2_000)}deep`;

function Field({
  initial = nested,
  ...props
}: Partial<React.ComponentProps<typeof MarkdownEditor>> & {
  initial?: string;
}) {
  const [value, setValue] = React.useState(initial);
  return (
    <IntlProvider locale="en" messages={messages}>
      <MarkdownEditor
        ariaLabel="Comment"
        {...props}
        value={value}
        onChange={(next) => {
          setValue(next);
          props.onChange?.(next);
        }}
      />
    </IntlProvider>
  );
}

describe("a text that the editor cannot hold", () => {
  const box = () => container.querySelector("textarea");

  const write = (text: string) =>
    act(async () => {
      const input = box() as HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set?.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("is edited as it was written", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const ref = React.createRef<EditorHandle>();
    await act(async () =>
      root.render(<Field ref={ref} onChange={onChange} onSubmit={onSubmit} />)
    );
    expect(container.querySelector(".ProseMirror")).toBeNull();
    expect(box()?.value).toBe(nested);
    expect(box()?.getAttribute("aria-label")).toBe("Comment");
    expect(ref.current?.flush()).toBe(nested);
    expect(onChange).not.toHaveBeenCalled();

    // Also once it is short enough: nothing moves under the writer.
    await write("- short");
    expect(onChange).toHaveBeenLastCalledWith("- short");
    expect(ref.current?.flush()).toBe("- short");
    expect(box()).not.toBeNull();

    await key(box() as Element, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    await key(box() as Element, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("keeps what is typed where the value stays the first one", async () => {
    const ref = React.createRef<EditorHandle>();
    const field = (value: string) => (
      <IntlProvider locale="en" messages={messages}>
        <MarkdownEditor ref={ref} value={value} onChange={vi.fn()} />
      </IntlProvider>
    );
    await act(async () => root.render(field(nested)));
    await write("- short");
    await act(async () => root.render(field(nested)));
    expect(box()?.value).toBe("- short");
    expect(ref.current?.flush()).toBe("- short");
    await act(async () => root.render(field("from elsewhere")));
    expect(box()?.value).toBe("from elsewhere");
  });

  it("is edited so when the editor gives up on it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(editorExtensions, "buildEditorExtensions").mockImplementation(
      () => {
        throw new RangeError("Maximum call stack size exceeded");
      }
    );
    await act(async () => root.render(<Field initial="- a" />));
    const first = box();
    expect(first?.value).toBe("- a");
    await write("- ab");
    expect(box()).toBe(first);
    expect(box()?.value).toBe("- ab");
  });

  it("gives the editor back once it is cleared", async () => {
    const ref = React.createRef<EditorHandle>();
    await act(async () => root.render(<Field ref={ref} />));
    await write("");
    await act(async () => ref.current?.clear());
    await vi.waitFor(() => {
      if (!container.querySelector(".ProseMirror"))
        throw new Error("no editor");
    });
    expect(box()).toBeNull();
  });
});
