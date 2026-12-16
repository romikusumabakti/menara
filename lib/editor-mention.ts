import Mention from "@tiptap/extension-mention";
import { PluginKey } from "@tiptap/pm/state";
import type { SlashSession, SlashStore } from "@/components/editor/slash-menu";
import {
  mentionLink,
  mentionLinkPattern,
  unescapeMentionLabel,
} from "@/lib/mentions";

export const mentionPluginKey = new PluginKey("commentMention");

export type MentionOptions = {
  /** Hands the `@query` to the React list (same store as the `/` menu). */
  store: SlashStore;
};

/**
 * `@` mentions for the comment editor. The node is stored as a person link,
 * `[@Display Name](/people/<user id>)`, so the id survives renames and the
 * server's notifications and the Jira push read it (lib/mentions.ts), instead
 * of Tiptap's `[@ id="…" label="…"]` shortcode. The same link loads back as
 * a mention node.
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
    renderMarkdown: (node) =>
      node.attrs?.id
        ? mentionLink(String(node.attrs.id), String(node.attrs.label ?? ""))
        : `@${node.attrs?.label ?? ""}`,
    markdownTokenizer: {
      name: "mention",
      level: "inline",
      start: (src) => src.search(/\[@/),
      tokenize: (src) => {
        const match = mentionLinkPattern("y").exec(src);
        if (!match) return undefined;
        return {
          type: "mention",
          raw: match[0],
          id: match[2],
          label: unescapeMentionLabel(match[1] ?? ""),
        };
      },
    },
    parseMarkdown: (token, helpers) =>
      helpers.createNode("mention", {
        id: token.id,
        label: token.label,
      }),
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
