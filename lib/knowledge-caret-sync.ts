import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

// ProseMirror's DOM observer is not in its types; Tiptap calls the same two
// methods before it handles Enter on mobile (`handleMobileEnter`).
type ObservedView = EditorView & {
  domObserver: { forceFlush: () => void; flush: () => void };
};

/**
 * Reads the browser's caret before a key is handled.
 *
 * A click moves the caret at once, but ProseMirror learns of it from
 * `selectionchange`, which browsers queue as a task. When the page is busy the
 * next key can be handled first, at the old caret: click the end of a line,
 * press Enter, and the document's first line is split instead.
 *
 * prosemirror-view 1.43.0 and later read the caret on every keydown themselves
 * (`forceFlush(true)`). package.json holds it at 1.42.9 (`overrides`), whose
 * keydown handler only flushes a read that is already scheduled, so this
 * backports that behavior. Delete this file together with the override.
 */
export const CaretSync = Extension.create({
  name: "knowledgeCaretSync",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("knowledgeCaretSync"),
        props: {
          handleDOMEvents: {
            keydown(view, event) {
              // An input method owns the caret while it composes (229 is its
              // key code, also on the key that starts a composition).
              if (view.composing || event.keyCode === 229) return false;
              const { domObserver } = view as ObservedView;
              domObserver.forceFlush();
              domObserver.flush();
              return false;
            },
          },
        },
      }),
    ];
  },
});
