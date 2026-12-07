import type {
  DynamicToolUIPart,
  StepStartUIPart,
  TextStreamPart,
  TextUIPart,
  ToolSet,
  UIMessageChunk,
} from "ai";
import type { ToolMeta } from "./tools/code";

/** Provider and tool metadata and citations: never recorded on a part. */
type MetadataKey =
  | "citations"
  | "providerMetadata"
  | "callProviderMetadata"
  | "resultProviderMetadata"
  | "toolMetadata";

/** `T` without the metadata keys, for each member of a union. */
type WithoutMetadata<T> = T extends unknown ? Omit<T, MetadataKey> : never;

/**
 * One assistant turn as AI SDK UIMessage parts, in order: a step-start per
 * model request, its text, and its tool calls. Tool parts hold only an input
 * summary and the tool's audited result metadata (what the source chips
 * show), never the tool's data or error text: parts are persisted and sent to
 * the browser.
 *
 * The SDK's own part types, without the provider and tool metadata the
 * recorder never copies: its recursive JSON type is also too deep for the
 * Hono client to infer the API response from.
 */
export type AssistantPart = WithoutMetadata<
  StepStartUIPart | TextUIPart | DynamicToolUIPart
>;

/**
 * The output of a tool part: never the data the tool returned. A refused
 * call carries the refusal's code (the chat words it), never its text.
 */
export type ToolPartOutput = {
  ok: boolean;
  meta: ToolMeta;
  code?: string;
  params?: Record<string, string | number>;
};

/** The metadata of the finish chunk: how the answer row ended. */
export type AnswerMetadata = {
  status: "done" | "failed" | "awaiting_approval";
  errorCode: string | null;
};

/** A tool part's approval: the agent_approvals id and, once decided, how. */
export type ToolPartApproval = {
  id: string;
  approved?: boolean;
  /** A refusal code (approvalDenied, approvalExpired, …). */
  reason?: string;
};

type ToolPart = Extract<AssistantPart, { type: "dynamic-tool" }>;

export type ToolInputSummary = Record<string, string | number | boolean | null>;

const INPUT_STRING_MAX = 120;
/**
 * The error texts a tool part may carry: fixed, so no exception message (a
 * host, a path, the call's input) is persisted or sent to the browser. The
 * tool's own failures are logged where they happen.
 */
export const TOOL_FAILED_TEXT = "The tool failed.";
export const TOOL_INVALID_TEXT = "The tool call was invalid.";
export const TOOL_STOPPED_TEXT = "Stopped before the tool finished.";

/** `text` cut to `max` code points, with "…" when it was cut. */
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

/**
 * A tool call's input as shown on its part: top-level scalars, and string
 * arrays joined with ", ", each string cut to 120 characters. Objects and
 * other arrays are dropped, as is any input that is not an object.
 */
export function summarizeToolInput(
  _tool: string,
  input: unknown
): ToolInputSummary {
  const summary: ToolInputSummary = {};
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return summary;
  }
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") {
      summary[key] = cut(value, INPUT_STRING_MAX);
    } else if (
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      summary[key] = value;
    } else if (
      Array.isArray(value) &&
      value.every((item) => typeof item === "string")
    ) {
      summary[key] = cut(value.join(", "), INPUT_STRING_MAX);
    }
  }
  return summary;
}

/** `{ ok, meta }` of a tool's ToolResult; its data and error are dropped. */
function toolOutputOf(output: unknown): ToolPartOutput {
  const result = (output ?? {}) as {
    ok?: unknown;
    meta?: unknown;
    code?: unknown;
    params?: unknown;
  };
  const meta =
    typeof result.meta === "object" && result.meta !== null
      ? (result.meta as ToolMeta)
      : {};
  const ok = result.ok !== false;
  if (ok || typeof result.code !== "string") return { ok, meta };
  const params =
    typeof result.params === "object" && result.params !== null
      ? (Object.fromEntries(
          Object.entries(result.params).filter(
            ([key, value]) =>
              key !== "message" &&
              (typeof value === "string" || typeof value === "number")
          )
        ) as Record<string, string | number>)
      : {};
  return { ok, meta, code: result.code, params };
}

/**
 * Turns streamText's fullStream into the turn's parts and the UI message
 * chunks a client renders them from (the same parts, chunk by chunk).
 */
export class TurnRecorder {
  private readonly list: AssistantPart[] = [];
  /** Text parts still streaming, by their stream id. */
  private readonly openText = new Map<string, TextUIPart>();
  /** Index in `list` of each tool part, by tool call id. */
  private readonly toolIndex = new Map<string, number>();
  /** The text of each step so far, in order. */
  private readonly stepTexts: string[] = [];
  /** Calls the SDK rejected (unknown tool, input not matching the schema). */
  private readonly invalidCalls = new Set<string>();

