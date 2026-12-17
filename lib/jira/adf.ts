import { isInlineImageMime } from "@/lib/inline-image";
import {
  MENTION_LINK_SOURCE,
  mentionLink,
  mentionLinkPattern,
  unescapeMentionLabel,
} from "@/lib/mentions";
import type { AdfNode } from "./types";

/**
 * Atlassian Document Format ⇄ Markdown.
 *
 * Jira Cloud's v3 API takes and returns ADF for every rich-text field, while
 * Menara stores Markdown. This is the bridge. It is deliberately a small,
 * in-repo converter rather than a dependency: the `@atlaskit/*` packages pull
 * in an entire editor, and the standalone md↔adf packages are unmaintained.
 *
 * Coverage is the set of nodes people actually write in an issue description:
 * paragraphs, headings, both list kinds (nested), code blocks, blockquotes,
 * rules, tables, hard breaks, and the strong/em/code/strike/link marks.
 * Anything else degrades to its text content instead of being dropped — a
 * status report pasted from Confluence loses its panel border, not its words.
 *
 * Pure and dependency-free so it can be unit-tested directly (tests/jira-adf).
 */

// ---------------------------------------------------------------- ADF → MD

/** Render one text node with its marks applied, innermost-first. */
function renderText(node: AdfNode): string {
  const value = node.text ?? "";
  const marks = node.marks ?? [];
  const has = (type: string) => marks.some((m) => m.type === type);

  let out: string;
  if (has("code")) {
    // Inline code is literal: other marks inside it would render as characters
    // in Markdown too, so applying them would change the text.
    out = `\`${value}\``;
  } else {
    // Markdown does not open or close emphasis next to whitespace, so edge
    // spaces stay outside the delimiters; whitespace-only text gets no marks.
    const [, lead = "", core = "", trail = ""] =
      value.match(/^(\s*)([\s\S]*?)(\s*)$/) ?? [];
    let marked = core;
    if (core) {
      if (has("strong")) marked = `**${marked}**`;
      if (has("em")) marked = `*${marked}*`;
      if (has("strike")) marked = `~~${marked}~~`;
    }
    out = core ? `${lead}${marked}${trail}` : value;
  }

  const link = marks.find((m) => m.type === "link");
  const href = link?.attrs?.href;
  if (typeof href === "string" && href.length > 0) out = `[${out}](${href})`;
  return out;
}

/** Flatten a node's children to a single inline string. */
function renderInline(nodes: AdfNode[] | undefined, ctx: RenderCtx): string {
  if (!nodes) return "";
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return renderText(node);
        case "hardBreak":
          return "  \n";
        case "mention": {
          const label = node.attrs?.text;
          const account = node.attrs?.id;
          const user =
            typeof account === "string" ? ctx.users.get(account) : undefined;
          if (user) return mentionLink(user.id, user.name);
          return typeof label === "string" ? label : "@unknown";
        }
        case "emoji": {
          const shortName = node.attrs?.shortName;
          const emojiText = node.attrs?.text;
          if (typeof emojiText === "string") return emojiText;
          return typeof shortName === "string" ? shortName : "";
        }
        case "inlineCard": {
          const url = node.attrs?.url;
          return typeof url === "string" ? url : "";
        }
        case "mediaInline":
          return renderMediaItem(node, ctx);
        default:
          // Unknown inline node: keep whatever text it carries.
          return renderInline(node.content, ctx) || (node.text ?? "");
      }
    })
    .join("");
}

export type AttachmentRef = {
  id: string;
  filename: string;
  /** Jira's media type; without it the filename extension decides. */
  mimeType?: string | null;
};

