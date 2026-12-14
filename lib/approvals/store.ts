import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  not,
  type SQL,
  sql,
} from "drizzle-orm";
import type { AccessScope } from "@/lib/access-scope";
import type {
  ActionDefinition,
  ActionVia,
  AgentChannel,
  ApprovalSummary,
  EnvironmentKind,
} from "@/lib/actions/types";
import { recordActivity } from "@/lib/activity";
import { viaActivityData, writeViaOf } from "@/lib/activity-via";
import type { ApprovalProof } from "@/lib/approvals/consumed";
import type { SettledApproval } from "@/lib/assistant/approval-turns";
import { instanceOrigin } from "@/lib/assistant/tools/links";
import { db } from "@/lib/db";
import {
  type AGENT_APPROVAL_KINDS,
  type AGENT_APPROVAL_STATUSES,
  agentApprovals,
  environments,
} from "@/lib/db/schema";
import { errorSummary } from "@/lib/error-summary";
import { createNotification } from "@/lib/notifications";
import { ORG_ROLES } from "@/lib/permissions";
import { decryptSecret, encryptSecret } from "@/lib/secrets";

// The agent_approvals store (spec Goal 3). An agent call that needs the
// person's approval opens one row bound to the person, the channel and its
// MCP client or Assistant conversation (the binding key), the action and the
// hash of its canonical input. The person decides it on the approval page
// (lib/approvals/decide); the agent's repeat of the same call consumes it,
// exactly once, within ten minutes of the request. Every time comparison
// runs on the database clock.
//
// After the call's approval ended, its outcome keeps answering the same call
// for one more lifetime: a denial for ten minutes after the decision, an
// expiry for ten minutes after it lapsed. Then the call asks afresh, so an
// agent retrying later is not refused forever.
//
// An approval covers the reasons it showed the person. When the same call
// needs more by the time it runs (its environment became production, say),
// the approval no longer answers it: an open one ends (expired), an approved
// one refuses that run as stale, and the call asks afresh with its reasons.
//
// A strong-read grant (kind `strongReads`, batch 12b) is the one approval
// of a binding (no action, no input: `grant.strongReads` / `grant`) that
// lets its reads needing a strong sign-in run: requested and decided like a
// call's (ten minutes to decide, a strong sign-in to approve), never
// consumed; approved, it is active for thirty minutes from the decision
// (its expires_at moves there, so the expiry sweep ends it and frees the
// binding), unless its owner revokes it first.

export const APPROVAL_TTL_MS = 10 * 60 * 1000;
const TTL = sql.raw(`interval '${APPROVAL_TTL_MS / 1000} seconds'`);

/** How long an approved strong-read grant lets its binding's strong reads run. */
export const STRONG_READ_GRANT_TTL_MS = 30 * 60 * 1000;
const GRANT_TTL = sql.raw(
  `interval '${STRONG_READ_GRANT_TTL_MS / 1000} seconds'`
);
/** A grant's action id and input hash: one grant per binding. */
export const STRONG_READ_GRANT_ACTION_ID = "grant.strongReads";
export const STRONG_READ_GRANT_INPUT_HASH = "grant";

export type ApprovalStatus = (typeof AGENT_APPROVAL_STATUSES)[number];

/** What one agent call is bound to; the binding key is the client or conversation id. */
export type ApprovalBinding = {
  userId: string;
  channel: AgentChannel;
  bindingKey: string;
  actionId: string;
  inputHash: string;
};

/** An approval as its owner sees it (the page, the list, the chat card). */
export type ApprovalView = {
  id: string;
  status: ApprovalStatus;
  actionId: string;
  summary: ApprovalSummary;
  reasons: string[];
  strong: boolean;
  channel: AgentChannel;
  /** The MCP client id or the Assistant conversation id the call is bound to. */
  bindingKey: string;
  /** The MCP client's name; null for the Assistant. */
  clientName: string | null;
  conversationId: string | null;
  environment: {
    id: string;
    name: string;
    kind: EnvironmentKind | null;
  } | null;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
  consumedAt: Date | null;
  /** `strongReads`: a strong-read grant; `call`: one agent call's approval. */
  kind: ApprovalKind;
  revokedAt: Date | null;
};

