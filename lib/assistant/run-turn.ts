import {
  APICallError,
  type ContentPart,
  type LanguageModel,
  type LanguageModelUsage,
  LoadAPIKeyError,
  type ModelMessage,
  RetryError,
  StreamProviderError,
  type SystemModelMessage,
  stepCountIs,
  streamText,
  ToolChoiceViolationError,
  type ToolSet,
  type UIMessageChunk,
  UnsupportedFunctionalityError,
} from "ai";
import type { AccessScope } from "@/lib/access-scope";
import { requestAgentApproval } from "@/lib/actions/run-agent";
import { errorSummary } from "@/lib/error-summary";
import { getBranding } from "@/lib/instance-branding";
import {
  assistantCaller,
  buildAssistantTools,
  consumeAssistantWrite,
} from "./action-tools";
import { settleDecidedApprovals } from "./approval-turns";
import { type AttachmentRef, parseAttachmentRefs } from "./attachment-refs";
import { projectAccess } from "./auto-context";
import { type AssistantRuntime, loadAssistantRuntime } from "./client";
import type { UploadSummary } from "./file-store";
import { CHARS_PER_TOKEN, estimateUsage } from "./pricing";
import { resolveProjectSources as defaultResolveProjectSources } from "./project-sources";
import {
  cacheControlFor,
  defersTools,
  isDeferredTool,
  outputTokenLimitFor,
  type ProviderOptions,
  providerOptionsFor,
  readsFilesNatively,
  strictBudgetFor,
} from "./providers";
import {
  branchHead as defaultBranchHead,
  ensureSnapshot as defaultEnsureSnapshot,
  type Snapshot,
} from "./snapshot";
import {
  type AssistantSource,
  loadProjectEnvironments as defaultLoadEnvironments,
  resolveEnvironmentSources as defaultResolveSources,
  type ProjectEnvironment,
} from "./sources";
import type { StoredSubject } from "./subject";
import { screenSubjects } from "./subject-resolver";
import {
  buildSourceNote,
  buildSystemPrompt,
  buildVolatileSystemNote,
  type PromptSource,
  type QuestionSource,
  questionContextLabel,
  type ScreenSubject,
  subjectNote,
} from "./system-prompt";
import { generateConversationTitle } from "./title";
import {
  auditText,
  capabilityGaps,
  type ToolContext,
  type ToolExecutor,
} from "./tool-defs";
import type { SnapshotRef } from "./tools/code";
import { createDataTurn, type DataCores } from "./tools/data";
import { projectRef } from "./tools/links";
import {
  createSpreadsheetCalls,
  spreadsheetFilename,
} from "./tools/spreadsheets";
import {
  adaptFoundTools,
  continuationMessages,
  type PendingTurn,
  REFUSED_APPROVAL_PREFIX,
  referencedTools,
  type TurnApproval,
  withApprovalIds,
} from "./turn-approvals";
import { type AnswerMetadata, TurnRecorder } from "./turn-parts";
import {
  claimMessage,
  finishMessage,
  loadTurn,
  recordToolCall,
  releaseStream,
  saveEndedParts,
  saveParts,
  saveSources,
  type TurnContext,
  type TurnHistoryMessage,
} from "./turn-store";
import { publishTurnStream } from "./turn-stream";
import { createUploadReading } from "./upload-reader";
import { recordUsage, reportedUsage, spentTodayUsd } from "./usage";
import {
  projectVersions,
  snapshotSources,
  sourceLog,
  storedSource,
} from "./versions";
import {
  type AssistantViewer,
  loadAssistantViewer,
  loadProjectEntries,
  type ProjectEntry,
  viewerSees,
  visibleProjects,
} from "./viewer";
import {
  maskWriteOnly,
  sealPendingTurn,
  unsealPendingTurn,
} from "./write-only";

/**
 * Model requests (steps) per turn. The last one is sent with tool choice
 * none and STEP_LIMIT_NOTE, so it answers with what the tools found so far.
 */
export const MAX_ITERATIONS = 25;
/** Sent after the tool results that precede the last allowed request. */
export const STEP_LIMIT_NOTE =
  "Batas langkah tercapai — jawab sekarang dengan temuan yang ada";
/**
 * Sent before the one final tool-choice-none request made when the daily
 * cap is reached mid-turn, so the user still gets an answer for what was spent.
 */
export const DAILY_CAP_NOTE =
  "Batas harian tercapai — jawab sekarang dengan temuan yang ada";
/**
 * Streamed parts are written to Postgres at most this often between step
 * boundaries (and always at a step's end and before the finish).
 */
export const FLUSH_INTERVAL_MS = 400;

export type AssistantErrorCode =
  | "assistant.not_configured"
  | "assistant.daily_cap_reached"
  | "assistant.credit_exhausted"
  | "assistant.unavailable"
  | "assistant.refused"
  | "assistant.too_many_steps"
  | "assistant.interrupted"
  | "assistant.nothing_to_draft"
  | "assistant.model_no_tools"
  | "assistant.model_no_drafts"
  | "assistant.environment_gone"
  | "assistant.context_gone"
  | "assistant.failed";

export type RunTurnDeps = {
  /** Replaces the runtime's model (tests inject a mock). */
  model?: LanguageModel;
  now?: () => Date;
  loadRuntime?: () => Promise<AssistantRuntime | null>;
  /** The running sources of an environment. */
  resolveSources?: (environmentId: string) => Promise<AssistantSource[]>;
  /** The project branches. */
  resolveProjectSources?: (projectId: string) => Promise<AssistantSource[]>;
  /** A project's environments, for a question that names another one. */
  loadEnvironments?: (projectId: string) => Promise<ProjectEnvironment[]>;
  /** The head commit of a source's branch. */
  branchHead?: (source: AssistantSource) => Promise<string>;
  ensureSnapshot?: (source: AssistantSource) => Promise<Snapshot>;
  /** Every project (an automatic question filters them by the viewer). */
  loadProjects?: () => Promise<ProjectEntry[]>;
  loadViewer?: (userId: string) => Promise<AssistantViewer>;
  /** What each question may still say was on screen (subject-resolver). */
  loadSubjects?: (
    scope: AccessScope,
    subjects: readonly (StoredSubject | null)[]
  ) => Promise<(ScreenSubject | null)[]>;
  /** The user's spend on the current quota day (USD). */
  spentToday?: (userId: string, now: Date) => Promise<number>;
  executeTool?: ToolExecutor;
  /** Replaces the data tools' service cores (tests). */
  dataCores?: Partial<DataCores>;
  /** The data tools' status probe wall-clock bound (tests). */
  probeTimeoutMs?: number;
  /** The auto title, asked for after a done answer (lib/assistant/title.ts). */
  generateTitle?: (conversationId: string) => Promise<unknown>;
  /**
   * Publishes the answer's UI message chunks, written as the turn records
   * them and closed when it ends (default: the resumable stream on Valkey,
   * lib/assistant/turn-stream.ts). Never awaited: a failure is logged.
   */
  publishStream?: (
    messageId: string,
    chunks: ReadableStream<UIMessageChunk>
  ) => Promise<void>;
};

