import { useQuery } from "@tanstack/react-query";
import {
  FileCheckCorner,
  FileText,
  FolderKanban,
  ImageIcon,
  Layers,
  Paperclip,
  Pencil,
  RotateCw,
} from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { CopyButton } from "@/components/copy-button";
import { Markdown } from "@/components/markdown";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { TooltipHint } from "@/components/ui/tooltip";
import type { AssistantPart } from "@/lib/assistant/turn-parts";
import { qualifiedEnvName } from "@/lib/nav-path";
import { formatBytes } from "@/lib/utils";
import {
  type ConversationMessage,
  getAllowanceQuery,
  type MessageContext,
} from "@/web/api/assistant";
import { listProjectsQuery } from "@/web/api/project-catalog";
import { layoutAnswer } from "./answer-layout";
import { AnswerRating } from "./answer-rating";
import { AnswerSteps } from "./answer-steps";
import {
  ApprovalBatchBar,
  ApprovalPart,
  approvalIdsOf,
  approvalPartsOf,
} from "./approval-part";
import { shouldSend } from "./composer-keys";
import { draftResultsOf } from "./draft-results";
import { useAssistantErrorText } from "./error-text";
import { MessageSources, type NamedEnvironment } from "./message-sources";

const NO_PROJECTS: never[] = [];

/** The Assistant's Markdown: links it made up are repaired or dropped. */
function AssistantMarkdown(
  props: Omit<React.ComponentProps<typeof Markdown>, "linkProjects">
) {
  const projects = useQuery(listProjectsQuery()).data ?? NO_PROJECTS;
  return <Markdown {...props} linkProjects={projects} />;
}

const renderStepText = (text: string) => (
  <AssistantMarkdown mode="static" className="text-sm" content={text} />
);

/**
 * What a question was asked about, under its bubble: the project, or the
 * environment with its project's name (when the caller still sees that
 * project; else the name stored with the question), marked "(deleted)" once
 * that project or environment is gone. An automatic question (the default)
 * has no label.
 */
function QuestionContextLabel({ context }: { context: MessageContext }) {
  const t = useTranslations("assistant");
  const projects = useQuery(listProjectsQuery()).data;
  const project = projects?.find((p) => p.id === context.projectId);
  const Icon = context.kind === "project" ? FolderKanban : Layers;
  let label = context.label ?? t("contextAuto");
  if (context.kind === "environment" && context.label && project) {
    label = qualifiedEnvName(context.label, project.name);
  }
  return (
    <span className="flex items-center gap-1">
      <Icon className="size-3" aria-hidden />
      <span data-question-context>
        {context.deleted ? `${label} ${t("contextDeleted")}` : label}
      </span>
    </span>
  );
}

/**
 * Actions under a message: hidden until the message is hovered or focused, or
 * one of them has its popup open (always visible on touch screens and on the
 * last answer).
 */
function actionsClass(always: boolean) {
  return always
    ? "flex gap-1 opacity-100"
    : "flex gap-1 opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100";
}

// Mirrors the API's limit (server/services/assistant.ts).
const MAX_MESSAGE_CHARS = 8000;

/**
 * The last question, edited in place: Enter or Send resends it (replacing
 * it and its answer), Escape or Cancel leaves it as it was. A refused resend
 * keeps the field open with the text (the caller says why).
 */
function QuestionEditor({
  initial,
  onSubmit,
  onCancel,
  disabled,
}: {
  initial: string;
  onSubmit: (text: string) => Promise<void>;
  onCancel: () => void;
  disabled: boolean;
}) {
  const t = useTranslations("assistant");
  const tCommon = useTranslations("common");
  const [value, setValue] = React.useState(initial);
  const [saving, setSaving] = React.useState(false);
  const ref = React.useRef<HTMLTextAreaElement>(null);
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const text = value.trim();
  const canSend =
    !disabled && !saving && text !== "" && text !== initial.trim();
  const submit = async () => {
    if (!canSend) return;
    setSaving(true);
    try {
      await onSubmit(text);
    } catch {
      // Said by the caller; the field stays open with the text.
    } finally {
      setSaving(false);
    }
  };
  return (
    <div data-edit-question className="flex w-full max-w-[85%] flex-col gap-2">
      <Textarea
        ref={ref}
        value={value}
        aria-label={t("editQuestion")}
        maxLength={MAX_MESSAGE_CHARS}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
            return;
          }
          if (
            shouldSend({
              key: e.key,
              shiftKey: e.shiftKey,
              isComposing: e.nativeEvent.isComposing,
              keyCode: e.keyCode,
            })
          ) {
            e.preventDefault();
            void submit();
          }
        }}
        className="max-h-60 rounded-2xl"
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {tCommon("cancel")}
        </Button>
        <Button size="sm" disabled={!canSend} onClick={() => void submit()}>
          {t("send")}
        </Button>
      </div>
    </div>
  );
}

