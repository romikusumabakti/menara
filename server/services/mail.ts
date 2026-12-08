import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { environmentName } from "@/lib/environments";
import {
  deleteMailpitMessages,
  deleteMailpitSearch,
  getMailpitHeaders,
  getMailpitMessage,
  getMailpitPart,
  getMailpitRaw,
  listMailpitMessages,
  type MailpitConfig,
  MailpitError,
} from "@/lib/mailpit/client";
import { loadMailpitConfig } from "@/lib/mailpit/config";
import {
  inlineCids,
  pickInlineParts,
  referencedCids,
  toDataUri,
  withPrelude,
} from "@/lib/mailpit/html";
import type { MailMessage, MessagesPage } from "@/lib/mailpit/schemas";
import type { ProjectPermissions } from "@/lib/permissions";
import {
  mailDeleteTargetSchema,
  mailListInputSchema,
  mailpitIdSchema,
  uuidSchema,
} from "@/lib/validation";

/**
 * Why an inbox call failed, stably: the web inbox words it from `error`; the
 * agent actions refuse with this code.
 */
export type MailFailureCode =
  | "invalidInput"
  | "mailNotConfigured"
  | "mailMessageNotFound"
  | "mailpitRequestFailed";

export type MailResult<T> =
  | { success: true; data: T }
  | {
      success: false;
      error: string;
      notFound?: boolean;
      /** Absent on a failure the browser itself made (it never reached us). */
      code?: MailFailureCode;
    };

export type MailDetail = {
  message: Omit<MailMessage, "HTML">;
  // Prepared for <iframe srcdoc sandbox> (see lib/mailpit/html), or null.
  html: string | null;
  headers: Record<string, string[]>;
};

// The Raw tab is a preview; the full source is the .eml download.
const MAX_SOURCE_BYTES = 1024 * 1024;

type Fail = {
  success: false;
  error: string;
  notFound?: boolean;
  code: MailFailureCode;
};

// Validate + authorize + load config for one inbox action. The Mailpit URL and
// credentials come from the DB, never the client (SSRF).
async function requireMail(
  scope: AccessScope,
  environmentId: string,
  perms: ProjectPermissions = { mail: ["read"] }
): Promise<{ ok: true; cfg: MailpitConfig } | { ok: false; fail: Fail }> {
  if (!uuidSchema.safeParse(environmentId).success) {
    return {
      ok: false,
      fail: {
        success: false,
        error: "Invalid environment id",
        code: "invalidInput",
      },
    };
  }
  await requireProjectPermissionIn(scope, { environmentId }, perms);
  const cfg = await loadMailpitConfig(environmentId);
  if (!cfg) {
    return {
      ok: false,
      fail: {
        success: false,
        error: "Mailpit is not configured for this environment",
        code: "mailNotConfigured",
      },
    };
  }
  return { ok: true, cfg };
}

/** Whether the environment has a Mailpit connection (mail:read in its project). */
export async function isMailConfiguredFor(
  scope: AccessScope,
  environmentId: string
): Promise<boolean> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { mail: ["read"] }
  );
  return Boolean(await loadMailpitConfig(environmentId));
}

function failure(err: unknown): Fail {
  if (err instanceof MailpitError) {
    return {
      success: false,
      error: err.message,
      notFound: err.status === 404,
      code: err.status === 404 ? "mailMessageNotFound" : "mailpitRequestFailed",
    };
  }
  console.error("Mailpit request failed:", err);
  return {
    success: false,
    error: "Mailpit request failed",
    code: "mailpitRequestFailed",
  };
}

export async function listMailFor(
  scope: AccessScope,
  environmentId: string,
  input: unknown
): Promise<MailResult<MessagesPage>> {
  const auth = await requireMail(scope, environmentId);
  if (!auth.ok) return auth.fail;
  const parsed = mailListInputSchema.safeParse(input);
  if (!parsed.success)
    return { success: false, error: "Invalid search", code: "invalidInput" };
  try {
    return {
      success: true,
      data: await listMailpitMessages(auth.cfg, parsed.data),
    };
  } catch (err) {
    return failure(err);
  }
}

export async function listMail(
  environmentId: string,
  input: unknown
): Promise<MailResult<MessagesPage>> {
  return listMailFor(await accessScopeFromSession(), environmentId, input);
}