/**
 * The turn's UI message chunks as a stream: written as the recorder makes
 * them, closed once. Writes after the close (or after the reader canceled)
 * are dropped.
 */
function chunkChannel() {
  let controller: ReadableStreamDefaultController<UIMessageChunk> | undefined;
  let open = true;
  const stream = new ReadableStream<UIMessageChunk>({
    start(c) {
      controller = c;
    },
    cancel() {
      open = false;
    },
  });
  return {
    stream,
    write(chunks: UIMessageChunk[]) {
      if (!open) return;
      for (const chunk of chunks) controller?.enqueue(chunk);
    },
    close() {
      if (!open) return;
      open = false;
      controller?.close();
    },
  };
}

/** A turn- or request-level failure carrying its stable code. */
export class TurnError extends Error {
  constructor(readonly code: AssistantErrorCode) {
    super(code);
    this.name = "TurnError";
  }
}

/** The status and text of a failed provider call, if it was one. */
function providerFailureOf(
  error: unknown
): { status: number | undefined; text: string; retryable: boolean } | null {
  if (APICallError.isInstance(error)) {
    // No status: the request never got a response (connection, DNS, reset).
    return {
      status: error.statusCode,
      text: `${error.message} ${error.responseBody ?? ""}`,
      retryable: error.statusCode === undefined || error.isRetryable,
    };
  }
  if (StreamProviderError.isInstance(error)) {
    // An error event after the response stream started.
    return {
      status: error.statusCode,
      text: `${error.message} ${error.type ?? ""} ${error.code ?? ""}`,
      retryable: error.isRetryable,
    };
  }
  return null;
}

const MENTIONS_BILLING = /credit|billing|quota/i;
// A 429 is a rate limit unless it names an exhausted balance or a daily quota;
// per-minute quotas ("… quota … Please retry in 30s") stay transient.
const EXHAUSTED_BALANCE = /insufficient_quota|credit balance|PerDay/i;
const TRANSIENT_LIMIT = /retry|per.?minute|PerMinute/i;
const MENTIONS_API_KEY = /api[_ ]?key/i;
const TOOLS_FUNCTIONALITY = /tool|function/i;
const STRUCTURED_FUNCTIONALITY = /response.?format|structured|json/i;
// A structured-output (draft) request the model or endpoint cannot serve.
const NO_STRUCTURED_SUPPORT =
  /(response_format|json_schema|json mode|structured outputs?)\b[^.]*\b(is |are )?(not supported|unsupported)|does not support (response_format|json_schema|json mode|structured outputs?)/i;
const NO_TOOL_SUPPORT =
  /does not support (tools|tool use|tool calling|function calling)|(tools?|tool use|tool calling|function calling) (are|is) not supported/i;

/**
 * Set once a write finds the answer gone: the user deleted its chat or stopped
 * the answer mid-turn. Aborts the model request; the turn then ends without
 * another write, error or log (usage already spent is still recorded; the
 * request cut off by the abort is estimated).
 */
class TurnStop {
  readonly controller = new AbortController();
  gone = false;

  /** Passes `found` through; false marks the turn gone. */
  check(found: boolean): boolean {
    if (!found && !this.gone) {
      this.gone = true;
      this.controller.abort();
    }
    return found;
  }
}

/** No usage reported: `meter` then estimates from the characters. */
const EMPTY_USAGE = {
  inputTokens: undefined,
  outputTokens: undefined,
  totalTokens: undefined,
  inputTokenDetails: {
    noCacheTokens: undefined,
    cacheReadTokens: undefined,
    cacheWriteTokens: undefined,
  },
  outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
} satisfies LanguageModelUsage;

/**
 * Where the error happened. Only a draft asks for structured output, so only
 * there does a structured-output error mean the model cannot write drafts.
 */
export type ErrorPhase = "turn" | "draft";

/**
 * Maps an error thrown by the SDK (or the loop, or a draft) to the stable
 * error code.
 */
export function classifyError(
  error: unknown,
  { phase = "turn" }: { phase?: ErrorPhase } = {}
): AssistantErrorCode {
  if (error instanceof TurnError) return error.code;
  if (RetryError.isInstance(error)) {
    return classifyError(error.lastError, { phase });
  }
  if (LoadAPIKeyError.isInstance(error)) return "assistant.not_configured";
  if (UnsupportedFunctionalityError.isInstance(error)) {
    if (
      phase === "draft" &&
      STRUCTURED_FUNCTIONALITY.test(error.functionality)
    ) {
      return "assistant.model_no_drafts";
    }
    return TOOLS_FUNCTIONALITY.test(error.functionality)
      ? "assistant.model_no_tools"
      : "assistant.failed";
  }
  const failure = providerFailureOf(error);
  if (!failure) return "assistant.failed";
  const { status, text } = failure;
  if (status === 401 || status === 403) return "assistant.not_configured";
  if (
    status === 402 ||
    (status === 400 && MENTIONS_BILLING.test(text)) ||
    (status === 429 &&
      EXHAUSTED_BALANCE.test(text) &&
      !TRANSIENT_LIMIT.test(text))
  ) {
    return "assistant.credit_exhausted";
  }
  if (status === 400 && MENTIONS_API_KEY.test(text)) {
    return "assistant.not_configured";
  }
  if (status === 400 && NO_TOOL_SUPPORT.test(text)) {
    return "assistant.model_no_tools";
  }
  if (phase === "draft" && status === 400 && NO_STRUCTURED_SUPPORT.test(text)) {
    return "assistant.model_no_drafts";
  }
  if (status === undefined) {
    return failure.retryable ? "assistant.unavailable" : "assistant.failed";
  }
  if (status === 429 || status >= 500) return "assistant.unavailable";
  return "assistant.failed";
}

const CHANGED_THINKING_PREFIX = /bound to a different conversation/i;

/**
 * Whether a provider that binds thinking to what precedes it (system prompt,
 * tools, messages) refused the request because that changed for a replayed
 * thinking block.
 */
export function isThinkingPrefixError(error: unknown): boolean {
  if (RetryError.isInstance(error)) {
    return isThinkingPrefixError(error.lastError);
  }
  const failure = providerFailureOf(error);
  return failure?.status === 400 && CHANGED_THINKING_PREFIX.test(failure.text);
}

