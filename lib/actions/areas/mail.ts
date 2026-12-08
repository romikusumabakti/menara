import { z } from "zod";
import { urlForApproval } from "@/lib/actions/areas/shared";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type { ActionPermission, AgentOutputFilter } from "@/lib/actions/types";
import { htmlToText } from "@/lib/mailpit/html-text";
import type { MailAddress } from "@/lib/mailpit/schemas";
import { environmentTarget } from "@/lib/mcp/tools/operations";
import {
  mailDeleteTargetSchema,
  mailpitIdSchema,
  mailpitSettingsSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import {
  deleteMailFor,
  getMailFor,
  getMailSourceFor,
  isMailConfiguredFor,
  listMailFor,
  type MailFailureCode,
  type MailResult,
} from "@/server/services/mail";
import {
  getMailpitSettingsFor,
  saveMailpitSettingsFor,
  testMailpitConnectionFor,
} from "@/server/services/mailpit-settings";
import { environmentAction } from "./operation";
import { newValues } from "./shared";

// An environment's captured mail (Mailpit) and its connection settings as
// actions (batch 12b), on the scope cores the inbox routes call. Environment
// actions follow the agent environment rule (reads are open everywhere; the
// delete and the settings are non-reads). What a message says is free text
// that can carry a login code or a reset link: the body, subject, snippets,
// headers and source pass the secret-line filter (a line holding a literal
// secret, such as a `token=` link, is replaced). The HTML part is reduced to
// text with links kept; inline images and attachments are never returned
// (attachment names only). Reading a message marks it read in Mailpit, as
// opening it in the inbox does. The live inbox feed (SSE) stays the UI's.

/**
 * The refusals of the inbox and Mailpit settings cores, by code (each is an
 * `actionErrors` key), with the environment's name.
 */
export const REFUSALS: readonly string[] = [
  "invalidInput",
  "unknownProject",
  "unknownEnvironment",
  "mailNotConfigured",
  "mailMessageNotFound",
  "mailpitRequestFailed",
  "mailpitSettingsRejected",
  "mailpitConnectionFailed",
];

const MAIL_READ: ActionPermission = { project: { mail: ["read"] } };
const MAIL_DELETE: ActionPermission = { project: { mail: ["delete"] } };
const SETTINGS: ActionPermission = { project: { environment: ["update"] } };

/** A message's text an agent reads at most (the rest is cut, flagged). */
export const MAIL_TEXT_MAX_BYTES = 128 * 1024;
/** The raw source an agent reads at most. */
export const MAIL_SOURCE_MAX_BYTES = 256 * 1024;

const STATUS: Record<MailFailureCode, 400 | 404 | 409 | 502> = {
  invalidInput: 400,
  mailNotConfigured: 409,
  mailMessageNotFound: 404,
  mailpitRequestFailed: 502,
};

/** An inbox call's result, its failure as a coded refusal. */
function unwrap<T>(result: MailResult<T>): T {
  if (result.success) return result.data;
  const code = result.code ?? "mailpitRequestFailed";
  throw new CodedHTTPException(STATUS[code], code, result.error, {
    message: result.error,
  });
}

const address = (a: MailAddress) =>
  a.Name ? `${a.Name} <${a.Address}>` : a.Address;

/** Text cut at `max` bytes without splitting a character. */
function cutText(
  text: string,
  max: number
): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= max) return { text, truncated: false };
  return {
    text: new TextDecoder("utf-8", { fatal: false })
      .decode(bytes.subarray(0, max))
      .replace(/�$/, ""),
    truncated: true,
  };
}

const messageId = mailpitIdSchema.describe(
  "The message's id, from list_mail (Mailpit's short id)"
);
const MAIL_TEXT: AgentOutputFilter = {
  secretLines: ["subject", "snippet", "text", "headers"],
};

const isConfigured = environmentAction({
  id: "mail.configured",
  area: "mail",
  mcpName: "is_mail_configured",
  mcpTitle: "Is mail captured for an environment",
  description:
    "Whether the environment has a Mailpit connection (the captured-mail inbox). Without one, the other mail tools refuse.",
  input: z.object(environmentTarget),
  permission: MAIL_READ,
  risk: "read",
  run: async (scope, env) => ({
    configured: await isMailConfiguredFor(scope, env.id),
  }),
});

