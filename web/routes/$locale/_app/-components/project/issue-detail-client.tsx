import { useQuery } from "@tanstack/react-query";
import {
  CircleCheck,
  CircleX,
  Download,
  ExternalLink,
  Eye,
  Paperclip,
  RefreshCw,
  Trash,
  TriangleExclamationPoint,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useLocale, useTranslations } from "use-intl";
import { CopyButton } from "@/components/copy-button";
import { IssueTitleField } from "@/components/issue-title-field";
import {
  type AssignableUser,
  type IssueType,
  TypeIcon,
} from "@/components/issues-board";
import type { EditorHandle, UploadFile } from "@/components/knowledge-editor";
import { Markdown } from "@/components/markdown";
import { MarkdownEditor } from "@/components/markdown-editor";
import { RelativeTime } from "@/components/relative-time";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { TooltipHint } from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/user/user-avatar";
import { UserName } from "@/components/user/user-name";
import { Link, useRouter } from "@/i18n/navigation";
import { COMMENT_PUSH_RETRYABLE_AFTER_MS } from "@/lib/comment-push-state";
import type { LabelLite } from "@/lib/db/schema";
import { DATE_TIME } from "@/lib/format-date";
import { isInlineImageMime } from "@/lib/inline-image";
import { issueKey } from "@/lib/issue-key";
import { MAX_ATTACHMENT_BYTES } from "@/lib/jira/client";
import { mentionLink } from "@/lib/mentions";
import { isPageShortcutTarget } from "@/lib/page-shortcut";
import { scrollBehavior } from "@/lib/scroll-behavior";
import { cn, formatBytes } from "@/lib/utils";
import { ApiError } from "@/web/api/client";
import {
  deleteIssueAttachment,
  type IssueAttachmentRow,
  uploadCommentAttachment,
} from "@/web/api/issue-attachments";
import type { IssueDetail } from "@/web/api/issues";
import {
  addComment,
  deleteComment,
  retryCommentPush,
  updateComment,
  updateIssue,
} from "@/web/api/issues";
import { listTreeNodesQuery } from "@/web/api/knowledge";
import { setIssueLabels } from "@/web/api/labels";
import { recordTestRun, type TestRunRow } from "@/web/api/test-runs";
import { AskAboutThisButton } from "@/web/components/assistant/ask-about-this";
import type { PageSubject } from "@/web/components/assistant/page-subject";
import { DiscussInChatButton } from "@/web/components/chat/discuss-in-chat";
import { IssueDiscussions } from "@/web/components/chat/issue-discussions";
import { CollapsibleDescription } from "./collapsible-description";
import { CommentMenu } from "./comment-menu";
import { CommentReactions } from "./comment-reactions";
import { IssueCompactHeader } from "./issue-compact-header";
import {
  IssueDatesLine,
  type IssuePatch,
  IssuePropertiesSidebar,
  IssuePropertyChips,
} from "./issue-detail-properties";
import { IssueTimeline } from "./issue-timeline";

type EnvOption = { id: string; name: string };
type TextField = "title" | "description";
type SaveState = "idle" | "saving" | "saved" | "error";

/** The server version the page's title/description edits are based on. Its
 *  `updatedAt` goes out with every text save (`expectedUpdatedAt`). */
type Base = { title: string; description: string; updatedAt: string };

const baseOf = (row: {
  title: string;
  description: string;
  updatedAt: string | Date;
}): Base => ({
  title: row.title,
  description: row.description,
  updatedAt: new Date(row.updatedAt).toISOString(),
});

/** The same URL asking for an inline render (the href may already carry a query). */
function inlineHref(href: string) {
  return `${href}${href.includes("?") ? "&" : "?"}inline=1`;
}

/** Raster images only: SVG can carry script, so it is download-only. */
function isPreviewable(a: IssueAttachmentRow) {
  return isInlineImageMime(a.mime) && !isOverJiraCap(a);
}

/** A Jira attachment the proxy refuses (413): it is opened in Jira instead. */
function isOverJiraCap(a: IssueAttachmentRow) {
  return a.source === "jira" && a.sizeBytes > MAX_ATTACHMENT_BYTES;
}

/** issueDetail message for a refused Jira attachment, by problem `code`. */
const JIRA_ATTACHMENT_ERRORS = {
  jira_unavailable: "attachmentJiraUnavailable",
  jira_attachment_too_large: "attachmentJiraTooLarge",
} as const;

