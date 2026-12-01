import { Popover } from "@base-ui/react/popover";
import type { Editor } from "@tiptap/core";
import { exitSuggestion } from "@tiptap/suggestion";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import type { SlashStore } from "@/components/editor/slash-menu";
import { UserAvatar } from "@/components/user/user-avatar";
import { mentionPluginKey } from "@/lib/editor-mention";

export type MentionPerson = { id: string; name: string; image: string | null };

const MAX_ITEMS = 8;

/** People whose name contains the query (case-insensitive), at most eight. */
export function filterPeople(
  people: readonly MentionPerson[],
  query: string
): MentionPerson[] {
  const q = query.trim().toLowerCase();
  return people
    .filter((p) => p.name.toLowerCase().includes(q))
    .slice(0, MAX_ITEMS);
}

/**
 * The `@` people list at the caret, like the `/` menu: a listbox whose
 * highlighted option is the editor's `aria-activedescendant` (focus stays in
 * the text). ↑/↓ move, Enter or Tab picks, Esc closes and keeps the text, a
 * click picks. With no match the list closes, so `@` stays plain text.
 */
export function MentionMenu({
  editor,
  store,
  people,
  label,
}: {
  editor: Editor;
  store: SlashStore;
  people: readonly MentionPerson[];
  /** The list's accessible name ("People"). */
  label: string;
}) {
  const session = useSyncExternalStore(store.subscribe, store.get, store.get);
  const listId = useId();
  const [highlight, setHighlight] = useState({ key: "", index: 0 });

  const items = session ? filterPeople(people, session.query) : [];
  const key = session ? `${session.range.from}:${session.query}` : "";
  const index =
    highlight.key === key ? Math.min(highlight.index, items.length - 1) : 0;
  const open = session !== null && items.length > 0;
  const optionId = (i: number) => `${listId}-${i}`;

  const pick = (person: MentionPerson) => {
    const range = store.get()?.range;
    if (!range) return;
    editor
      .chain()
      .focus()
      .insertContentAt(range, [
        { type: "mention", attrs: { id: person.id, label: person.name } },
        { type: "text", text: " " },
      ])
      .run();
  };

  useEffect(() => {
    store.keyDown = (event) => {
      if (!open) return false;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const by = event.key === "ArrowDown" ? 1 : -1;
        setHighlight({
          key,
          index: (index + by + items.length) % items.length,
        });
        return true;
      }
      // Ctrl/⌘+Enter stays the editor's submit.
      if (
        (event.key === "Enter" || event.key === "Tab") &&
        !(event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)
      ) {
        const person = items[index];
        if (!person) return false;
        pick(person);
        return true;
      }
      return false;
    };
    store.shown = () => open;
  });
  useEffect(
    () => () => {
      store.keyDown = () => false;
      store.shown = () => true;
    },
    [store]
  );

  const activeId = open ? optionId(index) : null;
  useEffect(() => {
    const dom = editor.view.dom;
    const attrs: Record<string, string | null> = {
      "aria-autocomplete": session ? "list" : null,
      "aria-controls": open ? listId : null,
      "aria-activedescendant": activeId,
    };
    for (const [name, value] of Object.entries(attrs)) {
      if (value === null) dom.removeAttribute(name);
      else dom.setAttribute(name, value);
    }
  }, [editor, session, open, listId, activeId]);

  const anchor = session?.clientRect
    ? {
        getBoundingClientRect: () =>
          session.clientRect?.() ?? new DOMRect(0, 0, 0, 0),
      }
    : null;

  return (
    <Popover.Root
      open={open}
      modal={false}
      onOpenChange={(next, details) => {
        if (next || details.reason !== "outside-press") return;
        const target = details.event?.target;
        if (target instanceof Node && editor.view.dom.contains(target)) return;
        if (!editor.isDestroyed) exitSuggestion(editor.view, mentionPluginKey);
      }}
    >
      <Popover.Portal>
        <Popover.Positioner
          anchor={anchor}
          side="bottom"
          align="start"
          sideOffset={4}
          className="isolate z-50"
        >
          <Popover.Popup
            role="presentation"
            initialFocus={false}
            finalFocus={false}
            className="max-h-[min(20rem,var(--available-height))] w-64 max-w-(--available-width) overflow-y-auto rounded-md bg-popover p-1 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden"
          >
            <div id={listId} role="listbox" aria-label={label}>
              {items.map((person, i) => (
                <div
                  key={person.id}
                  id={optionId(i)}
                  role="option"
                  tabIndex={-1}
                  aria-selected={i === index}
                  data-highlighted={i === index ? "" : undefined}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => {
                    if (i !== index) setHighlight({ key, index: i });
                  }}
                  onClick={() => pick(person)}
                  className="flex w-full cursor-default items-center gap-2 rounded-sm px-2 py-1.5 outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground"
                >
                  <UserAvatar user={person} size="xs" />
                  <span className="truncate">{person.name}</span>
                </div>
              ))}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