/**
 * The files uploaded with a question, for the model to read with
 * read_upload. Each question keeps its own list, so the replayed history
 * stays the same from turn to turn (prompt cache).
 */
export function uploadsNote(files: readonly UploadSummary[]): string {
  if (files.length === 0) return "";
  return `\n\n(Files uploaded with this question, readable with read_upload:\n${fileLines(files)})`;
}

/**
 * The files made by the answers between the question before and this one,
 * after its own uploads. It stays with this question like they do; the
 * answers themselves do not repeat it.
 */
export function madeFilesNote(files: readonly UploadSummary[]): string {
  if (files.length === 0) return "";
  return `\n\n(Files you made in the answer before this question, usable in read_upload and create_spreadsheet:\n${fileLines(files)})`;
}

const fileLines = (files: readonly UploadSummary[]) =>
  files
    .map(
      (f) =>
        `- file_id ${f.id}: ${f.filename} (${f.mediaType}, ${f.size} bytes)`
    )
    .join("\n");

const STOPPED_CODE = "assistant.stopped";
/** Added to a stopped answer's partial text in the history. */
const STOPPED_MARKER =
  "\n\n(Stopped by the user before the answer was finished.)";

/** An earlier answer as history: its text, or nothing without any. */
function answerMessages(m: TurnHistoryMessage): ModelMessage[] {
  if (
    m.status !== "done" &&
    m.status !== "failed" &&
    m.status !== "awaiting_approval"
  ) {
    return [];
  }
  if (m.content.trim() === "") return [];
  return [
    {
      role: "assistant",
      content:
        m.errorCode === STOPPED_CODE
          ? `${m.content}${STOPPED_MARKER}`
          : m.content,
    },
  ];
}

/**
 * What follows the question before the model answers it: nothing, unless a
 * retry replaced only the answer after an approval. Then it is the text of
 * the part before it and a note with the files that part made, since a
 * request may not end with an assistant message. The note also covers actions
 * whose results were discarded with the rest, so it comes after a part without
 * text and files too. If this answer pauses too, its pending turn starts with
 * these messages, so its continuation replays them.
 */
function keptMessages(turn: TurnContext): ModelMessage[] {
  const kept = keptParts(turn);
  if (kept.length === 0) return [];
  const texts = kept.flatMap(answerMessages);
  const files = kept.flatMap((m) => m.files);
  const again =
    texts.length > 0 || files.length > 0
      ? "The rest of your answer to this question was discarded. Answer the question again, going on from what was kept of it."
      : "Your answer to this question was discarded. Answer the question again.";
  const list =
    files.length > 0
      ? `\nFiles you already made for this question, usable in read_upload and create_spreadsheet:\n${fileLines(files)}`
      : "";
  return [
    ...texts,
    {
      role: "user",
      content: `(${again} Actions the user already approved may have run: check their result before you ask for them again.${list})`,
    },
  ];
}

/** The parts of the running answer before it: up to an approval. */
const keptParts = (turn: TurnContext) =>
  turn.history.slice(lastQuestionIndex(turn) + 1);

const lastQuestionIndex = ({ history }: TurnContext) =>
  history.findLastIndex((m) => m.role === "user");

/**
 * Prior messages as plain text turns. Failed assistant messages without any
 * text and unfinished ones are skipped; consecutive same-role turns are fine
 * (the API merges them). Each earlier question starts with the short label of
 * the source it asked about; the question being answered carries
 * `sourceNote` as its first part instead. So nothing before that question
 * depends on its source, and the cached history holds across source switches.
 * `subjects` holds what was on screen for each message of the history, by
 * index, as far as the user may still open it.
 */
export function buildHistory(
  turn: TurnContext,
  sourceNote: string,
  subjects: readonly (ScreenSubject | null)[] = []
): ModelMessage[] {
  const messages: ModelMessage[] = [];
  const lastUserIndex = lastQuestionIndex(turn);
  const ticked = parseAttachmentRefs(turn.attachmentIds);
  // Of every answer since the last question, one without text included.
  let made: UploadSummary[] = [];
  turn.history.slice(0, lastUserIndex + 1).forEach((m, index) => {
    if (m.role === "assistant") {
      made.push(...m.files);
      messages.push(...answerMessages(m));
      return;
    }
    const files = uploadsNote(m.files) + madeFilesNote(made);
    made = [];
    if (index !== lastUserIndex) {
      messages.push({
        role: "user",
        content: `${questionContextLabel(m.context, subjects[index])}\n${m.content}${files}`,
      });
      return;
    }
    const subject = subjects[index];
    let text = m.content + files;
    if (ticked.length > 0) {
      const list = ticked
        .map(
          (a) => `- issue_key ${a.issueKey}, attachment_id ${a.attachmentId}`
        )
        .join("\n");
      text += `\n\n(Attachments ticked for this question, readable with read_attachment:\n${list})`;
    }
    messages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: subject
            ? `${sourceNote}\n\n${subjectNote(subject)}`
            : sourceNote,
        },
        { type: "text", text },
      ],
    });
  });
  // A continuation replays what was said after the question from its own
  // state (tool calls and results included), not from the rows.
  messages.push(
    ...(turn.continuation
      ? continuationMessages(turn.continuation)
      : keptMessages(turn))
  );
  return messages;
}

type ResolvedSources = QuestionSources & {
  prompt: PromptSource[];
  snaps: SnapshotRef[];
};

/**
 * The question, the sources read up front (pinned; an automatic question
 * reads lazily) and the projects the viewer can see.
 */
type QuestionSources = {
  question: QuestionSource;
  /** The pinned project; null for an automatic question. */
  pinned: { id: string; key: string; environmentId?: string } | null;
  sources: AssistantSource[];
  projects: ProjectEntry[];
};

type SourceDeps = Required<
  Pick<
    RunTurnDeps,
    | "resolveSources"
    | "resolveProjectSources"
    | "loadEnvironments"
    | "branchHead"
    | "ensureSnapshot"
    | "loadProjects"
  >
>;

/** The key and link of the project a pinned question names. */
function pinnedProject(projects: ProjectEntry[], projectId: string) {
  const project = projects.find((p) => p.id === projectId);
  if (!project) throw new TurnError("assistant.context_gone");
  const { key, url } = projectRef(project);
  return { projectKey: key, projectUrl: url };
}

/**
 * The source the turn's question asked about, from its user message: the
 * running commits of its environment, the branches of its project, or
 * nothing up front for an automatic question. The pinned project is checked
 * against the user's access again, as at send time: a question whose project
 * the user lost since, or whose project or environment was deleted, cannot
 * be answered as asked.
 */
