import { z } from "zod";
import type { StoredChatSystem } from "./types";

const name = z.string().min(1);

const systemSchema: z.ZodType<StoredChatSystem> = z.object({
  type: z.literal("deploy"),
  result: z.enum(["success", "failed"]),
  rollback: z.boolean(),
  environment: name,
  component: name,
  version: name,
  startedBy: z
    .object({ userId: z.uuid().nullable(), name: name.nullable() })
    .nullable(),
  runId: z.uuid(),
});

/**
 * The stored `chat_messages.system`; null for a kind this version does not
 * know or a broken value, whose message then shows its `body` like any other.
 */
export const parseChatSystem = (stored: unknown): StoredChatSystem | null =>
  systemSchema.safeParse(stored).data ?? null;