/**
 * A message as the thread shows it: as read, or, for the answer that is
 * streaming, with its live parts.
 */
export type ShownMessage = Omit<ConversationMessage, "parts"> & {
  parts: AssistantPart[] | null;
};

/**
 * One message of the thread: the user's question, with what it asked about
 * and its attachments, or the assistant's answer.
 */
export function MessageView({
  message,
  projectBranches = false,
  ownEnvironment = null,
  isLast = false,
  onRetry,
  retryDisabled = false,
  onEdit,
  editDisabled = false,
  onOpenDraft,
  conversationId,
  rateable = false,
}: {
  message: ShownMessage;
  /** The chat, read again when an approval card is decided. */
  conversationId?: string;
  /** An answer to a question about project branches (not an environment). */
  projectBranches?: boolean;
  /** The environment the answered question asked about, if any. */
  ownEnvironment?: NamedEnvironment | null;
  /** The thread's last message: its actions stay visible. */
  isLast?: boolean;
  /** Asks the assistant again; offered on the last answer only. */
  onRetry?: () => void;
  retryDisabled?: boolean;
  /**
   * Resends the question with new text (replacing it and its answer);
   * offered on the last question only. Rejects when refused.
   */
  onEdit?: (text: string) => Promise<void>;
  editDisabled?: boolean;
  /** Opens the draft the answer saved (a chip under the answer). */
  onOpenDraft?: (draftId: string) => void;
  /** The chat's answers can be rated: not temporary, and the user's own. */
  rateable?: boolean;
}) {
  const t = useTranslations("assistant");
  const [editing, setEditing] = React.useState(false);
  const { codeText } = useAssistantErrorText();
  // A failed message stores only its code: a turn stopped at the daily cap is
  // worded with the current allowance (loaded by the workspace already).
  const allowance = useQuery({
    ...getAllowanceQuery(),
    enabled: message.errorCode === "assistant.daily_cap_reached",
  }).data;

  if (message.role === "user") {
    // Automatic is the default: only a project or environment is named.
    const labeled = !!message.context && message.context.kind !== "auto";
    return (
      <div
        data-message-role="user"
        className="group/message flex flex-col items-end gap-1"
      >
        {editing && onEdit ? (
          <QuestionEditor
            initial={message.content}
            disabled={editDisabled}
            onCancel={() => setEditing(false)}
            onSubmit={async (text) => {
              await onEdit(text);
              setEditing(false);
            }}
          />
        ) : (
          <>
            <div className="max-w-[85%] rounded-lg bg-muted px-3 py-2 text-sm break-words">
              <Markdown mode="static" lineBreaks content={message.content} />
            </div>
            <div data-message-actions className={actionsClass(false)}>
              <CopyButton value={message.content} label={t("copyQuestion")} />
              {onEdit && (
                <TooltipHint label={t("editQuestion")}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => setEditing(true)}
                    disabled={editDisabled}
                    aria-label={t("editQuestion")}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                </TooltipHint>
              )}
            </div>
          </>
        )}
        {message.files.length > 0 && (
          <ul
            className="flex max-w-[85%] flex-wrap justify-end gap-1.5"
            aria-label={t("attachedFiles")}
          >
            {message.files.map((f) => (
              <li
                key={f.id}
                data-sent-file
                className="flex min-w-0 items-center gap-1.5 rounded-md border px-2 py-1 text-xs"
              >
                {f.mediaType.startsWith("image/") ? (
                  <ImageIcon className="size-3.5 shrink-0" aria-hidden />
                ) : (
                  <FileText className="size-3.5 shrink-0" aria-hidden />
                )}
                <span className="truncate">{f.filename}</span>
                <span className="shrink-0 text-muted-foreground">
                  {formatBytes(f.size)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {(labeled || message.attachmentIds.length > 0) && (
          <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {labeled && message.context && (
              <QuestionContextLabel context={message.context} />
            )}
            {message.attachmentIds.length > 0 && (
              <span className="flex items-center gap-1">
                <Paperclip className="size-3" />
                {t("attachedCount", { count: message.attachmentIds.length })}
              </span>
            )}
          </div>
        )}
      </div>
    );
  }

  const pending = message.status === "queued" || message.status === "streaming";
  // An answer with parts shows its steps, then its last step's text; one
  // from before parts, its content.
  const layout = message.parts ? layoutAnswer(message.parts, !pending) : null;
  const answer = layout ? layout.answer : message.content;
  const approvalParts = approvalPartsOf(
    message.parts?.filter((part) => part.type === "dynamic-tool")
  );
  return (
    <div
      data-message-role="assistant"
      className="group/message flex flex-col gap-2"
      aria-busy={pending}
    >
      {layout && (
        <AnswerSteps
          steps={layout.steps}
          collapsed={layout.collapsed}
          pending={pending}
          renderText={renderStepText}
        />
      )}
      {!pending && conversationId && approvalParts.length > 0 && (
        <>
          {approvalParts.length > 1 && (
            <ApprovalBatchBar
              conversationId={conversationId}
              approvalIds={approvalIdsOf(approvalParts)}
            />
          )}
          {approvalParts.map((part) => (
            <ApprovalPart
              key={part.toolCallId}
              conversationId={conversationId}
              part={part}
            />
          ))}
        </>
      )}
      {answer && (
        <AssistantMarkdown
          mode="streaming"
          animating={pending}
          className="text-sm"
          content={answer}
        />
      )}
      {message.status === "awaiting_approval" && (
        <p data-awaiting-approval="" className="text-xs text-muted-foreground">
          {t("awaitingApproval")}
        </p>
      )}
      {pending && (
        <span className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner aria-hidden />
          {message.status === "queued" ? t("queued") : t("streaming")}
        </span>
      )}
      {message.status === "failed" &&
        message.errorCode === "assistant.stopped" && (
          <p className="text-xs text-muted-foreground">
            {codeText(message.errorCode)}
          </p>
        )}
      {message.status === "failed" &&
        message.errorCode !== "assistant.stopped" && (
          <Alert variant="destructive">
            <AlertDescription>
              {codeText(
                message.errorCode,
                allowance ? { resetsAt: allowance.resetsAt } : undefined
              )}
            </AlertDescription>
          </Alert>
        )}
      {!pending &&
        onOpenDraft &&
        draftResultsOf(message.parts).map((draft) => (
          <div
            key={draft.draftId}
            data-draft-chip
            className="flex w-fit items-center gap-2 rounded-lg border px-3 py-1.5 text-sm"
          >
            <FileCheckCorner
              className="size-4 text-muted-foreground"
              aria-hidden
            />
            <span>{t("draftReady")}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenDraft(draft.draftId)}
            >
              {t("openDraft")}
            </Button>
          </div>
        ))}
      {!pending && (
        <MessageSources
          sources={message.sources}
          toolCalls={message.toolCalls}
          projectBranches={projectBranches}
          ownEnvironment={ownEnvironment}
        />
      )}
      {!pending && (
        <div data-message-actions className={actionsClass(isLast)}>
          {message.content && (
            <CopyButton value={message.content} label={t("copyAnswer")} />
          )}
          {rateable &&
            conversationId &&
            (message.status === "done" || message.status === "failed") &&
            message.errorCode !== "assistant.stopped" && (
              <AnswerRating
                conversationId={conversationId}
                messageId={message.id}
                rating={message.rating}
              />
            )}
          {isLast && onRetry && (
            <TooltipHint label={t("retry")}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={onRetry}
                disabled={retryDisabled}
                aria-label={t("retry")}
                className="text-muted-foreground hover:text-foreground"
              >
                <RotateCw className="size-3.5" />
              </Button>
            </TooltipHint>
          )}
        </div>
      )}
    </div>
  );
}