async function resolveQuestionSources(
  turn: TurnContext,
  viewer: AssistantViewer,
  deps: SourceDeps
): Promise<QuestionSources> {
  const { context } = turn;
  if (context.kind === "gone") {
    throw new TurnError(
      context.of === "environment"
        ? "assistant.environment_gone"
        : "assistant.context_gone"
    );
  }
  if (context.kind !== "auto" && !viewerSees(viewer, context.projectId)) {
    throw new TurnError("assistant.context_gone");
  }
  const projects = visibleProjects(viewer, await deps.loadProjects());
  switch (context.kind) {
    case "auto": {
      const listed = projects.map((p) => ({
        ...projectRef(p),
        group: p.group,
        hasSources: p.hasSources,
      }));
      return {
        question: { kind: "auto", projects: listed },
        pinned: null,
        sources: [],
        projects,
      };
    }
    case "project": {
      const project = pinnedProject(projects, context.projectId);
      return {
        question: {
          kind: "project",
          projectName: context.projectName,
          ...project,
        },
        pinned: { id: context.projectId, key: project.projectKey },
        sources: await deps.resolveProjectSources(context.projectId),
        projects,
      };
    }
    case "environment": {
      const project = pinnedProject(projects, context.projectId);
      return {
        question: {
          kind: "environment",
          environmentName: context.environmentName,
          projectName: context.projectName,
          ...project,
        },
        pinned: {
          id: context.projectId,
          key: project.projectKey,
          environmentId: context.environmentId,
        },
        sources: await deps.resolveSources(context.environmentId),
        projects,
      };
    }
  }
}

async function resolveSnapshots(
  turn: TurnContext,
  viewer: AssistantViewer,
  deps: SourceDeps
): Promise<ResolvedSources> {
  const resolved = await resolveQuestionSources(turn, viewer, deps);
  return {
    ...resolved,
    ...(await snapshotSources(resolved.sources, deps.ensureSnapshot)),
  };
}

/**
 * The turn's parts and answer text (TurnRecorder), saved to Postgres on both
 * edges of FLUSH_INTERVAL_MS: at once when the last save is old enough, else
 * once the interval has passed. `flush` saves at once, at a step's end and
 * before the finish.
 */
class PartsWriter {
  private lastSave = Number.NEGATIVE_INFINITY;
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly messageId: string,
    private readonly recorder: TurnRecorder,
    private readonly now: () => Date,
    private readonly stop: TurnStop
  ) {}

  /** The recorder changed: save now, or at the trailing edge. */
  update(): void {
    this.dirty = true;
    if (this.timer) return;
    const wait = FLUSH_INTERVAL_MS - (this.now().getTime() - this.lastSave);
    if (wait <= 0) {
      this.save();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.save();
    }, wait);
  }

  /** Saves any change now and waits for every write so far. */
  async flush(): Promise<void> {
    this.cancel();
    if (this.dirty) this.save();
    await this.pending;
  }

  /** Drops a scheduled save (the turn ended or stopped). */
  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private save(): void {
    this.dirty = false;
    this.lastSave = this.now().getTime();
    // Chained, so an older snapshot never lands after a newer one; each
    // write takes the recorder's state when it runs.
    this.pending = this.pending.then(async () => {
      if (this.stop.gone) return;
      try {
        this.stop.check(
          await saveParts(this.messageId, {
            parts: structuredClone(this.recorder.parts),
            content: this.recorder.answerText(),
          })
        );
      } catch (error) {
        console.error("[assistant] failed to save streamed parts", error);
      }
    });
  }
}

/** fullStream parts that change what PartsWriter saves. */
const SAVED_PART_TYPES = new Set([
  "text-delta",
  "tool-call",
  "tool-result",
  "tool-error",
  "tool-approval-request",
  "tool-output-denied",
]);

const DRAFT_AUDIT_FIELD = {
  propose_brd_draft: { kind: "brd", field: "title" },
  propose_jira_draft: { kind: "jira", field: "summary" },
} as const;
const DRAFT_AUDIT_CHARS = 120;

/**
 * The input stored with a tool call in the audit log. A draft tool's input is
 * the whole draft (kept with the chat, its id in the result metadata), so only
 * its kind and a truncated title or summary are recorded; a new workbook's is
 * its rows, so only where they come from and how many they are; an action's
 * write-only inputs are masked.
 */
function auditInput(tool: string, input: unknown): Record<string, unknown> {
  const record =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : null;
  const draft = DRAFT_AUDIT_FIELD[tool as keyof typeof DRAFT_AUDIT_FIELD];
  if (draft) {
    const value = record?.[draft.field];
    return {
      kind: draft.kind,
      [draft.field]:
        typeof value === "string" ? auditText(value, DRAFT_AUDIT_CHARS) : null,
    };
  }
  if (tool === "create_spreadsheet") return auditSpreadsheet(record ?? {});
  return record ? (maskWriteOnly(tool, record) as typeof record) : { input };
}

const AUDIT_SHEET_NAME_CHARS = 100;
const AUDIT_FILE_ID_CHARS = 100;

/**
 * A create_spreadsheet input without a cell. The model may have sent any
 * shape (an invalid call is audited too): what is not as expected is null or
 * left out.
 */
function auditSpreadsheet(
  input: Record<string, unknown>
): Record<string, unknown> {
  const listOf = (value: unknown) =>
    (Array.isArray(value) ? value : []) as Record<string, unknown>[];
  // jsonb takes neither NUL nor a lone surrogate.
  const textOf = (value: unknown, maxChars: number) =>
    typeof value === "string"
      ? auditText(value.replace(/[\p{Cc}\p{Cs}]/gu, "_"), maxChars)
      : null;
  const numberOf = (value: unknown) =>
    typeof value === "number" ? value : null;
  const { filename } = input;
  return {
    filename:
      typeof filename === "string" ? spreadsheetFilename(filename) : null,
    sheets: listOf(input.sheets).map((sheet) => {
      const blocks = listOf(sheet?.blocks);
      return {
        name: textOf(sheet?.name, AUDIT_SHEET_NAME_CHARS),
        copied: blocks.flatMap((block) => {
          const copy = block?.copy as Record<string, unknown> | null;
          return copy
            ? {
                file_id: textOf(copy.file_id, AUDIT_FILE_ID_CHARS),
                from_row: numberOf(copy.from_row),
                to_row: numberOf(copy.to_row),
              }
            : [];
        }),
        new: blocks.reduce((sum, block) => sum + listOf(block?.rows).length, 0),
      };
    }),
  };
}

/**
 * Runs one assistant turn: the message row (status queued) was created with
 * the user's question. Streams the model's answer into the row as ordered
 * parts, runs the tools it asks for, meters every response, and ends the row
 * done or failed with a stable error code. Never throws for a turn-level
 * failure.
 */