export type RichTextOptions = {
  /** The issue's Jira attachments; media resolve only to one of these. */
  attachments?: AttachmentRef[];
  /**
   * Jira account id → Menara user. A mention of a known account becomes a
   * `[@Name](/people/<id>)` link; an unknown one keeps its Jira text.
   */
  usersByAccount?: ReadonlyMap<string, { id: string; name: string }>;
  /** Media id → Jira attachment id, from the rendered HTML (mediaMapFromRendered). */
  mediaToAttachment?: ReadonlyMap<string, string>;
  /** The local issue, named in attachment proxy URLs (`?issue=`). */
  issueId?: string;
  /** Where the rich text lives in Jira; unresolved media link there. */
  jiraCommentUrl?: string;
};

type RenderCtx = {
  attachments: AttachmentRef[];
  users: NonNullable<RichTextOptions["usersByAccount"]>;
  media: NonNullable<RichTextOptions["mediaToAttachment"]>;
  issueId?: string;
  jiraUrl?: string;
};

/** Backslash-escape what could end a link label or start emphasis. */
function escapeLabel(value: string): string {
  return value.replace(/[\\[\]_*`]/g, "\\$&");
}

const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;

/** Whether an attachment can show inline (raster images only, never SVG). */
function isImage(attachment: AttachmentRef): boolean {
  return attachment.mimeType
    ? isInlineImageMime(attachment.mimeType)
    : IMAGE_EXTENSION.test(attachment.filename);
}

/**
 * The attachment a media node shows: by its media id through the rendered
 * HTML's map, else by `attrs.alt` (the filename Jira sometimes sets). Either
 * way only an attachment the issue still lists counts.
 */
function resolveMedia(
  node: AdfNode,
  ctx: RenderCtx
): AttachmentRef | undefined {
  const mediaId = node.attrs?.id;
  const attachmentId =
    typeof mediaId === "string" ? ctx.media.get(mediaId) : undefined;
  const byId = attachmentId
    ? ctx.attachments.find((a) => a.id === attachmentId)
    : undefined;
  if (byId) return byId;
  const alt = node.attrs?.alt;
  return typeof alt === "string" && alt.length > 0
    ? ctx.attachments.find((a) => a.filename === alt)
    : undefined;
}

/**
 * One `media` / `mediaInline` node. A resolved image is an inline image
 * through Menara's attachment proxy, any other file a `[📎 name](…)` chip
 * link to the same proxy; an unresolved one stays a placeholder that links to
 * the rich text in Jira when its URL is known.
 */
function renderMediaItem(node: AdfNode, ctx: RenderCtx): string {
  const attachment = resolveMedia(node, ctx);
  if (attachment) {
    const query = new URLSearchParams();
    if (ctx.issueId) query.set("issue", ctx.issueId);
    const href = (inline: boolean) => {
      if (inline) query.set("inline", "1");
      const search = query.toString();
      return `/api/issues/jira-attachments/${encodeURIComponent(attachment.id)}/content${search ? `?${search}` : ""}`;
    };
    const name = escapeLabel(attachment.filename);
    return isImage(attachment)
      ? `![${name}](${href(true)})`
      : `[📎 ${name}](${href(false)})`;
  }
  const alt = node.attrs?.alt;
  const label =
    typeof alt === "string" && alt.length > 0
      ? `attachment: ${escapeLabel(alt)}`
      : "attachment in Jira";
  return ctx.jiraUrl ? `_[${label}](${ctx.jiraUrl})_` : `_[${label}]_`;
}

/** `mediaSingle` / `mediaGroup` hold `media` children, one block each. */
function renderMedia(node: AdfNode, ctx: RenderCtx): string {
  const media = (node.content ?? []).filter((child) => child.type === "media");
  if (media.length === 0) return renderMediaItem({ type: "media" }, ctx);
  return media.map((item) => renderMediaItem(item, ctx)).join("\n\n");
}

/**
 * Media id → Jira attachment id, read from Jira's HTML rendering of a rich
 * text (`renderedBody` of a comment, `renderedFields.description` of an
 * issue). ADF media nodes carry only a Media Services id; the rendered HTML
 * puts that id (`data-media-services-id`) on the element whose `href`/`src`
 * is the attachment's `/attachment/content/<id>` URL. Read with patterns
 * rather than a DOM, since this runs on the server for every synced comment.
 * When the id and the URL sit on different elements, the id pairs with the
 * next attachment URL that follows it.
 */
export function mediaMapFromRendered(
  html: string | null | undefined
): Map<string, string> {
  const map = new Map<string, string>();
  if (!html) return map;
  let pending: string | undefined;
  for (const [tag] of html.matchAll(/<[a-z][^>]*>/gi)) {
    const mediaId = /\bdata-media-services-id\s*=\s*["']([^"']+)["']/i.exec(
      tag
    )?.[1];
    const attachmentId =
      /\/(?:attachment\/(?:content|thumbnail)|secure\/attachment)\/(\d+)/.exec(
        tag
      )?.[1];
    if (mediaId && attachmentId) {
      if (!map.has(mediaId)) map.set(mediaId, attachmentId);
      pending = undefined;
    } else if (mediaId) {
      pending = mediaId;
    } else if (attachmentId && pending) {
      if (!map.has(pending)) map.set(pending, attachmentId);
      pending = undefined;
    }
  }
  return map;
}

/** Table cells must stay on one line and not break the pipe delimiters. */
function renderCell(node: AdfNode, ctx: RenderCtx): string {
  return (node.content ?? [])
    .map((child) => renderInline(child.content, ctx))
    .join(" ")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ")
    .trim();
}

function renderTable(node: AdfNode, ctx: RenderCtx): string {
  const rows = (node.content ?? []).filter((r) => r.type === "tableRow");
  if (rows.length === 0) return "";
  const cells = rows.map((row) =>
    (row.content ?? []).map((cell) => renderCell(cell, ctx))
  );
  const width = Math.max(...cells.map((r) => r.length));
  const pad = (row: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ")} |`;

  // GFM requires a header row. ADF tables often have none, so the first row is
  // promoted — losing a border beats emitting an unparseable table.
  const [header, ...body] = cells;
  return [
    // `cells` is non-empty (rows.length === 0 returned above), so the fallback
    // is unreachable — it just spares the assertion.
    pad(header ?? []),
    `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
    ...body.map(pad),
  ].join("\n");
}

/**
 * Render a list, recursing for nesting. `marker` returns the bullet or number
 * for an item; `indent` is the accumulated prefix of enclosing levels.
 */
function renderList(
  node: AdfNode,
  ordered: boolean,
  indent: string,
  ctx: RenderCtx
): string {
  const items = (node.content ?? []).filter((n) => n.type === "listItem");
  return items
    .map((item, index) => {
      const marker = ordered ? `${index + 1}. ` : "- ";
      const children = item.content ?? [];
      const lines: string[] = [];
      for (const child of children) {
        if (child.type === "bulletList" || child.type === "orderedList") {
          lines.push(
            renderList(
              child,
              child.type === "orderedList",
              `${indent}${" ".repeat(marker.length)}`,
              ctx
            )
          );
          continue;
        }
        const rendered = renderBlock(child, indent, ctx);
        if (rendered.length > 0) lines.push(rendered);
      }
      const [first = "", ...rest] = lines.join("\n").split("\n");
      // The marker replaces the indent on the first line; continuation lines
      // are indented to align under the item's text.
      return [
        `${indent}${marker}${first.trimStart()}`,
        ...rest.map((line) => (line.length > 0 ? line : "")),
      ].join("\n");
    })
    .join("\n");
}

function renderBlock(node: AdfNode, indent: string, ctx: RenderCtx): string {
  switch (node.type) {
    case "paragraph":
      return indent + renderInline(node.content, ctx);
    case "heading": {
      const level = Number(node.attrs?.level ?? 1);
      const hashes = "#".repeat(Math.min(Math.max(level, 1), 6));
      return `${hashes} ${renderInline(node.content, ctx)}`;
    }
    case "bulletList":
      return renderList(node, false, indent, ctx);
    case "orderedList":
      return renderList(node, true, indent, ctx);
    case "codeBlock": {
      const language = node.attrs?.language;
      const lang = typeof language === "string" ? language : "";
      const body = (node.content ?? []).map((c) => c.text ?? "").join("");
      return `\`\`\`${lang}\n${body}\n\`\`\``;
    }
    case "blockquote":
      return (node.content ?? [])
        .map((child) => renderBlock(child, "", ctx))
        .join("\n")
        .split("\n")
        .map((line) => `> ${line}`.trimEnd())
        .join("\n");
    case "rule":
      return "---";
    case "table":
      return renderTable(node, ctx);
    case "mediaGroup":
    case "mediaSingle":
      return renderMedia(node, ctx);
    default: {
      // Panels, expands, layouts, and anything Atlassian ships next: keep the
      // content, drop the container.
      const children = node.content ?? [];
      if (children.length === 0) return node.text ?? "";
      return children
        .map((child) => renderBlock(child, indent, ctx))
        .join("\n\n");
    }
  }
}

/**
 * Convert an ADF document to Markdown. Media nodes resolve against the issue's
 * `attachments` (see renderMediaItem); mentions of known accounts become
 * person links.
 */
export function adfToMarkdown(
  doc: AdfNode | null | undefined,
  options: RichTextOptions = {}
): string {
  if (!doc) return "";
  const ctx: RenderCtx = {
    attachments: options.attachments ?? [],
    users: options.usersByAccount ?? new Map(),
    media: options.mediaToAttachment ?? new Map(),
    issueId: options.issueId,
    jiraUrl: options.jiraCommentUrl,
  };
  const blocks = doc.type === "doc" ? (doc.content ?? []) : [doc];
  return blocks
    .map((block) => renderBlock(block, "", ctx))
    .filter((text) => text.length > 0)
    .join("\n\n")
    .trim();
}

/**
 * Normalize whichever rich-text shape the deployment returned. Cloud (v3)
 * sends an ADF object; Data Center (v2) sends a wiki-markup string, which we
 * store as-is — close enough to Markdown for headings, lists, and emphasis,
 * and lossless in the round trip since we send it back unchanged.
 */
export function richTextToMarkdown(
  value: string | AdfNode | null | undefined,
  options: RichTextOptions = {}
): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  return adfToMarkdown(value, options);
}

