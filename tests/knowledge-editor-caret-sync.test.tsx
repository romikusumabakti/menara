// @vitest-environment happy-dom
// A key pressed right after a click must act at the clicked place. The browser
// moves the caret at once but reports it in a queued `selectionchange`, and on
// a busy page the key arrives first. Here that event is held back, so the key
// always wins the race.
import type { Editor } from "@tiptap/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MarkdownEditor } from "@/components/markdown-editor";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const holdBack = (event: Event) => event.stopImmediatePropagation();

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  document.removeEventListener("selectionchange", holdBack, true);
  act(() => root.unmount());
  container.remove();
});

async function mount(value: string) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages}>
        <MarkdownEditor value={value} onChange={vi.fn()} />
      </IntlProvider>
    );
  });
  return vi.waitFor(() => {
    const dom = container.querySelector<HTMLElement & { editor: Editor }>(
      ".ProseMirror"
    );
    if (!dom) throw new Error("no editor");
    return dom;
  });
}

/** Focus the editor at its start, then move only the browser's caret. */
async function moveBrowserCaret(
  dom: HTMLElement & { editor: Editor },
  block: number,
  offset: number
) {
  await act(async () => {
    dom.editor.view.focus();
  });
  // Mounting and focusing leave 20 ms ProseMirror timers that read the caret
  // too. This later timer outlasts them, so only the key can do the read.
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
  // On `document` in the capture phase: ahead of ProseMirror's own listener.
  document.addEventListener("selectionchange", holdBack, true);
  const text = dom.children[block]?.firstChild;
  if (!text) throw new Error("no text");
  document.getSelection()?.collapse(text, offset);
  // The precondition: the editor has not heard of the move.
  expect(dom.editor.state.selection.from).toBe(1);
}

const press = (dom: HTMLElement, init: KeyboardEventInit) =>
  act(async () => {
    dom.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })
    );
  });

const texts = (editor: Editor) =>
  editor.state.doc.children.map((n) => n.textContent);

it("Enter splits the line at the clicked place, not at the old caret", async () => {
  const dom = await mount("Alpha line\n\nBravo line");
  await moveBrowserCaret(dom, 0, 10);
  await press(dom, { key: "Enter", keyCode: 13 });
  expect(texts(dom.editor)).toEqual(["Alpha line", "", "Bravo line"]);
});

it("leaves the selection alone for an input method's key", async () => {
  const dom = await mount("Alpha line\n\nBravo line");
  await moveBrowserCaret(dom, 0, 10);
  await press(dom, { key: "Process", keyCode: 229 });
  expect(dom.editor.state.selection.from).toBe(1);
});

it("leaves the selection alone during a composition, whatever the key code", async () => {
  const dom = await mount("Alpha line\n\nBravo line");
  await act(async () => {
    dom.editor.view.focus();
    dom.dispatchEvent(new CompositionEvent("compositionstart"));
  });
  expect(dom.editor.view.composing).toBe(true);
  await moveBrowserCaret(dom, 0, 10);
  await press(dom, { key: "a", keyCode: 65 });
  expect(dom.editor.state.selection.from).toBe(1);
});