export async function runTurn(
  messageId: string,
  deps: RunTurnDeps = {}
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const turn = await loadTurn(messageId);
  if (!turn) {
    console.warn(`[assistant] message ${messageId} not found; job dropped`);
    return;
  }
  if (turn.status === "streaming") {
    // A job redelivered after its worker died mid-turn: the first run's
    // partial state cannot be resumed.
    try {
      await finishMessage(
        messageId,
        {
          status: "failed",
          content: turn.content,
          errorCode: "assistant.interrupted",
        },
        now()
      );
    } catch (error) {
      console.error(
        `[assistant] failed to mark redelivered turn ${messageId} interrupted`,
        error
      );
    } finally {
      await releaseStreamOf(messageId);
    }
    return;
  }
  if (turn.status !== "queued" || !(await claimMessage(messageId))) return;
  // Stored with its write-only inputs encrypted; replayed as they were sent.
  if (turn.continuation) {
    turn.continuation = unsealPendingTurn(turn.continuation);
  }

  const recorder = new TurnRecorder(messageId, maskWriteOnly);
  const channel = chunkChannel();
  const publish = deps.publishStream ?? publishTurnStream;
  // Postgres keeps the durable copy: a publish failure never fails or delays
  // the turn, it only costs the live view.
  Promise.resolve()
    .then(() => publish(messageId, channel.stream))
    .catch((error) => {
      console.error(
        `[assistant] failed to publish the stream of ${messageId}`,
        error
      );
      channel.close();
    });
  const emit = (chunks: UIMessageChunk[]) => channel.write(chunks);
  emit(recorder.start());
  let done: boolean;
  try {
    // Every exit ends the chunks with the finish (settleTurn).
    done = await settleTurn(turn, recorder, emit, deps, now);
  } finally {
    channel.close();
    await releaseStreamOf(messageId);
  }
  if (!done) return;
  // The answer is done: name the chat if it was the first (a no-op for any
  // other turn, a temporary chat or a renamed one). Its failure keeps the
  // answer done.
  try {
    await (deps.generateTitle ?? generateConversationTitle)(
      turn.conversationId
    );
  } catch (error) {
    console.error(
      `[assistant] auto title of ${turn.conversationId} failed`,
      error
    );
  }
}

/** Clears the answer's stream id; a failure is logged, never thrown. */
async function releaseStreamOf(messageId: string): Promise<void> {
  try {
    await releaseStream(messageId);
  } catch (error) {
    console.error(
      `[assistant] failed to release the stream of ${messageId}`,
      error
    );
  }
}

/**
 * The answer was stopped or its chat deleted mid-turn: its open parts are
 * ended and saved on the row the stop left, with their answer text (a
 * no-op once deleted).
 */
async function endGoneTurn(
  messageId: string,
  recorder: TurnRecorder,
  emit: (chunks: UIMessageChunk[]) => void
): Promise<void> {
  emit(recorder.finalize());
  try {
    await saveEndedParts(messageId, {
      parts: recorder.parts,
      content: recorder.answerText(),
    });
  } catch (error) {
    console.error(
      `[assistant] failed to save the parts of stopped turn ${messageId}`,
      error
    );
  }
}

/**
 * Runs a claimed turn and writes its end: done (true), failed, or nothing
 * once the answer is gone (stopped or deleted mid-turn). The last chunk is
 * the finish, with how the row ended.
 */
async function settleTurn(
  turn: TurnContext,
  recorder: TurnRecorder,
  emit: (chunks: UIMessageChunk[]) => void,
  deps: RunTurnDeps,
  now: () => Date
): Promise<boolean> {
  const { messageId } = turn;
  const stop = new TurnStop();
  const writer = new PartsWriter(messageId, recorder, now, stop);
  let outcome: AnswerMetadata | undefined;
  try {
    try {
      const pending = await runClaimedTurn(
        turn,
        recorder,
        writer,
        emit,
        deps,
        now,
        stop
      );
      await writer.flush();
      // Deleted or stopped mid-turn: nothing left to finish.
      if (stop.gone) {
        outcome = { status: "failed", errorCode: STOPPED_CODE };
        await endGoneTurn(messageId, recorder, emit);
        return false;
      }
      if (pending) {
        await awaitApproval(messageId, recorder, emit, pending, now);
        outcome = { status: "awaiting_approval", errorCode: null };
        return false;
      }
      emit(recorder.finalize());
      await finishMessage(
        messageId,
        {
          status: "done",
          content: recorder.answerText(),
          parts: recorder.parts,
        },
        now()
      );
      outcome = { status: "done", errorCode: null };
      return true;
    } catch (error) {
      await writer.flush();
      // An error after the chat was deleted comes from the abort.
      if (stop.gone) {
        outcome = { status: "failed", errorCode: STOPPED_CODE };
        await endGoneTurn(messageId, recorder, emit);
        return false;
      }
      const code = classifyError(error);
      // Never the error object: a provider's holds the whole request (chat
      // text, tool inputs, every tool definition).
      if (isThinkingPrefixError(error)) {
        console.error(
          `[assistant] turn ${messageId} failed: thinking prefix changed: ${errorSummary(error)}`
        );
      } else if (code === "assistant.failed") {
        console.error(
          `[assistant] turn ${messageId} failed: ${errorSummary(error)}`
        );
      }
      outcome = { status: "failed", errorCode: code };
      emit(recorder.finalize());
      await finishMessage(
        messageId,
        {
          status: "failed",
          content: recorder.answerText(),
          parts: recorder.parts,
          errorCode: code,
        },
        now()
      );
      return false;
    }
  } finally {
    writer.cancel();
    outcome ??= { status: "failed", errorCode: "assistant.failed" };
    emit(recorder.finish(outcome));
  }
}

/**
 * Ends the turn awaiting the person's approvals, keeping what the
 * continuation replays, then applies the decisions made meanwhile.
 */
async function awaitApproval(
  messageId: string,
  recorder: TurnRecorder,
  emit: (chunks: UIMessageChunk[]) => void,
  pending: PendingTurn,
  now: () => Date
): Promise<void> {
  emit(recorder.finalize());
  await finishMessage(
    messageId,
    {
      status: "awaiting_approval",
      content: recorder.answerText(),
      parts: recorder.parts,
      pendingTurn: sealPendingTurn(pending),
    },
    now()
  );
  // A decision made while the turn still streamed found no awaiting answer,
  // and a refused request is decided already: applied now (continued when
  // every approval is decided).
  await settleDecidedApprovals(messageId);
}