// ---------------------------------------------------------------- MD → ADF

const HEADING = /^(#{1,6})\s+(.*)$/;
const FENCE = /^```(\w*)\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED = /^(\s*)\d+[.)]\s+(.*)$/;
const QUOTE = /^>\s?(.*)$/;
const RULE = /^(-{3,}|\*{3,}|_{3,})\s*$/;

// `_` follows CommonMark: it opens and closes emphasis only at a word edge,
// so snake_case identifiers never become an emphasis run.
const INLINE_PATTERN = new RegExp(
  [
    "(`[^`]+`)",
    `(${MENTION_LINK_SOURCE})`,
    String.raw`(!?\[(?:\\.|[^\]\\])*\]\(/api/issues/jira-attachments/[^)\s]+\))`,
    String.raw`(!?\[(?:\\.|[^\]\\])*\]\(/api/issues/attachments/[0-9a-f-]{36}\))`,
    String.raw`(\[[^\]]*\]\([^)\s]+\))`,
    String.raw`(\*\*[^*]+\*\*)`,
    "(~~[^~]+~~)",
    String.raw`(\*[^*]+\*)`,
    String.raw`((?<![\p{L}\p{N}])_[^_]+_(?![\p{L}\p{N}]))`,
  ].join("|"),
  "iu"
);