const listMail = environmentAction({
  id: "mail.list",
  area: "mail",
  mcpName: "list_mail",
  mcpTitle: "List captured mail",
  description:
    "List the mail an environment's Mailpit captured, newest first, 50 per page: id, read flag, from, to, subject, time, size, attachment count and a snippet. `query` is a Mailpit search (e.g. `to:ana@example.com`, `subject:reset`, `is:unread`); `start` pages (0, 50, 100 …). Lines that hold a secret are replaced.",
  input: z.object({
    ...environmentTarget,
    query: z
      .string()
      .max(500)
      .optional()
      .describe("Mailpit search; omit for all mail"),
    start: z
      .number()
      .int()
      .min(0)
      .max(1_000_000)
      .optional()
      .describe("Offset of the first message to return (default 0)"),
  }),
  permission: MAIL_READ,
  risk: "read",
  outputFilter: MAIL_TEXT,
  run: async (scope, env, input) => {
    const page = unwrap(
      await listMailFor(scope, env.id, {
        query: input.query,
        start: input.start,
      })
    );
    return {
      total: page.total,
      unread: page.unread,
      matching: page.messages_count,
      start: page.start,
      messages: page.messages.map((m) => ({
        id: m.ID,
        read: m.Read,
        from: m.From ? address(m.From) : null,
        to: m.To.map(address),
        subject: m.Subject,
        created: m.Created,
        size: m.Size,
        attachments: m.Attachments,
        snippet: m.Snippet,
      })),
    };
  },
});

const getMail = environmentAction({
  id: "mail.get",
  area: "mail",
  mcpName: "get_mail",
  mcpTitle: "Read a captured message",
  description: `Read one captured message by its id from list_mail: sender, recipients, subject, date, the body as text (an HTML-only body is reduced to text, links kept; at most ${MAIL_TEXT_MAX_BYTES / 1024} KiB, textTruncated says when cut), the headers and the attachments' names (never their contents or inline images). Marks the message read in Mailpit, as opening it does. Lines that hold a secret, such as a link with a token, are replaced.`,
  input: z.object({ ...environmentTarget, messageId }),
  permission: MAIL_READ,
  risk: "read",
  outputFilter: MAIL_TEXT,
  run: async (scope, env, input) => {
    const { message, html, headers } = unwrap(
      await getMailFor(scope, env.id, input.messageId, { html: "raw" })
    );
    const body = cutText(
      message.Text.trim() || (html ? htmlToText(html) : ""),
      MAIL_TEXT_MAX_BYTES
    );
    return {
      id: message.ID,
      from: message.From ? address(message.From) : null,
      to: message.To.map(address),
      cc: message.Cc.map(address),
      bcc: message.Bcc.map(address),
      replyTo: message.ReplyTo.map(address),
      subject: message.Subject,
      date: message.Date,
      text: body.text,
      textTruncated: body.truncated,
      headers,
      attachments: message.Attachments.map((a) => ({
        fileName: a.FileName,
        contentType: a.ContentType,
        size: a.Size,
      })),
    };
  },
});

const getMailSource = environmentAction({
  id: "mail.source",
  area: "mail",
  mcpName: "get_mail_source",
  mcpTitle: "Read a captured message's source",
  description: `Read the raw RFC 822 source of one captured message (at most ${MAIL_SOURCE_MAX_BYTES / 1024} KiB, truncated says when cut). Lines that hold a secret are replaced.`,
  input: z.object({ ...environmentTarget, messageId }),
  permission: MAIL_READ,
  risk: "read",
  outputFilter: { secretLines: ["source"] },
  run: async (scope, env, input) =>
    unwrap(
      await getMailSourceFor(
        scope,
        env.id,
        input.messageId,
        MAIL_SOURCE_MAX_BYTES
      )
    ),
});

const deleteMailInput = z.object({
  ...environmentTarget,
  target: mailDeleteTargetSchema.describe(
    'What to delete: {"scope":"ids","ids":[…]} (up to 500 ids from list_mail), {"scope":"search","query":"…"} (every message matching a Mailpit search) or {"scope":"all"}'
  ),
});