async function refusalCode(res: Response): Promise<string | undefined> {
  try {
    const body: unknown = await res.json();
    return typeof body === "object" &&
      body !== null &&
      "code" in body &&
      typeof body.code === "string"
      ? body.code
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Saves a Jira attachment from a fetched blob rather than a plain link, so a
 * refusal (Jira down, too large) is told in a toast instead of a browser error
 * page. The proxy caps a download at MAX_ATTACHMENT_BYTES, so the blob stays
 * bounded. Resolves to the issueDetail message key of a failure, else null.
 */
async function downloadJiraAttachment(
  a: IssueAttachmentRow
): Promise<
  | (typeof JIRA_ATTACHMENT_ERRORS)[keyof typeof JIRA_ATTACHMENT_ERRORS]
  | "attachmentLoadFailed"
  | null
> {
  let res: Response;
  try {
    res = await fetch(a.href);
  } catch {
    return "attachmentJiraUnavailable";
  }
  if (!res.ok) {
    const code = await refusalCode(res);
    return code && code in JIRA_ATTACHMENT_ERRORS
      ? JIRA_ATTACHMENT_ERRORS[code as keyof typeof JIRA_ATTACHMENT_ERRORS]
      : "attachmentLoadFailed";
  }
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = a.filename;
  document.body.append(link);
  link.click();
  link.remove();
  // After the click has handed the URL to the download.
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return null;
}

/**
 * The issue page (Linear pattern): from `@3xl/page` a main column (title,
 * description, subtasks, attachments, test runs, comments) next to a
 * properties sidebar; below `@3xl/page` the properties are a chip row under the
 * title. The properties sidebar stays in view while the page scrolls; once
 * the title has scrolled away a compact header (key, title, jumps, Comment)
 * sticks to the top, a description over 480px starts collapsed, and `c`
 * focuses the comment composer. The header is a sibling of the layout, so the
 * page renders into #main-content's flex column.
 *
 * Title and description save on blur (the title also on Enter), only when
 * changed, carrying the `updatedAt` the page last saw: a stale save is refused
 * (409 `issueChanged`) and the page shows "Changed by someone else" with
 * Reload, which loads the server version and keeps the user's text on the
 * page to copy. Every update — property changes included — goes through one
 * queue, so each request sees the `updatedAt` the previous one returned.
 * Without `canEdit` (`issue: write`) everything is read-only.
 *
 * Keyed by the issue: the router keeps the page mounted when only the params
 * change (a Subtasks link), and no local state — text, labels, the base
 * version — may carry over to another issue.
 */
export function IssueDetailClient(props: IssueDetailProps) {
  return <IssueDetailView key={props.issue.id} {...props} />;
}

type IssueDetailProps = {
  issue: IssueDetail;
  users: AssignableUser[];
  environments: EnvOption[];
  siblings: {
    id: string;
    number: number;
    jiraKey: string | null;
    title: string;
  }[];
  attachments: IssueAttachmentRow[];
  testRuns: TestRunRow[];
  allLabels: LabelLite[];
  /** May change the issue (`issue: write`, as the server checks). */
  canEdit: boolean;
  /** The issue in Jira (`<base url>/browse/<key>`), when it is mirrored. */
  jiraUrl?: string | null;
  /** The issue, as the assistant names it. */
  subject?: PageSubject | null;
  /** Loads the issue's current server version (Reload after a conflict). */
  onReload: () => Promise<IssueDetail | null>;
  /** The signed-in user: a reply to their own comment mentions nobody. */
  viewerId?: string | null;
  /** The comment a permalink (`?comment=<id>`) points at: its thread opens,
   *  and it is scrolled to, focused and briefly highlighted. */
  focusCommentId?: string | null;
};

function IssueDetailView({
  issue,
  users,
  environments,
  siblings,
  attachments,
  testRuns,
  allLabels,
  canEdit,
  jiraUrl = null,
  subject = null,
  onReload,
  viewerId = null,
  focusCommentId = null,
}: IssueDetailProps) {
  const t = useTranslations("issueDetail");
  const tIssues = useTranslations("issues");
  const router = useRouter();

  const [title, setTitle] = React.useState(issue.title);
  const [description, setDescription] = React.useState(issue.description);
  const [labelIds, setLabelIds] = React.useState(issue.labels.map((l) => l.id));
  // The label set the server last confirmed (a successful toggle, or a
  // refetch). Once no toggle is waiting, the page shows it: a failed toggle
  // falls back to it, and a refetch brings in someone else's change.
  const serverLabelsRef = React.useRef(labelIds);
  const pendingLabelsRef = React.useRef(0);
  const issueLabelKey = issue.labels.map((l) => l.id).join(",");
  React.useEffect(() => {
    const ids = issueLabelKey ? issueLabelKey.split(",") : [];
    serverLabelsRef.current = ids;
    if (pendingLabelsRef.current === 0) setLabelIds(ids);
  }, [issueLabelKey]);
  const titleRef = React.useRef<HTMLTextAreaElement>(null);
  // The title row (the compact header shows once it scrolls out) and the
  // sections that header jumps to.
  const titleRowRef = React.useRef<HTMLElement>(null);
  const descriptionSectionRef = React.useRef<HTMLDivElement>(null);
  const commentsSectionRef = React.useRef<HTMLDivElement>(null);
  const composerRef = React.useRef<HTMLDivElement>(null);
  const descriptionRef = React.useRef<EditorHandle>(null);
  const keptRef = React.useRef<HTMLDivElement>(null);
  // Set by Reload; the effect below moves focus once the new state is drawn.
  const [focusAfterReload, setFocusAfterReload] = React.useState(false);
  const [comment, setComment] = React.useState("");
  // The composer's handle (flush reads a change still in its debounce) and
  // its key: a new key mounts an empty editor after a post.
  const commentEditorRef = React.useRef<EditorHandle>(null);
  const [composerKey, setComposerKey] = React.useState(0);
  const composerUploads = useCommentUploads(issue.id);
  const [posting, setPosting] = React.useState(false);
  const threads = React.useMemo(
    () => commentThreads(issue.comments),
    [issue.comments]
  );
  const [uploading, setUploading] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const [testNote, setTestNote] = React.useState("");
  const [recording, setRecording] = React.useState(false);

  const docs = useQuery({ ...listTreeNodesQuery(), enabled: canEdit });
  const linkableDocs = React.useMemo(
    () => (docs.data ?? []).map((n) => ({ title: n.title, slug: n.slug })),
    [docs.data]
  );

  // --- Conflict-safe text saves -------------------------------------------
  const baseRef = React.useRef<Base>(baseOf(issue));
  const queueRef = React.useRef<Promise<unknown>>(Promise.resolve());
  const conflictRef = React.useRef(false);
  const [saveState, setSaveState] = React.useState<
    Record<TextField, SaveState>
  >({ title: "idle", description: "idle" });
  const [conflict, setConflict] = React.useState(false);
  const [reloading, setReloading] = React.useState(false);
  // The user's own text after a Reload replaced it, to copy from.
  const [kept, setKept] = React.useState<Partial<
    Record<TextField, string>
  > | null>(null);

  const markSave = (field: TextField, state: SaveState) =>
    setSaveState((s) => ({ ...s, [field]: state }));

  /** Runs updates one at a time, in order. */
  function enqueue(job: () => Promise<void>): Promise<void> {
    const next = queueRef.current.then(job, job);
    queueRef.current = next.catch(() => {});
    return next;
  }

  // A newer server version (the refetch after any write brings it in) is
  // adopted — its text shown, its `updatedAt` sent next — when it changes no
  // field the user has edited here: only properties, or text the page still
  // shows unedited. Otherwise it is not adopted; the next save is refused and
  // Reload shows it, never overwriting either side. The description is read
  // through `flush()`, so keystrokes still in the editor's debounce count.
  const issueUpdatedAt = new Date(issue.updatedAt).toISOString();
  React.useEffect(() => {
    const base = baseRef.current;
    if (conflictRef.current || issueUpdatedAt <= base.updatedAt) return;
    const currentDescription = descriptionRef.current?.flush() ?? description;
    const titleFree = issue.title === base.title || title === base.title;
    const descriptionFree =
      issue.description === base.description ||
      currentDescription === base.description;
    if (!titleFree || !descriptionFree) return;
    if (issue.title !== base.title) setTitle(issue.title);
    if (issue.description !== base.description) {
      setDescription(issue.description);
    }
    baseRef.current = {
      title: issue.title,
      description: issue.description,
      updatedAt: issueUpdatedAt,
    };
  }, [issue.title, issue.description, issueUpdatedAt, title, description]);

  function saveText(field: TextField, raw: string) {
    if (!canEdit) return;
    const value = field === "title" ? raw.trim() : raw;
    if (field === "title" && !value) {
      // A title is required: an emptied one goes back to the saved one.
      setTitle(baseRef.current.title);
      return;
    }
    void enqueue(async () => {
      const base = baseRef.current;
      if (conflictRef.current || value === base[field]) return;
      markSave(field, "saving");
      const expectedUpdatedAt = base.updatedAt;
      const result = await updateIssue(
        issue.id,
        field === "title"
          ? { title: value, expectedUpdatedAt }
          : { description: value, expectedUpdatedAt }
      );
      if (result.success) {
        baseRef.current = baseOf(result.data);
        markSave(field, "saved");
        return;
      }
      if (result.code === "issueChanged") {
        conflictRef.current = true;
        setConflict(true);
        markSave(field, "idle");
        return;
      }
      markSave(field, "error");
    });
  }

  function onTitleChange(value: string) {
    setTitle(value);
    if (saveState.title !== "saving") markSave("title", "idle");
  }

  function onDescriptionChange(value: string) {
    setDescription(value);
    if (saveState.description !== "saving") markSave("description", "idle");
  }

  async function reload() {
    setReloading(true);
    const fresh = await onReload().catch(() => null);
    setReloading(false);
    if (!fresh) {
      toast.error(t("reloadFailed"));
      return;
    }
    // Keep what the user changed and the server never got.
    const base = baseRef.current;
    const mine: Partial<Record<TextField, string>> = {};
    if (title.trim() !== base.title && title.trim() !== fresh.title) {
      mine.title = title;
    }
    if (description !== base.description && description !== fresh.description) {
      mine.description = description;
    }
    baseRef.current = baseOf(fresh);
    conflictRef.current = false;
    setConflict(false);
    setTitle(fresh.title);
    setDescription(fresh.description);
    setSaveState({ title: "idle", description: "idle" });
    setKept(Object.keys(mine).length > 0 ? mine : null);
    setFocusAfterReload(true);
  }

  // After Reload: to the kept text when there is some (the user copies from
  // there), else to the title; the Reload button itself is gone.
  React.useEffect(() => {
    if (!focusAfterReload) return;
    setFocusAfterReload(false);
    const keptBox = keptRef.current?.querySelector("textarea");
    (keptBox ?? titleRef.current)?.focus();
  }, [focusAfterReload]);

  // --- Properties ------------------------------------------------------------
  function patch(data: IssuePatch) {
    void enqueue(async () => {
      const result = await updateIssue(issue.id, data);
      if (!result.success) {
        toast.error(t("saveFailed"));
        return;
      }
      // The write bumped `updatedAt`. Adopt it only when the row's text is the
      // one ours is based on (else someone changed it meanwhile — see above).
      const base = baseRef.current;
      if (
        result.data.title === base.title &&
        result.data.description === base.description
      ) {
        baseRef.current = baseOf(result.data);
      }
      if (data.status || data.jiraStatusId) {
        toast.success(tIssues("statusUpdated"));
      }
    });
  }

  // Shown at once, saved in the update queue (in order with every other
  // write); when the last waiting toggle is done the page shows the set the
  // server confirmed.
  function onLabelsChange(ids: string[]) {
    setLabelIds(ids);
    pendingLabelsRef.current += 1;
    void enqueue(async () => {
      try {
        const result = await setIssueLabels(issue.id, ids);
        if (result.success) serverLabelsRef.current = ids;
        else toast.error(t("saveFailed"));
      } finally {
        pendingLabelsRef.current -= 1;
        if (pendingLabelsRef.current === 0) {
          setLabelIds(serverLabelsRef.current);
        }
      }
    });
  }

  // A parent can't be self (already excluded server-side) or one of this issue's
  // own children — that would make a cycle.
  const childIds = new Set(issue.children.map((c) => c.id));
  const parentCandidates = siblings.filter((s) => !childIds.has(s.id));
  const projectKey = issue.project.key;

  const properties = {
    issue,
    readOnly: !canEdit,
    users,
    environments,
    parentCandidates,
    allLabels,
    labelIds,
    onPatch: patch,
    onLabelsChange,
  };

  // --- Comment links and the permalink ---------------------------------------
  const locale = useLocale();
  const links: CommentLinks = {
    permalink: (id) =>
      `${window.location.origin}/${locale}/${projectKey}/issues/${issue.number}?comment=${encodeURIComponent(id)}`,
    // Jira's own comment anchor on the issue's page.
    jira: (comment) =>
      jiraUrl && comment.jiraCommentId && !comment.deletedAt
        ? `${jiraUrl}?focusedCommentId=${encodeURIComponent(comment.jiraCommentId)}`
        : null,
  };

  // A permalink's comment: its thread opens (revealId), then once it is drawn
  // it is highlighted, scrolled to and focused. Each link is handled once; a
  // comment that is not on the issue (deleted for good) is told in a toast.
  const [revealId, setRevealId] = React.useState<string | null>(null);
  const [highlightedId, setHighlightedId] = React.useState<string | null>(null);
  const handledLinkRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!focusCommentId || handledLinkRef.current === focusCommentId) return;
    handledLinkRef.current = focusCommentId;
    if (!issue.comments.some((c) => c.id === focusCommentId)) {
      toast.error(tIssues("commentNotFound"));
      // The router leaves the scrolling of such a link to this page.
      titleRowRef.current?.scrollIntoView?.({ block: "start" });
      return;
    }
    setRevealId(focusCommentId);
  }, [focusCommentId, issue.comments, tIssues]);

  React.useEffect(() => {
    if (!revealId) return;
    let frame = 0;
    let tries = 0;
    const waitForComment = () => {
      if (document.getElementById(commentDomId(revealId))) {
        setHighlightedId(revealId);
        setRevealId(null);
      } else if (++tries <= 60) {
        frame = requestAnimationFrame(waitForComment);
      } else {
        // Given up: the discussions above may change again.
        setRevealId(null);
      }
    };
    waitForComment();
    return () => cancelAnimationFrame(frame);
  }, [revealId]);

  React.useEffect(() => {
    if (!highlightedId) return;
    const el = document.getElementById(commentDomId(highlightedId));
    // A smooth scroll waits while the tab is hidden, and the page may change
    // as soon as it is shown.
    const behavior = document.hidden ? "auto" : scrollBehavior();
    el?.scrollIntoView?.({ block: "center", behavior });
    el?.focus({ preventScroll: true });
    const timer = setTimeout(() => setHighlightedId(null), 2500);
    return () => clearTimeout(timer);
  }, [highlightedId]);

  // --- Attachments, test runs, comments -------------------------------------
  async function onRecordTest(passed: boolean) {
    setRecording(true);
    const result = await recordTestRun({
      issueId: issue.id,
      passed,
      note: testNote.trim() || undefined,
    });
    setRecording(false);
    if (!result.success) {
      toast.error(
        result.message === "no_environment"
          ? t("testNeedsEnv")
          : t("testRecordFailed")
      );
      return;
    }
    setTestNote("");
    toast.success(t("testRecorded"));
  }

  async function onUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // reset so re-picking the same file re-fires onChange
    if (!file) return;
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`/api/issues/${issue.id}/attachments`, {
        method: "POST",
        body: fd,
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        toast.error(
          body.error === "too_large"
            ? t("attachmentTooLarge")
            : t("attachmentFailed")
        );
        return;
      }
      toast.success(t("attachmentAdded"));
      // A raw upload, outside the API client's refetch.
      router.refresh({ includeRemote: true });
    } catch {
      toast.error(t("attachmentFailed"));
    } finally {
      setUploading(false);
    }
  }

  const [preview, setPreview] = React.useState<IssueAttachmentRow | null>(null);
  const [previewFailed, setPreviewFailed] = React.useState(false);

  function openPreview(a: IssueAttachmentRow) {
    setPreviewFailed(false);
    setPreview(a);
  }

  async function onDownloadJira(a: IssueAttachmentRow) {
    const failure = await downloadJiraAttachment(a);
    if (failure) toast.error(t(failure));
  }

  async function onDeleteAttachment(id: string) {
    const result = await deleteIssueAttachment(id);
    if (!result.success) toast.error(t("saveFailed"));
  }

  async function postComment() {
    const body = (commentEditorRef.current?.flush() ?? comment).trim();
    if (!body || posting || composerUploads.busy()) return;
    setPosting(true);
    const result = await addComment(
      issue.id,
      body,
      undefined,
      composerUploads.idsIn(body)
    );
    setPosting(false);
    if (!result.success) {
      toast.error(t("commentFailed"));
      return;
    }
    setComment("");
    composerUploads.reset();
    setComposerKey((k) => k + 1);
    toast.success(t("commentAdded"));
  }

  // --- Reading aids: jumps, Comment, `c` -----------------------------------
  // Focus follows the jump (the sections take tabIndex -1), so Tab and a
  // screen reader continue from there.
  function jumpTo(section: HTMLElement | null) {
    section?.scrollIntoView({ block: "start", behavior: scrollBehavior() });
    section?.focus({ preventScroll: true });
  }

  /** False when the composer's editor is not there yet (nothing focused). */
  function focusComposer(): boolean {
    const composer = commentEditorRef.current;
    if (!composer) return false;
    composerRef.current?.scrollIntoView({
      block: "center",
      behavior: scrollBehavior(),
    });
    return composer.focus();
  }

  // `c` writes a comment, as in Linear: not while typing, not from a dialog
  // or an open menu, never with a modifier (those chords are other keys').
  const onCommentKey = React.useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== "c" || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) {
      return;
    }
    if (e.isComposing || !isPageShortcutTarget(e.target)) return;
    // Taken only when it moved focus; else the "c" would be typed into the
    // editor that now has focus.
    if (focusComposer()) e.preventDefault();
  });
  React.useEffect(() => {
    if (!canEdit) return;
    const listener = (e: KeyboardEvent) => onCommentKey(e);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, [canEdit]);

  return (
    <>
      <IssueCompactHeader
        watchRef={titleRowRef}
        issueKey={issueKey({
          projectKey,
          number: issue.number,
          jiraKey: issue.jiraKey,
        })}
        title={title.trim() || issue.title}
        commentCount={issue.comments.length}
        onJumpDescription={() => jumpTo(descriptionSectionRef.current)}
        onJumpComments={() => jumpTo(commentsSectionRef.current)}
        onComment={
          canEdit
            ? () => {
                focusComposer();
              }
            : undefined
        }
      />
      <div
        data-slot="issue-layout"
        className="grid w-full max-w-6xl grid-cols-1 gap-8 @3xl/page:grid-cols-[minmax(0,1fr)_20rem]"
      >
        <div
          data-slot="issue-main"
          className="flex min-w-0 max-w-3xl flex-col gap-6"
        >
          {conflict ? (
            <Alert>
              <TriangleExclamationPoint />
              <AlertTitle>{t("conflictTitle")}</AlertTitle>
              <AlertDescription>
                <p>{t("conflictBody")}</p>
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-1"
                  disabled={reloading}
                  onClick={reload}
                >
                  <RefreshCw data-icon="inline-start" />
                  {t("conflictReload")}
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          {kept ? (
            <div
              ref={keptRef}
              data-slot="kept-text"
              className="flex flex-col gap-3 rounded-lg border bg-muted/40 p-3"
            >
              <div className="flex flex-col gap-0.5">
                <span className="text-sm font-medium">{t("keptTitle")}</span>
                <span className="text-sm text-muted-foreground">
                  {t("keptBody")}
                </span>
              </div>
              {(["title", "description"] as const).map((field) =>
                kept[field] === undefined ? null : (
                  <KeptText
                    key={field}
                    label={
                      field === "title"
                        ? tIssues("titleLabel")
                        : t("description")
                    }
                    value={kept[field]}
                  />
                )
              )}
              <div>
                <Button size="sm" variant="ghost" onClick={() => setKept(null)}>
                  {t("keptDismiss")}
                </Button>
              </div>
            </div>
          ) : null}

          {/* The page's h1 is the editable title, with its save status beside
          it (nothing reserved under it, nothing shifts when "Saving…"
          appears), "Ask about this", "Discuss in chat" and, for a mirrored
          issue, "Open in Jira" at the end. The meta line under it says who
          opened the issue and when. */}
          <header ref={titleRowRef} className="flex flex-col gap-1.5">
            <div className="flex items-start gap-3">
              <h1 className="min-w-0 flex-1 text-xl font-semibold break-words">
                {canEdit ? (
                  <IssueTitleField
                    ref={titleRef}
                    aria-label={tIssues("titleLabel")}
                    value={title}
                    onChange={onTitleChange}
                    onBlur={(e) => saveText("title", e.currentTarget.value)}
                    onEnter={() => titleRef.current?.blur()}
                    placeholder={t("titlePlaceholder")}
                  />
                ) : (
                  issue.title
                )}
              </h1>
              {canEdit ? (
                <SaveStatus
                  field="title"
                  state={saveState.title}
                  onRetry={() => saveText("title", title)}
                  inline
                />
              ) : null}
              {/* At most half the row: the sidebar leaves the title little. */}
              <div className="flex shrink-0 flex-col items-end gap-2 empty:hidden @xl/page:max-w-1/2 @xl/page:flex-row @xl/page:flex-wrap @xl/page:justify-end">
                <AskAboutThisButton subject={subject} size="sm" />
                <DiscussInChatButton
                  projectId={issue.projectId}
                  href={`/${projectKey}/issues/${issue.number}`}
                  size="sm"
                />
                {jiraUrl ? (
                  <Button
                    variant="outline"
                    size="sm"
                    nativeButton={false}
                    render={
                      <a
                        href={jiraUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                      />
                    }
                  >
                    {t("openInJira")}
                    <ExternalLink data-icon="inline-end" />
                  </Button>
                ) : null}
              </div>
            </div>
            <p
              data-slot="issue-meta"
              className="flex flex-wrap items-center gap-x-1.5 text-sm text-muted-foreground"
            >
              <span>
                {t("openedBy", {
                  name: issue.createdBy?.name ?? t("unknownUser"),
                })}
              </span>
              <span aria-hidden="true">·</span>
              <RelativeTime date={issue.createdAt} />
            </p>
          </header>

          <IssuePropertyChips {...properties} />
          <IssueDatesLine issue={issue} />

          {/* Description (scroll-mt-12: clear of the compact header) */}
          <div
            ref={descriptionSectionRef}
            tabIndex={-1}
            data-slot="issue-description"
            className="flex scroll-mt-12 flex-col gap-1 outline-none"
          >
            {canEdit ? (
              <>
                <CollapsibleDescription>
                  <MarkdownEditor
                    ref={descriptionRef}
                    borderless
                    value={description}
                    onChange={onDescriptionChange}
                    onBlur={(markdown) => saveText("description", markdown)}
                    linkableDocs={linkableDocs}
                    placeholder={t("descriptionPlaceholder")}
                    contentClassName="min-h-[8rem]"
                  />
                </CollapsibleDescription>
                <SaveStatus
                  field="description"
                  state={saveState.description}
                  onRetry={() => saveText("description", description)}
                />
              </>
            ) : issue.description.trim() ? (
              <CollapsibleDescription>
                <Markdown
                  mode="static"
                  allowImages
                  className="text-sm"
                  content={issue.description}
                />
              </CollapsibleDescription>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t("noDescription")}
              </p>
            )}
          </div>

          {/* Subtasks */}
          {issue.children.length > 0 ? (
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium">
                {t("subtasks")}
                <span className="ms-1.5 text-muted-foreground">
                  {issue.children.length}
                </span>
              </span>
              <ul className="flex flex-col gap-1">
                {issue.children.map((c) => (
                  <li key={c.id}>
                    <Link
                      href={`/${projectKey}/issues/${c.number}`}
                      className="flex items-center gap-2 rounded-md border p-2 hover:bg-muted/50"
                    >
                      <TypeIcon type={c.type as IssueType} />
                      <span className="font-mono text-sm text-muted-foreground">
                        {issueKey({
                          projectKey,
                          number: c.number,
                          jiraKey: c.jiraKey,
                        })}
                      </span>
                      <span className="flex-1 truncate text-sm">{c.title}</span>
                      <span className="text-xs text-muted-foreground">
                        {tIssues(`status.${c.status}`)}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {/* Attachments: no heading or count while empty; an editor only gets a
            quiet attach row. */}
          {attachments.length > 0 || canEdit ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                {attachments.length > 0 ? (
                  <span className="text-sm font-medium">
                    {t("attachments")}
                    <span className="ms-1.5 text-muted-foreground">
                      {attachments.length}
                    </span>
                  </span>
                ) : null}
                {canEdit ? (
                  <>
                    <Button
                      size="sm"
                      variant={attachments.length > 0 ? "outline" : "ghost"}
                      className={attachments.length > 0 ? undefined : "-ms-2"}
                      disabled={uploading}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Paperclip className="size-4" />
                      {uploading
                        ? t("attachmentUploading")
                        : t("attachmentAdd")}
                    </Button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      className="hidden"
                      onChange={onUpload}
                    />
                  </>
                ) : null}
              </div>
              {attachments.length > 0 ? (
                <ul className="flex flex-col gap-1">
                  {attachments.map((a) => (
                    <li
                      key={a.id}
                      className="flex items-center gap-2 rounded-md border p-2"
                    >
                      <Paperclip className="size-4 shrink-0 text-muted-foreground" />
                      <span className="flex-1 truncate text-sm">
                        {a.filename}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {formatBytes(a.sizeBytes)}
                      </span>
                      {a.source === "jira" ? (
                        <Badge variant="secondary">
                          {t("attachmentFromJira")}
                        </Badge>
                      ) : null}
                      {a.commentId ? (
                        <a
                          href={links.permalink(a.commentId)}
                          data-slot="attachment-comment-link"
                          className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                          onClick={(event) => {
                            event.preventDefault();
                            if (a.commentId) setRevealId(a.commentId);
                          }}
                        >
                          {t("attachmentInComment")}
                        </a>
                      ) : null}
                      {isPreviewable(a) ? (
                        <TooltipHint label={t("attachmentPreview")}>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={t("attachmentPreview")}
                            onClick={() => openPreview(a)}
                          >
                            <Eye className="size-4" />
                          </Button>
                        </TooltipHint>
                      ) : null}
                      {isOverJiraCap(a) ? (
                        jiraUrl ? (
                          <a
                            href={jiraUrl}
                            target="_blank"
                            rel="noreferrer noopener"
                            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                          >
                            <ExternalLink className="size-3.5" />
                            {t("attachmentOpenInJira")}
                          </a>
                        ) : null
                      ) : a.source === "jira" ? (
                        <TooltipHint label={t("attachmentDownload")}>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={t("attachmentDownload")}
                            onClick={() => onDownloadJira(a)}
                          >
                            <Download className="size-4" />
                          </Button>
                        </TooltipHint>
                      ) : (
                        <a
                          href={a.href}
                          className="text-muted-foreground hover:text-foreground"
                          aria-label={t("attachmentDownload")}
                        >
                          <Download className="size-4" />
                        </a>
                      )}
                      {canEdit && a.source === "menara" && !a.commentId ? (
                        <TooltipHint label={t("attachmentDelete")}>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={t("attachmentDelete")}
                            onClick={() => onDeleteAttachment(a.id)}
                          >
                            <Trash className="size-4 text-destructive" />
                          </Button>
                        </TooltipHint>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              <Dialog
                open={preview !== null}
                onOpenChange={(open) => {
                  if (!open) setPreview(null);
                }}
              >
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle className="truncate">
                      {preview?.filename}
                    </DialogTitle>
                  </DialogHeader>
                  {preview && previewFailed ? (
                    <p role="alert" className="text-sm text-muted-foreground">
                      {t(
                        preview.source === "jira"
                          ? "attachmentJiraUnavailable"
                          : "attachmentLoadFailed"
                      )}
                    </p>
                  ) : preview ? (
                    <img
                      src={inlineHref(preview.href)}
                      alt={preview.filename}
                      className="max-h-[70vh] w-full object-contain"
                      onError={() => setPreviewFailed(true)}
                    />
                  ) : null}
                </DialogContent>
              </Dialog>
            </div>
          ) : null}

          {/* Test runs: hidden until there is something to show or record. */}
          {testRuns.length > 0 || (canEdit && issue.environmentId) ? (
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium">
                {t("testRuns")}
                {testRuns.length > 0 ? (
                  <span className="ms-1.5 text-muted-foreground">
                    {testRuns.length}
                  </span>
                ) : null}
              </span>
              {!canEdit ? null : issue.environmentId ? (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border p-3">
                  <Input
                    value={testNote}
                    onChange={(e) => setTestNote(e.target.value)}
                    placeholder={t("testNotePlaceholder")}
                    className="min-w-52 flex-1"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={recording}
                    className="gap-1.5"
                    onClick={() => onRecordTest(true)}
                  >
                    <CircleCheck className="size-4 text-success" />
                    {t("testPass")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={recording}
                    className="gap-1.5"
                    onClick={() => onRecordTest(false)}
                  >
                    <CircleX className="size-4 text-destructive" />
                    {t("testFail")}
                  </Button>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {t("testNeedsEnv")}
                </p>
              )}
              {testRuns.length > 0 ? (
                <ul className="flex flex-col gap-1">
                  {testRuns.map((r) => (
                    <li
                      key={r.id}
                      className="flex items-center gap-2 rounded-md border p-2"
                    >
                      {r.status === "success" ? (
                        <CircleCheck className="size-4 shrink-0 text-success" />
                      ) : (
                        <CircleX className="size-4 shrink-0 text-destructive" />
                      )}
                      <span className="flex-1 truncate text-sm">
                        {r.description}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        <RelativeTime date={r.runAt} />
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          <IssueDiscussions
            issueId={issue.id}
            hold={revealId !== null || highlightedId !== null}
          />

          {/* Comments */}
          <div
            ref={commentsSectionRef}
            tabIndex={-1}
            data-slot="issue-comments"
            className="flex scroll-mt-12 flex-col gap-3 outline-none"
          >
            <span className="text-sm font-medium">
              {t("comments")}
              <span className="ms-1.5 text-muted-foreground">
                {issue.comments.length}
              </span>
            </span>

            <IssueTimeline
              threads={threads}
              events={issue.events}
              empty={
                <p className="text-sm text-muted-foreground">
                  {t("noComments")}
                </p>
              }
              renderThread={({ root, replies }) => (
                <CommentThread
                  key={root.id}
                  issueId={issue.id}
                  root={root}
                  replies={replies}
                  canEdit={canEdit}
                  users={users}
                  viewerId={viewerId}
                  links={links}
                  revealId={revealId}
                  highlightedId={highlightedId}
                />
              )}
            />

            {canEdit ? (
              <div
                ref={composerRef}
                data-slot="comment-composer"
                className="flex flex-col gap-2"
              >
                <MarkdownEditor
                  key={composerKey}
                  ref={commentEditorRef}
                  compact
                  value=""
                  onChange={setComment}
                  mentionPeople={users}
                  onSubmit={postComment}
                  placeholder={t("commentPlaceholder")}
                  onUpload={composerUploads.upload}
                />
                <div className="flex items-center justify-between gap-2">
                  <CommentAttachButton editorRef={commentEditorRef} />
                  <Button
                    size="sm"
                    onClick={postComment}
                    disabled={
                      posting || composerUploads.uploading || !comment.trim()
                    }
                  >
                    {posting ? t("posting") : t("post")}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </div>

        <IssuePropertiesSidebar {...properties} />
      </div>
    </>
  );
}

type IssueComment = IssueDetail["comments"][number];

/** Replies past this many collapse to the newest one and "Show N more". */
const REPLIES_SHOWN = 3;

/**
 * The comments as threads, roots oldest first, each with its replies oldest
 * first. Threads are one level deep; a reply whose root is not in the list
 * (a stale parent) shows as a root.
 */
function commentThreads(
  comments: readonly IssueComment[]
): { root: IssueComment; replies: IssueComment[] }[] {
  const byId = new Map(comments.map((c) => [c.id, c]));
  const rootOf = (c: IssueComment): IssueComment | null => {
    const parent = c.parentId ? byId.get(c.parentId) : undefined;
    if (!parent) return null;
    return (parent.parentId && byId.get(parent.parentId)) || parent;
  };
  const replies = new Map<string, IssueComment[]>();
  const roots: IssueComment[] = [];
  for (const c of comments) {
    const root = rootOf(c);
    if (!root) {
      roots.push(c);
      continue;
    }
    const list = replies.get(root.id) ?? [];
    list.push(c);
    replies.set(root.id, list);
  }
  return roots.map((root) => ({ root, replies: replies.get(root.id) ?? [] }));
}

/**
 * The links a comment's ⋯ menu offers: its permalink, and the comment in
 * Jira when it is there.
 */
type CommentLinks = {
  permalink: (commentId: string) => string;
  jira: (comment: IssueComment) => string | null;
};

/** The DOM id of a comment (the permalink's target). */
const commentDomId = (commentId: string) => `comment-${commentId}`;

/** A refused Jira write: the toast offers to make the change in Jira. */
const JIRA_WRITE_REFUSALS = new Set(["jiraCommentRefused", "jiraUnavailable"]);

/**
 * Toasts a refused comment edit or delete: the server's coded message (it is
 * in the page's language), else `fallback`; with "Edit in Jira" when Jira
 * refused or could not be reached and the comment is in Jira.
 */
function toastCommentRefusal(
  error: unknown,
  fallback: string,
  jiraUrl: string | null,
  editInJira: string
) {
  const apiError = error instanceof ApiError ? error : null;
  const message =
    apiError && apiError.status !== 401 ? apiError.message : fallback;
  if (jiraUrl && apiError?.code && JIRA_WRITE_REFUSALS.has(apiError.code)) {
    toast.error(message, {
      action: {
        label: editInJira,
        onClick: () => window.open(jiraUrl, "_blank", "noopener,noreferrer"),
      },
    });
    return;
  }
  toast.error(message);
}

/**
 * Files uploaded from one comment editor (paste, drop, the attach button):
 * `upload` stores each as a draft of the issue and remembers its id;
 * `idsIn(body)` names the ones the body still shows or links, for the
 * comment write's `attachmentIds` (a file taken out again stays a draft and
 * is swept later). While a file is still uploading the body holds only its
 * placeholder, so a post or save then would leave the file out: `uploading`
 * disables the button and `busy()` makes Ctrl/⌘+Enter wait.
 */
function useCommentUploads(issueId: string) {
  const ids = React.useRef(new Set<string>());
  const inFlight = React.useRef(0);
  const [uploading, setUploading] = React.useState(false);
  const upload = React.useCallback<UploadFile>(
    async (file) => {
      inFlight.current++;
      setUploading(true);
      try {
        const stored = await uploadCommentAttachment(issueId, file);
        ids.current.add(stored.id);
        return stored;
      } finally {
        inFlight.current--;
        if (inFlight.current === 0) setUploading(false);
      }
    },
    [issueId]
  );
  return {
    upload,
    uploading,
    busy: () => inFlight.current > 0,
    idsIn: (body: string) =>
      [...ids.current].filter((id) => body.includes(`/attachments/${id}`)),
    reset: () => ids.current.clear(),
  };
}

/** Opens the comment editor's file picker (any file, up to 25 MB). */
function CommentAttachButton({
  editorRef,
}: {
  editorRef: React.RefObject<EditorHandle | null>;
}) {
  const t = useTranslations("knowledge");
  return (
    <TooltipHint label={t("attachFile")}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8"
        aria-label={t("attachFile")}
        onClick={() => editorRef.current?.attachFiles()}
      >
        <Paperclip className="size-4" />
      </Button>
    </TooltipHint>
  );
}

/**
 * Where a Menara comment's Jira push stands: "Sending to Jira…" while its job
 * is queued or running, "Not sent to Jira · Retry" after it failed (the
 * reason in the tooltip). Retry queues the push again; it is offered only to
 * a viewer who may write the issue (`canRetry`), as the server requires, and
 * also on a push pending for over 5 minutes (a job that never finished).
 */
function CommentPushState({
  comment,
  canRetry,
}: {
  comment: IssueComment;
  canRetry: boolean;
}) {
  const t = useTranslations("issues");
  const tErrors = useTranslations("actionErrors");
  const [retrying, setRetrying] = React.useState(false);
  if (comment.deletedAt || !comment.pushState) return null;
  const retryButton = canRetry ? (
    <>
      <span aria-hidden>·</span>
      <button
        type="button"
        className="font-medium underline-offset-4 hover:underline disabled:opacity-50"
        disabled={retrying}
        onClick={retry}
      >
        {t("commentPushRetry")}
      </button>
    </>
  ) : null;
  if (comment.pushState === "pending") {
    // A push pending this long had its job die; the server takes a Retry.
    const stuck =
      comment.pushStateAt != null &&
      Date.now() - new Date(comment.pushStateAt).getTime() >
        COMMENT_PUSH_RETRYABLE_AFTER_MS;
    return (
      <span
        data-slot="comment-push-state"
        data-state="pending"
        className="inline-flex items-center gap-1"
      >
        {t("commentPushPending")}
        {stuck ? retryButton : null}
      </span>
    );
  }
  const reason =
    comment.pushError && tErrors.has(comment.pushError)
      ? tErrors(comment.pushError)
      : undefined;
  async function retry() {
    if (retrying) return;
    setRetrying(true);
    try {
      await retryCommentPush({ commentId: comment.id });
    } catch (error) {
      const apiError = error instanceof ApiError ? error : null;
      toast.error(
        apiError && apiError.status !== 401
          ? apiError.message
          : t("commentPushRetryFailed")
      );
    } finally {
      setRetrying(false);
    }
  }
  return (
    <span
      data-slot="comment-push-state"
      data-state="failed"
      title={reason}
      className="inline-flex items-center gap-1 text-destructive"
    >
      <TriangleExclamationPoint aria-hidden className="size-3.5" />
      {t("commentPushFailed")}
      {retryButton}
    </span>
  );
}

/**
 * One comment: avatar, then a card with author, time, "(edited)", `action`,
 * the ⋯ menu (CommentMenu), the body and the reactions row. Edit swaps the
 * body for an inline editor; Delete asks first. A tombstone (deleted, with
 * replies kept) reads "Comment deleted" and takes no reactions. The comment
 * carries its permalink id and takes focus when a permalink opens it.
 */
function CommentItem({
  issueId,
  comment,
  action,
  users,
  links,
  highlighted = false,
  hasReplies = false,
  canWrite,
}: {
  issueId: string;
  comment: IssueComment;
  action?: React.ReactNode;
  users: AssignableUser[];
  links: CommentLinks;
  highlighted?: boolean;
  /** The viewer may write the issue (Retry a failed Jira push). */
  canWrite: boolean;
  /** A root with replies: deleting it leaves a tombstone. */
  hasReplies?: boolean;
}) {
  const t = useTranslations("issues");
  const format = useFormatter();
  const [editing, setEditing] = React.useState(false);
  const [confirmingDelete, setConfirmingDelete] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const itemRef = React.useRef<HTMLDivElement>(null);
  const deleted = Boolean(comment.deletedAt);
  const jiraUrl = links.jira(comment);
  const canChange = comment.canEdit && !deleted;

  function closeEditor() {
    setEditing(false);
    // The editor is gone; focus stays on this comment rather than the page.
    requestAnimationFrame(() =>
      itemRef.current?.focus({ preventScroll: true })
    );
  }

  async function remove() {
    if (deleting) return;
    setDeleting(true);
    try {
      await deleteComment({ commentId: comment.id });
      setConfirmingDelete(false);
    } catch (error) {
      toastCommentRefusal(
        error,
        t("commentDeleteFailed"),
        jiraUrl,
        t("commentEditInJira")
      );
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div
      ref={itemRef}
      id={commentDomId(comment.id)}
      tabIndex={-1}
      data-slot="comment"
      data-highlighted={highlighted ? "" : undefined}
      className="flex scroll-mt-16 gap-3 rounded-lg outline-none transition-shadow duration-500 data-highlighted:ring-2 data-highlighted:ring-primary/50 data-highlighted:ring-offset-4 data-highlighted:ring-offset-background"
    >
      {comment.author ? (
        <UserAvatar
          user={comment.author}
          size="md"
          className="mt-0.5 shrink-0"
        />
      ) : (
        <span className="mt-0.5 size-7 shrink-0 rounded-full bg-primary/10 text-primary flex items-center justify-center text-xs font-semibold">
          ?
        </span>
      )}
      <Card size="sm" className="flex-1 min-w-0 gap-0 p-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
          <UserName
            user={comment.author}
            className="font-medium text-foreground"
          />
          <span>
            <RelativeTime date={comment.createdAt} />
          </span>
          {comment.editedAt && !deleted ? (
            <span
              data-slot="comment-edited"
              title={t("commentEditedAt", {
                time: format.dateTime(new Date(comment.editedAt), DATE_TIME),
              })}
            >
              {t("commentEdited")}
            </span>
          ) : null}
          <CommentPushState comment={comment} canRetry={canWrite} />
          <span className="ms-auto flex items-center gap-1">
            {action}
            <CommentMenu
              permalink={links.permalink(comment.id)}
              jiraUrl={jiraUrl}
              canEdit={canChange && !editing}
              onEdit={() => setEditing(true)}
              onDelete={() => setConfirmingDelete(true)}
            />
          </span>
        </div>
        {deleted ? (
          <p className="text-sm italic text-muted-foreground">
            {t("commentDeletedText")}
          </p>
        ) : editing ? (
          <CommentEditForm
            issueId={issueId}
            comment={comment}
            users={users}
            jiraUrl={jiraUrl}
            onClose={closeEditor}
          />
        ) : (
          // Markdown like the description; a single newline stays a line
          // break, as the comment box's text always did.
          <Markdown
            mode="static"
            lineBreaks
            content={comment.body}
            className="text-sm"
          />
        )}
        {deleted ? null : (
          <CommentReactions
            issueId={issueId}
            commentId={comment.id}
            reactions={comment.reactions}
          />
        )}
      </Card>
      <AlertDialog open={confirmingDelete} onOpenChange={setConfirmingDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("commentDeleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {hasReplies
                ? t("commentDeleteWithReplies")
                : t("commentDeleteDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <Button variant="destructive" disabled={deleting} onClick={remove}>
              {t("commentDeleteConfirm")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * The inline editor of one's own comment: the composer's editor, focused at
 * the end on open. Save or Ctrl/⌘+Enter saves (an unchanged text just
 * closes), Cancel or Escape closes. A refusal keeps the editor and the text.
 */
function CommentEditForm({
  issueId,
  comment,
  users,
  jiraUrl,
  onClose,
}: {
  issueId: string;
  comment: IssueComment;
  users: AssignableUser[];
  jiraUrl: string | null;
  onClose: () => void;
}) {
  const t = useTranslations("issues");
  const [text, setText] = React.useState(comment.body);
  const [saving, setSaving] = React.useState(false);
  const editorRef = React.useRef<EditorHandle>(null);
  const uploads = useCommentUploads(issueId);

  // The editor is created after mount; focus it once it exists.
  React.useEffect(() => {
    let frame = 0;
    let tries = 0;
    const tryFocus = () => {
      if (editorRef.current?.focus("end") || ++tries > 60) return;
      frame = requestAnimationFrame(tryFocus);
    };
    tryFocus();
    return () => cancelAnimationFrame(frame);
  }, []);

  async function save() {
    const body = (editorRef.current?.flush() ?? text).trim();
    if (!body || saving || uploads.busy()) return;
    if (body === comment.body) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      const attachmentIds = uploads.idsIn(body);
      await updateComment({
        commentId: comment.id,
        body,
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      });
    } catch (error) {
      setSaving(false);
      toastCommentRefusal(
        error,
        t("commentSaveFailed"),
        jiraUrl,
        t("commentEditInJira")
      );
      return;
    }
    setSaving(false);
    onClose();
  }

  return (
    // Escape from the editor cancels, as in the reply composer: an open `@`
    // or `/` menu stops the key itself, and the editor's popovers portal out.
    // biome-ignore lint/a11y/noStaticElementInteractions: a keyboard shortcut for the editor inside, not a control
    <div
      data-slot="comment-edit"
      className="flex flex-col gap-2"
      onKeyDown={(e) => {
        if (e.key === "Escape" && e.currentTarget.contains(e.target as Node)) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <MarkdownEditor
        ref={editorRef}
        compact
        value={comment.body}
        onChange={setText}
        mentionPeople={users}
        onSubmit={save}
        ariaLabel={t("commentEditLabel")}
        onUpload={uploads.upload}
      />
      <div className="flex items-center gap-2">
        <CommentAttachButton editorRef={editorRef} />
        <Button size="sm" variant="ghost" className="ms-auto" onClick={onClose}>
          {t("cancel")}
        </Button>
        <Button
          size="sm"
          onClick={save}
          disabled={saving || uploads.uploading || !text.trim()}
        >
          {t("save")}
        </Button>
      </div>
    </div>
  );
}

/**
 * A root comment with its replies indented under it (Linear-style). More
 * than REPLIES_SHOWN replies collapse to the newest one behind "Show N more
 * replies"; a permalink to a hidden reply (`revealId`) opens them. Reply
 * (writers only, never on a tombstone) opens an inline composer prefilled
 * with a mention of the root's author; Escape or Cancel closes it and focus
 * goes back to Reply.
 */
function CommentThread({
  issueId,
  root,
  replies,
  canEdit,
  users,
  viewerId,
  links,
  revealId,
  highlightedId,
}: {
  issueId: string;
  root: IssueComment;
  replies: IssueComment[];
  canEdit: boolean;
  users: AssignableUser[];
  viewerId: string | null;
  links: CommentLinks;
  revealId: string | null;
  highlightedId: string | null;
}) {
  const t = useTranslations("issues");
  const [expanded, setExpanded] = React.useState(false);
  const [replying, setReplying] = React.useState(false);
  const replyButtonRef = React.useRef<HTMLButtonElement>(null);
  const firstReplyRef = React.useRef<HTMLLIElement>(null);
  const focusFirstReply = React.useRef(false);
  const composerId = React.useId();
  const collapsed = !expanded && replies.length > REPLIES_SHOWN;
  const shown = collapsed ? replies.slice(-1) : replies;
  const canReply = canEdit && !root.deletedAt;

  // "Show N more replies" unmounts once pressed; focus moves to the first
  // reply it revealed instead of falling back to the page (WCAG 2.4.3).
  React.useEffect(() => {
    if (!expanded || !focusFirstReply.current) return;
    focusFirstReply.current = false;
    firstReplyRef.current?.focus();
  }, [expanded]);

  // A permalink to one of the hidden replies opens them all.
  const revealHere =
    revealId !== null && replies.some((r) => r.id === revealId);
  React.useEffect(() => {
    if (revealHere) setExpanded(true);
  }, [revealHere]);

  function closeComposer() {
    setReplying(false);
    // After the composer unmounts, so focus has somewhere to land.
    requestAnimationFrame(() => replyButtonRef.current?.focus());
  }

  return (
    <li data-slot="comment-thread" className="flex flex-col gap-2">
      <CommentItem
        issueId={issueId}
        comment={root}
        users={users}
        links={links}
        highlighted={highlightedId === root.id}
        hasReplies={replies.length > 0}
        canWrite={canEdit}
        action={
          canReply ? (
            <Button
              ref={replyButtonRef}
              size="xs"
              variant="ghost"
              aria-label={
                root.author
                  ? t("replyTo", { name: root.author.name })
                  : undefined
              }
              aria-expanded={replying}
              aria-controls={replying ? composerId : undefined}
              onClick={() => (replying ? closeComposer() : setReplying(true))}
            >
              {t("reply")}
            </Button>
          ) : null
        }
      />
      {replies.length > 0 || (replying && canReply) ? (
        <div className="ms-10 flex flex-col gap-2">
          {collapsed ? (
            <Button
              size="xs"
              variant="ghost"
              className="self-start"
              onClick={() => {
                focusFirstReply.current = true;
                setExpanded(true);
              }}
            >
              {t("showReplies", { count: replies.length - shown.length })}
            </Button>
          ) : null}
          {replies.length > 0 ? (
            <ul
              data-slot="comment-replies"
              aria-label={t("replies", { count: replies.length })}
              className="flex flex-col gap-2"
            >
              {shown.map((reply, index) => (
                <li
                  key={reply.id}
                  ref={index === 0 ? firstReplyRef : undefined}
                  tabIndex={index === 0 && expanded ? -1 : undefined}
                  className="rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                >
                  <CommentItem
                    issueId={issueId}
                    comment={reply}
                    users={users}
                    links={links}
                    highlighted={highlightedId === reply.id}
                    canWrite={canEdit}
                  />
                </li>
              ))}
            </ul>
          ) : null}
          {replying && canReply ? (
            <ReplyComposer
              id={composerId}
              issueId={issueId}
              root={root}
              users={users}
              viewerId={viewerId}
              onClose={closeComposer}
            />
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** The inline reply box: focused on open, Ctrl/⌘+Enter posts. */
function ReplyComposer({
  id,
  issueId,
  root,
  users,
  viewerId,
  onClose,
}: {
  id: string;
  issueId: string;
  root: IssueComment;
  users: AssignableUser[];
  viewerId: string | null;
  onClose: () => void;
}) {
  const t = useTranslations("issues");
  const tDetail = useTranslations("issueDetail");
  // Mentions the root's author, as Jira does, unless that is the viewer:
  // Jira would tell them about their own mention.
  const [initial] = React.useState(() =>
    root.author && root.author.id !== viewerId
      ? `${mentionLink(root.author.id, root.author.name)} `
      : ""
  );
  const [text, setText] = React.useState(initial);
  const [posting, setPosting] = React.useState(false);
  const editorRef = React.useRef<EditorHandle>(null);
  const uploads = useCommentUploads(issueId);

  // The editor is created after mount; focus it once it exists.
  React.useEffect(() => {
    let frame = 0;
    let tries = 0;
    const tryFocus = () => {
      if (editorRef.current?.focus("end") || ++tries > 60) return;
      frame = requestAnimationFrame(tryFocus);
    };
    tryFocus();
    return () => cancelAnimationFrame(frame);
  }, []);

  async function post() {
    const body = (editorRef.current?.flush() ?? text).trim();
    if (!body || posting || uploads.busy()) return;
    setPosting(true);
    const result = await addComment(
      issueId,
      body,
      root.id,
      uploads.idsIn(body)
    );
    setPosting(false);
    if (!result.success) {
      toast.error(tDetail("commentFailed"));
      return;
    }
    toast.success(tDetail("commentAdded"));
    onClose();
  }

  return (
    // Escape from the editor closes the composer. An open `@` or `/` menu
    // stops the key (it closes only itself), and the editor's popovers
    // portal out of this DOM, so their Escape is theirs.
    // biome-ignore lint/a11y/noStaticElementInteractions: a keyboard shortcut for the editor inside, not a control
    <div
      id={id}
      data-slot="reply-composer"
      className="flex flex-col gap-2"
      onKeyDown={(e) => {
        if (e.key === "Escape" && e.currentTarget.contains(e.target as Node)) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <MarkdownEditor
        ref={editorRef}
        compact
        value={initial}
        onChange={setText}
        mentionPeople={users}
        onSubmit={post}
        placeholder={t("replyPlaceholder")}
        ariaLabel={t("replyPlaceholder")}
        onUpload={uploads.upload}
      />
      <div className="flex items-center gap-2">
        <CommentAttachButton editorRef={editorRef} />
        <Button size="sm" variant="ghost" className="ms-auto" onClick={onClose}>
          {t("cancel")}
        </Button>
        <Button
          size="sm"
          onClick={post}
          disabled={posting || uploads.uploading || !text.trim()}
        >
          {t("reply")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Inline save feedback, announced politely: under a field (a fixed-height row,
 * so the page doesn't shift), or `inline` beside it (no row reserved).
 */
function SaveStatus({
  field,
  state,
  onRetry,
  inline = false,
}: {
  field: TextField;
  state: SaveState;
  onRetry: () => void;
  inline?: boolean;
}) {
  const t = useTranslations("issueDetail");
  return (
    <div
      data-slot="save-status"
      data-field={field}
      role="status"
      className={cn(
        "flex items-center gap-2 text-xs text-muted-foreground",
        inline ? "shrink-0 whitespace-nowrap" : "min-h-5"
      )}
    >
      {state === "saving" ? t("saving") : null}
      {state === "saved" ? t("saved") : null}
      {state === "error" ? (
        <>
          <span className="text-destructive">{t("saveNotSaved")}</span>
          <Button size="xs" variant="outline" onClick={onRetry}>
            {t("saveRetry")}
          </Button>
        </>
      ) : null}
    </div>
  );
}

/** The user's replaced text, read-only, with a copy button. */
function KeptText({ label, value }: { label: string; value: string }) {
  const t = useTranslations("issueDetail");
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {label}
        </span>
        <CopyButton value={value} label={t("keptCopy", { field: label })} />
      </div>
      <Textarea
        readOnly
        aria-label={label}
        value={value}
        className="max-h-60 font-mono text-xs md:text-xs"
      />
    </div>
  );
}
