import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  type InputRequiredResult,
  inputRequired,
  type McpServer,
  PROTOCOL_VERSION_META_KEY,
  type ServerContext,
  type ToolAnnotations,
  UrlElicitationRequiredError,
} from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import { type AgentRunResult, runAgentAction } from "@/lib/actions/run-agent";
import { errorSummary } from "@/lib/error-summary";
import type { McpCaller } from "./gate";
import {
  describeWithScope,
  listedActions,
  mayWrite,
  mcpToolName,
  scopeChallengeFor,
} from "./tool-access";
import { toolError } from "./tool-kit";

// The MCP tools, generated from the action registry (lib/actions): one tool
// per action the caller's role may do somewhere, every call through the
// agent runner (permission on the target, environment and approval rules,
// output filter). A call that needs the person's approval answers with the
// approval page's URL in the form the client understands:
//   - 2026-07-28 clients that declare URL elicitation: an input-required
//     result with a URL elicitation; the client retries the call when the
//     person is done, and the retry consumes the approval;
//   - 2025-11-25 clients: the -32042 URL elicitation error. A stateless
//     2025-era request carries no client capabilities (they came with
//     `initialize`, on another request), so the version decides; the
//     error's message carries the same instructions as the text below;
//   - any other client: a tool error with the URL, the approval id and
//     "approve it, then call this tool again with the same arguments".

/** The key of the approval's URL elicitation in an input-required result. */
const APPROVAL_INPUT = "approval";

/** The 2025-era revisions that know URL elicitation and its -32042 error. */
const URL_ELICITATION_LEGACY_VERSIONS: ReadonlySet<string> = new Set([
  "2025-11-25",
]);

/** The tool's MCP annotations: from the action's risk and its own hints. */
export function annotationsOf(def: AnyActionDefinition): ToolAnnotations {
  if (!mayWrite(def)) return { readOnlyHint: true, openWorldHint: false };
  return {
    readOnlyHint: false,
    openWorldHint: false,
    // The action's own hint (a write that changes what is running), else
    // the risk's: a per-input risk may be destructive for some inputs.
    destructiveHint: def.destructiveHint ?? def.risk !== "write",
    ...(def.idempotent && { idempotentHint: true }),
  };
}

