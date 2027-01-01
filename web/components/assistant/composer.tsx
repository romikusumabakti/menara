import { ArrowUp, Paperclip, Square, Ticket, Upload, X } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import {
  DropOverlay,
  pasteFiles,
  useFileDrop,
} from "@/components/files/file-drop";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { TooltipHint } from "@/components/ui/tooltip";
import type { AttachmentRef } from "@/lib/assistant/attachment-refs";
import type { QuestionContextInput } from "@/lib/assistant/context";
import { UPLOAD_ACCEPT } from "@/lib/assistant/upload-types";
import { ApiError } from "@/web/api/client";
import { AttachmentPicker, type PickedAttachment } from "./attachment-picker";
import {
  composerDrafts,
  type DraftKey,
  EMPTY_DRAFT,
  useComposerDraft,
} from "./composer-drafts";
import { shouldSend } from "./composer-keys";
import { ContextPicker } from "./context-picker";
import { useAssistantErrorText } from "./error-text";
import { FileChips, useFileUploads } from "./file-chips";
import { useMentions } from "./mention-popover";
import type { PageSubject } from "./page-subject";
import { SubjectChip, useSubjectName } from "./subject-chip";

// Mirrors the API's limits (server/services/assistant.ts).
const MAX_MESSAGE_CHARS = 8000;
const MAX_ATTACHMENTS = 10;

/**
 * The focus is still with the chat of `box` (its pane, or everything docked
 * beside the page) or nowhere: the user has not gone on to something else.
 */
function focusNearby(box: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (!box || !active || active === document.body) return true;
  const chat = box.closest("#assistant-panel, [data-chat-pane]");
  return (chat ?? box.closest("[data-composer]"))?.contains(active) ?? false;
}

/**
 * The question box: text, uploaded files and ticked Jira attachments (one
 * Attach menu: "Upload files" or "From an issue"; files can also be dropped
 * on the box or pasted), the context chip and the send (Stop while an answer runs), all in one
 * rounded container with the disclaimer under it. An `@` mention
 * anywhere in the text sets the chip too (see `useMentions`). A refused send
 * (daily cap, busy, not configured) is shown above the box, worded from its
 * code; the text and files are kept so it can be sent again. That it is being
 * sent, and the refusal, are part of the draft too: a box opened meanwhile
 * shows the same and cannot send the question a second time. What the
 * question names as on screen (`subject`) is a removable label inside the box.
 *
 * What is typed, attached and picked is the draft of `draftKey` (the open
 * chat, see `composer-drafts`), so each chat keeps its own; the chip shows
 * `context`, which the caller resolves from that draft.
 */
