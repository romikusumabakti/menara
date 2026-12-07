import type { ToolResultOutput } from "@ai-sdk/provider-utils";
import { type FlexibleSchema, jsonSchema, type ToolSet, tool } from "ai";
import { z } from "zod";
import { errorSummary } from "@/lib/error-summary";
import type { AttachmentRef } from "./attachment-refs";
import {
  BRD_BODY_MAX,
  BRD_HEADING_MAX,
  BRD_SECTION_HEADINGS,
  BRD_SECTIONS_MAX,
  BRD_TITLE_MAX,
  brdDraftSchema,
  JIRA_CRITERIA_MAX,
  JIRA_CRITERION_MAX,
  JIRA_DESCRIPTION_MAX,
  JIRA_ISSUE_TYPES,
  JIRA_SUMMARY_MAX,
  jiraDraftSchema,
} from "./draft-schemas";
import type { UploadRef } from "./file-store";
import type { ProviderOptions, StrictBudget } from "./providers";
import type { AssistantSource } from "./sources";
import {
  listFiles,
  MAX_LIST_PATHS,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  MAX_SEARCH_BYTES,
  MAX_SEARCH_MATCHES,
  MAX_WITHHELD_PATHS,
  readFile,
  type SnapshotRef,
  searchCode,
  type ToolResult,
} from "./tools/code";
import {
  type AttachmentContent,
  readAttachmentTool,
  readKnowledgeTool,
  searchKnowledgeTool,
} from "./tools/context";
import {
  DATA_INPUTS,
  DATA_TOOL_NAMES,
  type DataToolName,
  type DataTurn,
  dataDefinitions,
  dataToolDescription,
  dataToolOffered,
  isDataTool,
  runDataTool,
} from "./tools/data";
import { unknownProjectError } from "./tools/data-shared";
import {
  DATABASE_INPUTS,
  DATABASE_TOOL_NAMES,
  type DatabaseToolName,
  databaseDefinitions,
  databaseToolDescription,
  databaseToolsOffered,
  isDatabaseTool,
  runDatabaseTool,
} from "./tools/database";
import { proposeDraftTool } from "./tools/drafts";
import {
  DEFAULT_COMMITS,
  getCommitTool,
  listCommitsTool,
  MAX_COMMITS,
  MAX_FILE_PATCH_BYTES,
  MAX_LIST_MESSAGE_CHARS,
  MAX_PATCH_BYTES,
} from "./tools/history";
import { getIssueTool, MAX_ISSUE_COMMENTS } from "./tools/issues";
import type { ProjectRef } from "./tools/links";
import { readUploadTool } from "./tools/uploads";
import { MAX_UPLOAD_TEXT_CHARS } from "./upload-types";
import type { AssistantViewer } from "./viewer";

/**
 * The tools the model may call, as strict AI SDK tools, and the dispatcher
 * that validates each call's input and runs it for one viewer. Strict mode:
 * every object is closed and lists every property as required; optional
 * inputs are nullable instead.
 */

const str = (description: string) => z.string().describe(description);
const nullable = <T extends z.ZodType>(type: T, description: string) =>
  type.nullable().describe(description);

/**
 * What the model sees in a pinned context (a project's branches or an
 * environment): names, descriptions and input schemas. Unchanged since
 * Stage 2 (tests/__snapshots__/assistant-tool-defs.test.ts.snap).
 */
