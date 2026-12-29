import { randomBytes } from "node:crypto";
import { and, asc, count, eq, isNull, sql } from "drizzle-orm";
import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { changedFields } from "@/lib/activity-diff";
import {
  bestEffort,
  jiraConnectionNameOf,
  jiraLinkedProjectNamesOf,
  joinNames,
  projectNameOf,
  withoutCredentials,
} from "@/lib/activity-names";
import { viaActivityData } from "@/lib/activity-via";
import { requireOrgPermission } from "@/lib/authz";
import { db } from "@/lib/db";
import { one } from "@/lib/db/one";
import {
  issueJiraAttachments,
  issues,
  type JiraConnection,
  type JiraLinkWithConnection,
  type JiraStatusMapEntry,
  jiraConnections,
  jiraProjectLinks,
  projects,
  type SafeJiraConnection,
} from "@/lib/db/schema";
import { issueKey } from "@/lib/issue-key";
import { enqueueChangelogBackfill } from "@/lib/jira/changelog-backfill";
import { JiraClient, JiraError, normalizeBaseUrl } from "@/lib/jira/client";
import { applyStatusMapEdits, normalizeOverrides } from "@/lib/jira/mapping";
import { credentialsFor, ENUM_VALUES, refreshStatusMap } from "@/lib/jira/sync";
import type { OrgPermissions } from "@/lib/permissions";
import {
  enqueue,
  jiraWorkPending,
  scheduleJiraSweep,
  unscheduleJiraSweep,
} from "@/lib/queue";
import { decryptSecret, encryptSecret } from "@/lib/secrets";
import type { ActionResponse } from "@/lib/types";
import {
  jiraConnectionInputSchema,
  jiraConnectionUpdateSchema,
  jiraProjectLinkSchema,
} from "@/lib/validation";
import { getServerTranslator } from "@/server/i18n";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";

/**
 * Admin management of Jira sites, and per-project linking.
 *
 * Mirrors actions/s3-connections.ts: credentials are encrypted on write and
 * stripped on read, and every mutation is admin-gated. The actual syncing never
 * happens inline — these actions only enqueue, so a slow or rate-limited Jira
 * can't hold a request open.
 */

function toSafe(row: JiraConnection): SafeJiraConnection {
  const { apiToken, webhookSecret, ...rest } = row;
  return { ...rest, hasToken: apiToken.length > 0 };
}

// --- Connections ---

export type JiraConnectionListRow = SafeJiraConnection & {
  webhookUrl: string;
};

/**
 * The URL to paste into Jira's admin UI. Built on the same env var the auth
 * layer builds its callback URLs from, so the value matches the origin the app
 * is actually served on.
 */
function webhookUrlFor(secret: string): string {
  const base = normalizeBaseUrl(
    process.env.BETTER_AUTH_URL ?? "http://localhost:3000"
  );
  return `${base}/api/jira/webhook/${secret}`;
}

const INTEGRATION_MANAGE = {
  integration: ["manage"],
} satisfies OrgPermissions;

export async function getJiraConnections(): Promise<JiraConnectionListRow[]> {
  return getJiraConnectionsFor(await accessScopeFromSession());
}

/**
 * The sites with their webhook URLs (the path is the credential: an agent's
 * action drops it, see lib/actions/areas/admin).
 */
export async function getJiraConnectionsFor(
  scope: AccessScope,
  via?: WriteVia
): Promise<JiraConnectionListRow[]> {
  await requireStrongOrgPermissionIn(scope, INTEGRATION_MANAGE, via, "read");
  const rows = await db
    .select()
    .from(jiraConnections)
    .orderBy(jiraConnections.name);
  return rows.map((row) => ({
    ...toSafe(row),
    webhookUrl: webhookUrlFor(row.webhookSecret),
  }));
}

export async function getJiraConnection(
  id: string
): Promise<SafeJiraConnection | undefined> {
  return getJiraConnectionFor(await accessScopeFromSession(), id);
}