async function prepareHtml(
  cfg: MailpitConfig,
  message: MailMessage
): Promise<string | null> {
  if (!message.HTML) return null;
  const parts = pickInlineParts(message.Inline, referencedCids(message.HTML));
  const dataUris = new Map<string, string>();
  await Promise.all(
    parts.map(async (part) => {
      try {
        const res = await getMailpitPart(cfg, message.ID, part.PartID);
        const bytes = new Uint8Array(await res.arrayBuffer());
        dataUris.set(part.ContentID, toDataUri(part.ContentType, bytes));
      } catch {
        // A missing inline image renders broken; the message still opens.
      }
    })
  );
  return withPrelude(inlineCids(message.HTML, dataUris));
}

/**
 * One message with its headers. `html` is prepared for the inbox's sandboxed
 * iframe (inline images baked in as data URIs); an agent asks for `raw` HTML
 * instead, which fetches no inline part, and reduces it to text itself.
 */
export async function getMailFor(
  scope: AccessScope,
  environmentId: string,
  messageId: string,
  options: { html?: "iframe" | "raw" } = {}
): Promise<MailResult<MailDetail>> {
  const auth = await requireMail(scope, environmentId);
  if (!auth.ok) return auth.fail;
  if (!mailpitIdSchema.safeParse(messageId).success) {
    return {
      success: false,
      error: "Invalid message id",
      code: "invalidInput",
    };
  }
  try {
    // Mailpit marks the message read on this GET — no separate call needed.
    const [message, headers] = await Promise.all([
      getMailpitMessage(auth.cfg, messageId),
      getMailpitHeaders(auth.cfg, messageId),
    ]);
    const { HTML: _html, ...rest } = message;
    return {
      success: true,
      data: {
        message: rest,
        html:
          options.html === "raw"
            ? message.HTML || null
            : await prepareHtml(auth.cfg, message),
        headers,
      },
    };
  } catch (err) {
    return failure(err);
  }
}

export async function getMail(
  environmentId: string,
  messageId: string
): Promise<MailResult<MailDetail>> {
  return getMailFor(await accessScopeFromSession(), environmentId, messageId);
}

/** The raw source, cut at `maxBytes` (the inbox's preview limit by default). */
export async function getMailSourceFor(
  scope: AccessScope,
  environmentId: string,
  messageId: string,
  maxBytes = MAX_SOURCE_BYTES
): Promise<MailResult<{ source: string; truncated: boolean }>> {
  const auth = await requireMail(scope, environmentId);
  if (!auth.ok) return auth.fail;
  if (!mailpitIdSchema.safeParse(messageId).success) {
    return {
      success: false,
      error: "Invalid message id",
      code: "invalidInput",
    };
  }
  try {
    const res = await getMailpitRaw(auth.cfg, messageId);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const truncated = bytes.byteLength > maxBytes;
    const source = new TextDecoder().decode(
      truncated ? bytes.subarray(0, maxBytes) : bytes
    );
    return { success: true, data: { source, truncated } };
  } catch (err) {
    return failure(err);
  }
}

export async function getMailSource(
  environmentId: string,
  messageId: string
): Promise<MailResult<{ source: string; truncated: boolean }>> {
  return getMailSourceFor(
    await accessScopeFromSession(),
    environmentId,
    messageId
  );
}

export async function deleteMailFor(
  scope: AccessScope,
  environmentId: string,
  target: unknown,
  via?: WriteVia
): Promise<MailResult<null>> {
  const auth = await requireMail(scope, environmentId, { mail: ["delete"] });
  if (!auth.ok) return auth.fail;
  const parsed = mailDeleteTargetSchema.safeParse(target);
  if (!parsed.success)
    return { success: false, error: "Invalid selection", code: "invalidInput" };
  const t = parsed.data;
  try {
    if (t.scope === "ids") await deleteMailpitMessages(auth.cfg, t.ids);
    else if (t.scope === "search") await deleteMailpitSearch(auth.cfg, t.query);
    else await deleteMailpitMessages(auth.cfg, "all");
  } catch (err) {
    return failure(err);
  }

  const environment = (await environmentName(environmentId)) ?? environmentId;
  await recordActivity({
    actorId: scope.userId,
    action:
      t.scope === "ids"
        ? "mail.deleted"
        : t.scope === "search"
          ? "mail.deleted_search"
          : "mail.cleared",
    entityType: "environment",
    entityId: environmentId,
    data:
      t.scope === "ids"
        ? { environment, count: t.ids.length, ...viaActivityData(via) }
        : t.scope === "search"
          ? { environment, query: t.query, ...viaActivityData(via) }
          : { environment, ...viaActivityData(via) },
  });
  return { success: true, data: null };
}

export async function deleteMail(
  environmentId: string,
  target: unknown
): Promise<MailResult<null>> {
  return deleteMailFor(await accessScopeFromSession(), environmentId, target);
}
