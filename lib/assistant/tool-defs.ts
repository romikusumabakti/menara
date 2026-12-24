import type { ToolResultOutput } from "@ai-sdk/provider-utils";
import { type FlexibleSchema, jsonSchema } from "ai";
import { z } from "zod";
import type { AssistantMode } from "@/lib/actions/types";
import { errorSummary } from "@/lib/error-summary";
import { canProject, projectRoleForOrgRole } from "@/lib/permissions";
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
import type { StrictBudget } from "./providers";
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
import { compareCodeTool } from "./tools/compare";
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
  dataToolDescription,
  dataToolInputSchema,
  dataToolOffered,
  isDataTool,
  runDataTool,
} from "./tools/data";
import { unknownProjectError } from "./tools/data-shared";
import { proposeDraftTool } from "./tools/drafts";
import {
  DEFAULT_COMMITS,
  getCommitTool,
  listCommitsTool,
  MAX_COMMIT_FILES,
  MAX_COMMITS,
  MAX_FILE_PATCH_BYTES,
  MAX_LIST_MESSAGE_CHARS,
  MAX_PATCH_BYTES,
} from "./tools/history";
import {
  getIssueTool,
  MAX_ISSUE_COMMENTS,
  MAX_ISSUE_EVENTS,
} from "./tools/issues";
import type { ProjectRef } from "./tools/links";
import {
  createSpreadsheetTool,
  MAX_MADE_FILES,
  MAX_SOURCE_BYTES,
  type SpreadsheetCalls,
} from "./tools/spreadsheets";
import { readUploadTool } from "./tools/uploads";
import type { UploadReading } from "./upload-reader";
import {
  MAX_READ_CHARS_PER_ANSWER,
  MAX_UPLOAD_TEXT_CHARS,
  MiB,
} from "./upload-types";
import {
  componentUnavailable,
  namesVersion,
  type ProjectVersions,
  type VersionInput,
  type VersionResult,
  versionName,
} from "./versions";
import type { AssistantViewer } from "./viewer";
import {
  MAX_NEW_ROWS,
  type Recipe,
  recipeModelSchema,
  recipeSchema,
} from "./workbook-recipe";

/**
 * The tools the model may call, as strict AI SDK tools, and the dispatcher
 * that validates each call's input and runs it for one viewer. Strict mode:
 * every object is closed and lists every property as required; optional
 * inputs are nullable instead.
 */

const str = (description: string) => z.string().describe(description);
const nullable = <T extends z.ZodType>(type: T, description: string) =>
  type.nullable().describe(description);

/** The code tools and list_commits: read another version of the project. */
const versionInput = {
  environment: nullable(
    z.string(),
    'Slug of an environment of the same project, from list_environments (the "uat" of "ACME/uat"), to read the commits it runs; null for the default source. Give at most one of environment and branch.'
  ),
  branch: nullable(
    z.string(),
    "Name of a branch of the project's component repositories, to read its head; null for the default source. Give at most one of environment and branch."
  ),
};

/** One side of compare_code: which version it names. */
const sideInput = (side: "from" | "to") => ({
  [`${side}_environment`]: nullable(
    z.string(),
    `The "${side}" side: slug of an environment of the same project, from list_environments (the "uat" of "ACME/uat"), at the commit it runs. Give at most one of ${side}_environment and ${side}_branch; both null for the default source.`
  ),
  [`${side}_branch`]: nullable(
    z.string(),
    `The "${side}" side: name of a branch of the component's repository, at its head. Give at most one of ${side}_environment and ${side}_branch; both null for the default source.`
  ),
});

const COMPARE_RESULT = `The diff is between the two trees: "added" files and "+" lines are only in "to", "removed" files and "-" lines only in "from". Returns the commit and state of each side ("commit unknown" and "never deployed" mean the head of a branch was read, which may differ from what runs), "identical" (true when both versions are known to hold the same files; false alone does not mean that they differ: read "note"), "totalFiles" (how many files changed: report this number, do not count the list; absent when more may have changed than were read), the changed files with added/removed line counts, and the patch. Files that may hold secrets are withheld: listed with "withheld", never with content; lines holding credentials are redacted. At most ${MAX_COMMIT_FILES} files ("omittedFiles" counts the rest) and ${MAX_FILE_PATCH_BYTES / 1024} KiB of patch per file, ${MAX_PATCH_BYTES / 1024} KiB in all; files past a cap, or whose patch cannot be shown, are marked "truncated". Past a cap, call again with path. "note" says what was not compared or is left out: take it into account. Environment variables set in Menara are not compared (list_variables).`;