/**
 * Inline Markdown → ADF text nodes. Handles the four marks Jira renders the
 * same way we do; anything else stays literal text, which is what a Markdown
 * reader would show anyway.
 *
 * Order matters: code first (its contents are literal), then images and
 * `[📎 name]` chips served by the Jira attachment proxy or Menara's own
 * attachment route (a Menara-relative URL means nothing in Jira: with
 * `contentUrl` and a known Jira id they become a link to the attachment in
 * Jira, else the plain `[attachment: <name>]` marker), then links, then the
 * emphasis marks by decreasing delimiter length so `**` never matches as two
 * `*`.
 */
function parseInline(text: string, ctx: PushCtx): AdfNode[] {
  // Emphasis wraps whatever it contains, mentions included; ADF allows no
  // marks on a mention node, so those stay bare.
  const emphasize = (inner: string, mark: string): AdfNode[] =>
    parseInline(inner, ctx).map((n) =>
      n.type !== "text" || n.marks?.some((m) => m.type === "code")
        ? n
        : { ...n, marks: [...(n.marks ?? []), { type: mark }] }
    );
  const nodes: AdfNode[] = [];
  let rest = text;

  while (rest.length > 0) {
    const match = INLINE_PATTERN.exec(rest);
    if (!match || match.index === undefined) break;
    if (match.index > 0) {
      nodes.push({ type: "text", text: rest.slice(0, match.index) });
    }
    const token = match[0];
    if (token.startsWith("`")) {
      nodes.push({
        type: "text",
        text: token.slice(1, -1),
        marks: [{ type: "code" }],
      });
    } else if (token.startsWith("[@")) {
      const link = mentionLinkPattern("").exec(token);
      const name = `@${unescapeMentionLabel(link?.[1] ?? "")}`;
      const account = link?.[2] ? ctx.accounts.get(link[2]) : undefined;
      nodes.push(
        account
          ? { type: "mention", attrs: { id: account, text: name } }
          : { type: "text", text: name }
      );
    } else if (ATTACHMENT_TOKEN.test(token)) {
      // An image or a `[📎 name]` chip of an attachment, Jira's (through the
      // proxy) or Menara's own.
      const { label, jiraId } = attachmentToken(token, ctx);
      const href = jiraId && ctx.contentUrl?.(jiraId);
      nodes.push(
        href
          ? {
              type: "text",
              text: label,
              marks: [{ type: "link", attrs: { href } }],
            }
          : { type: "text", text: `[attachment: ${label}]` }
      );
    } else if (token.startsWith("[")) {
      const split = token.indexOf("](");
      const label = token.slice(1, split);
      const href = token.slice(split + 2, -1);
      nodes.push({
        type: "text",
        text: label.length > 0 ? label : href,
        marks: [{ type: "link", attrs: { href } }],
      });
    } else if (token.startsWith("**")) {
      nodes.push(...emphasize(token.slice(2, -2), "strong"));
    } else if (token.startsWith("~~")) {
      nodes.push(...emphasize(token.slice(2, -2), "strike"));
    } else {
      nodes.push(...emphasize(token.slice(1, -1), "em"));
    }
    rest = rest.slice(match.index + token.length);
  }

  if (rest.length > 0) nodes.push({ type: "text", text: rest });
  // ADF rejects a paragraph whose content is an empty array; callers filter
  // those out, but an all-whitespace line still needs a node.
  return nodes;
}

