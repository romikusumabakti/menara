import { z } from "zod";
import type { ChatSystem } from "./types";

const name = z.string().min(1);
/** What may stand between two slashes of the link to the run. */
const segment = z.string().regex(/^[\w-]+$/);

const systemSchema: z.ZodType<ChatSystem> = z.object({
  type: z.literal("deploy"),
  result: z.enum(["success", "failed"]),
  rollback: z.boolean(),
  environment: name,
  component: name,
  version: name,
  startedBy: z
    .object({ userId: z.uuid().nullable(), name: name.nullable() })
    .nullable(),
  projectKey: segment,
  envSlug: segment,
  runId: z.uuid(),
});

/**
 * The stored `chat_messages.system`; null for a kind this version does not
 * know or a broken value, whose message then shows its `body` like any other.
 */
export const parseChatSystem = (stored: unknown): ChatSystem | null =>
  systemSchema.safeParse(stored).data ?? null;