async function loadRuntimeOrFail(deps: RunTurnDeps): Promise<AssistantRuntime> {
  let runtime: AssistantRuntime | null;
  try {
    runtime = await (deps.loadRuntime ?? loadAssistantRuntime)();
  } catch (error) {
    // Typically a stored key that no longer decrypts (rotated SECRETS_KEY).
    console.error("[assistant] could not load the assistant settings", error);
    throw new TurnError("assistant.not_configured");
  }
  if (!runtime) throw new TurnError("assistant.not_configured");
  return deps.model ? { ...runtime, model: deps.model } : runtime;
}

/** Shallow per-provider merge: `extra` adds keys to each provider's options. */
export function mergeProviderOptions(
  base: ProviderOptions,
  extra: ProviderOptions | undefined
): ProviderOptions {
  const merged: ProviderOptions = { ...base };
  for (const [provider, options] of Object.entries(extra ?? {})) {
    merged[provider] = { ...merged[provider], ...options };
  }
  return merged;
}

/** Characters a step produced: answer, reasoning and tool inputs. */
export function outputCharsOf(
  content: ReadonlyArray<ContentPart<ToolSet>>
): number {
  let chars = 0;
  for (const part of content) {
    if (part.type === "text" || part.type === "reasoning") {
      chars += part.text.length;
    } else if (part.type === "tool-call") {
      chars += JSON.stringify(part.input ?? null).length;
    }
  }
  return chars;
}

/** Input tokens a provider typically charges for one image. */
export const IMAGE_TOKEN_ALLOWANCE = 1_600;
/** The most input tokens one PDF is estimated at. */
export const PDF_TOKEN_CAP = 100_000;

/**
 * The prompt's size in characters for a usage estimate. File parts (an
 * attachment read with read_attachment) count as a token allowance, not as
 * their base64 text: an image as IMAGE_TOKEN_ALLOWANCE, a PDF scaled by its
 * size up to PDF_TOKEN_CAP.
 */
export function promptCharsOf(value: unknown): number {
  let fileChars = 0;
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (!isFilePart(item)) return item;
    const base64 = typeof item.data.data === "string" ? item.data.data : "";
    const tokens = item.mediaType.startsWith("image/")
      ? IMAGE_TOKEN_ALLOWANCE
      : Math.min(Math.ceil((base64.length * 3) / 4 / 3), PDF_TOKEN_CAP);
    fileChars += tokens * CHARS_PER_TOKEN;
    return { type: item.type, mediaType: item.mediaType };
  });
  return (json?.length ?? 0) + fileChars;
}

function isFilePart(
  item: unknown
): item is { type: string; mediaType: string; data: { data?: unknown } } {
  if (typeof item !== "object" || item === null) return false;
  const part = item as Record<string, unknown>;
  return (
    (part.type === "file" || part.type === "image-data") &&
    typeof part.mediaType === "string" &&
    typeof part.data === "object" &&
    part.data !== null
  );
}

/**
 * Opens the approval a tool call waits for (the agent runner's checks
 * first). A request the runner refuses has no card: it is denied at once
 * with the refusal's code, and so is an unexpected failure (logged).
 */
async function askApproval(
  caller: ReturnType<typeof assistantCaller>,
  actionId: string | undefined,
  call: { toolCallId: string; toolName: string; input: unknown }
): Promise<TurnApproval> {
  const base = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    input: call.input,
  };
  const refusedWith = (reason: string): TurnApproval => ({
    ...base,
    approvalId: `${REFUSED_APPROVAL_PREFIX}${call.toolCallId}`,
    decision: { approved: false, reason },
  });
  if (!actionId) return refusedWith("actionNotFound");
  try {
    // An approval request counts as a write (Ruling 19): over the chat's
    // quota no approval is opened, so no notification either.
    if (!(await consumeAssistantWrite(caller.bindingKey)).ok) {
      return refusedWith("assistantWriteLimited");
    }
    const asked = await requestAgentApproval(caller, actionId, call.input);
    return asked.status === "approvalRequired"
      ? { ...base, approvalId: asked.approvalId }
      : refusedWith(asked.code);
  } catch (error) {
    console.error(
      `[assistant] approval request of ${call.toolName} failed: ${errorSummary(error)}`
    );
    return refusedWith("unexpected");
  }
}

