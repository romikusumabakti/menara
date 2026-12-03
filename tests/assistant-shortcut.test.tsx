// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const push = vi.hoisted(() => vi.fn());
const nav = vi.hoisted(() => ({ pathname: "/projects" }));
vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => nav.pathname,
}));

import {
  ASSISTANT_COMPOSER_ID,
  AssistantShortcut,
  assistantShortcutLabel,
  newChatShortcutLabel,
} from "@/web/components/assistant/assistant-shortcut";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<AssistantShortcut />));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  push.mockClear();
  nav.pathname = "/projects";
});

/** Presses a key on `target`; returns the event to read defaultPrevented. */
function press(
  target: EventTarget,
  init: KeyboardEventInit = { key: "j", ctrlKey: true }
) {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe("Ctrl/Cmd+J opens the assistant", () => {
  it("navigates from a plain page and claims the key", () => {
    const event = press(document.body);
    expect(push).toHaveBeenCalledExactlyOnceWith("/assistant");
    expect(event.defaultPrevented).toBe(true);
  });

  it("works with Cmd on a Mac and with caps lock on", () => {
    press(document.body, { key: "j", metaKey: true });
    press(document.body, { key: "J", ctrlKey: true });
    expect(push).toHaveBeenCalledTimes(2);
  });

  it("works from a plain text field", () => {
    const input = document.createElement("input");
    document.body.append(input);
    press(input);
    expect(push).toHaveBeenCalledWith("/assistant");
  });

  it("does nothing inside a contenteditable (the rich-text editor)", () => {
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    const paragraph = document.createElement("p");
    editor.append(paragraph);
    document.body.append(editor);
    const event = press(paragraph);
    expect(push).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("does nothing when another handler already claimed the key", () => {
    const field = document.createElement("div");
    field.addEventListener("keydown", (e) => e.preventDefault());
    document.body.append(field);
    press(field);
    expect(push).not.toHaveBeenCalled();
  });

  it("ignores other chords", () => {
    press(document.body, { key: "j", ctrlKey: true, shiftKey: true });
    press(document.body, { key: "j", ctrlKey: true, altKey: true });
    press(document.body, { key: "j" });
    press(document.body, { key: "k", ctrlKey: true });
    expect(push).not.toHaveBeenCalled();
  });

  it("on the assistant page focuses the question box instead", async () => {
    nav.pathname = "/assistant";
    await act(async () => root.render(<AssistantShortcut key="again" />));
    const box = document.createElement("textarea");
    box.id = ASSISTANT_COMPOSER_ID;
    document.body.append(box);
    press(document.body);
    expect(push).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(box);
  });
});

describe("Ctrl/Cmd+Shift+O starts a new chat", () => {
  const chord = { key: "O", ctrlKey: true, shiftKey: true };

  it("opens the Assistant's new chat from any page and claims the key", () => {
    const event = press(document.body, chord);
    expect(push).toHaveBeenCalledExactlyOnceWith("/assistant");
    expect(event.defaultPrevented).toBe(true);
    press(document.body, { key: "o", metaKey: true, shiftKey: true });
    expect(push).toHaveBeenCalledTimes(2);
  });

  it("on the assistant page leaves the open chat (drops ?c=) and focuses the box", async () => {
    nav.pathname = "/assistant";
    await act(async () => root.render(<AssistantShortcut key="again" />));
    const box = document.createElement("textarea");
    box.id = ASSISTANT_COMPOSER_ID;
    document.body.append(box);
    press(document.body, chord);
    expect(push).toHaveBeenCalledExactlyOnceWith("/assistant");
    expect(document.activeElement).toBe(box);
  });

  it("ignores Ctrl+O, Ctrl+Alt+Shift+O and the rich-text editor", () => {
    press(document.body, { key: "o", ctrlKey: true });
    press(document.body, { ...chord, altKey: true });
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    document.body.append(editor);
    press(editor, chord);
    expect(push).not.toHaveBeenCalled();
  });
});

describe("the shortcut's label", () => {
  it("reads like the palette's: ⌘J on a Mac, Ctrl J elsewhere", () => {
    expect(assistantShortcutLabel("⌘")).toBe("⌘J");
    expect(assistantShortcutLabel("Ctrl")).toBe("Ctrl J");
  });

  it("new chat: ⇧⌘O on a Mac, Ctrl Shift O elsewhere", () => {
    expect(newChatShortcutLabel("⌘")).toBe("⇧⌘O");
    expect(newChatShortcutLabel("Ctrl")).toBe("Ctrl Shift O");
  });
});

describe("the issues table's j/k keys", () => {
  // The project issue list turns them on through the shared table's
  // `keyboardNavigation` (tests/data-table.test.tsx drives them).
  it("leave modified chords (Ctrl/Cmd+J) to other handlers", () => {
    const source = readFileSync("components/ui/data-table.tsx", "utf8");
    const handler = source.slice(source.indexOf("const onNavigationKey ="));
    expect(handler).toMatch(
      /^const onNavigationKey = React\.useEffectEvent\(\(e: KeyboardEvent\) => \{[\s\S]*?if \(e\.ctrlKey \|\| e\.metaKey \|\| e\.altKey\) return;[\s\S]*?e\.key === "j"/
    );
    expect(
      readFileSync(
        "web/routes/$locale/_app/-components/issues-client.tsx",
        "utf8"
      )
    ).toContain("keyboardNavigation={{");
  });
});