type PushCtx = {
  accounts: ReadonlyMap<string, string>;
  files: ReadonlyMap<string, CommentFileRef>;
  mediaIds: ReadonlyMap<string, string>;
  contentUrl?: (jiraAttachmentId: string) => string;
};

/**
 * A file Menara uploaded to Jira with a comment: the comment's Markdown
 * names it by its Menara route (`/api/issues/attachments/<id>`).
 */
export type CommentFileRef = { jiraAttachmentId: string; filename: string };

/**
 * How a comment's attachments reach Jira. Without these options an
 * attachment link goes as the `[attachment: <name>]` marker (issue
 * descriptions).
 */
export type AttachmentPushOptions = {
  /** Menara attachment id → the file in Jira. */
  files?: ReadonlyMap<string, CommentFileRef>;
  /** Jira attachment id → Media Services id: the image is shown inline. */
  mediaIds?: ReadonlyMap<string, string>;
  /** Jira attachment id → its content URL in Jira, for a link. */
  contentUrl?: (jiraAttachmentId: string) => string;
};

// A Markdown image or link to an attachment: Jira's through the proxy
// (`/api/issues/jira-attachments/<jira id>/content…`) or Menara's own
// (`/api/issues/attachments/<uuid>`).
const ATTACHMENT_TOKEN =
  /^!?\[(?:\\.|[^\]\\])*\]\(\/api\/issues\/(?:jira-attachments\/\d+\/|attachments\/[0-9a-f-]{36}\))/i;
