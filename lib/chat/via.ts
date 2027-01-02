import { z } from "zod";
import type { ActionContext } from "@/lib/actions/types";
import { shorten, withoutBidi } from "./plain-text";
import type { ChatVia } from "./types";

/** As long as the name of an app gets beside the time of a message. */
const MAX_CLIENT_LETTERS = 60;

/**
 * The name an app gave itself, as one short line of visible text: whoever
 * registers a client chooses it. One without any is called "MCP".
 */
function clientName(raw: string): string {
  const visible = withoutBidi(raw)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    // All that is drawn as nothing, some of which counts as a letter. Except
    // what joins letters or keeps them apart: scripts need it.
    .replace(
      /(?![\u200C\u200D])[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cs}\u2800]/gu,
      ""
    )
    .trim();
  const name = shorten(visible, MAX_CLIENT_LETTERS);
  const isNamed = /(?!…)[\p{L}\p{N}\p{P}\p{S}]/u.test(name);
  return isNamed ? name : "MCP";
}

const viaSchema: z.ZodType<ChatVia> = z.discriminatedUnion("channel", [
  z.object({ channel: z.literal("assistant") }),
  z.object({
    channel: z.literal("mcp"),
    client: z.string().transform(clientName),
  }),
]);

/**
 * The stored `chat_messages.via`; null when the person wrote the message
 * themselves, and for a value this version does not know.
 */
export const parseChatVia = (stored: unknown): ChatVia | null =>
  viaSchema.safeParse(stored).data ?? null;

/**
 * What a message sent by this call stores. Everybody in the channel sees it, so
 * it names the channel and the client, never the Assistant chat or an id.
 */
export function chatViaOf({ via }: Pick<ActionContext, "via">): ChatVia {
  switch (via.channel) {
    case "assistant":
      return { channel: "assistant" };
    case "mcp":
      return { channel: "mcp", client: clientName(via.client ?? "") };
    default:
      // The browser sends through its own route.
      throw new Error("Only an agent's message says what it was sent through");
  }
}