const DEFINITIONS = {
  list_files: {
    description: `List file paths in the selected source snapshot (the project branches or an environment's running commits), matching a glob (e.g. "backend/src/**/*.java"). Paths are prefixed with the component key. At most ${MAX_LIST_PATHS} paths, so use a specific glob. Files that may hold secrets are withheld: counted in "withheld" and named (up to ${MAX_WITHHELD_PATHS}) in "withheldPaths", never readable.`,
    inputSchema: z.strictObject({
      glob: str(
        'Glob over component-prefixed paths, as narrow as possible (e.g. "backend/src/**/*Iuran*.java"); avoid "**/*".'
      ),
    }),
  },
  search_code: {
    description: `Search file contents of the selected source snapshot. Returns at most ${MAX_SEARCH_MATCHES} matches (${MAX_SEARCH_BYTES / 1024} KiB in total) with path, line number and ±2 lines of context; narrow it with a specific glob. Literal match unless regex is true. Files that may hold secrets are never searched; "withheld" counts them.`,
    inputSchema: z.strictObject({
      pattern: str("Text (or regular expression when regex is true) to find."),
      regex: nullable(
        z.boolean(),
        "Treat pattern as a regular expression. Default false."
      ),
      glob: nullable(z.string(), "Only search paths matching this glob."),
      ignore_case: nullable(
        z.boolean(),
        "Case-insensitive match. Default false."
      ),
    }),
  },
  read_file: {
    description: `Read a file from the selected source snapshot by its component-prefixed path, optionally a 1-based line range. At most ${MAX_READ_LINES} lines or ${MAX_READ_BYTES / 1024} KiB per call; read only the range you need and page with start_line for more. Files that may hold secrets are withheld and return an error saying so.`,
    inputSchema: z.strictObject({
      path: str(
        "Component-prefixed path as returned by list_files/search_code."
      ),
      // Plain numbers: z.int() emits safe-integer minimum/maximum, which
      // strict tool schemas reject. INPUTS checks the whole-number rule.
      start_line: nullable(
        z.number(),
        "First line to read (1-based whole number). Default 1."
      ),
      end_line: nullable(
        z.number(),
        "Last line to read, inclusive (whole number)."
      ),
    }),
  },
  get_issue: {
    description: `Get one Menara issue for a project the user can see, by its Menara key ("ACME-12") or its Jira key ("KST-123"): status, type, priority, assignee, labels, parent and children, description and the latest ${MAX_ISSUE_COMMENTS} comments. Both keys can exist; with no source the Menara key is tried first and "otherMatch" names a different issue the Jira key also matches. For issues mirrored from Jira the result has the jiraKey and the attachment list (names, types, sizes only); read_attachment takes that jiraKey. Unknown or invisible keys return not found. Find keys with list_issues.`,
    inputSchema: z.strictObject({
      key: str(
        'Menara issue key (e.g. "ACME-12") or Jira key (e.g. "KST-123").'
      ),
      source: nullable(
        z.enum(["menara", "jira"]),
        "Read the key only as a Menara key or only as a Jira key; null tries Menara first, then Jira."
      ),
    }),
  },
  read_attachment: {
    description:
      "Read the content of one Jira attachment the user ticked for this message (other attachments are refused). PDF (≤15 MiB) and PNG/JPEG/GIF/WebP images (≤5 MiB) are returned as-is; XLSX is converted to CSV text per sheet (≤200 KiB) with yellow-highlighted cells marked [highlight] and cell notes as [note: …]. Other formats are not supported.",
    inputSchema: z.strictObject({
      issue_key: str(
        "Key of the issue the attachment belongs to, as listed with the ticked attachments."
      ),
      attachment_id: str(
        "Attachment id, as listed with the ticked attachments (or in get_issue's attachment list)."
      ),
    }),
  },
  search_knowledge: {
    description:
      "Full-text search of the Menara knowledge base (documents the user can read). Returns up to 20 hits with slug, title and a snippet.",
    inputSchema: z.strictObject({
      query: str("Search terms; supports quoted phrases, OR and -exclusion."),
    }),
  },
  read_knowledge: {
    description:
      "Read a knowledge-base document by slug as markdown (at most 64 KiB). Drafts the user cannot see return not found.",
    inputSchema: z.strictObject({
      slug: str("Document slug from search_knowledge."),
    }),
  },
  list_commits: {
    description: `List recent commits of one component's repository, newest first: in an environment from the commit it runs (marked "running"), else from the head of the component's branch. With path, only the commits that touched that file or folder: use it for "who changed this last" (line-level blame is not available). At most ${MAX_COMMITS} commits (default ${DEFAULT_COMMITS}); each has its hash, date, author name and message (cut at ${MAX_LIST_MESSAGE_CHARS} characters). Read one commit with get_commit.`,
    inputSchema: z.strictObject({
      component: nullable(
        z.string(),
        "Component key; null when path starts with it or there is only one component."
      ),
      path: nullable(
        z.string(),
        'Only commits touching this component-prefixed file or folder, as list_files returns paths (e.g. "backend/src/main/java/Iuran.java"); null for every commit.'
      ),
      limit: nullable(
        z.number(),
        `How many commits (whole number, at most ${MAX_COMMITS}). Default ${DEFAULT_COMMITS}.`
      ),
    }),
  },
  get_commit: {
    description: `Read one commit of a component's repository by its hash (from list_commits): author name, date, message, the files changed with added/removed line counts, and the patch. Files that may hold secrets are withheld: listed with "withheld", never with content; lines holding credentials are redacted. The patch is at most ${MAX_FILE_PATCH_BYTES / 1024} KiB per file and ${MAX_PATCH_BYTES / 1024} KiB in all; files past a cap are marked "truncated".`,
    inputSchema: z.strictObject({
      component: nullable(
        z.string(),
        "Component key whose repository holds the commit; null when there is only one component."
      ),
      sha: str(
        "Commit hash: the full hash or its first 7+ characters, lowercase."
      ),
    }),
  },
  propose_brd_draft: {
    description: `Save a BRD chapter draft for the user to review in the draft pane. Call it only when the user asks for a BRD section or requirement draft, never unprompted, and only after you have read what the draft rests on. The input is the whole draft; the result is only its id. Write in Indonesian from what the conversation established; mark anything unconfirmed as "Perlu konfirmasi BA"; keep file paths, identifiers, field names and Jira keys verbatim. Sections, in this order, leaving out one the conversation gives no basis for: ${BRD_SECTION_HEADINGS.join("; ")} (replace <entity> with the record the module manages). Limits: title at most ${BRD_TITLE_MAX} characters, at most ${BRD_SECTIONS_MAX} sections, heading at most ${BRD_HEADING_MAX}, body (Markdown) at most ${BRD_BODY_MAX} characters.`,
    inputSchema: z.strictObject({
      title: str("The module or feature name."),
      sections: z
        .array(
          z.strictObject({
            heading: str("One of the section headings, verbatim."),
            body: str("The section as Markdown."),
          })
        )
        .describe("The sections, in order."),
    }),
  },
  propose_jira_draft: {
    description: `Save a Jira ticket draft for the user to review and file from the draft pane. Call it only when the user asks for a Jira ticket draft, never unprompted, and only after you have read what the ticket rests on. The input is the whole draft; the result is only its id. Write in Indonesian from what the conversation established; mark anything unconfirmed as "Perlu konfirmasi BA"; keep file paths, identifiers, field names and Jira keys verbatim. Limits: summary one line of at most ${JIRA_SUMMARY_MAX} characters, description (Markdown) at most ${JIRA_DESCRIPTION_MAX}, at most ${JIRA_CRITERIA_MAX} acceptance criteria of at most ${JIRA_CRITERION_MAX} characters each.`,
    inputSchema: z.strictObject({
      summary: str("What changes or what is wrong, in one line."),
      issueType: z
        .enum(JIRA_ISSUE_TYPES)
        .describe(
          '"Bug" for behaviour that differs from what is expected, "Story" for new or changed user-facing behaviour, "Task" otherwise.'
        ),
      description: str(
        "Markdown: background, current behaviour (with code references), the requested change, open questions."
      ),
      acceptanceCriteria: z
        .array(z.string())
        .describe("Short, testable statements, one per item, no numbering."),
    }),
  },
} as const;

