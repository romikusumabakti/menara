import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  sql,
} from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type IssuePriority,
  type IssueStatus,
  type IssueType,
  issueAttachments,
  issueComments,
  issueJiraAttachments,
  issueLabels,
  issuePriorityEnum,
  issueStatusEnum,
  issues,
  issueTypeEnum,
  type JiraConnection,
  type JiraProjectLink,
  type JiraStatusMapEntry,
  jiraConnections,
  jiraProjectLinks,
  labels,
  users,
} from "@/lib/db/schema";
import { insertIssueWithNextNumber } from "@/lib/issue-number";
import { decryptSecret } from "@/lib/secrets";
import { deleteStoredObjects } from "@/lib/storage";
import { lookupJiraAccounts } from "./account-lookup";
import {
  type AttachmentRef,
  mediaMapFromRendered,
  type RichTextOptions,
  richTextToMarkdown,
} from "./adf";
import { hasAttribution, stripAttribution } from "./attribution";
import { importIssueChangelog } from "./changelog";
import { JiraClient, type JiraCredentials } from "./client";
import { buildStatusMap, mapPriority, mapStatus, mapType } from "./mapping";
import type { JiraIssue } from "./types";

type RemoteAttachment = NonNullable<JiraIssue["fields"]["attachment"]>[number];

/**
 * The pull half of the Jira integration: fetch remote issues and fold them into
 * the local tracker.
 *
 * Two entry points, one applier. `pullProject` sweeps a linked project by JQL
 * (both the initial import and the periodic reconcile); `syncIssueById` applies
 * a single issue and is what a webhook delivery triggers. Both converge on
 * `applyRemoteIssue`, so there is exactly one place that decides what a remote
 * issue means locally.
 *
 * Everything here is idempotent. Re-running a sweep, replaying a webhook, or
 * overlapping the two changes nothing, because an issue whose remote `updated`
 * is not newer than the `jiraUpdatedAt` we stored is skipped outright. That one
 * guard is also what suppresses the echo of our own push (see ./push.ts).
 */

/**
 * How far to rewind the cursor on each sweep.
 *
 * JQL's `updated` comparison has minute granularity, so an issue modified in
 * the same minute the previous sweep ended can be missed by an exact
 * `updated >= lastSyncAt`. Rewinding re-reads a few minutes of already-applied
 * issues, which costs nothing: they hit the stale-skip and never touch the
 * database.
 */
const SWEEP_OVERLAP_MS = 5 * 60 * 1000;

export type SyncOutcome = {
  scanned: number;
  applied: number;
  skipped: number;
  failed: number;
  /** First failure, kept for `jira_project_links.last_sync_error`. */
  error?: string;
};

/** A link joined to its connection, with the API token already decrypted. */
export type ResolvedLink = {
  link: JiraProjectLink;
  connection: JiraConnection;
  credentials: JiraCredentials;
};

export function credentialsFor(connection: JiraConnection): JiraCredentials {
  return {
    baseUrl: connection.baseUrl,
    flavor: connection.flavor,
    email: connection.email,
    token: decryptSecret(connection.apiToken),
  };
}

export async function resolveLink(
  projectId: string
): Promise<ResolvedLink | null> {
  const [row] = await db
    .select({ link: jiraProjectLinks, connection: jiraConnections })
    .from(jiraProjectLinks)
    .innerJoin(
      jiraConnections,
      eq(jiraConnections.id, jiraProjectLinks.connectionId)
    )
    .where(eq(jiraProjectLinks.projectId, projectId))
    .limit(1);
  if (!row) return null;
  return {
    link: row.link,
    connection: row.connection,
    credentials: credentialsFor(row.connection),
  };
}

/**
 * Build the sweep query. Always `ORDER BY updated ASC` — that ordering is what
 * makes a partially-applied sweep resumable, since the cursor can advance to
 * the last issue that actually landed.
 */
export function buildSweepJql(
  link: Pick<JiraProjectLink, "jiraProjectKey" | "jqlFilter" | "lastSyncAt">,
  options: { full?: boolean } = {}
): string {
  const clauses = [`project = "${link.jiraProjectKey.replace(/"/g, '\\"')}"`];
  if (link.jqlFilter && link.jqlFilter.trim().length > 0) {
    clauses.push(`(${link.jqlFilter.trim()})`);
  }
  if (!options.full && link.lastSyncAt) {
    const since = new Date(link.lastSyncAt.getTime() - SWEEP_OVERLAP_MS);
    clauses.push(`updated >= "${toJqlTimestamp(since)}"`);
  }
  return `${clauses.join(" AND ")} ORDER BY updated ASC`;
}

