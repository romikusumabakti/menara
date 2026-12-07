import { eq } from "drizzle-orm";
import type { AccessScope } from "@/lib/access-scope";
import type {
  ActionContext,
  ApprovalSummary,
  EnvironmentKind,
} from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import { createAutoToolContext } from "@/lib/assistant/auto-context";
import type { ToolContext } from "@/lib/assistant/tool-defs";
import { buildAssistantViewer } from "@/lib/assistant/viewer";
import { db } from "@/lib/db";
import { environments, users } from "@/lib/db/schema";
import { ToolRefusal, type ViewerRef } from "@/lib/mcp/tool-kit";
import { effectiveTimeZone } from "@/lib/timezone";
import { CodedHTTPException } from "@/server/errors";

// What the action definitions of the existing agent tools share: the bridge
// from an action call (scope, input, context) to the tool cores the MCP
// server and the Assistant already run, and from those cores' refusals to
// the coded refusals the agent runner answers with.

/** The scope's Assistant viewer, as the tool cores resolve names for it. */
export function viewerRef(scope: AccessScope): ViewerRef {
  return { viewer: buildAssistantViewer(scope) };
}

/** The user's time zone, which the automatic tool context reads dates in. */
export async function userTimeZone(userId: string): Promise<string> {
  const [row] = await db
    .select({ timezone: users.timezone })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return effectiveTimeZone(row);
}

/**
 * The tool context a read runs with: the Assistant turn's (its per-turn
 * limits and caches), else an automatic one built for this call, as the MCP
 * server builds one per request.
 */
export async function toolContextFor(
  scope: AccessScope,
  ctx: ActionContext
): Promise<ToolContext> {
  if (ctx.toolContext) return ctx.toolContext;
  const { viewer } = viewerRef(scope);
  return createAutoToolContext(viewer, {
    timeZone: await userTimeZone(viewer.userId),
  });
}

/**
 * A tool core's own refusal (ToolRefusal: an unknown name, a version
 * conflict, a core's validation message, …) as a coded refusal with the same
 * code and params. The runner keeps only code and params, so the message the
 * agent acts on travels as `params.message` (as toolRefused's does) unless
 * the params carry one. The params may hold lists (the valid names), which
 * the agent adapters serialise as they are.
 */
export function codedRefusal(refusal: ToolRefusal): CodedHTTPException {
  const params = { message: refusal.message, ...refusal.params };
  return new CodedHTTPException(
    422,
    refusal.code,
    refusal.message,
    params as Record<string, string | number>
  );
}

/** Runs a tool core, its ToolRefusal answered as a coded refusal. */
export async function refusingCoded<T>(core: () => Promise<T>): Promise<T> {
  try {
    return await core();
  } catch (error) {
    if (error instanceof ToolRefusal) throw codedRefusal(error);
    throw error;
  }
}

/**
 * A read tool's failed result (an unknown project, a disabled database, …):
 * its message is the guidance the model acts on, so it travels as a param.
 */
export function toolRefused(tool: string, message: string): CodedHTTPException {
  return new CodedHTTPException(422, "toolRefused", message, {
    tool,
    message,
  });
}

/** How the Assistant is named on activity rows ("via Assistant"). */
const ASSISTANT_CLIENT = "Assistant";

/**
 * The `via` a tool core records on its activity row: the MCP client (name
 * and id), or the Assistant and its conversation, plus the approval the
 * call consumed. A UI call records none.
 */
export function writeViaOf(ctx: ActionContext): WriteVia | undefined {
  const { via, approvalId } = ctx;
  if (via.channel === "ui") return undefined;
  const base: WriteVia =
    via.channel === "assistant"
      ? {
          channel: "assistant",
          client: ASSISTANT_CLIENT,
          ...(via.conversationId && { conversationId: via.conversationId }),
        }
      : {
          channel: "mcp",
          client: via.client ?? "",
          clientId: via.clientId ?? "",
        };
  return approvalId ? { ...base, approvalId } : base;
}

/** An environment's kind; null when unset (or the row is gone). */
export async function environmentKindOf(
  environmentId: string
): Promise<EnvironmentKind | null> {
  const [row] = await db
    .select({ kind: environments.kind })
    .from(environments)
    .where(eq(environments.id, environmentId))
    .limit(1);
  return row?.kind ?? null;
}

/** The approval-page summary of an action without display params. */
export const plainSummary = (id: string) => (): ApprovalSummary => ({
  titleKey: `actions.${id}`,
  params: {},
});

/** Display params without the fields the input left out. */
export function definedParams(
  params: Record<string, string | number | undefined>
): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(params).filter(([, value]) => value !== undefined)
  ) as Record<string, string | number>;
}