  /**
   * `maskInput` hides what a part must never hold (an action's write-only
   * inputs) before the input is summarized.
   */
  constructor(
    private readonly messageId: string,
    private readonly maskInput: (tool: string, input: unknown) => unknown = (
      _tool,
      input
    ) => input
  ) {}

  get parts(): AssistantPart[] {
    return this.list;
  }

  start(): UIMessageChunk[] {
    return [{ type: "start", messageId: this.messageId }];
  }

  push(part: TextStreamPart<ToolSet>): UIMessageChunk[] {
    switch (part.type) {
      case "start-step":
        this.list.push({ type: "step-start" });
        this.stepTexts.push("");
        return [{ type: "start-step" }];
      case "text-start":
        this.openTextPart(part.id);
        return [{ type: "text-start", id: part.id }];
      case "text-delta": {
        const chunks: UIMessageChunk[] = [];
        let text = this.openText.get(part.id);
        if (!text) {
          text = this.openTextPart(part.id);
          chunks.push({ type: "text-start", id: part.id });
        }
        text.text += part.text;
        if (this.stepTexts.length === 0) this.stepTexts.push("");
        this.stepTexts[this.stepTexts.length - 1] += part.text;
        chunks.push({ type: "text-delta", id: part.id, delta: part.text });
        return chunks;
      }
      case "text-end": {
        const text = this.openText.get(part.id);
        if (!text) return [];
        text.state = "done";
        this.openText.delete(part.id);
        return [{ type: "text-end", id: part.id }];
      }
      case "tool-call": {
        if (part.invalid) this.invalidCalls.add(part.toolCallId);
        const input = summarizeToolInput(
          part.toolName,
          this.maskInput(part.toolName, part.input)
        );
        this.toolIndex.set(part.toolCallId, this.list.length);
        this.list.push({
          type: "dynamic-tool",
          toolName: part.toolName,
          toolCallId: part.toolCallId,
          state: "input-available",
          input,
        });
        return [
          {
            type: "tool-input-available",
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            input,
            dynamic: true,
          },
        ];
      }
      case "tool-result": {
        const output = toolOutputOf(part.output);
        if (!this.settleTool(part.toolCallId, { output })) return [];
        return [
          {
            type: "tool-output-available",
            toolCallId: part.toolCallId,
            output,
            dynamic: true,
          },
        ];
      }
      case "tool-error": {
        const errorText = this.invalidCalls.has(part.toolCallId)
          ? TOOL_INVALID_TEXT
          : TOOL_FAILED_TEXT;
        if (!this.settleTool(part.toolCallId, { errorText })) return [];
        return [
          {
            type: "tool-output-error",
            toolCallId: part.toolCallId,
            errorText,
            dynamic: true,
          },
        ];
      }
      case "tool-output-denied": {
        const current = this.toolPart(part.toolCallId);
        if (!current) return [];
        const approval: ToolPartApproval = {
          ...(current.approval ?? { id: "" }),
          approved: false,
        };
        this.replaceTool(part.toolCallId, {
          type: "dynamic-tool",
          toolName: current.toolName,
          toolCallId: part.toolCallId,
          state: "output-denied",
          input: current.input,
          approval: { ...approval, approved: false },
        });
        return [{ type: "tool-output-denied", toolCallId: part.toolCallId }];
      }
      case "finish-step":
        return [{ type: "finish-step" }];
      default:
        // Reasoning, tool input streaming, sources, the stream's own start
        // and finish: not part of the answer.
        return [];
    }
  }

  finish(metadata: AnswerMetadata): UIMessageChunk[] {
    // A failure is told by its code only: an error chunk's text is prose.
    return [{ type: "finish", messageMetadata: metadata }];
  }

  /**
   * The answer: the last step's text; when that is empty (stopped mid-tool
   * step, or out of steps), the last non-empty step text; else "".
   */
  answerText(): string {
    return this.stepTexts.findLast((text) => text.trim() !== "") ?? "";
  }

