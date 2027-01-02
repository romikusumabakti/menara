import type { MessageContext } from "./context";
import type {
  StoredConversationDetail,
  ToolCallMeta,
} from "./conversation-store";
import type { ShareContent, SharedMessage } from "./share-types";
import type { AssistantSource } from "./sources";
import type { StoredSubject } from "./subject";
import type { ToolMeta } from "./tools/code";
import {
  type AssistantPart,
  TOOL_FAILED_TEXT,
  type ToolPartOutput,
} from "./turn-parts";

/**
 * The frozen copy of a chat that its readers get. An allow list: every
 * object is built field by field, so a field added to a message later stays
 * the owner's until it is copied here on purpose. Client-safe.
 */

type StoredMessage = StoredConversationDetail["messages"][number];
type ToolPart = Extract<AssistantPart, { type: "dynamic-tool" }>;

/** The metadata of a call that returned data; null for any other. */
function resultMeta(part: ToolPart): ToolCallMeta["meta"] | null {
  if (part.state !== "output-available") return null;
  const output = part.output as Partial<ToolPartOutput> | undefined;
  return output?.ok === true
    ? ((output.meta ?? {}) as ToolCallMeta["meta"])
    : null;
}

type Meta = ToolCallMeta["meta"];

/**
 * The metadata an answer's sources show (web message-sources). The rest is
 * the owner's audit: files, drafts, attachments, counts.
 */
const SHOWN_META = [
  "project",
  "environment",
  "version",
  "ranges",
  "paths",
  "issueKeys",
  "docSlugs",
  "withheld",
] as const satisfies readonly (keyof ToolMeta)[];

const copyMeta = (meta: Meta): Meta =>
  Object.fromEntries(
    SHOWN_META.flatMap((key) =>
      meta[key] === undefined ? [] : [[key, meta[key]]]
    )
  );

/** A call that returned data; `input` is its summary, as its part shows it. */
export type SuccessfulCall = ToolCallMeta & { input?: unknown };

/**
 * An answer's calls that returned data. Its parts tell which did; an answer
 * without any (from before parts) has only the audit, which does not flag a
 * refused call: all of its rows count, and their input is not known.
 */
export function successfulCalls(
  message: Pick<StoredMessage, "parts" | "toolCalls">
): SuccessfulCall[] {
  if (!message.parts?.length) {
    return message.toolCalls.map(({ tool, meta }) => ({ tool, meta }));
  }
  return message.parts.flatMap((part) => {
    if (part.type !== "dynamic-tool") return [];
    const meta = resultMeta(part);
    return meta ? [{ tool: part.toolName, meta, input: part.input }] : [];
  });
}

/**
 * Inputs that can hold a user's id, or the name of whoever's messages were
 * searched: no step shows them, and a reader gets none. A test compares them
 * with the inputs of every action.
 */
export const USER_ID_INPUTS: ReadonlySet<string> = new Set([
  "assignee",
  "assigneeId",
  "author",
  "ownerId",
  "reporter",
  "userId",
  "userIds",
]);

const copyInput = (input: unknown): unknown =>
  typeof input === "object" && input !== null
    ? Object.fromEntries(
        Object.entries(input).filter(([key]) => !USER_ID_INPUTS.has(key))
      )
    : input;

function copyToolPart(part: ToolPart): AssistantPart {
  const { toolName, toolCallId } = part;
  const call = { type: "dynamic-tool", toolName, toolCallId } as const;
  const meta = resultMeta(part);
  if (meta) {
    return {
      ...call,
      state: "output-available",
      input: copyInput(part.input),
      output: { ok: true, meta: copyMeta(meta) },
    };
  }
  if (
    part.state === "output-denied" ||
    (part.state === "approval-responded" && !part.approval.approved)
  ) {
    return {
      ...call,
      state: "output-denied",
      input: {},
      approval: { id: "shared", approved: false },
    };
  }
  return {
    ...call,
    state: "output-error",
    input: {},
    errorText: TOOL_FAILED_TEXT,
  };
}