async function runClaimedTurn(
  turn: TurnContext,
  recorder: TurnRecorder,
  writer: PartsWriter,
  emit: (chunks: UIMessageChunk[]) => void,
  deps: RunTurnDeps,
  now: () => Date,
  stop: TurnStop
): Promise<PendingTurn | null> {
  const runtime = await loadRuntimeOrFail(deps);
  const spentToday = deps.spentToday ?? spentTodayUsd;
  // The cap is checked at send time too, but turns already queued (or a long
  // tool loop) can still cross it: re-checked before every request. Before the
  // first request it fails the turn (nothing spent yet); later it allows one
  // final answer-only request (see prepareStep).
  const capReached = async () =>
    (await spentToday(turn.userId, now())) >= runtime.dailyCapUsd;
  if (await capReached()) throw new TurnError("assistant.daily_cap_reached");
  const viewer = await (deps.loadViewer ?? loadAssistantViewer)(turn.userId);
  const sourceDeps: SourceDeps = {
    resolveSources: deps.resolveSources ?? defaultResolveSources,
    resolveProjectSources:
      deps.resolveProjectSources ?? defaultResolveProjectSources,
    loadEnvironments: deps.loadEnvironments ?? defaultLoadEnvironments,
    branchHead: deps.branchHead ?? ((source) => defaultBranchHead(source)),
    ensureSnapshot:
      deps.ensureSnapshot ?? ((source) => defaultEnsureSnapshot(source)),
    loadProjects: deps.loadProjects ?? loadProjectEntries,
  };
  const resolved = await resolveSnapshots(turn, viewer, sourceDeps);
  // Checked again, as the project is; one the user can no longer open is left
  // out rather than failing the question.
  const subjects = await (deps.loadSubjects ?? screenSubjects)(
    viewer.scope,
    turn.history.map((m) => m.subject ?? null)
  );
  const save = async (sources: AssistantSource[]) =>
    stop.check(await saveSources(turn.messageId, sources));
  // Stored without the turn-only unavailableReason. An automatic question
  // starts empty; the projects it opens are added as it reads them. A
  // continuation keeps what its answer had read before the pause: every
  // project (automatic), or the versions besides the question's own, whose
  // snapshots were just opened again.
  const initialSources =
    resolved.question.kind === "auto"
      ? turn.storedSources
      : [
          ...resolved.prompt.map(storedSource),
          ...turn.storedSources.filter((source) => source.version),
        ];
  if (!(await save(initialSources))) return null;
  const saveUsed = async (sources: AssistantSource[]) => {
    await save(sources);
  };

  // Prompt-cache breakpoints, for the providers that need them: the stable
  // system message, the last tool definition, and the growing conversation
  // (request level). The question's source travels with the question
  // (buildHistory), so switching it keeps the system message and the
  // replayed history cached.
  const cache = cacheControlFor(runtime.provider);
  // The cached branding's name, so the stable prompt changes only on a rename.
  const { name: appName } = await getBranding();
  const instructions: SystemModelMessage[] = [
    {
      role: "system",
      content: buildSystemPrompt({
        userName: turn.userName,
        preferredName: turn.preferredName,
        orgContext: runtime.orgContext,
        role: viewer.orgRole,
        title: turn.userTitle,
        timeZone: turn.timeZone,
        lacking: capabilityGaps(viewer),
        appName,
      }),
      ...(cache ? { providerOptions: cache } : {}),
    },
    {
      role: "system",
      content: buildVolatileSystemNote(now(), turn.timeZone),
    },
  ];
  const attachments: AttachmentRef[] = parseAttachmentRefs(turn.attachmentIds);
  const data = createDataTurn(viewer, {
    projects: async () => resolved.projects,
    cores: deps.dataCores,
    timeZone: turn.timeZone,
    probeTimeoutMs: deps.probeTimeoutMs,
  });
  const madeBefore = keptParts(turn).flatMap((m) => m.files);
  const shared = {
    viewer,
    attachments,
    data,
    uploads: turn.uploads,
    nativeFiles: readsFilesNatively(runtime.provider),
    reading: createUploadReading(),
    made: new Set(madeBefore.map((f) => f.id)),
    making: createSpreadsheetCalls(madeBefore.length),
    conversationId: turn.conversationId,
    messageId: turn.messageId,
    signal: stop.controller.signal,
  };
  const toolContext: ToolContext =
    resolved.pinned === null
      ? {
          mode: "auto",
          ...shared,
          ...projectAccess(
            resolved.projects,
            sourceDeps,
            saveUsed,
            initialSources
          ),
        }
      : {
          mode: "pinned",
          snaps: resolved.snaps,
          sources: resolved.sources,
          versions: projectVersions(
            resolved.pinned,
            async () => resolved.sources,
            sourceDeps,
            sourceLog(initialSources, saveUsed),
            {
              ownKind:
                resolved.question.kind === "project"
                  ? "branches"
                  : "environment",
              ownEnvironmentId: resolved.pinned.environmentId,
              opened: { prompt: resolved.prompt, snaps: resolved.snaps },
              stored: initialSources.filter((source) => source.version),
            }
          ),
          ...shared,
        };
  // Set by prepareStep for the step about to run.
  let capped = false;
  let promptChars = 0;
  let stepMetered = false;
  // A tool call that could not be audited ends the turn.
  let auditError: unknown;
  const abort = stop.controller;
  const audit = (
    tool: string,
    input: unknown,
    resultMeta: Record<string, unknown>
  ) =>
    recordToolCall(turn.messageId, tool, auditInput(tool, input), resultMeta);

  const { continuation } = turn;
  // The continuation's approved calls, which consume their approvals.
  const approvedCalls = new Map(
    (continuation?.approvals ?? [])
      .filter((approval) => approval.decision?.approved)
      .map((approval) => [approval.toolCallId, approval.approvalId])
  );
  // Tools find_actions activated: callable from the next step on.
  const found = new Set<string>(continuation?.activeTools ?? []);
  const deferTools = defersTools(runtime.provider);
  // Found by a turn that did not defer them, so no reference loads them: sent
  // loaded. A tool a replayed message refers to stays deferred.
  const loadedTools = new Set<string>();
  if (continuation && !continuation.deferredTools) {
    const referenced = referencedTools(continuation.messages);
    for (const name of continuation.activeTools) {
      if (!referenced.has(name)) loadedTools.add(name);
    }
  }
  const built = buildAssistantTools(
    toolContext,
    async (call) => {
      let recorded: boolean;
      try {
        recorded = await audit(call.tool, call.input, call.resultMeta);
      } catch (error) {
        console.error("[assistant] failed to audit a tool call", error);
        auditError ??= error;
        abort.abort();
        // The tool error the SDK makes of this reaches the model: no
        // internal text in it.
        throw new Error("audit failed");
      }
      // The chat was deleted: the turn stops (stop.gone).
      if (!stop.check(recorded)) throw new Error("turn stopped");
    },
    {
      execute: deps.executeTool,
      lastToolProviderOptions: cache,
      strictBudget: strictBudgetFor(runtime.provider),
      deferTools,
      loadedTools,
      approvedCalls,
      onFound: (names) => {
        for (const name of names) found.add(name);
      },
    }
  );
  const { tools } = built;
  const activeTools = () => built.activeTools(found);
  // Deferred tools stay out of the model's context, so out of the estimate.
  const toolsChars = JSON.stringify(
    activeTools()
      .filter((name) => !isDeferredTool(tools[name]?.providerOptions))
      .map((name) => [name, tools[name]?.description])
  ).length;
  const instructionsChars = promptCharsOf(instructions);

  const meter = (
    modelId: string,
    usage: LanguageModelUsage,
    content: ReadonlyArray<ContentPart<ToolSet>>,
    // Streamed characters the content does not hold (a cut-off request).
    extraOutputChars = 0
  ) => {
    stepMetered = true;
    const reported = reportedUsage(usage);
    return recordUsage({
      messageId: turn.messageId,
      userId: turn.userId,
      modelId: modelId || runtime.modelId,
      prices: runtime.prices,
      usage:
        reported ??
        estimateUsage(promptChars, outputCharsOf(content) + extraOutputChars),
      estimated: !reported,
      now: now(),
    });
  };

  const result = streamText({
    model: runtime.model,
    instructions,
    messages: buildHistory(
      continuation
        ? {
            ...turn,
            continuation: {
              ...continuation,
              messages: adaptFoundTools(continuation.messages, {
                deferTools,
                offered: (name) => Object.hasOwn(tools, name),
              }),
            },
          }
        : turn,
      buildSourceNote(
        { source: resolved.question, sources: resolved.prompt },
        turn.timeZone
      ),
      subjects
    ),
    tools,
    activeTools: activeTools(),
    toolApproval: built.toolApproval,
    toolChoice: "auto",
    maxOutputTokens: outputTokenLimitFor(runtime.provider),
    providerOptions: mergeProviderOptions(
      providerOptionsFor(runtime.provider, runtime.effort, {
        modelId: runtime.modelId,
        continuation: continuation !== null,
      }),
      cache
    ),
    abortSignal: abort.signal,
    stopWhen: stepCountIs(MAX_ITERATIONS),
    prepareStep: async ({ stepNumber, messages }) => {
      stepMetered = false;
      promptChars = instructionsChars + toolsChars + promptCharsOf(messages);
      let note: string | undefined;
      // Never more than one request past the cap: with tool choice none the
      // capped step either answers (the loop ends) or its tool calls are a
      // ToolChoiceViolationError.
      if (stepNumber > 0 && (await capReached())) {
        capped = true;
        note = DAILY_CAP_NOTE;
      } else if (stepNumber === MAX_ITERATIONS - 1) {
        note = STEP_LIMIT_NOTE;
      }
      if (!note) return { activeTools: activeTools() };
      // The same tools keep the cached prefix; "none" makes it answer.
      return {
        activeTools: activeTools(),
        toolChoice: "none",
        messages: [...messages, { role: "user", content: note }],
      };
    },
    // Metered as soon as the model call ends, before its tools run, so a turn
    // that fails in a tool (an audit failure) still pays for the call.
    onLanguageModelCallEnd: async (event) => {
      await meter(event.modelId, event.usage, event.content);
    },
    onStepEnd: async (step) => {
      // A call that ended in a stream error reaches no call end.
      if (!stepMetered) {
        await meter(step.response.modelId, step.usage, step.content);
      }
      // Calls the SDK rejected (unknown tool, input not matching the schema)
      // never reach execute; audited here, with no result.
      for (const call of step.toolCalls) {
        if (call.invalid)
          stop.check(await audit(call.toolName, call.input, { invalid: true }));
      }
    },
    // Errors are read from the stream below; the default logs them.
    onError: () => {},
  });

  // A continuation shows its decided calls first; their results (or
  // denials) are the first parts the SDK streams.
  const decided = new Map(
    (continuation?.approvals ?? []).map((approval) => [
      approval.toolCallId,
      approval,
    ])
  );
  for (const approval of decided.values()) {
    emit(
      recorder.seedDecidedCall({
        toolCallId: approval.toolCallId,
        toolName: approval.toolName,
        input: approval.input,
        approval: {
          id: approval.approvalId,
          approved: approval.decision?.approved === true,
          ...(approval.decision?.reason !== undefined && {
            reason: approval.decision.reason,
          }),
        },
      })
    );
  }
  // The approvals this turn asked for, and the SDK's ids mapped to theirs.
  const requested: TurnApproval[] = [];
  const approvalIds = new Map<string, string>();
  const caller = assistantCaller(toolContext);

  let streamError: unknown;
  // Reasoning and text characters of the current step: what a request cut
  // off by the abort is estimated from.
  let reasoningChars = 0;
  let textChars = 0;
  const invalidCalls = new Set<string>();
  for await (const part of result.fullStream) {
    emit(recorder.push(part));
    if (SAVED_PART_TYPES.has(part.type)) writer.update();
    switch (part.type) {
      case "tool-approval-request": {
        const asked = await askApproval(
          caller,
          built.actionOf(part.toolCall.toolName)?.def.id,
          part.toolCall
        );
        approvalIds.set(part.approvalId, asked.approvalId);
        requested.push(asked);
        emit(
          asked.decision
            ? recorder.respondApproval(part.toolCall.toolCallId, {
                id: asked.approvalId,
                approved: false,
                ...(asked.decision.reason !== undefined && {
                  reason: asked.decision.reason,
                }),
              })
            : recorder.requestApproval(
                part.toolCall.toolCallId,
                asked.approvalId
              )
        );
        stop.check(
          await audit(part.toolCall.toolName, part.toolCall.input, {
            approval: asked.decision?.reason ?? "requested",
          })
        );
        break;
      }
      case "tool-output-denied": {
        const call = decided.get(part.toolCallId);
        stop.check(
          await audit(part.toolName, call?.input ?? {}, {
            denied: call?.decision?.reason ?? true,
          })
        );
        break;
      }
      case "text-delta":
        textChars += part.text.length;
        break;
      case "reasoning-delta":
        reasoningChars += part.text.length;
        break;
      case "tool-call":
        if (part.invalid) invalidCalls.add(part.toolCallId);
        break;
      case "tool-error":
        // The part carries a fixed text; the real error stays in the log.
        // Invalid calls are audited instead, and a failed audit or a stop
        // is handled (and logged) where it happens.
        if (!invalidCalls.has(part.toolCallId) && !auditError && !stop.gone) {
          console.error(`[assistant] tool ${part.toolName} failed`, part.error);
        }
        break;
      case "error":
        streamError ??= part.error;
        break;
    }
    if (recorder.stepEnded(part)) {
      reasoningChars = 0;
      textChars = 0;
      await writer.flush();
    }
  }
  // The request cut off by the abort never reached its call end: meter it
  // from what streamed so far (once; stepMetered guards a double count).
  if (stop.gone && !stepMetered && promptChars > 0) {
    try {
      await meter(runtime.modelId, EMPTY_USAGE, [], reasoningChars + textChars);
    } catch (error) {
      console.error("[assistant] could not meter a stopped request:", error);
    }
  }
  if (stop.gone) return null;
  if (auditError) throw auditError;
  if (ToolChoiceViolationError.isInstance(streamError)) {
    // Asked for tools on the final (tool choice none) step; the SDK runs none.
    throw new TurnError(
      capped ? "assistant.daily_cap_reached" : "assistant.too_many_steps"
    );
  }
  if (streamError) throw streamError;

  if (requested.length > 0) {
    // Stopped at calls that wait for the person: what the continuation
    // replays is everything after the question, approval ids its own.
    // Every step's messages (the continuation's own tool results first).
    const messages = await result.responseMessages;
    return {
      messages: [
        ...(continuation
          ? continuationMessages(continuation)
          : keptMessages(turn)),
        ...withApprovalIds(messages, approvalIds),
      ],
      approvals: requested,
      activeTools: [...found],
      // Tools sent loaded have no reference: without the flag the next
      // continuation loads them again, and only them.
      ...(deferTools && loadedTools.size === 0 && { deferredTools: true }),
    };
  }

  const last = (await result.steps).at(-1);
  switch (last?.finishReason) {
    case "stop":
      return null;
    case "content-filter":
      throw new TurnError("assistant.refused");
    case "tool-calls":
      // Out of steps while still calling tools.
      throw new TurnError(
        capped ? "assistant.daily_cap_reached" : "assistant.too_many_steps"
      );
    default:
      // A truncated answer or tool input, a context overflow, or a reason
      // the provider does not map.
      console.error(
        `[assistant] turn ${turn.messageId} stopped: ${last?.rawFinishReason ?? last?.finishReason}`
      );
      throw new TurnError("assistant.failed");
  }
}