/** JQL wants `yyyy/MM/dd HH:mm` in the *site's* timezone; UTC is accepted. */
function toJqlTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/` +
    `${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:` +
    `${pad(date.getUTCMinutes())}`
  );
}

/**
 * Per-sweep caches. Label lookups repeat heavily across a page of
 * issues, and the user map is small enough to load once. Scoped to a single
 * sweep so a rename in Jira is picked up on the next one.
 */
type LocalUser = { id: string; name: string };

type SyncContext = {
  projectId: string;
  client: JiraClient;
  link: JiraProjectLink;
  /** Jira account id → user; also what turns ADF mentions into person links. */
  usersByAccount: Map<string, LocalUser>;
  usersByEmail: Map<string, LocalUser>;
  labelIds: Map<string, string>;
  /** Remote parent id → local child ids, resolved after the sweep. */
  pendingParents: Map<string, string[]>;
  /**
   * A full sweep re-applies issues whose remote `updated` we already stored,
   * so data added to the mirror later (attachments, inline images) reaches
   * issues nobody has edited in Jira since. Incremental sweeps and webhooks
   * keep the stale-skip.
   */
  full?: boolean;
  /** The connection's token owner, read once per context (./changelog.ts). */
  tokenOwner?: Promise<string | null>;
};

export async function createContext(
  projectId: string,
  link: JiraProjectLink,
  client: JiraClient,
  options: {
    full?: boolean;
    /**
     * Link users to Jira accounts by email first. Sweeps only: the webhook
     * path skips it, so event bursts cost Jira no user searches.
     */
    lookupAccounts?: boolean;
  } = {}
): Promise<SyncContext> {
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      banned: users.banned,
      jiraAccountId: users.jiraAccountId,
      jiraAccountCheckedAt: users.jiraAccountCheckedAt,
    })
    .from(users);
  // Link users found by email before the maps are built, so a person linked
  // now is mentioned and resolved as themselves in this very sync.
  const linked = options.lookupAccounts
    ? await lookupJiraAccounts(client, rows)
    : new Map<string, string>();
  for (const row of rows) {
    const accountId = linked.get(row.id);
    if (accountId && !row.jiraAccountId) row.jiraAccountId = accountId;
  }
  const usersByAccount = new Map<string, LocalUser>();
  const usersByEmail = new Map<string, LocalUser>();
  for (const row of rows) {
    const user = { id: row.id, name: row.name };
    if (row.jiraAccountId) usersByAccount.set(row.jiraAccountId, user);
    usersByEmail.set(row.email.toLowerCase(), user);
  }
  return {
    projectId,
    client,
    link,
    usersByAccount,
    usersByEmail,
    labelIds: new Map(),
    pendingParents: new Map(),
    full: options.full ?? false,
  };
}

/**
 * Resolve a Jira user to a local one: by stored account id, else by email.
 *
 * An email match also *writes back* the account id, so the mapping is learned
 * once and every later sync is a direct hit — and an admin can correct it by
 * hand afterwards. Unmatched users resolve to null (unassigned) rather than
 * failing the issue: an assignee we don't have an account for is normal.
 */
type RemoteActor = {
  accountId?: string;
  name?: string;
  emailAddress?: string | null;
};

async function resolveUser(
  ctx: SyncContext,
  actor: RemoteActor | null | undefined
): Promise<string | null> {
  if (!actor) return null;
  // Data Center has no accountId; its `name` (username) plays the same role.
  const account = actor.accountId ?? actor.name;
  if (account) {
    const known = ctx.usersByAccount.get(account);
    if (known) return known.id;
  }
  const email = actor.emailAddress?.toLowerCase();
  if (!email) return null;
  const byEmail = ctx.usersByEmail.get(email);
  if (!byEmail) return null;
  if (account) {
    ctx.usersByAccount.set(account, byEmail);
    await db
      .update(users)
      .set({ jiraAccountId: account })
      .where(eq(users.id, byEmail.id));
  }
  return byEmail.id;
}

/** Get-or-create a workspace label by name (names are unique). */
async function resolveLabel(ctx: SyncContext, name: string): Promise<string> {
  const cached = ctx.labelIds.get(name);
  if (cached) return cached;
  const [inserted] = await db
    .insert(labels)
    .values({ name })
    .onConflictDoNothing({ target: labels.name })
    .returning({ id: labels.id });
  let id = inserted?.id;
  if (!id) {
    const [existing] = await db
      .select({ id: labels.id })
      .from(labels)
      .where(eq(labels.name, name))
      .limit(1);
    // The insert hit onConflictDoNothing, so the row existed a moment ago.
    // Gone now means a concurrent delete raced this sweep — throw rather than
    // cache an undefined id, and let the job's retry re-run the insert cleanly.
    if (!existing) {
      throw new Error(`Label "${name}" vanished between insert and lookup`);
    }
    id = existing.id;
  }
  ctx.labelIds.set(name, id);
  return id;
}

/** The local column values a remote issue maps to, minus the relations. */
type MappedFields = {
  title: string;
  description: string;
  status: IssueStatus;
  jiraStatusId: string | null;
  jiraStatusName: string | null;
  jiraStatusCategory: string | null;
  type: IssueType;
  priority: IssuePriority;
};

/** The issue's attachments, for resolving inline media. */
function attachmentRefs(remote: JiraIssue): AttachmentRef[] {
  return (remote.fields.attachment ?? []).map(({ id, filename, mimeType }) => ({
    id,
    filename,
    mimeType,
  }));
}

/** A Jira page of the remote issue, optionally focused on one comment. */
function jiraUrl(
  client: Pick<JiraClient, "baseUrl">,
  key: string,
  commentId?: string
): string | undefined {
  if (!client.baseUrl) return undefined;
  const url = `${client.baseUrl}/browse/${encodeURIComponent(key)}`;
  return commentId
    ? `${url}?focusedCommentId=${encodeURIComponent(commentId)}`
    : url;
}

/**
 * The local column values of a remote issue under a link's overrides. `rich`
 * renders the description's mentions and media: the account → user map, the
 * local issue id for attachment URLs and the issue's Jira URL.
 */
export function mapRemoteFields(
  remote: JiraIssue,
  overrides: JiraProjectLink["mappingOverrides"],
  statusMap?: JiraProjectLink["statusMap"],
  rich: Pick<
    RichTextOptions,
    "usersByAccount" | "issueId" | "jiraCommentUrl"
  > = {}
): MappedFields {
  const remoteStatus = remote.fields.status;
  return {
    // A remote summary is never empty in practice, but a null would violate
    // NOT NULL — fall back to the key so the row is still identifiable.
    title: remote.fields.summary?.trim() || remote.key,
    description: richTextToMarkdown(remote.fields.description, {
      ...rich,
      attachments: attachmentRefs(remote),
      mediaToAttachment: mediaMapFromRendered(
        remote.renderedFields?.description
      ),
    }),
    status: mapStatus(
      {
        id: remoteStatus?.id,
        name: remoteStatus?.name ?? "",
        categoryKey: remoteStatus?.statusCategory?.key,
      },
      overrides,
      statusMap
    ),
    jiraStatusId: remoteStatus?.id ?? null,
    jiraStatusName: remoteStatus?.name ?? null,
    jiraStatusCategory: remoteStatus?.statusCategory?.key ?? null,
    type: mapType(remote.fields.issuetype?.name, overrides),
    priority: mapPriority(remote.fields.priority?.name, overrides),
  };
}

function mapFields(
  remote: JiraIssue,
  ctx: SyncContext,
  issueId: string
): MappedFields {
  return mapRemoteFields(
    remote,
    ctx.link.mappingOverrides,
    ctx.link.statusMap,
    {
      usersByAccount: ctx.usersByAccount,
      issueId,
      jiraCommentUrl: jiraUrl(ctx.client, remote.key),
    }
  );
}

/**
 * resolveUser outside a sweep, for one actor (the assignee of an issue the
 * Menara just created): same rule, by stored account id, else by email with
 * the account id written back.
 */
export async function resolveRemoteUser(
  actor: RemoteActor | null | undefined
): Promise<string | null> {
  if (!actor) return null;
  const account = actor.accountId ?? actor.name;
  if (account) {
    const [known] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.jiraAccountId, account))
      .limit(1);
    if (known) return known.id;
  }
  const email = actor.emailAddress?.toLowerCase();
  if (!email) return null;
  const [byEmail] = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`lower(${users.email}) = ${email}`)
    .limit(1);
  if (!byEmail) return null;
  if (account) {
    await db
      .update(users)
      .set({ jiraAccountId: account })
      .where(eq(users.id, byEmail.id));
  }
  return byEmail.id;
}

/** Replace an issue's labels with the remote set, touching only the diff. */
async function syncLabels(
  ctx: SyncContext,
  issueId: string,
  names: string[]
): Promise<void> {
  const wanted = new Set<string>();
  for (const name of names) wanted.add(await resolveLabel(ctx, name));

  const current = await db
    .select({ labelId: issueLabels.labelId })
    .from(issueLabels)
    .where(eq(issueLabels.issueId, issueId));
  const have = new Set(current.map((row) => row.labelId));

  const toAdd = [...wanted].filter((id) => !have.has(id));
  const toRemove = [...have].filter((id) => !wanted.has(id));

  if (toAdd.length > 0) {
    await db
      .insert(issueLabels)
      .values(toAdd.map((labelId) => ({ issueId, labelId })))
      .onConflictDoNothing();
  }
  if (toRemove.length > 0) {
    await db
      .delete(issueLabels)
      .where(
        and(
          eq(issueLabels.issueId, issueId),
          inArray(issueLabels.labelId, toRemove)
        )
      );
  }
}

/**
 * Mirror an issue's attachment metadata: upsert by Jira attachment id and drop
 * rows whose attachment is gone from Jira, with their stored copy if they have
 * one (attachment-copy.ts makes the copies). A file Menara uploaded to Jira
 * with a comment (its Jira id on an `issue_attachments` row) is Menara's own
 * and is not mirrored back.
 */
export async function syncAttachments(
  issueId: string,
  remoteAttachments: RemoteAttachment[]
): Promise<void> {
  const pushed = await db
    .select({ jiraAttachmentId: issueAttachments.jiraAttachmentId })
    .from(issueAttachments)
    .where(
      and(
        eq(issueAttachments.issueId, issueId),
        isNotNull(issueAttachments.jiraAttachmentId)
      )
    );
  const own = new Set(pushed.map((row) => row.jiraAttachmentId));
  const attachments = remoteAttachments.filter((a) => !own.has(a.id));
  if (attachments.length === 0) {
    const gone = await db
      .delete(issueJiraAttachments)
      .where(eq(issueJiraAttachments.issueId, issueId))
      .returning({ storageKey: issueJiraAttachments.storageKey });
    await deleteCopies(gone);
    return;
  }
  await db
    .insert(issueJiraAttachments)
    .values(
      // A repeated id would hit the same row twice in one upsert statement.
      [...new Map(attachments.map((a) => [a.id, a])).values()].map((a) => ({
        issueId,
        jiraAttachmentId: a.id,
        filename: a.filename,
        mime: a.mimeType || "application/octet-stream",
        sizeBytes: a.size ?? 0,
        jiraCreatedAt: a.created ? new Date(a.created) : null,
      }))
    )
    .onConflictDoUpdate({
      target: [
        issueJiraAttachments.issueId,
        issueJiraAttachments.jiraAttachmentId,
      ],
      set: {
        filename: sql`excluded.filename`,
        mime: sql`excluded.mime`,
        sizeBytes: sql`excluded.size_bytes`,
        jiraCreatedAt: sql`excluded.jira_created_at`,
      },
    });
  const gone = await db
    .delete(issueJiraAttachments)
    .where(
      and(
        eq(issueJiraAttachments.issueId, issueId),
        notInArray(
          issueJiraAttachments.jiraAttachmentId,
          attachments.map((a) => a.id)
        )
      )
    )
    .returning({ storageKey: issueJiraAttachments.storageKey });
  await deleteCopies(gone);
}

/** Remove the stored copies of deleted attachment rows (null: never copied). */
async function deleteCopies(
  rows: { storageKey: string | null }[]
): Promise<void> {
  await deleteStoredObjects(
    rows.flatMap((row) => (row.storageKey ? [row.storageKey] : []))
  );
}

/**
 * Mirror the remote comment thread. Upsert by `jiraCommentId`, link replies to
 * their root, and delete Jira-owned mirrors whose remote counterpart is gone.
 * Comments written in Menara (`origin = 'menara'`) are never pruned: a
 * deletion in Jira leaves them alone, pushed or not.
 *
 * `origin` decides who owns a row. A row the sync inserts is `jira`. Pull
 * never rewrites the body or the reply link of a `menara` row: Jira's copy is
 * a lossy rendering of ours. On every pull the row's `created_at` settles the
 * owner: the sync always stores Jira's creation time, while a comment written
 * in Menara is stored before its push, so Jira's time is later. Equal times
 * mean `jira`, different ones `menara` — whatever the body says, so a Jira
 * comment that merely starts like the attribution line (or one another
 * instance pushed) stays `jira`. Only when Jira sends no creation time does
 * the attribution line decide (`menara`), else the row keeps its origin.
 *
 * Edits and deletes made in Menara: a deleted row (`deleted_at`, a tombstone
 * kept for its replies) is never updated, pruned or inserted again, whether
 * Jira still lists the comment or not. A `jira` row's `edited_at` follows
 * Jira's `updated` when it differs from `created`; a Menara edit of a `jira`
 * row (stored after Jira took it) keeps its body against a listing that is
 * not newer than the edit.
 */
async function syncComments(
  ctx: SyncContext,
  issueId: string,
  remoteIssue: Pick<JiraIssue, "id" | "key">,
  attachments: AttachmentRef[]
): Promise<void> {
  const {
    comments: remote,
    complete,
    total,
  } = await ctx.client.getComments(remoteIssue.id);
  const seen = new Set<string>();

  for (const comment of remote) {
    seen.add(comment.id);
    const markdown = richTextToMarkdown(comment.body, {
      attachments,
      usersByAccount: ctx.usersByAccount,
      mediaToAttachment: mediaMapFromRendered(comment.renderedBody),
      issueId,
      jiraCommentUrl: jiraUrl(ctx.client, remoteIssue.key, comment.id),
    });
    // A comment pushed from Menara comes back with its attribution line and
    // the token owner as author; drop the line and keep the local author.
    const body = stripAttribution(markdown);
    const authorId = await resolveUser(ctx, comment.author);
    const origin = comment.created
      ? sql`case when ${issueComments.createdAt} = excluded.created_at then 'jira' else 'menara' end`
      : hasAttribution(markdown)
        ? sql`'menara'`
        : sql`${issueComments.origin}`;
    // Jira's last edit time, when the comment was edited there.
    const remoteEditedAt =
      comment.updated &&
      comment.created &&
      Date.parse(comment.updated) !== Date.parse(comment.created)
        ? new Date(comment.updated)
        : null;
    // A Menara edit at or after Jira's last edit wins over the listing.
    const keepLocalEdit = sql`${issueComments.editedAt} is not null and (excluded.edited_at is null or ${issueComments.editedAt} >= excluded.edited_at)`;
    await db
      .insert(issueComments)
      .values({
        issueId,
        authorId,
        body,
        createdAt: comment.created ? new Date(comment.created) : new Date(),
        jiraCommentId: comment.id,
        origin: "jira",
        editedAt: remoteEditedAt,
      })
      .onConflictDoUpdate({
        target: issueComments.jiraCommentId,
        // The unique index is partial, so Postgres only infers it as the
        // arbiter when the conflict target repeats its predicate — without
        // this the insert fails with 42P10 ("no unique or exclusion
        // constraint matching the ON CONFLICT specification").
        targetWhere: isNotNull(issueComments.jiraCommentId),
        // Only fill a missing author (e.g. a user linked to Jira later). An
        // existing one is never replaced, or a comment written in Menara
        // would turn into the token owner's after its first round trip.
        set: {
          body: sql`case when (${origin}) = 'menara' or (${keepLocalEdit}) then ${issueComments.body} else excluded.body end`,
          origin,
          authorId: sql`coalesce(${issueComments.authorId}, excluded.author_id)`,
          editedAt: sql`case when (${origin}) = 'jira' then greatest(${issueComments.editedAt}, excluded.edited_at) else ${issueComments.editedAt} end`,
        },
        // A tombstone stays as Menara left it.
        setWhere: isNull(issueComments.deletedAt),
      });
  }

  await linkReplies(issueId, remote);

  // Only prune after a complete listing — see JiraClient#getComments — and
  // one without holes: when a comment is deleted mid-walk, offset paging
  // skips the comment after it, which must not be pruned.
  if (!complete) return;
  if (total != null && seen.size < total) return;
  await db
    .delete(issueComments)
    .where(
      and(
        eq(issueComments.issueId, issueId),
        eq(issueComments.origin, "jira"),
        isNotNull(issueComments.jiraCommentId),
        isNull(issueComments.deletedAt),
        seen.size > 0
          ? notInArray(issueComments.jiraCommentId, [...seen])
          : undefined
      )
    );
}

/**
 * Point each Jira-owned reply at its local root, after the whole listing is
 * stored, so a reply listed before its root still finds it. `menara` rows keep
 * the reply link Menara gave them. Threads are one level deep: a reply to a
 * reply lands on the thread's root.
 */
async function linkReplies(
  issueId: string,
  remote: { id: string; parentId?: string | null }[]
): Promise<void> {
  if (remote.length === 0) return;
  const rows = await db
    .select({
      id: issueComments.id,
      jiraCommentId: issueComments.jiraCommentId,
      origin: issueComments.origin,
      parentId: issueComments.parentId,
      deletedAt: issueComments.deletedAt,
    })
    .from(issueComments)
    .where(eq(issueComments.issueId, issueId));
  // A reply under a tombstone stays there: Jira no longer has the root, so
  // what it now says about the reply's parent is not news.
  const tombstones = new Set(
    rows.filter((row) => row.deletedAt).map((row) => row.id)
  );
  const byJiraId = new Map(
    rows
      .filter((row) => row.jiraCommentId)
      .map((row) => [row.jiraCommentId, row])
  );
  // Each row's direct parent after this pass: Jira's for `jira` rows, the
  // stored one for the rest.
  const parentOf = new Map(rows.map((row) => [row.id, row.parentId]));
  const remoteParent = new Map(remote.map((c) => [c.id, c.parentId]));
  for (const row of rows) {
    if (row.origin !== "jira" || !row.jiraCommentId) continue;
    if (!remoteParent.has(row.jiraCommentId)) continue;
    const jiraParent = remoteParent.get(row.jiraCommentId);
    const parent = jiraParent ? byJiraId.get(jiraParent) : undefined;
    parentOf.set(row.id, parent && parent.id !== row.id ? parent.id : null);
  }
  const rootOf = (id: string) => {
    const visited = new Set([id]);
    let current = id;
    for (;;) {
      const next = parentOf.get(current);
      if (!next || visited.has(next)) return current;
      visited.add(next);
      current = next;
    }
  };
  for (const row of rows) {
    if (row.origin !== "jira" || !row.jiraCommentId) continue;
    if (!remoteParent.has(row.jiraCommentId)) continue;
    if (row.deletedAt) continue;
    if (row.parentId && tombstones.has(row.parentId)) continue;
    const direct = parentOf.get(row.id);
    const root = direct ? rootOf(direct) : null;
    const parentId = root && root !== row.id ? root : null;
    if (parentId === row.parentId) continue;
    await db
      .update(issueComments)
      .set({ parentId })
      .where(eq(issueComments.id, row.id));
  }
}

export type ApplyResult = "applied" | "skipped";

/**
 * Fold one remote issue into the local tracker.
 *
 * Insert-or-update keyed on `jiraIssueId`. Stale revisions (remote `updated` no
 * newer than what we already applied) return `"skipped"` without a write, which
 * is what makes replay and sweep overlap free — except on a full sweep
 * (`ctx.full`), which re-applies them.
 *
 * The remote `updated` is stored in `jiraUpdatedAt` only once the attachment
 * rows are in: a run that dies before that must not make the next one skip the
 * issue, or its files would never be copied. Until then the row holds a time
 * just before that revision, so the push-side conflict check treats the issue
 * as moved in Jira instead of marking it applied.
 */
export async function applyRemoteIssue(
  ctx: SyncContext,
  remote: JiraIssue
): Promise<ApplyResult> {
  const remoteUpdated = new Date(remote.fields.updated);

  const [existing] = await db
    .select({
      id: issues.id,
      jiraUpdatedAt: issues.jiraUpdatedAt,
    })
    .from(issues)
    .where(eq(issues.jiraIssueId, remote.id))
    .limit(1);

  if (
    !ctx.full &&
    existing?.jiraUpdatedAt &&
    remoteUpdated.getTime() <= existing.jiraUpdatedAt.getTime()
  ) {
    return "skipped";
  }

  // A new mirror's id is chosen here: the description's attachment links
  // name the local issue.
  const issueId = existing?.id ?? Bun.randomUUIDv7();
  const mapped = mapFields(remote, ctx, issueId);
  const assigneeId = await resolveUser(ctx, remote.fields.assignee);
  const createdById = await resolveUser(ctx, remote.fields.reporter);
  const shared = {
    ...mapped,
    assigneeId,
    // The remote timestamp, not `now()`: otherwise a full import would shove
    // every mirrored issue to the top of the "recent activity" ordering.
    updatedAt: remoteUpdated,
    jiraIssueId: remote.id,
    jiraKey: remote.key,
    // Not applied yet, see above.
    jiraUpdatedAt: new Date(remoteUpdated.getTime() - 1),
    jiraSyncedAt: new Date(),
  };

  if (existing) {
    await db.update(issues).set(shared).where(eq(issues.id, existing.id));
  } else {
    await insertMirroredIssue(ctx, remote, {
      ...shared,
      id: issueId,
      createdById,
    });
  }

  await syncLabels(ctx, issueId, remote.fields.labels ?? []);
  // No field (Jira left it out, or hides it) says nothing about the files; only
  // an explicit empty list means they are gone.
  if (Array.isArray(remote.fields.attachment)) {
    await syncAttachments(issueId, remote.fields.attachment);
  }
  // Before the comments: a comment call that keeps failing would otherwise
  // hold the whole project's sweep at this issue.
  await db
    .update(issues)
    .set({ jiraUpdatedAt: remoteUpdated })
    .where(eq(issues.id, issueId));
  await syncComments(ctx, issueId, remote, attachmentRefs(remote));
  // The changes since the newest stored entry, as activity events. Never
  // fails the issue: its row already carries the new `jiraUpdatedAt`, so a
  // throw here would leave the parent unlinked until the issue changes again.
  // Entries missed now come in on the issue's next change (everything newer
  // than the newest stored id) or with the backfill.
  try {
    await importIssueChangelog(ctx, issueId, remote.id);
  } catch (error) {
    console.error(`Jira changelog import failed for ${remote.key}:`, error);
  }

  // Parents are linked after the sweep: a child often arrives before its epic.
  if (remote.fields.parent) {
    const siblings = ctx.pendingParents.get(remote.fields.parent.id) ?? [];
    siblings.push(issueId);
    ctx.pendingParents.set(remote.fields.parent.id, siblings);
  }

  return "applied";
}

/**
 * Insert a new mirrored issue, allocating the next per-project `number`.
 *
 * Same `max(number) + 1` inside a transaction, retried on the unique violation,
 * as actions/issues.ts#createIssue — a sweep and a human creating an issue can
 * collide on the counter, and the loser just takes the next number.
 */
async function insertMirroredIssue(
  ctx: SyncContext,
  remote: JiraIssue,
  values: Omit<typeof issues.$inferInsert, "projectId" | "number">
): Promise<string> {
  const row = await insertIssueWithNextNumber(db, ctx.projectId, {
    ...values,
    createdAt: remote.fields.created
      ? new Date(remote.fields.created)
      : new Date(),
  });
  return row.id;
}

/** Second pass: point mirrored children at whichever parents landed locally. */
async function linkParents(ctx: SyncContext): Promise<void> {
  if (ctx.pendingParents.size === 0) return;
  const remoteIds = [...ctx.pendingParents.keys()];
  const parents = await db
    .select({ id: issues.id, jiraIssueId: issues.jiraIssueId })
    .from(issues)
    .where(inArray(issues.jiraIssueId, remoteIds));

  for (const parent of parents) {
    const childIds = ctx.pendingParents.get(parent.jiraIssueId ?? "");
    if (!childIds || childIds.length === 0) continue;
    await db
      .update(issues)
      .set({ parentId: parent.id })
      // An issue can't parent itself — possible if the remote hierarchy is
      // malformed, and a self-FK cycle would break the subtask tree render.
      .where(
        and(inArray(issues.id, childIds), sql`${issues.id} <> ${parent.id}`)
      );
  }
  ctx.pendingParents.clear();
}

function sameStatusMap(
  a: readonly JiraStatusMapEntry[] | null,
  b: readonly JiraStatusMapEntry[]
): boolean {
  return (
    !!a &&
    a.length === b.length &&
    a.every((entry, i) => {
      const other = b[i];
      return (
        !!other &&
        entry.id === other.id &&
        entry.name === other.name &&
        entry.category === other.category &&
        entry.status === other.status &&
        entry.isDefault === other.isDefault
      );
    })
  );
}

/**
 * Re-read the project's statuses from Jira and store the link's status map,
 * keeping every choice already made. Never throws: a Jira error is logged and
 * the stored map is returned unchanged, so a sweep carries on with what it has.
 */
export async function refreshStatusMap(
  projectId: string
): Promise<JiraStatusMapEntry[] | null> {
  let stored: JiraStatusMapEntry[] | null = null;
  try {
    const [row] = await db
      .select({ link: jiraProjectLinks, connection: jiraConnections })
      .from(jiraProjectLinks)
      .innerJoin(
        jiraConnections,
        eq(jiraConnections.id, jiraProjectLinks.connectionId)
      )
      .where(eq(jiraProjectLinks.projectId, projectId))
      .limit(1);
    if (!row) return null;
    const { link } = row;
    stored = link.statusMap ?? null;
    const client = new JiraClient(credentialsFor(row.connection));
    const remote = await client.getProjectStatuses(link.jiraProjectKey);
    const statusMap = buildStatusMap(
      remote,
      link.statusMap,
      link.mappingOverrides
    );
    if (sameStatusMap(stored, statusMap)) return stored;
    // Conditional on what was read, so a sweep cannot overwrite a settings
    // save that landed in between; the next refresh rebuilds from the new map.
    const updated = await db
      .update(jiraProjectLinks)
      .set({ statusMap, updatedAt: new Date() })
      .where(
        and(
          eq(jiraProjectLinks.projectId, projectId),
          stored
            ? sql`${jiraProjectLinks.statusMap} = ${JSON.stringify(stored)}::jsonb`
            : isNull(jiraProjectLinks.statusMap)
        )
      )
      .returning({ projectId: jiraProjectLinks.projectId });
    return updated.length > 0 ? statusMap : stored;
  } catch (error) {
    console.error(
      `Jira status map refresh failed for project ${projectId}:`,
      error
    );
    return stored;
  }
}

/**
 * Sweep one linked project.
 *
 * Applies page by page and advances the stored cursor to the newest issue that
 * actually landed, so a failure mid-sweep loses no ground: the next run resumes
 * from there instead of restarting the whole project.
 */
export async function pullProject(
  projectId: string,
  options: { full?: boolean } = {}
): Promise<SyncOutcome> {
  const resolved = await resolveLink(projectId);
  if (!resolved) {
    return {
      scanned: 0,
      applied: 0,
      skipped: 0,
      failed: 0,
      error: "not linked",
    };
  }
  const { credentials } = resolved;
  if (!resolved.link.enabled) {
    return { scanned: 0, applied: 0, skipped: 0, failed: 0, error: "disabled" };
  }
  // Before any issue is applied, so a status added in Jira since the last sweep
  // is already in the map the issues are mapped through.
  const link = {
    ...resolved.link,
    statusMap: await refreshStatusMap(projectId),
  };

  const client = new JiraClient(credentials);
  const ctx = await createContext(projectId, link, client, {
    full: options.full,
    lookupAccounts: true,
  });
  const outcome: SyncOutcome = {
    scanned: 0,
    applied: 0,
    skipped: 0,
    failed: 0,
  };
  let cursor: Date | null = options.full ? null : link.lastSyncAt;

  try {
    for await (const page of client.searchIssues(
      buildSweepJql(link, options)
    )) {
      for (const remote of page) {
        outcome.scanned++;
        try {
          const result = await applyRemoteIssue(ctx, remote);
          outcome[result === "applied" ? "applied" : "skipped"]++;
          // Ordered ASC by `updated`, so the last success is the high-water
          // mark. Advanced only past issues that applied.
          const updated = new Date(remote.fields.updated);
          if (!cursor || updated > cursor) cursor = updated;
        } catch (error) {
          outcome.failed++;
          outcome.error ??= errorMessage(error);
          console.error(`Jira sync failed for ${remote.key}:`, error);
          // A single bad issue must not abort the sweep, but the cursor stops
          // here so the next run retries it.
          break;
        }
      }
      if (outcome.failed > 0) break;
    }
    await linkParents(ctx);
  } catch (error) {
    outcome.failed++;
    outcome.error ??= errorMessage(error);
    console.error(`Jira sweep failed for project ${projectId}:`, error);
  }

  await db
    .update(jiraProjectLinks)
    .set({
      lastSyncAt: cursor,
      lastSyncStatus:
        outcome.failed === 0
          ? "ok"
          : outcome.applied > 0
            ? "partial"
            : "failed",
      lastSyncError: outcome.error ?? null,
      updatedAt: new Date(),
    })
    .where(eq(jiraProjectLinks.projectId, projectId));

  return outcome;
}

/**
 * Apply a single remote issue — the webhook path.
 *
 * The delivered payload is never trusted: the caller passes only the issue id
 * and the issue is re-fetched here. That removes any need to authenticate the
 * body (Jira Cloud's system webhooks can't sign one) and sidesteps the
 * truncation Jira applies to large payloads.
 *
 * Also answers the linked project the issue was applied to, null when no
 * enabled link owns it.
 */
export async function syncIssueById(
  connectionId: string,
  jiraIssueId: string
): Promise<{
  result: ApplyResult | "unlinked";
  projectId: string | null;
}> {
  const unlinked = { result: "unlinked", projectId: null } as const;
  const [connection] = await db
    .select()
    .from(jiraConnections)
    .where(eq(jiraConnections.id, connectionId))
    .limit(1);
  if (!connection) return unlinked;

  const client = new JiraClient(credentialsFor(connection));
  const remote = await client.getIssue(jiraIssueId);

  // Which local project owns it is decided by the remote key's prefix, so an
  // issue moved into a linked project starts mirroring on its next event.
  const remoteProjectKey = remote.key.split("-")[0] ?? remote.key;
  const [link] = await db
    .select()
    .from(jiraProjectLinks)
    .where(
      and(
        eq(jiraProjectLinks.connectionId, connectionId),
        eq(jiraProjectLinks.jiraProjectKey, remoteProjectKey),
        eq(jiraProjectLinks.enabled, true)
      )
    )
    .limit(1);
  if (!link) return unlinked;

  const ctx = await createContext(link.projectId, link, client);
  const result = await applyRemoteIssue(ctx, remote);
  await linkParents(ctx);
  return { result, projectId: link.projectId };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Enum value lists, for validating mapping overrides at the action boundary. */
export const ENUM_VALUES = {
  status: issueStatusEnum.enumValues,
  type: issueTypeEnum.enumValues,
  priority: issuePriorityEnum.enumValues,
} as const;