  /**
   * Ends what is still open when the turn ends, however it ends: streaming
   * text is done, and a tool still waiting for its output failed with
   * TOOL_STOPPED_TEXT. Returns the chunks that tell a client so.
   */
  finalize(): UIMessageChunk[] {
    const chunks: UIMessageChunk[] = [];
    for (const [id, text] of this.openText) {
      text.state = "done";
      chunks.push({ type: "text-end", id });
    }
    this.openText.clear();
    for (const [toolCallId, index] of this.toolIndex) {
      const part = this.list[index];
      if (part?.type !== "dynamic-tool") continue;
      if (part.state !== "input-available" && part.state !== "input-streaming")
        continue;
      this.settleTool(toolCallId, { errorText: TOOL_STOPPED_TEXT });
      chunks.push({
        type: "tool-output-error",
        toolCallId,
        errorText: TOOL_STOPPED_TEXT,
        dynamic: true,
      });
    }
    return chunks;
  }

  stepEnded(part: TextStreamPart<ToolSet>): boolean {
    return part.type === "finish-step";
  }

  /**
   * The call waits for the person: its part carries the approval (the
   * agent_approvals id) the chat renders as an approval card.
   */
  requestApproval(toolCallId: string, approvalId: string): UIMessageChunk[] {
    const current = this.toolPart(toolCallId);
    if (!current) return [];
    this.replaceTool(toolCallId, {
      type: "dynamic-tool",
      toolName: current.toolName,
      toolCallId,
      state: "approval-requested",
      input: current.input,
      approval: { id: approvalId },
    });
    return [{ type: "tool-approval-request", approvalId, toolCallId }];
  }

  /**
   * The call's approval was decided (or its request refused, `reason` the
   * code): the part shows the decision until the call ends.
   */
  respondApproval(
    toolCallId: string,
    approval: { id: string; approved: boolean; reason?: string }
  ): UIMessageChunk[] {
    const current = this.toolPart(toolCallId);
    if (!current) return [];
    this.replaceTool(toolCallId, {
      type: "dynamic-tool",
      toolName: current.toolName,
      toolCallId,
      state: "approval-responded",
      input: current.input,
      approval,
    });
    return [
      {
        type: "tool-approval-response",
        approvalId: approval.id,
        approved: approval.approved,
        ...(approval.reason !== undefined && { reason: approval.reason }),
      },
    ];
  }

  /**
   * A continuation's decided call, from the turn that asked: a part with
   * its input summary and decision, which its result or denial then ends.
   */
  seedDecidedCall(call: {
    toolCallId: string;
    toolName: string;
    input: unknown;
    approval: { id: string; approved: boolean; reason?: string };
  }): UIMessageChunk[] {
    const input = summarizeToolInput(
      call.toolName,
      this.maskInput(call.toolName, call.input)
    );
    this.toolIndex.set(call.toolCallId, this.list.length);
    this.list.push({
      type: "dynamic-tool",
      toolName: call.toolName,
      toolCallId: call.toolCallId,
      state: "approval-responded",
      input,
      approval: call.approval,
    });
    return [
      {
        type: "tool-input-available",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input,
        dynamic: true,
      },
      {
        type: "tool-approval-request",
        approvalId: call.approval.id,
        toolCallId: call.toolCallId,
      },
      {
        type: "tool-approval-response",
        approvalId: call.approval.id,
        approved: call.approval.approved,
        ...(call.approval.reason !== undefined && {
          reason: call.approval.reason,
        }),
      },
    ];
  }

  private toolPart(toolCallId: string): ToolPart | undefined {
    const index = this.toolIndex.get(toolCallId);
    const current = index === undefined ? undefined : this.list[index];
    return current?.type === "dynamic-tool" ? current : undefined;
  }

  private replaceTool(toolCallId: string, part: ToolPart): void {
    const index = this.toolIndex.get(toolCallId);
    if (index !== undefined) this.list[index] = part;
  }

  private openTextPart(id: string): TextUIPart {
    const text: TextUIPart = { type: "text", text: "", state: "streaming" };
    this.list.push(text);
    this.openText.set(id, text);
    return text;
  }

  /** Ends a tool part with its output or error; false for an unknown call. */
  private settleTool(
    toolCallId: string,
    end: { output: ToolPartOutput } | { errorText: string }
  ): boolean {
    const index = this.toolIndex.get(toolCallId);
    const current = index === undefined ? undefined : this.list[index];
    if (index === undefined || current?.type !== "dynamic-tool") return false;
    const { toolName, input } = current;
    // An approved call keeps its approval on its result.
    const approval =
      current.approval?.approved === true
        ? { approval: { ...current.approval, approved: true as const } }
        : {};
    this.list[index] =
      "output" in end
        ? {
            type: "dynamic-tool",
            toolName,
            toolCallId,
            state: "output-available",
            input,
            output: end.output,
            ...approval,
          }
        : {
            type: "dynamic-tool",
            toolName,
            toolCallId,
            state: "output-error",
            input,
            errorText: end.errorText,
            ...approval,
          };
    return true;
  }
}