export type ApprovalKind = (typeof AGENT_APPROVAL_KINDS)[number];

/** The approval page, locale-less like every in-app href (the app adds it). */
export function approvalPath(id: string): string {
  return `/approvals/${id}`;
}

/** The approval page on the instance's public URL, for agents. */
export function approvalUrl(id: string): string {
  return `${instanceOrigin()}${approvalPath(id)}`;
}

/** The channel and binding key of an agent call; a UI call has none. */
export function bindingOf(via: ActionVia): {
  channel: AgentChannel;
  bindingKey: string;
} {
  if (via.channel === "mcp") {
    if (!via.clientId) throw new Error("An MCP approval needs its clientId");
    return { channel: "mcp", bindingKey: via.clientId };
  }
  if (via.channel === "assistant") {
    if (!via.conversationId) {
      throw new Error("An Assistant approval needs its conversationId");
    }
    return { channel: "assistant", bindingKey: via.conversationId };
  }
  throw new Error("Approvals are for agent calls only");
}

const OPEN: ApprovalStatus[] = ["pending", "approved"];

function bindingWhere(binding: ApprovalBinding): SQL | undefined {
  return and(
    eq(agentApprovals.userId, binding.userId),
    eq(agentApprovals.channel, binding.channel),
    sql`coalesce(${agentApprovals.clientId}, ${agentApprovals.conversationId}::text) = ${binding.bindingKey}`,
    eq(agentApprovals.actionId, binding.actionId),
    eq(agentApprovals.inputHash, binding.inputHash)
  );
}

/** The approval row's reasons include every one of `reasons`. */
const covers = (reasons: readonly string[]): SQL =>
  sql`${agentApprovals.reasons} @> ${`{${reasons.join(",")}}`}::text[]`;

/**
 * Ends the call's open approvals that do not cover its reasons now (as
 * lapsed, audited and continued as every expiry is): what each was.
 */
async function endUncovered(
  binding: ApprovalBinding,
  reasons: readonly string[]
): Promise<{ id: string; status: ApprovalStatus }[]> {
  const ended = await db
    .update(agentApprovals)
    .set({ expiresAt: sql`now()` })
    .where(
      and(
        bindingWhere(binding),
        inArray(agentApprovals.status, OPEN),
        not(covers(reasons))
      )
    )
    .returning({ id: agentApprovals.id, status: agentApprovals.status });
  if (ended.length > 0) await expireStaleApprovals();
  return ended;
}

/**
 * Opens the approval an agent call waits for, or reuses the open one of the
 * same call (no second notification). A new one notifies its person (inbox
 * and push) and is audited as `approval.requested`.
 */
export async function requestApproval(input: {
  scope: AccessScope;
  via: ActionVia;
  action: ActionDefinition;
  input: unknown;
  inputHash: string;
  reasons: string[];
  strong: boolean;
  environmentId?: string;
}): Promise<OpenedApproval> {
  const { channel, bindingKey } = bindingOf(input.via);
  const userId = input.scope.userId;
  const binding: ApprovalBinding = {
    userId,
    channel,
    bindingKey,
    actionId: input.action.id,
    inputHash: input.inputHash,
  };
  const clientName = channel === "mcp" ? (input.via.client ?? null) : null;
  // A lapsed open row of this call would block the new one, and so would
  // one asked for fewer reasons than the call has now.
  await expireStaleApprovals();
  await endUncovered(binding, input.reasons);

  return openApproval(
    binding,
    {
      clientName,
      summary: await summaryOf(input.action, input.input),
      reasons: input.reasons,
      strong: input.strong,
      environmentId: input.environmentId ?? null,
      kind: "call",
    },
    input.via
  );
}

/**
 * The action's approval summary, with the target it looks up (if any) and
 * its sealed params encrypted under the instance's secrets key.
 */