const deleteMail = environmentAction({
  id: "mail.delete",
  area: "mail",
  mcpName: "delete_mail",
  mcpTitle: "Delete captured mail",
  description:
    "Delete captured mail of an environment: chosen messages by id, every message matching a search, or all of it (cannot be undone; waits for the person's approval).",
  input: deleteMailInput,
  permission: MAIL_DELETE,
  risk: "destructive",
  params: (input) => {
    const { target } = input;
    return target.scope === "ids"
      ? { scope: target.scope, count: target.ids.length }
      : target.scope === "search"
        ? { scope: target.scope, query: target.query }
        : { scope: target.scope };
  },
  run: async (scope, env, input, via) => {
    unwrap(await deleteMailFor(scope, env.id, input.target, via));
    return { deleted: true, scope: input.target.scope };
  },
});

// --- Mailpit connection settings (environment:update) -----------------------------

const getSettings = environmentAction({
  id: "mailpitSettings.get",
  area: "mail",
  mcpName: "get_mailpit_settings",
  mcpTitle: "Get an environment's Mailpit connection",
  description:
    "Read an environment's Mailpit connection: its URL, username and whether a password is stored (the password is never shown). null when none is set.",
  input: z.object(environmentTarget),
  permission: SETTINGS,
  risk: "read",
  run: async (scope, env) => ({
    settings: await getMailpitSettingsFor(scope, env.id),
  }),
});

const settingsFields = {
  url: mailpitSettingsSchema.shape.url.describe(
    'The Mailpit base URL (http or https, no credentials in it); "" disconnects and deletes the stored password'
  ),
  username: mailpitSettingsSchema.shape.username.describe(
    "The Basic-auth username, if any"
  ),
  password: mailpitSettingsSchema.shape.password.describe(
    "The Basic-auth password (write-only: never shown back). Omit to keep the stored one (kept only while the URL and username are unchanged)"
  ),
};

const saveSettings = environmentAction({
  id: "mailpitSettings.save",
  area: "mail",
  mcpName: "save_mailpit_settings",
  mcpTitle: "Save an environment's Mailpit connection",
  description:
    'Connect an environment to a Mailpit (URL, optional Basic-auth username and password), or disconnect it with url "" (the stored password is deleted, cannot be undone: waits for the person\'s approval). The password is write-only.',
  input: z.object({ ...environmentTarget, ...settingsFields }),
  permission: SETTINGS,
  // An empty URL deletes the connection and its stored password.
  risk: (input) => (input.url === "" ? "destructive" : "write"),
  writeOnlyInputs: ["password"],
  params: (input) =>
    newValues(input, {
      url: (url) => urlForApproval(url) || "[removed]",
      username: "plain",
      password: "secret",
    }),
  run: async (scope, env, input, via) => {
    const { project: _p, environment: _e, ...settings } = input;
    const result = await saveMailpitSettingsFor(scope, env.id, settings, via);
    if (!result.success) {
      throw new CodedHTTPException(
        422,
        "mailpitSettingsRejected",
        result.message ?? "The Mailpit settings were not saved",
        { message: result.message ?? "" }
      );
    }
    return { saved: true, connected: input.url !== "" };
  },
});

const testSettings = environmentAction({
  id: "mailpitSettings.test",
  area: "mail",
  mcpName: "test_mailpit_connection",
  mcpTitle: "Test a Mailpit connection",
  description:
    "Test a Mailpit URL (and optional username and password) from Menara's server without saving it: answers the Mailpit version and message count, or why it failed. A blank password reuses the stored one only for the stored URL and username.",
  input: z.object({ ...environmentTarget, ...settingsFields }),
  permission: SETTINGS,
  // An outbound request to a URL the caller names: not a read.
  risk: "write",
  idempotent: true,
  writeOnlyInputs: ["password"],
  params: (input) =>
    newValues(input, {
      url: (url) => urlForApproval(url),
      username: "plain",
      password: "secret",
    }),
  run: async (scope, env, input) => {
    const { project: _p, environment: _e, ...settings } = input;
    const result = await testMailpitConnectionFor(scope, env.id, settings);
    if (!result.success) {
      throw new CodedHTTPException(
        422,
        "mailpitConnectionFailed",
        result.error,
        { message: result.error }
      );
    }
    return result.data;
  },
});

export const MAIL_ACTIONS: readonly AnyActionDefinition[] = [
  isConfigured,
  listMail,
  getMail,
  getMailSource,
  deleteMail,
  getSettings,
  saveSettings,
  testSettings,
];