export async function getJiraConnectionFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
): Promise<SafeJiraConnection | undefined> {
  await requireStrongOrgPermissionIn(scope, INTEGRATION_MANAGE, via, "read");
  const [row] = await db
    .select()
    .from(jiraConnections)
    .where(eq(jiraConnections.id, id))
    .limit(1);
  return row ? toSafe(row) : undefined;
}

/**
 * The URL to paste into Jira's admin UI (System → WebHooks).
 *
 * Admin-only, because the path *is* the credential: Jira Cloud's system
 * webhooks cannot sign a request body, so an unguessable path is what
 * authenticates a delivery. See the route for what that does and doesn't buy.
 */
export async function getJiraWebhookUrl(
  connectionId: string
): Promise<string | null> {
  await requireOrgPermission({ integration: ["manage"] });
  const [row] = await db
    .select({ webhookSecret: jiraConnections.webhookSecret })
    .from(jiraConnections)
    .where(eq(jiraConnections.id, connectionId))
    .limit(1);
  if (!row) return null;
  return webhookUrlFor(row.webhookSecret);
}

export async function createJiraConnection(
  data: unknown
): Promise<ActionResponse<SafeJiraConnection>> {
  return createJiraConnectionFor(await accessScopeFromSession(), data);
}

export async function createJiraConnectionFor(
  scope: AccessScope,
  data: unknown,
  via?: WriteVia
): Promise<ActionResponse<SafeJiraConnection>> {
  await requireStrongOrgPermissionIn(scope, INTEGRATION_MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  const parsed = jiraConnectionInputSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, message: t("invalidInput"), code: "invalidInput" };
  }

  try {
    const created = one(
      await db
        .insert(jiraConnections)
        .values({
          name: parsed.data.name,
          baseUrl: normalizeBaseUrl(parsed.data.baseUrl),
          flavor: parsed.data.flavor,
          email:
            parsed.data.flavor === "cloud" ? (parsed.data.email ?? null) : null,
          apiToken: encryptSecret(parsed.data.apiToken),
          // 32 bytes of URL-safe randomness — the shared secret in the webhook
          // path. Generated once and never rotated automatically, since rotating
          // it silently breaks an already-configured Jira webhook.
          webhookSecret: randomBytes(24).toString("base64url"),
        })
        .returning(),
      "Jira connection"
    );
    // Display fields only: never the token, the webhook secret or the email.
    await recordActivity({
      actorId: scope.userId,
      action: "jiraConnection.created",
      entityType: "jiraConnection",
      entityId: created.id,
      data: {
        connection: created.name,
        baseUrl: withoutCredentials(created.baseUrl),
        flavor: created.flavor,
        ...viaActivityData(via),
      },
    });
    return { success: true, data: toSafe(created), message: t("jiraCreated") };
  } catch (error) {
    console.error("Failed to create Jira connection:", error);
    return {
      success: false,
      message: t("jiraCreateFailed"),
      code: "jiraCreateFailed",
    };
  }
}

export async function updateJiraConnection(
  id: string,
  data: unknown
): Promise<ActionResponse> {
  return updateJiraConnectionFor(await accessScopeFromSession(), id, data);
}

