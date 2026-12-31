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
 * press Enter, and the document's first line is split instead. ProseMirror's
 * own keydown handler only flushes a read that is already scheduled, so this
 * one, which runs before it, does the read.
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