const project = str(
  'Key of the project to read, as listed in the question\'s context note or by list_projects (e.g. "KST").'
);

/**
 * The automatic context: list_projects first, and the code tools take the
 * project to read. The issue and knowledge tools are the pinned ones.
 */
const AUTO_DEFINITIONS = {
  list_projects: {
    description:
      "List the projects the user can see: key, name, group, short description and component keys. Use it when the context note does not make clear which project a question is about; the code tools take one of these keys as project.",
    // Written out: zod emits no `required` for an empty object, and strict
    // tools expect the (empty) list. executeTool validates with AUTO_INPUTS.
    inputSchema: jsonSchema<Record<string, never>>({
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    }),
  },
  list_files: {
    description: `List file paths in one project's branches (the project given by key), matching a glob (e.g. "backend/src/**/*.java"). Paths are prefixed with the component key and are relative to that project. At most ${MAX_LIST_PATHS} paths, so use a specific glob. Files that may hold secrets are withheld: counted in "withheld" and named (up to ${MAX_WITHHELD_PATHS}) in "withheldPaths", never readable.`,
    inputSchema: z.strictObject({
      project,
      ...DEFINITIONS.list_files.inputSchema.shape,
    }),
  },
  search_code: {
    description: `Search file contents of one project's branches (the project given by key). Returns at most ${MAX_SEARCH_MATCHES} matches (${MAX_SEARCH_BYTES / 1024} KiB in total) with path, line number and ±2 lines of context; narrow it with a specific glob. Literal match unless regex is true. Files that may hold secrets are never searched; "withheld" counts them.`,
    inputSchema: z.strictObject({
      project,
      ...DEFINITIONS.search_code.inputSchema.shape,
    }),
  },
  read_file: {
    description: `Read a file of one project's branches (the project given by key) by its component-prefixed path, optionally a 1-based line range. At most ${MAX_READ_LINES} lines or ${MAX_READ_BYTES / 1024} KiB per call; read only the range you need and page with start_line for more. Files that may hold secrets are withheld and return an error saying so.`,
    inputSchema: z.strictObject({
      project,
      ...DEFINITIONS.read_file.inputSchema.shape,
    }),
  },
  get_issue: DEFINITIONS.get_issue,
  read_attachment: DEFINITIONS.read_attachment,
  search_knowledge: DEFINITIONS.search_knowledge,
  read_knowledge: DEFINITIONS.read_knowledge,
  list_commits: {
    description: `List recent commits of a component of one project (the project given by key), newest first from the head of the component's branch. With path, only the commits that touched that file or folder: use it for "who changed this last" (line-level blame is not available). At most ${MAX_COMMITS} commits (default ${DEFAULT_COMMITS}); each has its hash, date, author name and message (cut at ${MAX_LIST_MESSAGE_CHARS} characters). Read one commit with get_commit.`,
    inputSchema: z.strictObject({
      project,
      ...DEFINITIONS.list_commits.inputSchema.shape,
    }),
  },
  get_commit: {
    description: `Read one commit of a component of one project (the project given by key) by its hash (from list_commits): author name, date, message, the files changed with added/removed line counts, and the patch. Files that may hold secrets are withheld: listed with "withheld", never with content; lines holding credentials are redacted. The patch is at most ${MAX_FILE_PATCH_BYTES / 1024} KiB per file and ${MAX_PATCH_BYTES / 1024} KiB in all; files past a cap are marked "truncated".`,
    inputSchema: z.strictObject({
      project,
      ...DEFINITIONS.get_commit.inputSchema.shape,
    }),
  },
  propose_brd_draft: DEFINITIONS.propose_brd_draft,
  propose_jira_draft: DEFINITIONS.propose_jira_draft,
} as const;