async function summaryOf(
  action: ActionDefinition,
  input: unknown
): Promise<ApprovalSummary> {
  const summary = action.summary(input);
  const target = await action.summaryTarget?.(input);
  const sealed = action.summarySealed?.(input);
  return {
    ...summary,
    ...(target && { target }),
    ...(sealed && {
      sealed: Object.fromEntries(
        Object.entries(sealed).map(([key, value]) => [
          key,
          encryptSecret(value),
        ])
      ),
    }),
  };
}

/** The owner's approval page: sealed params decrypted into `params`. */
function openedSummary(summary: ApprovalSummary): ApprovalSummary {
  const { sealed, hidden: _hidden, ...rest } = summary;
  if (!sealed) return rest;
  const opened = Object.fromEntries(
    Object.entries(sealed).map(([key, value]) => [key, decryptSecret(value)])
  );
  return { ...rest, params: { ...rest.params, ...opened } };
}

/** A list's summary: sealed params left out, named in `hidden`. */
function listedSummary(summary: ApprovalSummary): ApprovalSummary {
  const { sealed, hidden: _hidden, ...rest } = summary;
  return sealed ? { ...rest, hidden: Object.keys(sealed) } : rest;
}

type OpenedApproval = {
  id: string;
  url: string;
  expiresAt: Date;
  reused: boolean;
};

/**
 * Inserts the binding's pending row, announced, or answers the open one
 * (no second notification).
 */
async function openApproval(
  binding: ApprovalBinding,
  row: {
    clientName: string | null;
    summary: ApprovalSummary;
    reasons: string[];
    strong: boolean;
    environmentId: string | null;
    kind: ApprovalKind;
  },
  via: ActionVia
): Promise<OpenedApproval> {
  const { userId, channel, bindingKey } = binding;
  // A concurrent consume or sweep may end the open row between the insert
  // and the read; then the next round inserts.
  for (let round = 0; round < 3; round++) {
    const [created] = await db
      .insert(agentApprovals)
      .values({
        userId,
        channel,
        clientId: channel === "mcp" ? bindingKey : null,
        clientName: row.clientName,
        conversationId: channel === "assistant" ? bindingKey : null,
        actionId: binding.actionId,
        inputHash: binding.inputHash,
        summary: row.summary,
        reasons: row.reasons,
        strong: row.strong,
        environmentId: row.environmentId,
        kind: row.kind,
        expiresAt: sql`now() + ${TTL}`,
      })
      .onConflictDoNothing()
      .returning({
        id: agentApprovals.id,
        expiresAt: agentApprovals.expiresAt,
      });
    if (created) {
      await announceRequest(created.id, binding, row.clientName, via);
      return {
        id: created.id,
        url: approvalUrl(created.id),
        expiresAt: created.expiresAt,
        reused: false,
      };
    }
    const [open] = await db
      .select({ id: agentApprovals.id, expiresAt: agentApprovals.expiresAt })
      .from(agentApprovals)
      .where(and(bindingWhere(binding), inArray(agentApprovals.status, OPEN)))
      .limit(1);
    if (open) {
      return {
        id: open.id,
        url: approvalUrl(open.id),
        expiresAt: open.expiresAt,
        reused: true,
      };
    }
  }
  throw new Error("Could not open an approval for this call");
}

/** What a strong-read grant is bound to: the person, channel and client or conversation. */
export type GrantBinding = Pick<
  ApprovalBinding,
  "userId" | "channel" | "bindingKey"
>;

const grantBinding = (binding: GrantBinding): ApprovalBinding => ({
  ...binding,
  actionId: STRONG_READ_GRANT_ACTION_ID,
  inputHash: STRONG_READ_GRANT_INPUT_HASH,
});

/** What the approval page shows for a grant: its 30-minute scope. */
export const STRONG_READ_GRANT_SUMMARY: ApprovalSummary = {
  titleKey: "approvals.grant.strongReads",
  params: { minutes: STRONG_READ_GRANT_TTL_MS / 60_000 },
};

/**
 * The binding's active strong-read grant (approved, within its thirty
 * minutes, not revoked), as the proof a strong read's core verifies; null
 * when there is none.
 */