export function Composer({
  id,
  disabled,
  running,
  stopping = false,
  onStop,
  onSend,
  focusKey,
  draftKey,
  userId,
  context,
  subject = null,
  onRemoveSubject,
  capResetsAt,
  readsImages = true,
  autoFocus = true,
}: {
  /** The textarea's DOM id: two boxes on screen need different ones. */
  id: string;
  /** An answer is still running, or the assistant cannot take questions. */
  disabled: boolean;
  /** An answer is running: the send button becomes Stop. */
  running: boolean;
  /** A stop request is in flight: Stop is disabled until it settles. */
  stopping?: boolean;
  /** Stops the running answer. */
  onStop: () => void;
  onSend: (
    text: string,
    attachments: AttachmentRef[],
    fileIds: string[]
  ) => Promise<void>;
  /** The box takes focus on mount and whenever this changes. */
  focusKey: string | number | null;
  /** The draft this box shows and edits: the open chat, or NEW_CHAT. */
  draftKey: DraftKey;
  /** The signed-in user (`useDraftUser`); null: nothing to show or keep. */
  userId: string | null;
  /**
   * What the next question is about (the chip beside the attachments): the
   * draft's context as the caller resolved it. A pick writes the draft.
   */
  context: QuestionContextInput;
  /** What the next question names as on screen; `onSend` sends it along. */
  subject?: PageSubject | null;
  onRemoveSubject?: () => void;
  /** Set (ISO) when today's limit is reached: says when it resets. */
  capResetsAt?: string | null;
  /** False: the configured model cannot view images (said under them). */
  readsImages?: boolean;
  /** False: no focus on mount (Home); a `focusKey` change still focuses. */
  autoFocus?: boolean;
}) {
  const t = useTranslations("assistant");
  const tSubject = useTranslations("assistant.subject");
  const { errorText } = useAssistantErrorText();
  const subjectName = useSubjectName();
  const [draft, updateDraft] = useComposerDraft(userId, draftKey);
  const { text, attachments, sending, error } = draft;
  const setText = (next: string) => updateDraft((d) => ({ ...d, text: next }));
  const setAttachments = (
    change: (prev: PickedAttachment[]) => PickedAttachment[]
  ) => updateDraft((d) => ({ ...d, attachments: change(d.attachments) }));
  const setContext = (next: QuestionContextInput) =>
    updateDraft((d) => ({ ...d, context: next, contextPicked: true }));
  const [pickerOpen, setPickerOpen] = React.useState(false);

  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  // An addon focuses its first `input` on a click, which here is the hidden
  // file input; empty space in an addon focuses the text instead.
  const focusTextOnBlank = (e: React.MouseEvent<HTMLElement>) => {
    if (e.target === e.currentTarget) textareaRef.current?.focus();
  };
  const fileInput = React.useRef<HTMLInputElement>(null);
  const uploads = useFileUploads(userId, draftKey);
  // Files can be added while an answer runs, for the next question; past
  // the limit, add() says so.
  const drop = useFileDrop(uploads.add, false);
  const mentions = useMentions({
    text,
    onTextChange: setText,
    onPick: setContext,
    resetKey: draftKey,
    textareaRef,
    disabled,
  });

  const mounted = React.useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: focusKey is the trigger.
  React.useEffect(() => {
    const first = !mounted.current;
    mounted.current = true;
    if (first && !autoFocus) return;
    textareaRef.current?.focus();
  }, [focusKey]);

  const canSend =
    !disabled && !sending && !uploads.uploading && text.trim().length > 0;

  const hasAttached =
    attachments.length > 0 || uploads.files.length > 0 || !!uploads.notice;

  const send = async () => {
    // The chat it is sent from: the user may open another before it resolves.
    const key = draftKey;
    // Asked of the store: another box may have sent it since this one drew.
    if (!canSend || !userId || composerDrafts.get(key).sending) return;
    const session = composerDrafts.session();
    // The files this question carries; one added while it is sent stays.
    const sentFiles = new Set(uploads.files.map((f) => f.key));
    // So does another label carried into the draft while it is sent.
    const carried = draft.subject;
    const sentSubject = JSON.stringify(subject?.subject);
    composerDrafts.update(key, (d) => ({ ...d, sending: true, error: null }));
    try {
      await onSend(
        text.trim(),
        attachments.map((a) => ({ issueKey: a.issueKey, attachmentId: a.id })),
        uploads.fileIds
      );
      if (composerDrafts.session() !== session) return;
      // Sent: the text, attachments and files belong to the question now;
      // the chip keeps the context just sent.
      composerDrafts.update(key, (d) => ({
        ...EMPTY_DRAFT,
        context: d.context,
        contextPicked: d.contextPicked,
        subject:
          d.subject === carried ||
          JSON.stringify(d.subject?.subject) === sentSubject
            ? null
            : d.subject,
        files: d.files.filter((f) => !sentFiles.has(f.key)),
      }));
      if (focusNearby(textareaRef.current)) textareaRef.current?.focus();
    } catch (e) {
      if (composerDrafts.session() !== session) return;
      // The label's object: named, since the page may have dropped its label.
      const gone =
        subject && e instanceof ApiError && e.code === "assistant.subject_gone";
      const error = gone
        ? tSubject("gone", { name: subjectName(subject.subject.kind, subject) })
        : errorText(e);
      composerDrafts.update(key, (d) => ({ ...d, sending: false, error }));
    }
  };

  const add = (picked: PickedAttachment[]) =>
    setAttachments((prev) => {
      const seen = new Set(prev.map((a) => a.id));
      return [...prev, ...picked.filter((a) => !seen.has(a.id))].slice(
        0,
        MAX_ATTACHMENTS
      );
    });

  // A container, so the footer adapts to the chat column, not the viewport.
  // Files are dropped on the input box itself (its overlay covers exactly
  // the box), not on the notices or the disclaimer around it.
  return (
    <div
      data-composer
      className="@container/composer relative flex flex-col gap-2"
    >
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {capResetsAt && (
        <p className="text-sm text-destructive" role="status">
          {t("usageCapReached", { time: new Date(capResetsAt) })}
        </p>
      )}
      <InputGroup className="rounded-2xl" {...drop.dropProps}>
        <DropOverlay show={drop.dragging} />
        {(hasAttached || subject) && (
          <InputGroupAddon
            align="block-start"
            className="flex-col items-start"
            onClick={focusTextOnBlank}
          >
            {subject && (
              <SubjectChip
                subject={subject}
                onRemove={() => {
                  onRemoveSubject?.();
                  textareaRef.current?.focus();
                }}
              />
            )}
            {attachments.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <ul className="flex flex-wrap gap-1.5">
                  {attachments.map((a) => (
                    <li key={a.id}>
                      <Badge variant="secondary" className="max-w-64">
                        <span className="truncate">
                          {a.issueKey} · {a.filename}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setAttachments((prev) =>
                              prev.filter((p) => p.id !== a.id)
                            )
                          }
                          aria-label={t("removeAttachment", {
                            name: a.filename,
                          })}
                          className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        >
                          <X />
                        </button>
                      </Badge>
                    </li>
                  ))}
                </ul>
                <p className="text-xs font-normal text-amber-600 dark:text-amber-500">
                  {t("attachmentWarning")}
                </p>
              </div>
            )}
            <FileChips uploads={uploads} readsImages={readsImages} />
          </InputGroupAddon>
        )}
        <InputGroupTextarea
          ref={textareaRef}
          id={id}
          value={text}
          {...mentions.inputProps}
          onChange={mentions.onChange}
          onSelect={mentions.onSelect}
          onPaste={pasteFiles(uploads.add)}
          onKeyDown={(e) => {
            if (mentions.onKeyDown(e)) return;
            if (
              shouldSend({
                key: e.key,
                shiftKey: e.shiftKey,
                isComposing: e.nativeEvent.isComposing,
                keyCode: e.keyCode,
              })
            ) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder={t("placeholder")}
          aria-label={t("placeholder")}
          maxLength={MAX_MESSAGE_CHARS}
          rows={2}
          className="field-sizing-content max-h-60"
        />
        <InputGroupAddon align="block-end" onClick={focusTextOnBlank}>
          <DropdownMenu>
            <TooltipHint label={t("attach")}>
              <DropdownMenuTrigger
                render={
                  <InputGroupButton size="icon-sm" aria-label={t("attach")} />
                }
              >
                <Paperclip />
              </DropdownMenuTrigger>
            </TooltipHint>
            <DropdownMenuContent align="start">
              <DropdownMenuItem
                disabled={uploads.full}
                onClick={() => fileInput.current?.click()}
              >
                <Upload />
                {t("attachFiles")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={attachments.length >= MAX_ATTACHMENTS}
                onClick={() => setPickerOpen(true)}
              >
                <Ticket />
                {t("attachFromIssue")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            accept={UPLOAD_ACCEPT}
            data-testid="composer-file-input"
            onChange={(e) => {
              uploads.add(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <ContextPicker
            value={context}
            onChange={setContext}
            disabled={disabled}
          />
          {running ? (
            <TooltipHint label={t("stop")}>
              <InputGroupButton
                variant="default"
                size="icon-sm"
                className="ms-auto rounded-full"
                aria-label={t("stop")}
                onClick={onStop}
                disabled={stopping}
              >
                <Square className="fill-current" />
              </InputGroupButton>
            </TooltipHint>
          ) : (
            <TooltipHint label={t("sendTooltip")}>
              <InputGroupButton
                variant="default"
                size="icon-sm"
                className="ms-auto rounded-full"
                aria-label={t("send")}
                onClick={() => void send()}
                disabled={!canSend}
              >
                <ArrowUp />
              </InputGroupButton>
            </TooltipHint>
          )}
        </InputGroupAddon>
      </InputGroup>
      <p className="text-center text-xs text-muted-foreground">
        {t("disclaimer")}
      </p>
      {mentions.popover}
      <AttachmentPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        max={MAX_ATTACHMENTS}
        picked={new Set(attachments.map((a) => a.id))}
        onAdd={add}
      />
    </div>
  );
}