/**
 * Offered in every context, after the context's own tools: the files the
 * user uploaded with this chat's questions.
 */
const UPLOAD_DEFINITIONS = {
  read_upload: {
    description: `Read one file the user uploaded with a question of this chat, by the file_id listed with that question (files of other chats are refused). Images and PDFs are returned as-is when the model can read them; Word documents, spreadsheets (CSV text per sheet) and text files as text of at most ${MAX_UPLOAD_TEXT_CHARS} characters, marked when truncated.`,
    inputSchema: z.strictObject({
      file_id: str("The file_id listed with the question's uploaded files."),
    }),
  },
} as const;

/** The tools of a pinned context, in order. */
export const TOOL_NAMES = Object.keys(DEFINITIONS) as ToolName[];

/** One executed tool call, as written to the audit trail. */
export type RecordedToolCall = {
  tool: ToolName;
  input: Record<string, unknown>;
  resultMeta: Record<string, unknown>;
};

export type ToolExecutor = (
  name: string,
  input: unknown,
  ctx: ToolContext
) => Promise<ToolResult<unknown>>;

/** A read_attachment result as parts the model reads natively. */
function attachmentOutput(data: AttachmentContent): ToolResultOutput {
  if (data.kind === "text") {
    return { type: "content", value: [{ type: "text", text: data.text }] };
  }
  return {
    type: "content",
    value: [
      {
        type: "file",
        data: { type: "data", data: data.base64 },
        mediaType: data.mediaType,
      },
    ],
  };
}

/**
 * One tool's result as the model sees it: read_attachment data
 * (AttachmentContent) becomes file/text parts, any other tool's data JSON
 * text, a failure an error result.
 */
export function toolModelOutput(
  name: string,
  result: ToolResult<unknown>
): ToolResultOutput {
  if (!result.ok) return { type: "error-text", value: result.error };
  if (name === "read_attachment" || name === "read_upload") {
    return attachmentOutput(result.data as AttachmentContent);
  }
  return { type: "text", value: JSON.stringify(result.data) };
}

/** A group of tools a viewer may not be offered (named in the prompt). */
export type CapabilityGap = "projects" | "database" | "servers" | "activity";

/**
 * What buildTools leaves out for this viewer, so the prompt can say what
 * not to offer: no visible project (the code, environment, deploy and issue
 * tools then read nothing), no database tools, no servers, no activity log.
 * Depends only on the viewer, like the tool list itself (prompt cache).
 */
export function capabilityGaps(viewer: AssistantViewer): CapabilityGap[] {
  const gaps: CapabilityGap[] = [];
  if (viewer.projectIds !== "all" && viewer.projectIds.length === 0) {
    gaps.push("projects");
  }
  if (!databaseToolsOffered(viewer)) gaps.push("database");
  if (!dataToolOffered(viewer, "list_servers")) gaps.push("servers");
  if (!dataToolOffered(viewer, "recent_activity")) gaps.push("activity");
  return gaps;
}

/** One read tool as the MCP server registers it. */
export type CatalogEntry = {
  name: ToolName;
  description: string;
  input: z.ZodType;
};

/** Chat-only tools the MCP server never offers. */
const MCP_EXCLUDED = new Set<string>([
  "read_attachment",
  "propose_brd_draft",
  "propose_jira_draft",
]);

/**
 * The auto-mode tools offered to a viewer, for the MCP server: the same
 * names, order and descriptions as buildTools, with executeTool's own
 * validation schemas as inputs (not the strict model-facing ones). Left out:
 * read_upload (no chat), read_attachment (its core reads only attachments
 * ticked on a chat message, so it can never succeed without one) and the
 * draft tools (they write to a chat).
 */
export function autoToolCatalog(viewer: AssistantViewer): CatalogEntry[] {
  return agentReadToolCatalog().filter(({ name }) => {
    if (isDataTool(name)) return dataToolOffered(viewer, name);
    if (isDatabaseTool(name)) return databaseToolsOffered(viewer);
    return true;
  });
}

/**
 * Every read tool of the automatic context agents are offered outside a
 * chat, whoever asks (autoToolCatalog narrows it to a viewer): the action
 * registry defines one read action per entry (lib/actions/areas/read).
 */