export async function activeStrongReadGrant(
  binding: GrantBinding
): Promise<{ id: string; proof: ApprovalProof } | null> {
  const [row] = await db
    .select({ id: agentApprovals.id })
    .from(agentApprovals)
    .where(
      and(
        bindingWhere(grantBinding(binding)),
        eq(agentApprovals.kind, "strongReads"),
        eq(agentApprovals.status, "approved"),
        gt(agentApprovals.expiresAt, sql`now()`),
        isNull(agentApprovals.revokedAt)
      )
    )
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    proof: {
      id: row.id,
      actionId: STRONG_READ_GRANT_ACTION_ID,
      inputHash: STRONG_READ_GRANT_INPUT_HASH,
    },
  };
}

/**
 * The binding's latest grant when its person denied it within the last
 * lifetime: its reads answer that denial rather than ask again at once (as
 * a denied call does). Null otherwise.
 */
export async function recentlyDeniedStrongReadGrant(
  binding: GrantBinding
): Promise<string | null> {
  const [latest] = await db
    .select({
      id: agentApprovals.id,
      recent: sql<boolean>`${agentApprovals.status} = 'denied'
        and ${agentApprovals.decidedAt} > now() - ${TTL}`,
    })
    .from(agentApprovals)
    .where(bindingWhere(grantBinding(binding)))
    .orderBy(desc(agentApprovals.createdAt), desc(agentApprovals.id))
    .limit(1);
  return latest?.recent ? latest.id : null;
}

/**
 * Opens the strong-read grant a strong read waits for, or reuses the
 * binding's open one: pending for ten minutes like any approval, decided
 * with a strong sign-in. Lapsed rows of the binding are swept first, so an
 * ended grant never blocks the next one.
 */
export async function requestStrongReadGrant(caller: {
  scope: Pick<AccessScope, "userId">;
  via: ActionVia;
}): Promise<OpenedApproval> {
  const { channel, bindingKey } = bindingOf(caller.via);
  await expireStaleApprovals();
  return openApproval(
    grantBinding({ userId: caller.scope.userId, channel, bindingKey }),
    {
      clientName: channel === "mcp" ? (caller.via.client ?? null) : null,
      summary: STRONG_READ_GRANT_SUMMARY,
      reasons: ["strongRead"],
      strong: true,
      environmentId: null,
      kind: "strongReads",
    },
    caller.via
  );
}

async function announceRequest(
  id: string,
  binding: ApprovalBinding,
  clientName: string | null,
  via: ActionVia
): Promise<void> {
  await Promise.all([
    createNotification({
      userId: binding.userId,
      type: "approval_requested",
      data: { channel: binding.channel, client: clientName ?? "" },
      href: approvalPath(id),
      // The person's own approval: any job role receives it.
      audience: { orgRoles: ORG_ROLES },
    }),
    recordActivity({
      actorId: binding.userId,
      action: "approval.requested",
      entityType: "approval",
      entityId: id,
      data: {
        action: binding.actionId,
        channel: binding.channel,
        client: clientName ?? "",
        ...viaActivityData(writeViaOf({ via })),
      },
    }),
  ]);
}

/**
 * The agent's repeat of an approved call takes its approval: exactly once
 * (one atomic UPDATE), within its lifetime, when it covers the call's
 * `reasons` now. An approved one that does not is ended and answers
 * `stale`. Otherwise what the call's latest approval says: still `pending`,
 * `denied` or `expired` (for one lifetime after it ended), or `none` (never
 * asked, already used, long over, or asked for fewer reasons).
 */
export async function consumeApproval(
  binding: ApprovalBinding,
  reasons: readonly string[]
): Promise<
  | { status: "consumed"; id: string }
  | { status: "pending" | "denied" | "expired" | "stale"; id: string }
  | { status: "none" }