export async function updateJiraConnectionFor(
  scope: AccessScope,
  id: string,
  data: unknown,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(scope, INTEGRATION_MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  const parsed = jiraConnectionUpdateSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, message: t("invalidInput"), code: "invalidInput" };
  }

  const readRow = async () => {
    const [row] = await db
      .select({
        name: jiraConnections.name,
        baseUrl: jiraConnections.baseUrl,
        flavor: jiraConnections.flavor,
        email: jiraConnections.email,
      })
      .from(jiraConnections)
      .where(eq(jiraConnections.id, id))
      .limit(1);
    return row;
  };
  // For the activity diff (a failed read never blocks the update) and the
  // base URL check below.
  const stored = await bestEffort(readRow, undefined);
  const before = stored && {
    ...stored,
    baseUrl: withoutCredentials(stored.baseUrl),
  };

  // The stored token must not follow the site to another host: a new base
  // URL needs the token again (as a CI connection's does).
  if (parsed.data.baseUrl && !parsed.data.apiToken) {
    const current = stored ?? (await readRow());
    if (
      current &&
      normalizeBaseUrl(parsed.data.baseUrl) !==
        normalizeBaseUrl(current.baseUrl)
    ) {
      return {
        success: false,
        message: t("jiraTokenRequiredForUrlChange"),
        code: "jiraTokenRequiredForUrlChange",
      };
    }
  }

  const patch: Record<string, unknown> = {
    ...parsed.data,
    updatedAt: new Date(),
  };
  // Blank/omitted token means "keep the stored one".
  if (parsed.data.apiToken)
    patch.apiToken = encryptSecret(parsed.data.apiToken);
  else delete patch.apiToken;
  if (parsed.data.baseUrl)
    patch.baseUrl = normalizeBaseUrl(parsed.data.baseUrl);
  if (parsed.data.flavor === "datacenter") patch.email = null;

  try {
    const [updated] = await db
      .update(jiraConnections)
      .set(patch)
      .where(eq(jiraConnections.id, id))
      .returning();
    if (!updated) {
      return {
        success: false,
        message: t("jiraNotFound"),
        code: "jiraNotFound",
      };
    }
    if (before) {
      // The token and the email are never shown: the email only as a changed
      // field name, the token as "apiTokenChanged".
      const changes = changedFields(
        { ...before, apiToken: null as string | null },
        {
          name: parsed.data.name,
          baseUrl: patch.baseUrl
            ? withoutCredentials(patch.baseUrl as string)
            : undefined,
          flavor: parsed.data.flavor,
          email: parsed.data.flavor === "datacenter" ? null : parsed.data.email,
          apiToken: parsed.data.apiToken ? "changed" : undefined,
        },
        { show: ["name", "baseUrl", "flavor"], secret: ["apiToken"] }
      );
      if (Object.keys(changes).length > 0) {
        await recordActivity({
          actorId: scope.userId,
          action: "jiraConnection.updated",
          entityType: "jiraConnection",
          entityId: id,
          data: {
            connection: updated.name,
            ...changes,
            ...viaActivityData(via),
          },
        });
      }
    }
    return { success: true, message: t("jiraUpdated") };
  } catch (error) {
    console.error(`Failed to update Jira connection ${id}:`, error);
    return {
      success: false,
      message: t("jiraUpdateFailed"),
      code: "jiraUpdateFailed",
    };
  }
}

export async function deleteJiraConnection(
  id: string
): Promise<ActionResponse> {
  return deleteJiraConnectionFor(await accessScopeFromSession(), id);
}

export async function deleteJiraConnectionFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(scope, INTEGRATION_MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  let orphaned: { projectId: string }[] = [];
  let deleted: unknown[] = [];
  let connectionName = "";
  let linkedProjects: string[] = [];
  try {
    // Links cascade with the connection, so collect them before the delete —
    // their sweep schedules have to be torn down too.
    orphaned = await db
      .select({ projectId: jiraProjectLinks.projectId })
      .from(jiraProjectLinks)
      .where(eq(jiraProjectLinks.connectionId, id));
    // Names for the activity row, read before the cascade removes the links.
    connectionName = await jiraConnectionNameOf(id);
    linkedProjects = await jiraLinkedProjectNamesOf(id);
    deleted = await db
      .delete(jiraConnections)
      .where(eq(jiraConnections.id, id))
      .returning({ id: jiraConnections.id });
  } catch (error) {
    console.error(`Failed to delete Jira connection ${id}:`, error);
    return {
      success: false,
      message: t("jiraDeleteFailed"),
      code: "jiraDeleteFailed",
    };
  }
  // Best-effort: a scheduler left pointing at a deleted link just runs a sweep
  // that finds nothing and exits.
  for (const link of orphaned) {
    try {
      await unscheduleJiraSweep(link.projectId);
    } catch (error) {
      console.error("Failed to unschedule the Jira sweep:", error);
    }
  }
  if (deleted.length > 0) {
    await recordActivity({
      actorId: scope.userId,
      action: "jiraConnection.deleted",
      entityType: "jiraConnection",
      entityId: id,
      data: {
        connection: connectionName,
        count: linkedProjects.length,
        projects: joinNames(linkedProjects),
        ...viaActivityData(via),
      },
    });
  }
  return { success: true, message: t("jiraDeleted") };
}