export function agentReadToolCatalog(): CatalogEntry[] {
  const own = Object.entries(AUTO_DEFINITIONS)
    .filter(([name]) => !MCP_EXCLUDED.has(name))
    .map(
      ([name, definition]): CatalogEntry => ({
        name: name as ToolName,
        description: definition.description,
        input: AUTO_INPUTS[name as keyof typeof AUTO_INPUTS],
      })
    );
  const data = DATA_TOOL_NAMES.map(
    (name): CatalogEntry => ({
      name,
      description: dataToolDescription(name),
      input: DATA_INPUTS[name] as z.ZodType,
    })
  );
  const database = DATABASE_TOOL_NAMES.map(
    (name): CatalogEntry => ({
      name,
      description: databaseToolDescription(name),
      input: DATABASE_INPUTS[name],
    })
  );
  return [...own, ...data, ...database];
}

/**
 * The chat-only tools (they act on a chat's attachments, uploads and
 * drafts), with executeTool's validation schemas as inputs.
 */
export function chatToolCatalog(): CatalogEntry[] {
  const chat = {
    read_attachment: AUTO_DEFINITIONS.read_attachment,
    read_upload: UPLOAD_DEFINITIONS.read_upload,
    propose_brd_draft: AUTO_DEFINITIONS.propose_brd_draft,
    propose_jira_draft: AUTO_DEFINITIONS.propose_jira_draft,
  };
  return Object.entries(chat).map(
    ([name, definition]): CatalogEntry => ({
      name: name as ToolName,
      description: definition.description,
      input: AUTO_INPUTS[name as keyof typeof AUTO_INPUTS],
    })
  );
}

/**
 * The tools for one turn. Each call runs through `execute` (executeTool by
 * default) and is then passed to `record` for the audit trail; a failing
 * `record` fails the call. `lastToolProviderOptions` go on the last tool only
 * (a prompt-cache breakpoint after the tool definitions).
 */
export function buildTools(
  ctx: ToolContext,
  record: (call: RecordedToolCall) => Promise<void>,
  options: {
    execute?: ToolExecutor;
    lastToolProviderOptions?: ProviderOptions;
    /** The provider's strict-schema budgets per request (strictBudgetFor). */
    strictBudget?: StrictBudget | null;
  } = {}
): ToolSet {
  const execute = options.execute ?? executeTool;
  // The data tools follow the context's own tools, so a pinned context's
  // Stage 2 tools come first and unchanged; which data tools appear depends
  // only on the user's org role (stable across their turns, prompt cache).
  // The database tools come last, for engineer, infra and admin only.
  const entries = [
    ...Object.entries(ctx.mode === "auto" ? AUTO_DEFINITIONS : DEFINITIONS),
    ...Object.entries(UPLOAD_DEFINITIONS),
    ...dataDefinitions(ctx.viewer),
    ...databaseDefinitions(ctx.viewer),
  ] as Array<
    [ToolName, { description: string; inputSchema: FlexibleSchema<unknown> }]
  >;
  const strict = strictTools(entries, options.strictBudget ?? null);
  return Object.fromEntries(
    entries.map(([name, definition], index) => [
      name,
      tool({
        description: definition.description,
        inputSchema: definition.inputSchema as FlexibleSchema<
          Record<string, unknown>
        >,
        strict: strict.has(name),
        ...(index === entries.length - 1 && options.lastToolProviderOptions
          ? { providerOptions: options.lastToolProviderOptions }
          : {}),
        execute: async (input: Record<string, unknown>) => {
          const result = await execute(name, input, ctx);
          await record({
            tool: name,
            input: input ?? {},
            resultMeta: result.meta as Record<string, unknown>,
          });
          return result;
        },
        toModelOutput: ({ output }) =>
          toolModelOutput(name, output as ToolResult<unknown>),
      }),
    ])
  );
}

/** Whether a tool takes any input; strict adds nothing to one that doesn't. */
function takesInput(schema: FlexibleSchema<unknown>): boolean {
  if (schema instanceof z.ZodObject) {
    return Object.keys(schema.shape).length > 0;
  }
  const json = (schema as { jsonSchema?: unknown }).jsonSchema;
  if (json && typeof json === "object" && "properties" in json) {
    return Object.keys(json.properties ?? {}).length > 0;
  }
  return true;
}

type SchemaCounts = { unions: number; optionals: number };

/**
 * The union-typed and optional parameters of a JSON schema, nested objects
 * included. A field that is `anyOf`/`oneOf` or has a type array (nullable)
 * is a union; one missing from `required` is optional.
 */
export function countSchemaParams(schema: unknown): SchemaCounts {
  const counts: SchemaCounts = { unions: 0, optionals: 0 };
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const n = node as {
      properties?: Record<string, unknown>;
      required?: string[];
      items?: unknown;
      anyOf?: unknown[];
      oneOf?: unknown[];
    };
    for (const [name, prop] of Object.entries(n.properties ?? {})) {
      const p = (prop ?? {}) as {
        anyOf?: unknown;
        oneOf?: unknown;
        type?: unknown;
      };
      if (p.anyOf || p.oneOf || Array.isArray(p.type)) counts.unions++;
      if (!n.required?.includes(name)) counts.optionals++;
      walk(prop);
    }
    walk(n.items);
    for (const variant of [...(n.anyOf ?? []), ...(n.oneOf ?? [])]) {
      walk(variant);
    }
  };
  walk(schema);
  return counts;
}