> {
  for (let round = 0; round < 2; round++) {
    const [consumed] = await db
      .update(agentApprovals)
      .set({ status: "consumed", consumedAt: sql`now()` })
      .where(
        and(
          bindingWhere(binding),
          eq(agentApprovals.status, "approved"),
          gt(agentApprovals.expiresAt, sql`now()`),
          covers(reasons)
        )
      )
      .returning({ id: agentApprovals.id });
    if (consumed) return { status: "consumed", id: consumed.id };

    const stale = (await endUncovered(binding, reasons)).find(
      (row) => row.status === "approved"
    );
    if (stale) return { status: "stale", id: stale.id };

    await expireStaleApprovals();
    const [latest] = await db
      .select({
        id: agentApprovals.id,
        status: agentApprovals.status,
        covers: covers(reasons).mapWith(Boolean),
        recent: sql<boolean>`case ${agentApprovals.status}
          when 'denied' then ${agentApprovals.decidedAt} > now() - ${TTL}
          when 'expired' then ${agentApprovals.expiresAt} > now() - ${TTL}
          else true end`,
      })
      .from(agentApprovals)
      .where(bindingWhere(binding))
      .orderBy(desc(agentApprovals.createdAt), desc(agentApprovals.id))
      .limit(1);
    // A decision on fewer reasons does not answer the call as it is now.
    if (!latest?.covers) return { status: "none" };
    switch (latest.status) {
      case "pending":
        return { status: "pending", id: latest.id };
      case "denied":
      case "expired":
        return latest.recent
          ? { status: latest.status, id: latest.id }
          : { status: "none" };
      case "consumed":
      case "revoked":
        return { status: "none" };
      case "approved":
        // Approved since the UPDATE ran: take it in the next round.
        continue;
    }
  }
  return { status: "none" };
}

/**
 * What consumeApproval would find for the call, without changing anything
 * (no consume, no expiry sweep): the Assistant asks it before a tool call
 * to know whether the call waits for the person. An open row past its
 * lifetime reads as expired; one asked for fewer reasons than `reasons`,
 * as none.
 */
export async function peekApproval(
  binding: ApprovalBinding,
  reasons: readonly string[]
): Promise<"approved" | "pending" | "denied" | "expired" | "none"> {
  const [latest] = await db
    .select({
      covers: covers(reasons).mapWith(Boolean),
      status: sql<ApprovalStatus>`case
        when ${agentApprovals.status} in ('pending', 'approved')
          and ${agentApprovals.expiresAt} <= now() then 'expired'
        else ${agentApprovals.status} end`,
      recent: sql<boolean>`case
        when ${agentApprovals.status} = 'denied'
          then ${agentApprovals.decidedAt} > now() - ${TTL}
        when ${agentApprovals.status} = 'expired'
          or (${agentApprovals.status} in ('pending', 'approved')
            and ${agentApprovals.expiresAt} <= now())
          then ${agentApprovals.expiresAt} > now() - ${TTL}
        else true end`,
    })
    .from(agentApprovals)
    .where(bindingWhere(binding))
    .orderBy(desc(agentApprovals.createdAt), desc(agentApprovals.id))
    .limit(1);
  // Asked for fewer reasons: the call asks afresh (the request ends it).
  if (!latest?.covers) return "none";
  switch (latest.status) {
    case "approved":
    case "pending":
      return latest.status;
    case "denied":
    case "expired":
      return latest.recent ? latest.status : "none";
    case "consumed":
    case "revoked":
      return "none";
  }
}

/**
 * Marks every open approval past its lifetime `expired` and audits each
 * (`approval.expired`; an approved strong-read grant at its end,
 * `approval.grantEnded`). Runs on every read and from the job runner; the
 * number of rows it ended.
 */