const JIRA_PROXY_ID = /\]\(\/api\/issues\/jira-attachments\/(\d+)\//;
const OWN_FILE_ID = /\]\(\/api\/issues\/attachments\/([0-9a-f-]{36})\)$/i;

/**
 * An attachment token's label (the image's alt or the chip's name, without
 * the 📎) and the Jira attachment id it stands for, when known: the proxy
 * URL carries it, a Menara file has one once it was uploaded to Jira. A
 * Menara file is named by its file name.
 */
function attachmentToken(
  token: string,
  ctx: PushCtx
): { label: string; jiraId?: string; filename?: string; image: boolean } {
  const label = token
    .slice(token.indexOf("[") + 1, token.lastIndexOf("]("))
    .replace(/^📎 /u, "")
    .replace(/\\(.)/g, "$1");
  const image = token.startsWith("!");
  const proxied = JIRA_PROXY_ID.exec(token)?.[1];
  if (proxied) return { label, jiraId: proxied, image };
  const own = OWN_FILE_ID.exec(token)?.[1];
  const file = own ? ctx.files.get(own.toLowerCase()) : undefined;
  if (!file) return { label, image };
  return {
    label: image ? label || file.filename : file.filename,
    jiraId: file.jiraAttachmentId,
    filename: file.filename,
    image,
  };
}

/**
 * A line that is only an image of an attachment with a known media id, as a
 * `mediaSingle` block (Jira shows it inline); null for any other line.
 */
function mediaBlock(line: string, ctx: PushCtx): AdfNode | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("![") || !ATTACHMENT_TOKEN.test(trimmed)) return null;
  const match = INLINE_PATTERN.exec(trimmed);
  if (match?.index !== 0 || match[0] !== trimmed) return null;
  const { jiraId } = attachmentToken(trimmed, ctx);
  const mediaId = jiraId ? ctx.mediaIds.get(jiraId) : undefined;
  if (!mediaId) return null;
  return {
    type: "mediaSingle",
    attrs: { layout: "center" },
    content: [
      { type: "media", attrs: { type: "file", id: mediaId, collection: "" } },
    ],
  } as AdfNode;
}

function paragraph(text: string, ctx: PushCtx): AdfNode {
  return { type: "paragraph", content: parseInline(text, ctx) };
}

/**
 * Convert Markdown to an ADF document.
 *
 * A line-oriented parser over the block grammar Menara's editor emits. It is
 * not a CommonMark implementation and does not try to be: unrecognized syntax
 * survives as paragraph text, so the worst case is a lost bold, never a lost
 * sentence.
 */
