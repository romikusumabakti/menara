import Mention from "@tiptap/extension-mention";
import { PluginKey } from "@tiptap/pm/state";
import type { SlashSession, SlashStore } from "@/components/editor/slash-menu";

export const mentionPluginKey = new PluginKey("commentMention");

export type MentionOptions = {
  /** Hands the `@query` to the React list (same store as the `/` menu). */
  store: SlashStore;
};

/**
 * `@` mentions for the comment editor. The node is stored as plain
 * `@Display Name` markdown — what the server's mention notifications
 * (lib/mentions.ts) and the Jira push read — instead of Tiptap's
 * `[@ id="…" label="…"]` shortcode. Stored text loads back as text, which is
 * all a posted comment needs.
 */
export function commentMention({ store }: MentionOptions) {
  const toSession = (p: {
    range: SlashSession["range"];
    query: string;
    clientRect?: (() => DOMRect | null) | null;
  }): SlashSession => ({
    range: p.range,
    query: p.query,
    clientRect: p.clientRect ?? null,
  });
  return Mention.extend({
    renderMarkdown: (node) => `@${node.attrs?.label ?? ""}`,
  }).configure({
    HTMLAttributes: { class: "font-medium text-primary" },
    renderText: ({ node }) => `@${node.attrs.label ?? ""}`,
    renderHTML: ({ options, node }) => [
      "span",
      options.HTMLAttributes,
      `@${node.attrs.label ?? ""}`,
    ],
    suggestion: {
      char: "@",
      pluginKey: mentionPluginKey,
      // The React list filters the people itself from the query.
      items: () => [],
      render: () => ({
        onStart: (p) => store.set(toSession(p)),
        onUpdate: (p) => store.set(toSession(p)),
        onExit: () => store.set(null),
        onKeyDown: ({ event }) => {
          if (event.key === "Escape") {
            if (store.shown()) event.stopPropagation();
            return true;
          }
          if (event.isComposing) return false;
          return store.keyDown(event);
        },
      }),
    },
  });
}