export async function expireStaleApprovals(): Promise<number> {
  const ended = await db
    .update(agentApprovals)
    .set({ status: "expired" })
    .where(
      and(
        inArray(agentApprovals.status, OPEN),
        lte(agentApprovals.expiresAt, sql`now()`)
      )
    )
    .returning({
      id: agentApprovals.id,
      userId: agentApprovals.userId,
      actionId: agentApprovals.actionId,
      channel: agentApprovals.channel,
      clientName: agentApprovals.clientName,
      conversationId: agentApprovals.conversationId,
      kind: agentApprovals.kind,
      decidedAt: agentApprovals.decidedAt,
    });
  // An approved grant reaching its 30 minutes ended as granted: it was no
  // undecided approval that lapsed (and no chat answer still awaits it).
  const grantEnded = (row: (typeof ended)[number]) =>
    row.kind === "strongReads" && row.decidedAt !== null;
  await Promise.all(
    ended.map((row) =>
      recordActivity({
        actorId: row.userId,
        action: grantEnded(row) ? "approval.grantEnded" : "approval.expired",
        entityType: "approval",
        entityId: row.id,
        data: {
          action: row.actionId,
          channel: row.channel,
          client: row.clientName ?? "",
        },
      })
    )
  );
  await continueAssistantTurns(
    ended
      .filter((row) => row.channel === "assistant" && !grantEnded(row))
      .map((row) => ({
        id: row.id,
        conversationId: row.conversationId,
        status: "expired" as const,
      }))
  );
  return ended.length;
}

/**
 * An Assistant approval decided or expired: the chat answer awaiting it
 * continues (lib/assistant/approval-turns). Never throws.
 */
export async function continueAssistantTurns(
  approvals: SettledApproval[]
): Promise<void> {
  if (approvals.length === 0) return;
  try {
    // Imported on use: the Assistant's modules import this store.
    const { settleAssistantApprovals } = await import(
      "@/lib/assistant/approval-turns"
    );
    await settleAssistantApprovals(approvals);
  } catch (error) {
    console.error(
      `[approvals] could not continue the Assistant turns: ${errorSummary(error)}`
    );
  }
}

const viewFields = {
  id: agentApprovals.id,
  status: agentApprovals.status,
  actionId: agentApprovals.actionId,
  summary: agentApprovals.summary,
  reasons: agentApprovals.reasons,
  strong: agentApprovals.strong,
  channel: agentApprovals.channel,
  bindingKey: sql<string>`coalesce(${agentApprovals.clientId}, ${agentApprovals.conversationId}::text)`,
  clientName: agentApprovals.clientName,
  conversationId: agentApprovals.conversationId,
  createdAt: agentApprovals.createdAt,
  expiresAt: agentApprovals.expiresAt,
  decidedAt: agentApprovals.decidedAt,
  consumedAt: agentApprovals.consumedAt,
  kind: agentApprovals.kind,
  revokedAt: agentApprovals.revokedAt,
  environmentId: environments.id,
  environmentName: environments.name,
  environmentKind: environments.kind,
};

type ViewRow = Awaited<ReturnType<typeof selectViews>>[number];

function toView(
  row: ViewRow,
  summary: (summary: ApprovalSummary) => ApprovalSummary
): ApprovalView {
  const { environmentId, environmentName, environmentKind, ...rest } = row;
  return {
    ...rest,
    summary: summary(rest.summary),
    environment:
      environmentId && environmentName !== null
        ? { id: environmentId, name: environmentName, kind: environmentKind }
        : null,
  };
}

function selectViews(where: SQL | undefined) {
  return db
    .select(viewFields)
    .from(agentApprovals)
    .leftJoin(environments, eq(environments.id, agentApprovals.environmentId))
    .where(where);
}

/**
 * The owner's approval and whether its lifetime is over; null for anyone
 * else. `listed` gives the list form (sealed params left out, named in
 * `hidden`): for a session that is not the owner's own, such as an admin
 * impersonating them.
 */
export async function findOwnedApproval(
  userId: string,
  id: string,
  { listed = false }: { listed?: boolean } = {}
): Promise<{ view: ApprovalView; lapsed: boolean } | null> {
  const [row] = await db
    .select({
      ...viewFields,
      lapsed: sql<boolean>`${agentApprovals.expiresAt} <= now()`,
    })
    .from(agentApprovals)
    .leftJoin(environments, eq(environments.id, agentApprovals.environmentId))
    .where(and(eq(agentApprovals.id, id), eq(agentApprovals.userId, userId)))
    .limit(1);
  if (!row) return null;
  const { lapsed, ...view } = row;
  return {
    view: toView(view, listed ? listedSummary : openedSummary),
    lapsed,
  };
}