/**
 * What the model sees in a pinned context (a project's branches or an
 * environment): names, descriptions and input schemas. As since Stage 2, plus
 * the version inputs (tests/__snapshots__/assistant-tool-defs.test.ts.snap).
 */
const DEFINITIONS = {
  list_files: {
    description: `List file paths in the selected source snapshot (the project branches or an environment's running commits), matching a glob (e.g. "backend/src/**/*.java"). Paths are prefixed with the component key. At most ${MAX_LIST_PATHS} paths, so use a specific glob. Files that may hold secrets are withheld: counted in "withheld" and named (up to ${MAX_WITHHELD_PATHS}) in "withheldPaths", never readable.`,
    inputSchema: z.strictObject({
      glob: str(
        'Glob over component-prefixed paths, as narrow as possible (e.g. "backend/src/**/*Iuran*.java"); avoid "**/*".'
      ),
      ...versionInput,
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
      ...versionInput,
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
      ...versionInput,
    }),
  },
  get_issue: {
    description: `Get one Menara issue for a project the user can see, by its Menara key ("ACME-12") or its Jira key ("KST-123"): status, type, priority, assignee, labels, parent and children, description, the latest ${MAX_ISSUE_COMMENTS} comments and the latest ${MAX_ISSUE_EVENTS} field changes (who changed what, from and to). Both keys can exist; with no source the Menara key is tried first and "otherMatch" names a different issue the Jira key also matches. For issues mirrored from Jira the result has the jiraKey and the attachment list (names, types, sizes only); read_attachment takes that jiraKey. Unknown or invisible keys return not found. Find keys with list_issues.`,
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
      ...versionInput,
    }),
  },
  get_commit: {
    description: `Read one commit of a component's repository by its hash (from list_commits): author name, date, message, the files changed with added/removed line counts, and the patch. Files that may hold secrets are withheld: listed with "withheld", never with content; lines holding credentials are redacted. The patch is at most ${MAX_FILE_PATCH_BYTES / 1024} KiB per file and ${MAX_PATCH_BYTES / 1024} KiB in all; files past a cap, or whose patch cannot be shown, are marked "truncated".`,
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
  compare_code: {
    description: `Compare the code of one component between two versions of the project: two environments, two branches, an environment and a branch, or either of them and the question's own source. Use it for why two environments behave differently, or what one branch has that another does not. ${COMPARE_RESULT}`,
    inputSchema: z.strictObject({
      component: nullable(
        z.string(),
        "Component key; null when path starts with it or there is only one component."
      ),
      ...sideInput("from"),
      ...sideInput("to"),
      path: nullable(
        z.string(),
        'Only differences in this component-prefixed file or folder (e.g. "backend/src/main/resources"); null for the whole component.'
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
          '"Bug" for behavior that differs from what is expected, "Story" for new or changed user-facing behavior, "Task" otherwise.'
        ),
      description: str(
        "Markdown: background, current behavior (with code references), the requested change, open questions."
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
    description: `Read one commit of a component of one project (the project given by key) by its hash (from list_commits): author name, date, message, the files changed with added/removed line counts, and the patch. Files that may hold secrets are withheld: listed with "withheld", never with content; lines holding credentials are redacted. The patch is at most ${MAX_FILE_PATCH_BYTES / 1024} KiB per file and ${MAX_PATCH_BYTES / 1024} KiB in all; files past a cap, or whose patch cannot be shown, are marked "truncated".`,
    inputSchema: z.strictObject({
      project,
      ...DEFINITIONS.get_commit.inputSchema.shape,
    }),
  },
  compare_code: {
    description: `Compare the code of one component between two versions of one project (the project given by key): two environments, two branches, an environment and a branch, or either of them and the project's branches. Use it for why two environments behave differently, or what one branch has that another does not. ${COMPARE_RESULT}`,
    inputSchema: z.strictObject({
      project,
      ...DEFINITIONS.compare_code.inputSchema.shape,
    }),
  },
  propose_brd_draft: DEFINITIONS.propose_brd_draft,
  propose_jira_draft: DEFINITIONS.propose_jira_draft,
} as const;

/**
 * Offered in every context, after the context's own tools: the files the
 * user uploaded with this chat's questions, and new ones made for them.
 */
const FILE_DEFINITIONS = {
  read_upload: {
    description: `Read one file of this chat (files of other chats are refused): one the user uploaded with a question, by the file_id listed with that question, or one made with create_spreadsheet, by the file_id of its result. Images and PDFs are returned as-is when the model can read them; Word documents, workbooks and text files as text, in parts of at most ${MAX_UPLOAD_TEXT_CHARS} characters. A workbook's rows are CSV with their row number in the sheet ("12: a,b,c"), and its first part lists the sheets with their row counts. The last line of a part names the sheet and start to go on with, if any: call again with them and the same columns. At most ${MAX_READ_CHARS_PER_ANSWER} characters of all files per answer: ask for only the columns you need of a long workbook.`,
    inputSchema: z.strictObject({
      file_id: str(
        "The file_id listed with the question's uploaded files, or returned by create_spreadsheet."
      ),
      sheet: nullable(
        z.string(),
        "Workbooks: read only the sheet with this name. Null for all sheets from the first, and for other files."
      ),
      start: nullable(
        z.number(),
        "The row (workbook) or line (other text) to read from, as given by [next: …]. In a workbook a row of the sheet, or of the first sheet when sheet is null. Null for the beginning."
      ),
      columns: nullable(
        z.array(z.string()),
        'Workbooks: the letters of the columns to read, e.g. ["A", "C"], at most 100. Null for all columns, and for other files.'
      ),
    }),
  },
  create_spreadsheet: {
    description: `Make an Excel file (.xlsx) for the user from rows copied out of this chat's workbooks and new rows. Copied rows are exact and keep their formats: copy existing rows by their row numbers from read_upload, never by typing them. The file shows under your answer by itself, to download. At most ${MAX_NEW_ROWS} new rows and about 30,000 characters of new text per call; for more, call again and copy the file made so far. To add more rows to a file you just made, call again with the same filename and copy it: the new file replaces it, and replaced has its file_id (notReplaced when it could not be removed, and still shows: tell the user); another filename makes a second file, and both stay. A copy must keep hidden what read_upload hides: copy such rows with all their columns, and a private key from its first row to its last, or leave them out. At most ${MAX_MADE_FILES} calls that make a file per answer, and ${MAX_SOURCE_BYTES / MiB} MiB of files to copy from per call. The result has the new file's file_id, for read_upload and for copy, and per sheet its rows, the rows copied per source file and the new ones: report these counts, do not count yourself. leftOut names what was not copied: tell the user. No formulas, charts or pivot tables.`,
    inputSchema: recipeModelSchema,
  },
} as const;

/** The tools of a pinned context, in order. */
export const TOOL_NAMES = Object.keys(DEFINITIONS) as ToolName[];

/** One executed tool call, as written to the audit trail. */
export type RecordedToolCall = {
  tool: string;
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

/**
 * Whether the DB client actions (list_tables, query_database, …) are
 * offered to the viewer: database:query in a visible project, or by the
 * org role (as the action registry offers reads, lib/actions/offer).
 */
function dbClientOffered(viewer: AssistantViewer): boolean {
  const statement = { database: ["query"] } as const;
  return (
    Object.values(viewer.scope.projectRoles).some((role) =>
      canProject(role, statement)
    ) || canProject(projectRoleForOrgRole(viewer.orgRole), statement)
  );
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
  if (!dbClientOffered(viewer)) gaps.push("database");
  if (!dataToolOffered(viewer, "list_servers")) gaps.push("servers");
  if (!dataToolOffered(viewer, "recent_activity")) gaps.push("activity");
  return gaps;
}

/**
 * One read tool as the action registry defines it: its validation schema
 * (`input`), and what the Assistant's model is sent (Ruling 13): the strict,
 * described `modelInput`, in the question contexts `modes` (absent: both).
 */
export type CatalogEntry = {
  name: ToolName;
  description: string;
  input: z.ZodType;
  modelInput: FlexibleSchema<unknown>;
  modes?: readonly AssistantMode[];
};

/** The automatic context's own variants: they take the project by key. */
const AUTO_ONLY = new Set<string>([
  "list_projects",
  "list_files",
  "search_code",
  "read_file",
  "list_commits",
  "get_commit",
  "compare_code",
]);

/** The pinned context's variants of the AUTO_ONLY tools (no project key). */
const PINNED_VARIANTS = [
  "list_files",
  "search_code",
  "read_file",
  "list_commits",
  "get_commit",
  "compare_code",
] as const;

/** Chat-only tools the MCP server never offers. */
const MCP_EXCLUDED = new Set<string>([
  "read_attachment",
  "propose_brd_draft",
  "propose_jira_draft",
]);

/**
 * The auto-mode tools offered to a viewer, for the MCP server: the same
 * names, order (but for compare_code, which is not always on) and
 * descriptions as buildTools, with executeTool's own validation schemas as
 * inputs (not the strict model-facing ones). Left out:
 * read_upload and create_spreadsheet (no chat), read_attachment (its core
 * reads only attachments ticked on a chat message, so it can never succeed
 * without one) and the draft tools (they write to a chat).
 */
export function autoToolCatalog(viewer: AssistantViewer): CatalogEntry[] {
  return agentReadToolCatalog().filter(({ name }) => {
    if (isDataTool(name)) return dataToolOffered(viewer, name);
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
        modelInput: definition.inputSchema,
        ...(AUTO_ONLY.has(name) && { modes: ["auto"] as const }),
      })
    );
  const data = DATA_TOOL_NAMES.map(
    (name): CatalogEntry => ({
      name,
      description: dataToolDescription(name),
      input: DATA_INPUTS[name] as z.ZodType,
      modelInput: dataToolInputSchema(name),
    })
  );
  // list_tables and query_database are DB client actions now
  // (lib/actions/areas/db-client), not reads of this catalog.
  return [...own, ...data];
}

/**
 * The pinned context's code and commit tools (a project's branches or an
 * environment's running commits, resolved with the question): the same
 * names as the automatic ones, without the project key.
 */
export function pinnedToolCatalog(): CatalogEntry[] {
  return PINNED_VARIANTS.map(
    (name): CatalogEntry => ({
      name,
      description: DEFINITIONS[name].description,
      input: INPUTS[name],
      modelInput: DEFINITIONS[name].inputSchema,
      modes: ["pinned"],
    })
  );
}

/**
 * The chat-only tools (they act on a chat's attachments, files and
 * drafts), with executeTool's validation schemas as inputs.
 */
export function chatToolCatalog(): CatalogEntry[] {
  const chat = {
    read_attachment: AUTO_DEFINITIONS.read_attachment,
    read_upload: FILE_DEFINITIONS.read_upload,
    create_spreadsheet: FILE_DEFINITIONS.create_spreadsheet,
    propose_brd_draft: AUTO_DEFINITIONS.propose_brd_draft,
    propose_jira_draft: AUTO_DEFINITIONS.propose_jira_draft,
  };
  return Object.entries(chat).map(
    ([name, definition]): CatalogEntry => ({
      name: name as ToolName,
      description: definition.description,
      input: AUTO_INPUTS[name as keyof typeof AUTO_INPUTS],
      modelInput: definition.inputSchema,
    })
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
  "compare_code",
  "propose_brd_draft",
  "propose_jira_draft",
  "create_spreadsheet",
]);

/**
 * The tools marked strict: those that take input, in offered order (the
 * last-added tools last), greedily within
 * the provider's budgets (tool count, union-typed and optional parameters
 * across all strict schemas). A tool that would overflow a budget stays
 * non-strict; every input is validated again by executeTool, so it loses only
 * the provider-side schema guarantee. Depends only on the offered set, so it
 * is as stable as the tools for the prompt cache.
 */
export function strictTools(
  entries: Array<[string, { inputSchema: FlexibleSchema<unknown> }]>,
  budget: StrictBudget | null
): Set<string> {
  const withInput = entries.filter(([, definition]) =>
    takesInput(definition.inputSchema)
  );
  const ordered = [
    ...withInput.filter(([name]) => !STRICT_LAST.has(name)),
    ...withInput.filter(([name]) => STRICT_LAST.has(name)),
  ];
  if (budget === null) return new Set(ordered.map(([name]) => name));
  const strict = new Set<string>();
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
 * The inputs that name a version, as MCP clients see them (the model gets
 * versionInput and sideInput): `lead` starts both descriptions, `rule` ends
 * them.
 */
const versionFields = (lead: string, rule: string) => ({
  environment: z
    .string()
    .nullish()
    .describe(
      `${lead}Slug of an environment of the same project, from list_environments (the "uat" of "ACME/uat"; the whole reference works too), at the commits it runs. ${rule}`
    ),
  branch: z
    .string()
    .nullish()
    .describe(
      `${lead}Exact name of a branch in the project's component repositories, at its head. ${rule}`
    ),
});
const VERSION_RULE =
  "Optional: leave both out for the project's own branches; a call with both environment and branch is refused.";
const version = versionFields("", VERSION_RULE);
const sideFields = (side: "from" | "to") =>
  versionFields(
    `The "${side}" side. `,
    `Leave both out for the project's own branches (one side at most); a call with both ${side}_environment and ${side}_branch is refused.`
  );
const fromSide = sideFields("from");
const toSide = sideFields("to");

/**
 * executeTool's own validation, independent of the schemas the model sees
 * (the SDK checks those first): optional inputs may be null or left out, and
 * line numbers start at 1.
 */
const INPUTS = {
  list_files: z.strictObject({ glob: z.string(), ...version }),
  search_code: z.strictObject({
    pattern: z.string(),
    regex: z.boolean().nullish(),
    glob: z.string().nullish(),
    ignore_case: z.boolean().nullish(),
    ...version,
  }),
  read_file: z.strictObject({
    path: z.string(),
    start_line: line,
    end_line: line,
    ...version,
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
    ...version,
  }),
  get_commit: z.strictObject({
    component: z.string().nullish(),
    sha: z.string(),
  }),
  compare_code: z.strictObject({
    component: z.string().nullish(),
    from_environment: fromSide.environment,
    from_branch: fromSide.branch,
    to_environment: toSide.environment,
    to_branch: toSide.branch,
    path: z.string().nullish(),
  }),
  // The stored shapes: the limits and trimming are checked here, not in the
  // strict model-facing schema.
  propose_brd_draft: brdDraftSchema,
  propose_jira_draft: jiraDraftSchema,
  // Checked by the tool: images and native PDFs ignore all but the file_id.
  read_upload: z.strictObject({
    file_id: z.string(),
    sheet: z.string().nullish(),
    start: z.number().nullish(),
    columns: z.array(z.string()).nullish(),
  }),
  create_spreadsheet: recipeSchema,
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
  compare_code: INPUTS.compare_code.extend({ project: z.string() }),
  propose_brd_draft: INPUTS.propose_brd_draft,
  propose_jira_draft: INPUTS.propose_jira_draft,
  read_upload: INPUTS.read_upload,
  create_spreadsheet: INPUTS.create_spreadsheet,
} as const;

export type ToolName = keyof typeof AUTO_INPUTS | DataToolName;

/** A project as list_projects returns it. */
export type ListedProject = ProjectRef & {
  group: string | null;
  description: string | null;
  hasSources: boolean;
  components: string[];
};

type BaseToolContext = {
  viewer: AssistantViewer;
  /** The turn's data state (tools/data#createDataTurn). */
  data: DataTurn;
  /** Jira attachments the user ticked on the message being answered. */
  attachments: AttachmentRef[];
  /**
   * The chat's files so far (read_upload, create_spreadsheet): uploaded with
   * its questions, or made in it. One made in this turn is added.
   */
  uploads: UploadRef[];
  /** The model reads images and PDFs as file parts (providers.ts). */
  nativeFiles: boolean;
  /** What read_upload gave the model in this turn, and the files' text. */
  reading: UploadReading;
  /** Ids of the files made in this answer that still exist. */
  made: Set<string>;
  /** The turn's create_spreadsheet calls. */
  making: SpreadsheetCalls;
  /** The chat the turn belongs to; unset outside a chat (MCP). */
  conversationId?: string;
  /** The answer the turn writes; unset outside a chat (MCP). */
  messageId?: string;
  /** Aborts when the turn is stopped; unset outside a chat (MCP). */
  signal?: AbortSignal;
};

/**
 * What the tools of one turn read. Pinned (a project's branches or an
 * environment): the question's snapshots and sources, resolved up front.
 * Automatic: the code and commit tools name a project, resolved by
 * `snapshotsFor` / `sourcesFor` against the user's visible projects only
 * (loaded once per project per turn). `versions` / `versionsFor` read another
 * environment or branch of the same project (lib/assistant/versions).
 */
export type ToolContext =
  | (BaseToolContext & {
      mode: "pinned";
      snaps: SnapshotRef[];
      /** The question's sources, which the commit tools read on Bitbucket. */
      sources: AssistantSource[];
      versions: ProjectVersions;
    })
  | (BaseToolContext & {
      mode: "auto";
      snapshotsFor: (
        projectKey: string
      ) => Promise<
        | SnapshotRef[]
        | { error: "unknown_project" }
        | { error: "version_limit"; message: string }
      >;
      sourcesFor: (
        projectKey: string
      ) => Promise<AssistantSource[] | { error: "unknown_project" }>;
      versionsFor: (
        projectKey: string
      ) => ProjectVersions | { error: "unknown_project" };
      listProjects: () => Promise<ListedProject[]>;
    });

const inputsOf = (ctx: ToolContext) =>
  (ctx.mode === "auto" ? AUTO_INPUTS : INPUTS) as Partial<
    Record<ToolName, z.ZodType>
  >;

function isToolName(
  name: string,
  inputs: Partial<Record<ToolName, z.ZodType>>
): name is Exclude<ToolName, DataToolName> {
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

// Keys are stored uppercase; the model may echo one loosely.
const projectKeyOf = (given: string | undefined) =>
  (given ?? "").trim().toUpperCase();

/** Long enough that two real branch names stay apart. */
const AUDIT_VERSION_CHARS = 255;

/**
 * A text the model wrote, cut for the audit. Never inside a surrogate pair:
 * jsonb refuses a lone surrogate, and a failed audit ends the turn.
 */
export const auditText = (text: string, maxChars: number): string =>
  text.slice(0, maxChars).replace(/[\ud800-\udbff]$/, "");

/**
 * A tool call that names another environment or branch: `load` resolves it
 * within the question's project, or (automatic) the named project when the
 * user can see it, and `read` runs the tool on it. The result and the audit
 * name the version, the audit at most AUDIT_VERSION_CHARS of it.
 */
async function runVersion<T>(
  given: VersionInput & { project?: string },
  component: string | null | undefined,
  ctx: ToolContext,
  load: (versions: ProjectVersions) => Promise<VersionResult<T>>,
  read: (value: T) => Promise<ToolResult<unknown>>
): Promise<ToolResult<unknown>> {
  const project = ctx.mode === "auto" ? projectKeyOf(given.project) : undefined;
  const named = versionName(given);
  const audited = (version: string) => auditText(version, AUDIT_VERSION_CHARS);
  const meta = {
    ...(project !== undefined && { project }),
    ...(named && { version: audited(named) }),
  };
  const versions =
    ctx.mode === "auto" ? ctx.versionsFor(project ?? "") : ctx.versions;
  if ("error" in versions) {
    return {
      ok: false,
      error: unknownProjectError(project ?? "", "auto"),
      meta,
    };
  }
  const found = await load(versions);
  if (!found.ok) return { ok: false, error: found.error, meta };
  const { value, label } = found;
  const version = label.environment ?? label.branch ?? named;
  const missing = component ? componentUnavailable(label, component) : null;
  const result: ToolResult<unknown> = missing
    ? { ok: false, error: missing, meta: {} }
    : await read(value);
  const withVersion = {
    ...result.meta,
    ...meta,
    ...(version && { version: audited(version) }),
  };
  return result.ok
    ? {
        ok: true,
        data: { ...(result.data as object), version: label },
        meta: withVersion,
      }
    : { ...result, meta: withVersion };
}

/** The component a component-prefixed path starts with. */
const componentOf = (path: string | null | undefined) =>
  path?.trim().split("/")[0];

/** A code tool on another environment or branch. */
function runVersionCode(
  name: CodeToolName,
  data: VersionInput & { project?: string; path?: string },
  ctx: ToolContext
): Promise<ToolResult<unknown>> {
  return runVersion(
    data,
    name === "read_file" ? componentOf(data.path) : null,
    ctx,
    (versions) => versions.snapshots(data),
    (snaps) => runCode(name, data, snaps)
  );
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
  const project = projectKeyOf(given);
  const snaps = await ctx.snapshotsFor(project);
  if ("error" in snaps) {
    return {
      ok: false,
      error:
        snaps.error === "version_limit"
          ? snaps.message
          : unknownProjectError(project, "auto"),
      meta: { project },
    };
  }
  if (snaps.length === 0) {
    // No snapshot: either there is nothing to download, or every one failed.
    const sources = await ctx.sourcesFor(project);
    const registered = !("error" in sources) && sources.length > 0;
    return {
      ok: false,
      error: registered
        ? `The source code of project ${project} could not be downloaded. Try again later.`
        : `Project ${project} has no source code registered in Menara. An engineer can add it in the project's settings, under Sources.`,
      meta: { project },
    };
  }
  const result = await runCode(name, input, snaps);
  return { ...result, meta: { ...result.meta, project } };
}

function runListCommits(
  data: unknown,
  sources: AssistantSource[]
): Promise<ToolResult<unknown>> {
  const i = data as z.infer<typeof INPUTS.list_commits>;
  return listCommitsTool(sources, {
    component: i.component ?? null,
    path: i.path ?? null,
    limit: i.limit ?? null,
  });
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
    project = projectKeyOf(given);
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
    result = await runListCommits(input, sources);
  } else {
    const i = input as z.infer<typeof INPUTS.get_commit>;
    result = await getCommitTool(sources, {
      component: i.component ?? null,
      sha: i.sha,
    });
  }
  return project ? { ...result, meta: { ...result.meta, project } } : result;
}

/** Two versions of the pinned project, or (automatic) of the one named. */
async function runCompare(
  data: unknown,
  ctx: ToolContext
): Promise<ToolResult<unknown>> {
  const { project: given, ...i } = data as z.infer<
    typeof INPUTS.compare_code
  > & { project?: string };
  const project = ctx.mode === "auto" ? projectKeyOf(given) : undefined;
  const versions =
    ctx.mode === "auto" ? ctx.versionsFor(project ?? "") : ctx.versions;
  const meta = project === undefined ? {} : { project };
  if ("error" in versions) {
    return {
      ok: false,
      error: unknownProjectError(project ?? "", "auto"),
      meta,
    };
  }
  const result = await compareCodeTool(versions, {
    component: i.component ?? null,
    from: { environment: i.from_environment, branch: i.from_branch },
    to: { environment: i.to_environment, branch: i.to_branch },
    path: i.path ?? null,
  });
  return { ...result, meta: { ...result.meta, ...meta } };
}

async function run(
  name: Exclude<ToolName, DataToolName>,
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
      if (namesVersion(data as VersionInput)) {
        return runVersionCode(name, data as VersionInput, ctx);
      }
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
      return readAttachmentTool(
        ctx.viewer,
        ctx.attachments,
        { issueKey: i.issue_key, attachmentId: i.attachment_id },
        ctx.signal
      );
    }
    case "search_knowledge": {
      const i = data as z.infer<typeof INPUTS.search_knowledge>;
      return searchKnowledgeTool(ctx.viewer, i.query);
    }
    case "read_knowledge": {
      const i = data as z.infer<typeof INPUTS.read_knowledge>;
      return readKnowledgeTool(ctx.viewer, i.slug);
    }
    case "list_commits": {
      const i = data as z.infer<typeof INPUTS.list_commits>;
      if (!namesVersion(i)) return runHistory(name, data, ctx);
      return runVersion(
        i,
        i.component?.trim() || componentOf(i.path),
        ctx,
        (versions) => versions.sources(i),
        (sources) => runListCommits(i, sources)
      );
    }
    case "get_commit":
      return runHistory(name, data, ctx);
    case "compare_code":
      return runCompare(data, ctx);
    case "propose_brd_draft":
      return proposeDraftTool(ctx, "brd", data as Record<string, unknown>);
    case "propose_jira_draft":
      return proposeDraftTool(ctx, "jira", data as Record<string, unknown>);
    case "read_upload": {
      const i = data as z.infer<typeof INPUTS.read_upload>;
      return readUploadTool(ctx, {
        file_id: i.file_id,
        // A blank name stands for none.
        sheet: i.sheet?.trim() ? i.sheet : null,
        start: i.start ?? null,
        columns: i.columns ?? null,
      });
    }
    case "create_spreadsheet":
      return createSpreadsheetTool(ctx, data as Recipe);
  }
  return { ok: false, error: `unknown tool: ${name}`, meta: {} };
}
