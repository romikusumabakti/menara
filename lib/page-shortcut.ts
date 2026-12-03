/**
 * Whether a single-key page shortcut (j/k/x in a table, `c` on an issue) may
 * act on a keydown from `target`: not while the user types — in an input, a
 * textarea, a select or a rich-text editor — and not from inside something
 * that owns its keys: a modal dialog on top of the page, an open menu or
 * listbox (their typeahead). Modifier chords are the caller's call.
 */
export function isPageShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return false;
  return !target.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'
  );
}