export type JiraConnectionTestInput = {
  baseUrl: string;
  flavor: "cloud" | "datacenter";
  email?: string | null;
  apiToken?: string;
  connectionId?: string;
};

/**
 * Probe credentials without persisting them. In edit mode the token may be
 * omitted and the stored one is loaded by id — mirrors testEnvironmentStorage.
 */
export async function testJiraConnection(
  input: JiraConnectionTestInput
): Promise<{ ok: true; account: string } | { ok: false; message: string }> {
  return testJiraConnectionFor(await accessScopeFromSession(), input);
}

/**
 * The probe for a scope. A stored token only goes to the site it was saved
 * for: with another base URL the probe asks for the token (as for a test
 * without one), so a call cannot send it to a host it names.
 */
export async function testJiraConnectionFor(
  scope: AccessScope,
  input: JiraConnectionTestInput,
  via?: WriteVia
): Promise<{ ok: true; account: string } | { ok: false; message: string }> {
  await requireStrongOrgPermissionIn(scope, INTEGRATION_MANAGE, via, "read");
  const t = await getServerTranslator("actionErrors");

  let token = input.apiToken;
  if (!token && input.connectionId) {
    const [row] = await db
      .select({
        apiToken: jiraConnections.apiToken,
        baseUrl: jiraConnections.baseUrl,
      })
      .from(jiraConnections)
      .where(eq(jiraConnections.id, input.connectionId))
      .limit(1);
    if (!row) return { ok: false, message: t("jiraNotFound") };
    if (normalizeBaseUrl(input.baseUrl) !== row.baseUrl) {
      return { ok: false, message: t("jiraTokenRequiredForTest") };
    }
    token = decryptSecret(row.apiToken);
  }
  if (!token) return { ok: false, message: t("jiraTokenRequiredForTest") };

  try {
    const client = new JiraClient({
      baseUrl: input.baseUrl,
      flavor: input.flavor,
      email: input.email ?? null,
      token,
    });
    const me = await client.getMyself();
    return {
      ok: true,
      account: me.displayName ?? me.emailAddress ?? me.accountId ?? "",
    };
  } catch (error) {
    const message =
      error instanceof JiraError && error.isAuth
        ? t("jiraAuthFailed")
        : error instanceof Error
          ? error.message
          : String(error);
    return { ok: false, message };
  }
}

/**
 * A Jira site by its name (any case), as an agent names it when linking a
 * project: id and name only, never its credentials.
 */
export async function jiraConnectionByName(
  name: string
): Promise<{ id: string; name: string } | null> {
  const wanted = name.trim().toLowerCase();
  const rows = await jiraConnectionNames();
  return rows.find((row) => row.name.toLowerCase() === wanted) ?? null;
}

/** Every Jira site's id and name, name-ordered. */
async function jiraConnectionNames(): Promise<{ id: string; name: string }[]> {
  const rows = await db
    .select({ id: jiraConnections.id, name: jiraConnections.name })
    .from(jiraConnections)
    .orderBy(jiraConnections.name);
  return rows.map(({ id, name }) => ({ id, name }));
}

// --- Project link ---

export async function getJiraLink(
  projectId: string
): Promise<JiraLinkWithConnection | null> {
  return getJiraLinkFor(await accessScopeFromSession(), projectId);
}

/** getJiraLink for a scope (the session's, or an agent's). */
export async function getJiraLinkFor(
  scope: AccessScope,
  projectId: string
): Promise<JiraLinkWithConnection | null> {
  await requireProjectPermissionIn(scope, { projectId }, { project: ["read"] });
  const [row] = await db
    .select({
      link: jiraProjectLinks,
      connection: {
        id: jiraConnections.id,
        name: jiraConnections.name,
        baseUrl: jiraConnections.baseUrl,
      },
    })
    .from(jiraProjectLinks)
    .innerJoin(
      jiraConnections,
      eq(jiraConnections.id, jiraProjectLinks.connectionId)
    )
    .where(eq(jiraProjectLinks.projectId, projectId))
    .limit(1);
  return row ? { ...row.link, connection: row.connection } : null;
}

