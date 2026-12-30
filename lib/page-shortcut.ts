/**
 * Whether a single-key page shortcut (j/k/x in a table, `c` on an issue) may
 * act on a keydown from `target`: not while the user types — in an input, a
 * textarea, a select or a rich-text editor — and not from inside something
 * that owns its keys: a modal dialog on top of the page, an open menu or
 * listbox (their typeahead), or the Assistant docked beside it. Modifier
 * chords are the caller's call.
 */
export function isPageShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return false;
  return !target.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], #assistant-panel'
  );
}

/**
 * Whether Ctrl/Cmd+S may save the page from a keydown on `target`. Unlike the
 * single-key shortcuts above it is a chord, so it works while the user types in
 * an input or the editor. It still stays out of a modal dialog, an open menu or
 * listbox, and an editor whose slash/mention list is open (focus stays in the
 * text there; the list is announced through `aria-autocomplete="list"`).
 */
export function isSaveShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  return !target.closest(
    '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-autocomplete="list"]'
  );
}