/** One line per call: never the input, the output or a token. */
function logCall(
  tool: string,
  caller: McpCaller,
  startedAt: number,
  outcome: "ok" | "error" | "approval"
): void {
  const ms = Math.round(performance.now() - startedAt);
  console.info(
    `[mcp] tool=${tool} user=${caller.viewer.userId} client=${caller.clientId} ms=${ms} outcome=${outcome}`
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A successful call: the output as text, and structured when an object. */
function okResult(output: unknown): CallToolResult {
  return {
    // structuredContent must be a JSON object; a bare value is text only.
    ...(isRecord(output) ? { structuredContent: output } : {}),
    content: [{ type: "text", text: JSON.stringify(output) }],
  };
}

/**
 * A refusal in words: `"<code>: <message>"` with the code and params as
 * structured content. A read tool's guidance (toolRefused) is the text
 * alone, as the read tools have always answered.
 */
function refusalResult(
  refusal: Extract<AgentRunResult, { status: "refused" }>
): CallToolResult {
  const { code, message } = refusal;
  const { message: paramMessage, ...rest } = refusal.params;
  if (code === "toolRefused") {
    const text = typeof paramMessage === "string" ? paramMessage : message;
    return { isError: true, content: [{ type: "text", text }] };
  }
  // A core's text travels as params.message (lib/actions/areas/shared); it
  // is the message here, so it is not repeated among the params.
  const params =
    paramMessage === undefined || paramMessage === message
      ? rest
      : refusal.params;
  return toolError(code, message, params);
}

type Approval = Extract<AgentRunResult, { status: "approvalRequired" }>;

/** What the agent reads when the call waits for the person. */
function approvalText(approval: Approval): string {
  return `This call needs the person's approval. Open ${approval.url} to approve it, then call this tool again with the same arguments. Approval ${approval.approvalId}, open until ${approval.expiresAt.toISOString()}.`;
}

/** How this request's client is told an approval is needed. */
type ApprovalTransport = "inputRequired" | "urlElicitationError" | "text";

function approvalTransportOf(ctx: ServerContext): ApprovalTransport {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  if (envelope?.[PROTOCOL_VERSION_META_KEY] !== undefined) {
    const capabilities = envelope[CLIENT_CAPABILITIES_META_KEY] as
      | { elicitation?: { url?: unknown } }
      | undefined;
    // A retry that already answered the elicitation while the approval is
    // still open gets the text: asking again would loop the client.
    const answered = ctx.mcpReq.inputResponses?.[APPROVAL_INPUT] !== undefined;
    return capabilities?.elicitation?.url !== undefined && !answered
      ? "inputRequired"
      : "text";
  }
  const version = ctx.http?.req?.headers.get("mcp-protocol-version");
  return version && URL_ELICITATION_LEGACY_VERSIONS.has(version)
    ? "urlElicitationError"
    : "text";
}

function approvalResult(
  name: string,
  approval: Approval,
  ctx: ServerContext
): CallToolResult | InputRequiredResult {
  const message = `${name} needs your approval. Open the page, check the call and approve or deny it.`;
  switch (approvalTransportOf(ctx)) {
    case "inputRequired":
      return inputRequired({
        inputRequests: {
          [APPROVAL_INPUT]: inputRequired.elicitUrl({
            url: approval.url,
            message,
          }),
        },
      });
    case "urlElicitationError":
      throw new UrlElicitationRequiredError(
        [
          {
            mode: "url",
            url: approval.url,
            message,
            elicitationId: approval.approvalId,
          },
        ],
        approvalText(approval)
      );
    case "text":
      return toolError("approvalRequired", approvalText(approval), {
        approvalId: approval.approvalId,
        url: approval.url,
        expiresAt: approval.expiresAt.toISOString(),
      });
  }
}

/** Runs one call of `def` for the caller through the agent runner. */
async function callAction(
  caller: McpCaller,
  def: AnyActionDefinition,
  name: string,
  input: unknown,
  ctx: ServerContext
): Promise<CallToolResult | InputRequiredResult> {
  const startedAt = performance.now();
  let result: AgentRunResult;
  try {
    result = await runAgentAction(
      {
        scope: caller.viewer.scope,
        via: {
          channel: "mcp",
          client: caller.clientName,
          clientId: caller.clientId,
        },
        bindingKey: caller.clientId,
      },
      def.id,
      input,
      { signal: ctx.mcpReq.signal }
    );
  } catch (error) {
    console.error(`[mcp] tool ${name} failed: ${errorSummary(error)}`);
    logCall(name, caller, startedAt, "error");
    return {
      isError: true,
      content: [{ type: "text", text: `${name} failed unexpectedly` }],
    };
  }
  switch (result.status) {
    case "ok":
      logCall(name, caller, startedAt, "ok");
      return okResult(result.output);
    case "refused":
      logCall(name, caller, startedAt, "error");
      return refusalResult(result);
    case "approvalRequired":
      logCall(name, caller, startedAt, "approval");
      return approvalResult(name, result, ctx);
  }
}

/** Registers a tool for every action listed for the caller. */
export function registerActionTools(
  server: McpServer,
  caller: McpCaller
): void {
  for (const def of listedActions(caller)) {
    const name = mcpToolName(def);
    server.registerTool(
      name,
      {
        ...(def.mcpTitle && { title: def.mcpTitle }),
        description: describeWithScope(name, def.description),
        // Widened for the SDK's overloads. The SDK validates the arguments
        // with it before the handler; the runner parses them again (the
        // tool schemas have no transforms, so the second parse is the same).
        inputSchema: def.input as z.ZodType,
        annotations: annotationsOf(def),
        scopeChallenge: scopeChallengeFor(caller, name),
      },
      (input: unknown, ctx: ServerContext) =>
        callAction(caller, def, name, input, ctx)
    );
  }
}
