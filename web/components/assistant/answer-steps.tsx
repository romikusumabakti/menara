import {
  ChevronRight,
  ShieldCheck,
  ShieldQuestionMark,
  ShieldX,
  TriangleExclamationPoint,
} from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Spinner } from "@/components/ui/spinner";
import type { ToolPartOutput } from "@/lib/assistant/turn-parts";
import { type AnswerStep, type ToolPart, toolSubject } from "./answer-layout";
import { toolLabel } from "./tool-label";

/** The refusal a call's output carries (code and params; the chat words it). */
function refusalOf(
  tool: ToolPart
): { code: string; params: Record<string, string | number> } | null {
  if (tool.state !== "output-available") return null;
  const output = tool.output as Partial<ToolPartOutput> | undefined;
  return output?.ok === false && typeof output.code === "string"
    ? { code: output.code, params: output.params ?? {} }
    : null;
}

/**
 * One tool call. Its spinner turns only while the answer runs (`pending`):
 * an answer that ended with the call unfinished (stopped, interrupted)
 * shows it as failed. A call waiting for the person's approval, approved
 * or denied shows a shield; a refused call names its refusal (worded from
 * its code, never the server's text).
 */
function ToolChip({ tool, pending }: { tool: ToolPart; pending: boolean }) {
  const t = useTranslations("assistant");
  const tErrors = useTranslations("actionErrors");
  const input =
    typeof tool.input === "object" && tool.input !== null
      ? (tool.input as Record<string, unknown>)
      : {};
  const subject = toolSubject(input);
  const label = toolLabel(t, tool.toolName);
  const unfinished =
    tool.state === "input-streaming" || tool.state === "input-available";
  const running = unfinished && pending;
  const refused = refusalOf(tool);
  const denied =
    tool.state === "output-denied" ||
    (tool.state === "approval-responded" && tool.approval.approved === false);
  const failed =
    tool.state === "output-error" ||
    refused !== null ||
    (unfinished && !pending);
  const refusal =
    refused && tErrors.has(refused.code as never)
      ? tErrors(refused.code as never, refused.params as never)
      : null;
  return (
    <li
      data-tool-chip={tool.state}
      title={refusal ?? undefined}
      className="flex min-w-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs text-muted-foreground"
    >
      {running && <Spinner className="size-3" aria-hidden />}
      {failed && (
        <TriangleExclamationPoint
          className="size-3 text-destructive"
          aria-hidden
        />
      )}
      {tool.state === "approval-requested" && (
        <ShieldQuestionMark className="size-3" aria-hidden />
      )}
      {denied && <ShieldX className="size-3 text-destructive" aria-hidden />}
      {tool.approval?.approved === true && !failed && (
        <ShieldCheck className="size-3" aria-hidden />
      )}
      <span className="truncate">
        {subject ? `${label} · ${subject}` : label}
      </span>
      {refusal && <span className="sr-only">{refusal}</span>}
    </li>
  );
}

/**
 * The steps an answer took before it: each step's text, muted, then a chip
 * per tool it called. A collapsible group, open while the answer streams
 * and folded once `collapsed` (a finished answer); the reader can open it
 * again. `renderText` renders a step's text (markdown). `pending`: the
 * answer still runs (its unfinished tool calls spin).
 */
export function AnswerSteps({
  steps,
  collapsed,
  pending,
  renderText,
}: {
  steps: AnswerStep[];
  collapsed: boolean;
  pending: boolean;
  renderText: (text: string) => React.ReactNode;
}) {
  const t = useTranslations("assistant");
  const [open, setOpen] = React.useState(!collapsed);
  // Folds when the answer finishes; a reader's own toggle stays until then.
  const [seenCollapsed, setSeenCollapsed] = React.useState(collapsed);
  if (seenCollapsed !== collapsed) {
    setSeenCollapsed(collapsed);
    setOpen(!collapsed);
  }
  if (steps.length === 0) return null;
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-answer-steps=""
      className="text-sm"
    >
      <CollapsibleTrigger className="group flex w-fit items-center gap-1 rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
        <ChevronRight className="size-4 transition-transform group-data-[panel-open]:rotate-90" />
        {t("toolSteps", { count: steps.length })}
        <span className="sr-only">
          {open ? t("hideSteps") : t("showSteps")}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-col gap-3 border-s ps-3">
        {steps.map((step, index) => (
          <div
            // Steps only grow at the end, never reorder.
            key={index}
            data-answer-step=""
            className="flex flex-col gap-1.5"
          >
            {step.text.trim() !== "" && (
              <div data-step-text="" className="text-muted-foreground">
                {renderText(step.text)}
              </div>
            )}
            {step.tools.length > 0 && (
              <ul className="flex flex-wrap gap-1.5">
                {step.tools.map((tool) => (
                  <ToolChip
                    key={tool.toolCallId}
                    tool={tool}
                    pending={pending}
                  />
                ))}
              </ul>
            )}
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}