function jsonSchemaOf(schema: FlexibleSchema<unknown>): unknown {
  if (schema instanceof z.ZodType) {
    return z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
  }
  return (schema as { jsonSchema?: unknown }).jsonSchema;
}

/**
 * Tools added after the data tools shipped: they rank last for strict mode,
 * so the older tools keep the strict set they already had.
 */
const STRICT_LAST = new Set<string>([
  "list_commits",
  "get_commit",
  "propose_brd_draft",
  "propose_jira_draft",
]);

/**
 * The tools marked strict: those that take input, the database tools first
 * (their SQL argument matters most), then in offered order, greedily within
 * the provider's budgets (tool count, union-typed and optional parameters
 * across all strict schemas). A tool that would overflow a budget stays
 * non-strict; every input is validated again by executeTool, so it loses only
 * the provider-side schema guarantee. Depends only on the offered set, so it
 * is as stable as the tools for the prompt cache.
 */
function strictTools(
  entries: Array<[ToolName, { inputSchema: FlexibleSchema<unknown> }]>,
  budget: StrictBudget | null
): Set<ToolName> {
  const withInput = entries.filter(([, definition]) =>
    takesInput(definition.inputSchema)
  );
  const ordered = [
    ...withInput.filter(([name]) => isDatabaseTool(name)),
    ...withInput.filter(
      ([name]) => !isDatabaseTool(name) && !STRICT_LAST.has(name)
    ),
    ...withInput.filter(([name]) => STRICT_LAST.has(name)),
  ];
  if (budget === null) return new Set(ordered.map(([name]) => name));
  const strict = new Set<ToolName>();
  let unions = 0;
  let optionals = 0;
  for (const [name, definition] of ordered) {
    const counts = countSchemaParams(jsonSchemaOf(definition.inputSchema));
    if (
      strict.size >= budget.tools ||
      unions + counts.unions > budget.unionParams ||
      optionals + counts.optionals > budget.optionalParams
    ) {
      continue;
    }
    strict.add(name);
    unions += counts.unions;
    optionals += counts.optionals;
  }
  return strict;
}

const line = z.number().int().min(1).nullish();

/**
 * executeTool's own validation, independent of the schemas the model sees
 * (the SDK checks those first): optional inputs may be null or left out, and
 * line numbers start at 1.
 */
const INPUTS = {
  list_files: z.strictObject({ glob: z.string() }),
  search_code: z.strictObject({
    pattern: z.string(),
    regex: z.boolean().nullish(),
    glob: z.string().nullish(),
    ignore_case: z.boolean().nullish(),
  }),
  read_file: z.strictObject({
    path: z.string(),
    start_line: line,
    end_line: line,
  }),
  get_issue: z.strictObject({
    key: z.string(),
    source: z.enum(["menara", "jira"]).nullish(),
  }),
  read_attachment: z.strictObject({
    issue_key: z.string(),
    attachment_id: z.string(),
  }),
  search_knowledge: z.strictObject({ query: z.string() }),
  read_knowledge: z.strictObject({ slug: z.string() }),
  list_commits: z.strictObject({
    component: z.string().nullish(),
    path: z.string().nullish(),
    limit: z.number().int().min(1).nullish(),
  }),
  get_commit: z.strictObject({
    component: z.string().nullish(),
    sha: z.string(),
  }),
  // The stored shapes: the limits and trimming are checked here, not in the
  // strict model-facing schema.
  propose_brd_draft: brdDraftSchema,
  propose_jira_draft: jiraDraftSchema,
  read_upload: z.strictObject({ file_id: z.string() }),
} as const;

/** The automatic context's inputs: the code tools also name the project. */
const AUTO_INPUTS = {
  list_projects: z.strictObject({}),
  list_files: INPUTS.list_files.extend({ project: z.string() }),
  search_code: INPUTS.search_code.extend({ project: z.string() }),
  read_file: INPUTS.read_file.extend({ project: z.string() }),
  get_issue: INPUTS.get_issue,
  read_attachment: INPUTS.read_attachment,
  search_knowledge: INPUTS.search_knowledge,
  read_knowledge: INPUTS.read_knowledge,
  list_commits: INPUTS.list_commits.extend({ project: z.string() }),
  get_commit: INPUTS.get_commit.extend({ project: z.string() }),
  propose_brd_draft: INPUTS.propose_brd_draft,
  propose_jira_draft: INPUTS.propose_jira_draft,
  read_upload: INPUTS.read_upload,
} as const;

export type ToolName =
  | keyof typeof AUTO_INPUTS
  | DataToolName
  | DatabaseToolName;

/** A project as list_projects returns it. */
export type ListedProject = ProjectRef & {
  group: string | null;
  description: string | null;
  components: string[];
};