/**
 * The owner's approvals still waiting for them, newest first. `binding` and
 * `kind` narrow the list; `opened` gives the opened summary (sealed params
 * whole) instead of the list form.
 */
export async function listOpenApprovals(
  userId: string,
  options: {
    binding?: { channel: AgentChannel; bindingKey: string };
    kind?: ApprovalKind;
    opened?: boolean;
  } = {}
): Promise<ApprovalView[]> {
  const { binding, kind, opened = false } = options;
  const rows = await selectViews(
    and(
      eq(agentApprovals.userId, userId),
      eq(agentApprovals.status, "pending"),
      gt(agentApprovals.expiresAt, sql`now()`),
      kind ? eq(agentApprovals.kind, kind) : undefined,
      binding
        ? and(
            eq(agentApprovals.channel, binding.channel),
            sql`coalesce(${agentApprovals.clientId}, ${agentApprovals.conversationId}::text) = ${binding.bindingKey}`
          )
        : undefined
    )
  ).orderBy(desc(agentApprovals.createdAt), desc(agentApprovals.id));
  return rows.map((row) => toView(row, opened ? openedSummary : listedSummary));
}

/**
 * Ends the owner's pending approvals among `ids` now (an expiry like any
 * other: audited, the Assistant's chat answer continues); the number lapsed.
 */
export async function lapseApprovals(
  userId: string,
  ids: string[]
): Promise<number> {
  if (ids.length === 0) return 0;
  const lapsed = await db
    .update(agentApprovals)
    .set({ expiresAt: sql`now()` })
    .where(
      and(
        eq(agentApprovals.userId, userId),
        eq(agentApprovals.status, "pending"),
        inArray(agentApprovals.id, ids)
      )
    )
    .returning({ id: agentApprovals.id });
  if (lapsed.length > 0) await expireStaleApprovals();
  return lapsed.length;
}

/**
 * Records the owner's decision on a pending approval within its lifetime
 * (atomic); null when it is not one any more.
 */
export async function setApprovalDecision(
  id: string,
  userId: string,
  status: "approved" | "denied"
): Promise<ApprovalView | null> {
  const [decided] = await db
    .update(agentApprovals)
    .set({
      status,
      decidedAt: sql`now()`,
      decidedBy: userId,
      // An approved grant is active for thirty minutes from now.
      ...(status === "approved" && {
        expiresAt: sql`case when ${agentApprovals.kind} = 'strongReads'
          then now() + ${GRANT_TTL} else ${agentApprovals.expiresAt} end`,
      }),
    })
    .where(
      and(
        eq(agentApprovals.id, id),
        eq(agentApprovals.userId, userId),
        eq(agentApprovals.status, "pending"),
        gt(agentApprovals.expiresAt, sql`now()`)
      )
    )
    .returning({ id: agentApprovals.id });
  if (!decided) return null;
  return (await findOwnedApproval(userId, id))?.view ?? null;
}

/**
 * Ends the owner's active strong-read grant at once (atomic): revoked, its
 * binding's next strong read asks again. Null when it is not an active
 * grant any more (or never was one).
 */
export async function revokeStrongReadGrant(
  id: string,
  userId: string
): Promise<ApprovalView | null> {
  const [revoked] = await db
    .update(agentApprovals)
    .set({ status: "revoked", revokedAt: sql`now()` })
    .where(
      and(
        eq(agentApprovals.id, id),
        eq(agentApprovals.userId, userId),
        eq(agentApprovals.kind, "strongReads"),
        eq(agentApprovals.status, "approved"),
        gt(agentApprovals.expiresAt, sql`now()`),
        isNull(agentApprovals.revokedAt)
      )
    )
    .returning({ id: agentApprovals.id });
  if (!revoked) return null;
  return (await findOwnedApproval(userId, id))?.view ?? null;
}