// The most missing files one read lists; the counts cover all of them.
const MISSING_ATTACHMENTS_LIMIT = 100;

// How long the counts wait for the queue. Its connection retries forever.
const QUEUE_READ_TIMEOUT_MS = 2_000;

export type JiraAttachmentCopy = {
  total: number;
  stored: number;
  missing: { issueKey: string; filename: string }[];
  /**
   * Whether a sync or a copy of the project is waiting or running, so the
   * counts can still change. Null when the queue could not be asked.
   */
  running: boolean | null;
  /** The last sync's outcome, null when unlinked or never synced. */
  lastSyncStatus: JiraLinkWithConnection["lastSyncStatus"];
};

async function jiraWorkRunning(projectId: string): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      jiraWorkPending(projectId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the queue did not answer")),
          QUEUE_READ_TIMEOUT_MS
        );
      }),
    ]);
  } catch (error) {
    console.error(`Could not read the Jira jobs of ${projectId}:`, error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How many of a project's mirrored attachments are stored in Menara, and the
 * first files that are not: those open only while the Jira link is on. The
 * counts are final only when nothing is running and the last sync succeeded.
 */
export async function getJiraAttachmentCopy(
  projectId: string
): Promise<JiraAttachmentCopy> {
  return getJiraAttachmentCopyFor(await accessScopeFromSession(), projectId);
}

/** getJiraAttachmentCopy for a scope (the session's, or an agent's). */
export async function getJiraAttachmentCopyFor(
  scope: AccessScope,
  projectId: string
): Promise<JiraAttachmentCopy> {
  await requireProjectPermissionIn(scope, { projectId }, { project: ["read"] });
  // Before the counts: work that ended by now is in them.
  const running = await jiraWorkRunning(projectId);
  const [[counts], missing, [link]] = await Promise.all([
    db
      .select({
        total: count(),
        // Counts the rows that have a key.
        stored: count(issueJiraAttachments.storageKey),
      })
      .from(issueJiraAttachments)
      .innerJoin(issues, eq(issues.id, issueJiraAttachments.issueId))
      .where(eq(issues.projectId, projectId)),
    db
      .select({
        projectKey: projects.key,
        number: issues.number,
        jiraKey: issues.jiraKey,
        filename: issueJiraAttachments.filename,
      })
      .from(issueJiraAttachments)
      .innerJoin(issues, eq(issues.id, issueJiraAttachments.issueId))
      .innerJoin(projects, eq(projects.id, issues.projectId))
      .where(
        and(
          eq(issues.projectId, projectId),
          isNull(issueJiraAttachments.storageKey)
        )
      )
      .orderBy(asc(issues.number), asc(issueJiraAttachments.filename))
      .limit(MISSING_ATTACHMENTS_LIMIT),
    db
      .select({ status: jiraProjectLinks.lastSyncStatus })
      .from(jiraProjectLinks)
      .where(eq(jiraProjectLinks.projectId, projectId))
      .limit(1),
  ]);
  return {
    total: counts?.total ?? 0,
    stored: counts?.stored ?? 0,
    missing: missing.map((row) => ({
      issueKey: issueKey(row),
      filename: row.filename,
    })),
    running,
    lastSyncStatus: link?.status ?? null,
  };
}

/**
 * Create or update a project's Jira link.
 *
 * The remote project key is verified against the API before it is stored — a
 * typo here would otherwise surface fifteen minutes later as an empty sweep
 * with an opaque error. Enabling the link (re)registers the reconcile schedule
 * and kicks off an immediate incremental sweep.
 */
export async function saveJiraLink(data: unknown): Promise<ActionResponse> {
  return saveJiraLinkFor(await accessScopeFromSession(), data);
}

/** saveJiraLink for a scope (the session's, or an agent's). */
export async function saveJiraLinkFor(
  scope: AccessScope,
  data: unknown,
  via?: WriteVia
): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");
  const parsed = jiraProjectLinkSchema.safeParse(data);
  if (!parsed.success) return { success: false, message: t("invalidInput") };
  const input = parsed.data;
  await requireProjectPermissionIn(
    scope,
    { projectId: input.projectId },
    { environment: ["update"] }
  );

  const [connection] = await db
    .select()
    .from(jiraConnections)
    .where(eq(jiraConnections.id, input.connectionId))
    .limit(1);
  if (!connection) return { success: false, message: t("jiraNotFound") };

  try {
    const client = new JiraClient(credentialsFor(connection));
    await client.getProject(input.jiraProjectKey);
  } catch (error) {
    console.error("Jira project key check failed:", error);
    return {
      success: false,
      message:
        error instanceof JiraError && error.status === 404
          ? t("jiraProjectNotFound")
          : t("jiraProjectCheckFailed"),
    };
  }

  // undefined = "leave the stored overrides alone" (the link form never sends
  // them); an explicit null/object replaces them.
  const overrides =
    input.mappingOverrides === undefined
      ? undefined
      : normalizeOverrides(input.mappingOverrides, ENUM_VALUES);

  const [existing] = await db
    .select({
      connectionId: jiraProjectLinks.connectionId,
      statusMap: jiraProjectLinks.statusMap,
    })
    .from(jiraProjectLinks)
    .where(eq(jiraProjectLinks.projectId, input.projectId))
    .limit(1);
  // Status ids are per Jira site: a map from another connection is meaningless.
  const connectionChanged =
    !!existing && existing.connectionId !== input.connectionId;
  const previousMap = connectionChanged ? null : (existing?.statusMap ?? null);

  let created = false;
  try {
    // xmax is 0 on a freshly inserted row and set on one the upsert updated.
    const [saved] = await db
      .insert(jiraProjectLinks)
      .values({
        projectId: input.projectId,
        connectionId: input.connectionId,
        jiraProjectKey: input.jiraProjectKey,
        jqlFilter: input.jqlFilter ?? null,
        enabled: input.enabled,
        pushEnabled: input.pushEnabled,
        ...(overrides !== undefined ? { mappingOverrides: overrides } : {}),
      })
      .onConflictDoUpdate({
        target: jiraProjectLinks.projectId,
        set: {
          connectionId: input.connectionId,
          jiraProjectKey: input.jiraProjectKey,
          jqlFilter: input.jqlFilter ?? null,
          enabled: input.enabled,
          pushEnabled: input.pushEnabled,
          ...(overrides !== undefined ? { mappingOverrides: overrides } : {}),
          ...(connectionChanged ? { statusMap: null } : {}),
          updatedAt: new Date(),
        },
      })
      .returning({ created: sql<boolean>`(xmax = 0)` });
    created = saved?.created === true;
  } catch (error) {
    console.error("Failed to save Jira link:", error);
    return { success: false, message: t("jiraLinkSaveFailed") };
  }

  // Best effort (refreshStatusMap never throws): the next sweep retries it.
  let statusMap = await refreshStatusMap(input.projectId);
  if (input.statusMap && statusMap) {
    try {
      const [current] = await db
        .select({ mappingOverrides: jiraProjectLinks.mappingOverrides })
        .from(jiraProjectLinks)
        .where(eq(jiraProjectLinks.projectId, input.projectId))
        .limit(1);
      statusMap = applyStatusMapEdits(
        statusMap,
        input.statusMap,
        current?.mappingOverrides ?? null
      );
      await db
        .update(jiraProjectLinks)
        .set({ statusMap })
        .where(eq(jiraProjectLinks.projectId, input.projectId));
    } catch (error) {
      console.error("Failed to save the Jira status map:", error);
      return { success: false, message: t("jiraLinkSaveFailed") };
    }
  }

  // A changed mapping moves the cards already synced under it, locally: the
  // stored Jira status id is what ties an issue to its map entry.
  if (previousMap && statusMap) {
    try {
      const before = new Map(previousMap.map((e) => [e.id, e.status]));
      for (const entry of statusMap) {
        const was = before.get(entry.id);
        if (was === undefined || was === entry.status) continue;
        await db
          .update(issues)
          .set({ status: entry.status })
          .where(
            and(
              eq(issues.projectId, input.projectId),
              eq(issues.jiraStatusId, entry.id)
            )
          );
      }
    } catch (error) {
      console.error(
        "Failed to re-map issues after a status map change:",
        error
      );
    }
  }

  // The link row is already committed, so a Redis hiccup must not report the
  // save as failed. The worker re-registers every enabled link's schedule on
  // boot (see lib/jobs/worker.ts), which is the recovery path.
  try {
    if (input.enabled) {
      await scheduleJiraSweep(input.projectId);
      await enqueueSweep(input.projectId, false);
    } else {
      await unscheduleJiraSweep(input.projectId);
    }
  } catch (error) {
    console.error("Failed to (un)schedule the Jira sweep:", error);
  }
  await recordActivity({
    actorId: scope.userId,
    action: "jiraLink.saved",
    entityType: "project",
    entityId: input.projectId,
    data: {
      project: await projectNameOf(input.projectId),
      connection: connection.name,
      jiraProjectKey: input.jiraProjectKey,
      enabled: String(input.enabled),
      pushEnabled: String(input.pushEnabled),
      ...(input.jqlFilter
        ? {
            jqlFilter:
              input.jqlFilter.length > 200
                ? `${input.jqlFilter.slice(0, 200)}…`
                : input.jqlFilter,
          }
        : {}),
      created: String(created),
      ...viaActivityData(via),
    },
  });
  return { success: true, message: t("jiraLinkSaved") };
}

/**
 * Re-read the link's statuses from Jira and return the merged map. Choices
 * already made are kept; a Jira outage returns the stored map unchanged.
 */
export async function refreshJiraStatusMap(
  projectId: string
): Promise<ActionResponse<JiraStatusMapEntry[]>> {
  return refreshJiraStatusMapFor(await accessScopeFromSession(), projectId);
}

/** refreshJiraStatusMap for a scope (the session's, or an agent's). */
export async function refreshJiraStatusMapFor(
  scope: AccessScope,
  projectId: string
): Promise<ActionResponse<JiraStatusMapEntry[]>> {
  await requireProjectPermissionIn(
    scope,
    { projectId },
    { environment: ["update"] }
  );
  const t = await getServerTranslator("actionErrors");
  const statusMap = await refreshStatusMap(projectId);
  if (!statusMap) return { success: false, message: t("jiraNotFound") };
  return { success: true, data: statusMap };
}

/**
 * Unlink. The mirrored issues stay — they are real work items people have
 * commented on and linked to. Only the binding and the `jira*` columns go, so
 * relinking later re-imports cleanly instead of duplicating everything.
 */
export async function unlinkJiraProject(
  projectId: string
): Promise<ActionResponse> {
  return unlinkJiraProjectFor(await accessScopeFromSession(), projectId);
}

/** unlinkJiraProject for a scope (the session's, or an agent's). */
export async function unlinkJiraProjectFor(
  scope: AccessScope,
  projectId: string,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireProjectPermissionIn(
    scope,
    { projectId },
    { environment: ["update"] }
  );
  const t = await getServerTranslator("actionErrors");
  // Read before the delete, for the activity row.
  const previous = await bestEffort(async () => {
    const [row] = await db
      .select({
        jiraProjectKey: jiraProjectLinks.jiraProjectKey,
        connection: jiraConnections.name,
      })
      .from(jiraProjectLinks)
      .innerJoin(
        jiraConnections,
        eq(jiraConnections.id, jiraProjectLinks.connectionId)
      )
      .where(eq(jiraProjectLinks.projectId, projectId))
      .limit(1);
    return row;
  }, undefined);
  const projectName = await projectNameOf(projectId);
  let removed: unknown[] = [];
  try {
    // Row first: it is the source of truth. A sweep that fires against a
    // deleted link finds nothing to do and exits, so a stale scheduler is
    // harmless — whereas a failed unschedule must not block the unlink.
    removed = await db
      .delete(jiraProjectLinks)
      .where(eq(jiraProjectLinks.projectId, projectId))
      .returning({ id: jiraProjectLinks.projectId });
  } catch (error) {
    console.error(`Failed to unlink Jira for project ${projectId}:`, error);
    return { success: false, message: t("jiraUnlinkFailed") };
  }
  try {
    await unscheduleJiraSweep(projectId);
  } catch (error) {
    console.error("Failed to unschedule the Jira sweep:", error);
  }
  if (removed.length > 0) {
    await recordActivity({
      actorId: scope.userId,
      action: "jiraLink.unlinked",
      entityType: "project",
      entityId: projectId,
      data: {
        project: projectName,
        connection: previous?.connection ?? "",
        jiraProjectKey: previous?.jiraProjectKey ?? "",
        ...viaActivityData(via),
      },
    });
  }
  return { success: true, message: t("jiraUnlinked") };
}

/** "Sync now" — queues a sweep; `full` re-reads the project from scratch. */
export async function syncJiraProjectNow(
  projectId: string,
  full = false
): Promise<ActionResponse> {
  return syncJiraProjectNowFor(await accessScopeFromSession(), projectId, full);
}

/** syncJiraProjectNow for a scope (the session's, or an agent's). */
export async function syncJiraProjectNowFor(
  scope: AccessScope,
  projectId: string,
  full = false,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireProjectPermissionIn(
    scope,
    { projectId },
    { environment: ["update"] }
  );
  const t = await getServerTranslator("actionErrors");
  const [link] = await db
    .select({ enabled: jiraProjectLinks.enabled })
    .from(jiraProjectLinks)
    .where(eq(jiraProjectLinks.projectId, projectId))
    .limit(1);
  if (!link) return { success: false, message: t("jiraNotLinked") };
  await enqueueSweep(projectId, full);
  await recordActivity({
    actorId: scope.userId,
    action: "jiraLink.syncRequested",
    entityType: "project",
    entityId: projectId,
    data: {
      project: await projectNameOf(projectId),
      full: String(full),
      ...viaActivityData(via),
    },
  });
  return { success: true, message: t("jiraSyncQueued") };
}

/**
 * "Import history" — queues the changelog backfill (lib/jira/changelog-backfill)
 * for a linked project. A backfill that stopped part way resumes from its
 * cursor; after a finished one it starts over (stored entries are skipped).
 */
export async function importJiraHistory(
  projectId: string
): Promise<ActionResponse> {
  return importJiraHistoryFor(await accessScopeFromSession(), projectId);
}

/** importJiraHistory for a scope (the session's, or an agent's). */
export async function importJiraHistoryFor(
  scope: AccessScope,
  projectId: string,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireProjectPermissionIn(
    scope,
    { projectId },
    { environment: ["update"] }
  );
  const t = await getServerTranslator("actionErrors");
  const [link] = await db
    .update(jiraProjectLinks)
    .set({ changelogBackfilledAt: null })
    .where(eq(jiraProjectLinks.projectId, projectId))
    .returning({ projectId: jiraProjectLinks.projectId });
  if (!link) return { success: false, message: t("jiraNotLinked") };
  await enqueueChangelogBackfill(projectId);
  await recordActivity({
    actorId: scope.userId,
    action: "jiraLink.historyImportRequested",
    entityType: "project",
    entityId: projectId,
    data: {
      project: await projectNameOf(projectId),
      ...viaActivityData(via),
    },
  });
  return { success: true, message: t("jiraHistoryImportQueued") };
}

/**
 * One sweep per project at a time: `jobId` makes BullMQ drop an add whose id is
 * already queued, so double-clicking "Sync now" or a manual sweep landing on
 * top of the scheduled one collapses into a single run.
 */
async function enqueueSweep(projectId: string, full: boolean): Promise<void> {
  await enqueue(
    "jira/sync.project",
    { projectId, full },
    {
      attempts: 3,
      backoffMs: 5_000,
      jobId: `jira-sync-${projectId}${full ? "-full" : ""}`,
    }
  );
}