type BaseToolContext = {
  viewer: AssistantViewer;
  /** The turn's data state (tools/data#createDataTurn). */
  data: DataTurn;
  /** Jira attachments the user ticked on the message being answered. */
  attachments: AttachmentRef[];
  /** Files uploaded with the chat's questions so far (read_upload). */
  uploads: UploadRef[];
  /** The model reads images and PDFs as file parts (providers.ts). */
  nativeFiles: boolean;
  /** The chat the turn belongs to; unset outside a chat (MCP). */
  conversationId?: string;
};

/**
 * What the tools of one turn read. Pinned (a project's branches or an
 * environment): the question's snapshots and sources, resolved up front.
 * Automatic: the code and commit tools name a project, resolved by
 * `snapshotsFor` / `sourcesFor` against the user's visible projects only
 * (loaded once per project per turn).
 */
export type ToolContext =
  | (BaseToolContext & {
      mode: "pinned";
      snaps: SnapshotRef[];
      /** The question's sources, which the commit tools read on Bitbucket. */
      sources: AssistantSource[];
    })
  | (BaseToolContext & {
      mode: "auto";
      snapshotsFor: (
        projectKey: string
      ) => Promise<SnapshotRef[] | { error: "unknown_project" }>;
      sourcesFor: (
        projectKey: string
      ) => Promise<AssistantSource[] | { error: "unknown_project" }>;
      listProjects: () => Promise<ListedProject[]>;
    });

const inputsOf = (ctx: ToolContext) =>
  (ctx.mode === "auto" ? AUTO_INPUTS : INPUTS) as Partial<
    Record<ToolName, z.ZodType>
  >;

function isToolName(
  name: string,
  inputs: Partial<Record<ToolName, z.ZodType>>
): name is Exclude<ToolName, DataToolName | DatabaseToolName> {
  return Object.hasOwn(inputs, name);
}

const orUndefined = <T>(value: T | null | undefined): T | undefined =>
  value ?? undefined;

/**
 * Runs one tool call for the context: unknown or unoffered tools and invalid
 * input come back as a failed result. Unexpected failures (DB down, corrupt
 * snapshot) are caught: the message stays generic so an internal error text
 * never reaches the model.
 */
export async function executeTool(
  name: string,
  input: unknown,
  ctx: ToolContext
): Promise<ToolResult<unknown>> {
  try {
    return await runTool(name, input, ctx);
  } catch (error) {
    // Never the error object: a failed query carries its parameters.
    console.error(`[assistant] tool ${name} failed: ${errorSummary(error)}`);
    return { ok: false, error: `${name} failed unexpectedly`, meta: {} };
  }
}

/**
 * executeTool without the catch: an unexpected failure is thrown to the
 * caller (the agent action runner, lib/actions/areas/read), which logs it.
 */
export async function runTool(
  name: string,
  input: unknown,
  ctx: ToolContext
): Promise<ToolResult<unknown>> {
  if (isDataTool(name)) return runOfferedDataTool(name, input, ctx);
  if (isDatabaseTool(name)) return runOfferedDatabaseTool(name, input, ctx);
  const inputs = inputsOf(ctx);
  if (!isToolName(name, inputs)) {
    return { ok: false, error: `unknown tool: ${name}`, meta: {} };
  }
  const parsed = (inputs[name] as z.ZodType).safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: `invalid input for ${name}: ${z.prettifyError(parsed.error)}`,
      meta: {},
    };
  }
  return run(name, parsed.data, ctx);
}

/** A data tool: only those offered to the viewer (tools/data) run. */
async function runOfferedDataTool(
  name: DataToolName,
  input: unknown,
  ctx: ToolContext
): Promise<ToolResult<unknown>> {
  if (!dataToolOffered(ctx.viewer, name)) {
    return { ok: false, error: `unknown tool: ${name}`, meta: {} };
  }
  const parsed = (DATA_INPUTS[name] as z.ZodType).safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: `invalid input for ${name}: ${z.prettifyError(parsed.error)}`,
      meta: {},
    };
  }
  return runDataTool(name, parsed.data, {
    viewer: ctx.viewer,
    data: ctx.data,
    mode: ctx.mode,
  });
}

/** A database tool: only engineer, infra and admin get to run one. */
async function runOfferedDatabaseTool(
  name: DatabaseToolName,
  input: unknown,
  ctx: ToolContext
): Promise<ToolResult<unknown>> {
  if (!databaseToolsOffered(ctx.viewer)) {
    return { ok: false, error: `unknown tool: ${name}`, meta: {} };
  }
  const parsed = (DATABASE_INPUTS[name] as z.ZodType).safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: `invalid input for ${name}: ${z.prettifyError(parsed.error)}`,
      meta: {},
    };
  }
  return runDatabaseTool(name, parsed.data, {
    viewer: ctx.viewer,
    data: ctx.data,
    mode: ctx.mode,
  });
}

type CodeToolName = "list_files" | "search_code" | "read_file";

