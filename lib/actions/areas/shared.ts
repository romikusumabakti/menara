import { eq } from "drizzle-orm";
import type { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import {
  type ActionContext,
  type ApprovalSummary,
  type EnvironmentKind,
  SUMMARY_SECRET_CHANGED,
  SUMMARY_VALUE_REMOVED,
} from "@/lib/actions/types";
import { createAutoToolContext } from "@/lib/assistant/auto-context";
import { redactSecretLines } from "@/lib/assistant/secret-filter";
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

export { writeViaOf } from "@/lib/activity-via";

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

/**
 * How strictly the agent environment rule treats a kind: release, prod and
 * unset refuse most agents, demo asks for an approval, the rest are open.
 */
function strictness(kind: EnvironmentKind | null): number {
  if (kind === null || kind === "release" || kind === "prod") return 2;
  return kind === "demo" ? 1 : 0;
}

/**
 * The kind the agent environment rule weighs for a call that reaches all of
 * `kinds`: the strictest (the first of equals). Undefined when none.
 */
export function strictestKind(
  kinds: readonly (EnvironmentKind | null)[]
): EnvironmentKind | null | undefined {
  let strictest: EnvironmentKind | null | undefined;
  for (const kind of kinds) {
    if (strictest === undefined || strictness(kind) > strictness(strictest)) {
      strictest = kind;
    }
  }
  return strictest;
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

/**
 * A URL as an approval shows it: scheme, host and path only. Userinfo, the
 * query and the fragment can carry credentials or tokens.
 */
export function urlForApproval(url: string): string {
  if (!URL.canParse(url))
    return url.replace(/\/\/[^/@\s]*@/, "//").replace(/[?#].*$/, "");
  const { protocol, host, pathname } = new URL(url);
  return `${protocol}//${host}${pathname === "/" ? "" : pathname}`;
}

/**
 * How an approval summary shows a field's new value: as given (`plain`),
 * as free text through the secret-line filter (`text`, e.g. a pre-start
 * command), only as changed (`secret`, a write-only field), or formatted
 * (a URL without its credentials).
 */
export type SummaryValue =
  | "plain"
  | "text"
  | "secret"
  | ((value: string) => string);

/**
 * The new value of every listed field the input sets, as an approval shows
 * what will change: null clears the field, arrays join with ", ", objects
 * show as JSON; a secret never shows its value. Fields the input leaves out
 * are absent.
 */
export function newValues(
  input: Record<string, unknown>,
  fields: Readonly<Record<string, SummaryValue>>
): Record<string, string | number> {
  const shown: Record<string, string | number> = {};
  for (const [field, how] of Object.entries(fields)) {
    const value = input[field];
    if (value === undefined) continue;
    if (value === null) shown[field] = SUMMARY_VALUE_REMOVED;
    else if (how === "secret") shown[field] = SUMMARY_SECRET_CHANGED;
    else if (typeof value === "number") shown[field] = value;
    else {
      const text =
        typeof value === "string"
          ? value
          : Array.isArray(value)
            ? value.map(String).join(", ")
            : typeof value === "object"
              ? JSON.stringify(value)
              : String(value);
      shown[field] =
        how === "text"
          ? redactSecretLines(text).text
          : typeof how === "function"
            ? how(text)
            : text;
    }
  }
  return shown;
}

/**
 * A core schema's refusal of the agent's fields (a target's kind-strict
 * settings, an environment's service fields), coded.
 */
export function parsedOrRefused<T extends z.ZodType>(
  schema: T,
  value: unknown
): z.output<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const message = issue
    ? `${issue.path.join(".") || "input"}: ${issue.message}`
    : "Invalid input";
  throw new CodedHTTPException(400, "invalidInput", message, { message });
}
