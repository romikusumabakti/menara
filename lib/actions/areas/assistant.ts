import { actionNotFound } from "@/lib/actions/errors";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import { type CatalogEntry, chatToolCatalog } from "@/lib/assistant/tool-defs";
import { catalogReadAction } from "./read";

// The Assistant's chat-only tools as actions closed to MCP: they act on what
// exists only in a chat (the Jira attachments ticked on a question, the
// files uploaded with it, the draft pane), so outside a chat turn they have
// nothing to act on. Each runs with the turn's tool context; without one the
// action does not exist.
//
// The draft tools count as reads: they keep a proposal in the chat for the
// person to review and file from the draft pane; nothing in Menara changes
// until the person does.

const CHAT_TOOLS: Record<
  string,
  { id: `${string}.${string}`; channelReason: string; textKeys?: string[] }
> = {
  read_attachment: {
    id: "attachment.read",
    channelReason:
      "Reads only the Jira attachments the person ticked on the chat question being answered.",
  },
  read_upload: {
    id: "upload.read",
    channelReason: "Reads only files uploaded with this chat's questions.",
    textKeys: ["text"],
  },
  propose_brd_draft: {
    id: "brdDraft.propose",
    channelReason:
      "Keeps the draft in the chat's draft pane, where the person reviews it.",
  },
  propose_jira_draft: {
    id: "jiraDraft.propose",
    channelReason:
      "Keeps the draft in the chat's draft pane, where the person reviews and files it.",
  },
};

function chatAction(entry: CatalogEntry): AnyActionDefinition {
  const spec = CHAT_TOOLS[entry.name];
  if (!spec) throw new Error(`Chat tool ${entry.name} has no action spec`);
  const action = catalogReadAction(entry, {
    id: spec.id,
    area: "assistant",
    permission: { project: { assistant: ["use"] } },
    channels: ["assistant"],
    channelReason: spec.channelReason,
    ...(spec.textKeys && { outputFilter: { secretLines: spec.textKeys } }),
  });
  return {
    ...action,
    async run(scope, input, ctx) {
      if (!ctx.toolContext) throw actionNotFound(entry.name);
      return action.run(scope, input, ctx);
    },
  };
}

export const ASSISTANT_ACTIONS: AnyActionDefinition[] =
  chatToolCatalog().map(chatAction);
