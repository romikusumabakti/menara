import { actionNotFound } from "@/lib/actions/errors";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import {
  type CatalogEntry,
  chatToolCatalog,
  pinnedToolCatalog,
} from "@/lib/assistant/tool-defs";
import { COMMIT_TEXT, catalogReadAction, PROJECT_READ } from "./read";

// The Assistant's chat-only tools as actions closed to MCP: they act on what
// exists only in a chat (the Jira attachments ticked on a question, the
// files uploaded with it or made in the chat, the draft pane, the source a
// question is pinned to), so outside a chat turn they have nothing to act on.
// Each runs with the turn's tool context; without one the action does not
// exist.
//
// The draft tools count as reads: they keep a proposal in the chat for the
// person to review and file from the draft pane; nothing in Menara changes
// until the person does. So does create_spreadsheet: its file is the
// answer's, and changes nothing outside the chat.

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
    channelReason:
      "Reads only files uploaded with this chat's questions or made in the chat.",
    textKeys: ["text"],
  },
  create_spreadsheet: {
    id: "spreadsheet.create",
    channelReason:
      "Copies rows of the chat's files into a new one, kept on the answer where the person downloads it.",
    textKeys: ["filename", "name", "leftOut"],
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

/** A pinned question reads the source it was asked about, nothing else. */
const PINNED_REASON =
  "Reads the source a chat question is pinned to (a project's branches or an environment's running commits); outside such a question there is none. Agents name the project with the automatic variant.";

const PINNED_TOOLS: Record<string, `${string}.${string}`> = {
  list_files: "pinnedFiles.list",
  search_code: "pinnedCode.search",
  read_file: "pinnedFile.read",
  list_commits: "pinnedCommits.list",
  get_commit: "pinnedCommit.get",
  compare_code: "pinnedCode.compare",
};

/** The pinned tools that return commit text. */
const COMMIT_TOOLS = new Set(["list_commits", "get_commit", "compare_code"]);

/**
 * A pinned-context code or commit tool: the automatic tool's name and core,
 * without the project key (the question names the source). Registered
 * under its id-derived name; the Assistant offers it under the tool's own
 * name in a pinned question only.
 */
function pinnedAction(entry: CatalogEntry): AnyActionDefinition {
  const id = PINNED_TOOLS[entry.name];
  if (!id) throw new Error(`Pinned tool ${entry.name} has no action spec`);
  const { mcpName: _registeredName, ...action } = catalogReadAction(entry, {
    id,
    area: "read",
    permission: PROJECT_READ,
    channels: ["assistant"],
    channelReason: PINNED_REASON,
    ...(COMMIT_TOOLS.has(entry.name) && { outputFilter: COMMIT_TEXT }),
  });
  return {
    ...action,
    assistant: {
      name: entry.name,
      description: entry.description,
      input: entry.modelInput,
      modes: ["pinned"],
    },
    async run(scope, input, ctx) {
      if (ctx.toolContext?.mode !== "pinned") throw actionNotFound(entry.name);
      return action.run(scope, input, ctx);
    },
  };
}

export const ASSISTANT_ACTIONS: AnyActionDefinition[] = [
  ...chatToolCatalog().map(chatAction),
  ...pinnedToolCatalog().map(pinnedAction),
];