/** `continued`: the calls that the answer's continuation ended. */
function copyPart(
  part: AssistantPart,
  continued: ReadonlySet<string>
): AssistantPart[] {
  switch (part.type) {
    case "step-start":
      return [{ type: "step-start" }];
    case "text":
      return [{ type: "text", text: part.text, state: "done" }];
    case "dynamic-tool":
      return part.state === "approval-responded" &&
        continued.has(part.toolCallId)
        ? []
        : [copyToolPart(part)];
    default:
      // Written by a later version, before a rollback to this one.
      return [];
  }
}

/**
 * The calls in the answers that directly follow `index`: a decided call is
 * in the answer that asked and again in the continuation that ended it.
 */
function continuedCalls(
  messages: readonly StoredMessage[],
  index: number
): Set<string> {
  const calls = new Set<string>();
  for (const next of messages.slice(index + 1)) {
    if (next.role === "user") break;
    for (const part of next.parts ?? []) {
      if (part.type === "dynamic-tool") calls.add(part.toolCallId);
    }
  }
  return calls;
}

function copyVersion(
  version: NonNullable<AssistantSource["version"]>
): AssistantSource["version"] {
  return version.kind === "environment"
    ? { kind: version.kind, slug: version.slug, name: version.name }
    : { kind: version.kind, name: version.name };
}

function copySource(source: AssistantSource): AssistantSource {
  return {
    componentKey: source.componentKey,
    repoFullName: source.repoFullName,
    // The connection's id is of no use to a reader.
    ciConnectionId: null,
    commitSha: source.commitSha,
    ref: source.ref,
    deployed: source.deployed,
    deployedAt: source.deployedAt,
    ...(source.projectKey !== undefined && { projectKey: source.projectKey }),
    ...(source.projectName !== undefined && {
      projectName: source.projectName,
    }),
    ...(source.version && { version: copyVersion(source.version) }),
    ...(source.opened && { opened: true }),
  };
}

const copyContext = (context: MessageContext): MessageContext => ({
  kind: context.kind,
  label: context.label,
  deleted: context.deleted,
  projectId: context.projectId,
  environmentId: context.environmentId,
});

function copySubject(subject: StoredSubject): StoredSubject | null {
  const { label } = subject;
  switch (subject.kind) {
    case "issue":
      return { kind: subject.kind, issueId: subject.issueId, label };
    case "document":
      return { kind: subject.kind, documentId: subject.documentId, label };
    case "run":
      return {
        kind: subject.kind,
        runId: subject.runId,
        label,
        ...(subject.runKind && { runKind: subject.runKind }),
      };
    case "pipeline":
      return {
        kind: subject.kind,
        targetId: subject.targetId,
        number: subject.number,
        label,
      };
    case "serviceLogs":
      return {
        kind: subject.kind,
        environmentId: subject.environmentId,
        role: subject.role,
        label,
      };
    default:
      // Written by a later version, before a rollback to this one.
      subject satisfies never;
      return null;
  }
}

/** The copy of a chat's messages, in order; one still being written is left out. */
export function copyMessages(
  messages: StoredConversationDetail["messages"]
): ShareContent {
  return {
    messages: messages.flatMap((message, index): SharedMessage[] => {
      const { status } = message;
      if (status !== "done" && status !== "failed") return [];
      const continued = continuedCalls(messages, index);
      return [
        {
          id: message.id,
          role: message.role,
          content: message.content,
          status,
          stopped:
            status === "failed" && message.errorCode === "assistant.stopped",
          parts:
            message.parts?.flatMap((part) => copyPart(part, continued)) ?? null,
          sources: message.sources?.map(copySource) ?? null,
          toolCalls: successfulCalls(message).map(({ tool, meta }) => ({
            tool,
            meta: copyMeta(meta),
          })),
          attachmentCount: message.attachmentIds.length,
          context: message.context && copyContext(message.context),
          subject: message.subject && copySubject(message.subject),
          createdAt: message.createdAt.toISOString(),
        },
      ];
    }),
  };
}