function runCode(
  name: CodeToolName,
  data: unknown,
  snaps: SnapshotRef[]
): Promise<ToolResult<unknown>> {
  switch (name) {
    case "list_files": {
      const i = data as z.infer<typeof INPUTS.list_files>;
      return listFiles(snaps, i.glob);
    }
    case "search_code": {
      const i = data as z.infer<typeof INPUTS.search_code>;
      return searchCode(snaps, {
        pattern: i.pattern,
        regex: orUndefined(i.regex),
        glob: orUndefined(i.glob),
        ignoreCase: orUndefined(i.ignore_case),
      });
    }
    case "read_file": {
      const i = data as z.infer<typeof INPUTS.read_file>;
      return readFile(snaps, {
        path: i.path,
        startLine: orUndefined(i.start_line),
        endLine: orUndefined(i.end_line),
      });
    }
  }
}

/**
 * A code tool of the automatic context: only a project the user can see
 * (snapshotsFor checks) is read, and the audit records which project each
 * read belonged to, since paths are relative to it.
 */
async function runProjectCode(
  name: CodeToolName,
  data: unknown,
  ctx: Extract<ToolContext, { mode: "auto" }>
): Promise<ToolResult<unknown>> {
  const { project: given, ...input } = data as { project: string };
  // Keys are stored uppercase; the model may echo one loosely.
  const project = given.trim().toUpperCase();
  const snaps = await ctx.snapshotsFor(project);
  if ("error" in snaps) {
    return {
      ok: false,
      error: unknownProjectError(project, "auto"),
      meta: { project },
    };
  }
  if (snaps.length === 0) {
    return {
      ok: false,
      error: `No source code of project ${project} can be read.`,
      meta: { project },
    };
  }
  const result = await runCode(name, input, snaps);
  return { ...result, meta: { ...result.meta, project } };
}

/**
 * A commit tool: the pinned context's sources, or (automatic) the sources of
 * the named project when the user can see it, recorded in the audit.
 */
async function runHistory(
  name: "list_commits" | "get_commit",
  data: unknown,
  ctx: ToolContext
): Promise<ToolResult<unknown>> {
  const { project: given, ...input } = data as { project?: string };
  let sources: AssistantSource[];
  let project: string | undefined;
  if (ctx.mode === "auto") {
    // Keys are stored uppercase; the model may echo one loosely.
    project = (given ?? "").trim().toUpperCase();
    const found = await ctx.sourcesFor(project);
    if ("error" in found) {
      return {
        ok: false,
        error: unknownProjectError(project, "auto"),
        meta: { project },
      };
    }
    sources = found;
  } else {
    sources = ctx.sources;
  }
  let result: ToolResult<unknown>;
  if (name === "list_commits") {
    const i = input as z.infer<typeof INPUTS.list_commits>;
    result = await listCommitsTool(sources, {
      component: i.component ?? null,
      path: i.path ?? null,
      limit: i.limit ?? null,
    });
  } else {
    const i = input as z.infer<typeof INPUTS.get_commit>;
    result = await getCommitTool(sources, {
      component: i.component ?? null,
      sha: i.sha,
    });
  }
  return project ? { ...result, meta: { ...result.meta, project } } : result;
}

async function run(
  name: Exclude<ToolName, DataToolName | DatabaseToolName>,
  data: unknown,
  ctx: ToolContext
): Promise<ToolResult<unknown>> {
  switch (name) {
    case "list_projects": {
      if (ctx.mode !== "auto") break;
      const projects = await ctx.listProjects();
      return {
        ok: true,
        data: { projects },
        meta: { projectKeys: projects.map((p) => p.key) },
      };
    }
    case "list_files":
    case "search_code":
    case "read_file":
      return ctx.mode === "auto"
        ? runProjectCode(name, data, ctx)
        : runCode(name, data, ctx.snaps);
    case "get_issue": {
      const i = data as z.infer<typeof INPUTS.get_issue>;
      return getIssueTool(
        { viewer: ctx.viewer, data: ctx.data, mode: ctx.mode },
        i.key,
        i.source ?? null
      );
    }
    case "read_attachment": {
      const i = data as z.infer<typeof INPUTS.read_attachment>;
      return readAttachmentTool(ctx.viewer, ctx.attachments, {
        issueKey: i.issue_key,
        attachmentId: i.attachment_id,
      });
    }
    case "search_knowledge": {
      const i = data as z.infer<typeof INPUTS.search_knowledge>;
      return searchKnowledgeTool(ctx.viewer, i.query);
    }
    case "read_knowledge": {
      const i = data as z.infer<typeof INPUTS.read_knowledge>;
      return readKnowledgeTool(ctx.viewer, i.slug);
    }
    case "list_commits":
    case "get_commit":
      return runHistory(name, data, ctx);
    case "propose_brd_draft":
      return proposeDraftTool(ctx, "brd", data as Record<string, unknown>);
    case "propose_jira_draft":
      return proposeDraftTool(ctx, "jira", data as Record<string, unknown>);
    case "read_upload": {
      const i = data as z.infer<typeof INPUTS.read_upload>;
      return readUploadTool(ctx.uploads, ctx.nativeFiles, i.file_id);
    }
  }
  return { ok: false, error: `unknown tool: ${name}`, meta: {} };
}
