import { useEffect, useEffectEvent } from "react";
import {
  ASSISTANT_PANEL_ID,
  useAssistantPanel,
} from "./assistant-panel-provider";

/** The shortcut as the palette shows Ctrl K: `⌘J` on a Mac, else `Ctrl J`. */
export function assistantShortcutLabel(modKey: string): string {
  return modKey === "⌘" ? "⌘J" : `${modKey} J`;
}

/** New chat as the shortcut list shows it: `⇧⌘O` on a Mac, else `Ctrl Shift O`. */
export function newChatShortcutLabel(modKey: string): string {
  return modKey === "⌘" ? "⇧⌘O" : `${modKey} Shift O`;
}

/** Ctrl+Shift+O (Cmd+Shift+O on a Mac), as in ChatGPT; no Alt. */
function isNewChatShortcut(e: KeyboardEvent): boolean {
  return (
    e.key.toLowerCase() === "o" &&
    (e.ctrlKey || e.metaKey) &&
    e.shiftKey &&
    !e.altKey
  );
}

/** Ctrl+J (Cmd+J on a Mac), no other modifier. */
function isAssistantShortcut(e: KeyboardEvent): boolean {
  return (
    e.key.toLowerCase() === "j" &&
    (e.ctrlKey || e.metaKey) &&
    !e.shiftKey &&
    !e.altKey
  );
}

/** Inside a contenteditable (the rich-text editor), which owns its keys. */
function inRichText(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('[contenteditable]:not([contenteditable="false"])') !== null
  );
}

/**
 * A modal dialog, sheet or menu is open: it holds the focus, so the box
 * cannot take it. The panel's own sheet does not count, nor do popovers,
 * which are not modal.
 */
function modalOpen(): boolean {
  return [
    ...document.querySelectorAll(
      ':is([role="dialog"], [role="alertdialog"], [role="menu"])[data-open]'
    ),
  ].some(
    (el) =>
      el.id !== ASSISTANT_PANEL_ID &&
      !el.matches('[data-slot="popover-content"]')
  );
}

/**
 * Ctrl/Cmd+J on any page opens the assistant's panel, moves to its question
 * box, or, from inside it, closes it; Ctrl/Cmd+Shift+O starts a new chat in
 * it. On the Assistant page both work on that page. They yield to the
 * rich-text editor, to an open dialog and to any handler that already claimed
 * the key (`preventDefault`). Mounted by the app shell; idle while the panel
 * is not available.
 */
export function AssistantShortcut() {
  const { available, toggle, openPanel } = useAssistantPanel();

  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    const open = isAssistantShortcut(e);
    if (!(open || isNewChatShortcut(e)) || e.defaultPrevented) return;
    if (inRichText(e.target) || modalOpen()) return;
    e.preventDefault();
    if (open) toggle();
    else openPanel({ newChat: true });
  });
  useEffect(() => {
    if (!available) return;
    const listener = (e: KeyboardEvent) => onKeyDown(e);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, [available]);

  return null;
}