export function markdownToAdf(
  markdown: string,
  options: {
    /** Menara user id → Jira account id, so mentions notify in Jira. */
    accountByUserId?: ReadonlyMap<string, string>;
  } & AttachmentPushOptions = {}
): AdfNode {
  const ctx: PushCtx = {
    accounts: options.accountByUserId ?? new Map(),
    files: options.files ?? new Map(),
    mediaIds: options.mediaIds ?? new Map(),
    contentUrl: options.contentUrl,
  };
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const content: AdfNode[] = [];
  let paragraphBuffer: string[] = [];

  const flushParagraph = () => {
    if (paragraphBuffer.length === 0) return;
    content.push(paragraph(paragraphBuffer.join(" ").trim(), ctx));
    paragraphBuffer = [];
  };

  // Every `lines[i]` below sits behind an `i < lines.length` bound, so the
  // `?? ""` fallbacks never fire. They stand in for assertions: an empty line
  // is already this parser's "nothing here" value, so if a future edit does
  // walk off the end the result is a lost blank line, not a crash mid-sync.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (line.trim().length === 0) {
      flushParagraph();
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      flushParagraph();
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const next = lines[i] ?? "";
        if (/^```/.test(next)) break;
        body.push(next);
        i++;
      }
      content.push({
        type: "codeBlock",
        attrs: fence[1] ? { language: fence[1] } : {},
        // An empty code block must have no content array, not an empty text node.
        ...(body.length > 0
          ? { content: [{ type: "text", text: body.join("\n") }] }
          : {}),
      });
      continue;
    }

    if (RULE.test(line)) {
      flushParagraph();
      content.push({ type: "rule" });
      continue;
    }

    const media = mediaBlock(line, ctx);
    if (media) {
      flushParagraph();
      content.push(media);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flushParagraph();
      content.push({
        type: "heading",
        // Both groups in HEADING are unconditional, so these fall back only if
        // the pattern itself changes. Level 1 is the safest such default.
        attrs: { level: heading[1]?.length ?? 1 },
        content: parseInline(heading[2] ?? "", ctx),
      });
      continue;
    }

    if (QUOTE.test(line)) {
      flushParagraph();
      const quoted: string[] = [];
      while (i < lines.length) {
        const q = QUOTE.exec(lines[i] ?? "");
        if (!q) break;
        quoted.push(q[1] ?? "");
        i++;
      }
      i--;
      content.push({
        type: "blockquote",
        content: [paragraph(quoted.join(" ").trim(), ctx)],
      });
      continue;
    }

    if (BULLET.test(line) || ORDERED.test(line)) {
      flushParagraph();
      const ordered = ORDERED.test(line);
      const items: AdfNode[] = [];
      while (i < lines.length) {
        const candidate = lines[i] ?? "";
        const m = ordered ? ORDERED.exec(candidate) : BULLET.exec(candidate);
        if (!m) break;
        items.push({
          type: "listItem",
          content: [paragraph(m[2] ?? "", ctx)],
        });
        i++;
      }
      i--;
      content.push({
        type: ordered ? "orderedList" : "bulletList",
        ...(ordered ? { attrs: { order: 1 } } : {}),
        content: items,
      });
      continue;
    }

    paragraphBuffer.push(line);
  }
  flushParagraph();

  // ADF requires at least one block; an empty description is one empty
  // paragraph, which is also what Jira's own editor produces.
  return {
    type: "doc",
    version: 1,
    content: content.length > 0 ? content : [{ type: "paragraph" }],
  } as AdfNode;
}

/**
 * Build the rich-text payload for a write, in the shape the deployment
 * expects: ADF on Cloud, the raw string on Data Center.
 */
export function markdownToRichText(
  markdown: string,
  flavor: "cloud" | "datacenter",
  options: {
    accountByUserId?: ReadonlyMap<string, string>;
  } & AttachmentPushOptions = {}
): unknown {
  if (flavor === "cloud") return markdownToAdf(markdown, options);
  // Data Center wiki text has no mention link: send the plain `@Name`.
  const text = markdown.replace(
    mentionLinkPattern(),
    (_m, label: string) => `@${unescapeMentionLabel(label)}`
  );
  if (!options.files) return text;
  // A file Menara uploaded with the comment, by its file name in Jira's wiki
  // markup: `!name!` shows an image, `[^name]` links an attachment.
  const ctx: PushCtx = {
    accounts: new Map(),
    files: options.files,
    mediaIds: new Map(),
  };
  return text.replace(
    /!?\[(?:\\.|[^\]\\])*\]\(\/api\/issues\/attachments\/[0-9a-f-]{36}\)/gi,
    (token) => {
      const { label, filename, image } = attachmentToken(token, ctx);
      if (!filename) return `[attachment: ${label}]`;
      return image ? `!${filename}!` : `[^${filename}]`;
    }
  );
}
