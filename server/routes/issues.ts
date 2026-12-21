import { z } from "zod";
import { MAX_EMOJI_INPUT_LENGTH } from "@/lib/emoji";
import { ISSUE_SORTS } from "@/lib/issue-query";
import {
  issueInputSchema,
  issueStatusSchema,
  issueUpdateSchema,
  uuidSchema,
} from "@/lib/validation";
import { notFound } from "@/server/errors";
import { sessionRouter } from "@/server/router";
import { MAX_COMMENT_ATTACHMENTS } from "@/server/services/comment-attachments";
import {
  addComment,
  addCommentReaction,
  bulkDeleteIssues,
  bulkSetAssignee,
  bulkSetStatus,
  countIssuesByStatus,
  createIssue,
  deleteComment,
  deleteIssue,
  getAssignedIssueCounts,
  getIssueCard,
  getIssueDetail,
  getIssueFormOptions,
  getOpenIssueCounts,
  listAllIssues,
  listIssueKeyPrefixes,
  listIssues,
  listJiraStatusMaps,
  removeCommentReaction,
  resolveIssueKey,
  retryCommentPush,
  setIssueStatus,
  updateComment,
  updateIssue,
} from "@/server/services/issues";
import { json, jsonQuery, query } from "@/server/validation";

// Bulk triage acts on the rows an infinite list has loaded (select-all takes
// every one of them). The services run one `IN (…)` statement per call, so the
// cap sits far below Postgres' 65535 bind parameters while still keeping a
// crafted request from naming the whole table.
const issueIds = z.array(uuidSchema).max(5000);

// A comment write's uploaded files (drafts), by id.
const commentAttachmentIds = z
  .array(uuidSchema)
  .max(MAX_COMMENT_ATTACHMENTS)
  .optional();

// A reaction: the service checks the emoji is exactly one and answers an
// empty, overlong or junk value with the coded 400 (invalidEmoji), so the
// cap here only bounds the body.
const reactionSchema = z.object({
  commentId: uuidSchema,
  emoji: z.string().max(MAX_EMOJI_INPUT_LENGTH),
});

// Filter values come straight from the issues page URL. The service ignores a
// junk status/priority/id rather than failing the page, so those stay loose
// strings here; only the shape and the sort column (a SQL mapping key) are
// enforced.
const filter = z.string().max(200).optional();
const issueQuerySchema = z.object({
  q: filter,
  status: filter,
  view: z.enum(["table", "board"]).optional(),
  projectId: filter,
  labelId: filter,
  priority: filter,
  assigneeId: filter,
  sort: z.enum(ISSUE_SORTS).optional(),
  desc: z.boolean().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  cursor: z.string().max(512).optional(),
});

// The board's column totals: the list's filters without the status (the
// columns are the statuses), the sort or the paging.
const issueCountQuerySchema = issueQuerySchema.omit({
  status: true,
  view: true,
  sort: true,
  desc: true,
  offset: true,
  limit: true,
  cursor: true,
});

export const issuesRouter = sessionRouter()
  .get("/get-open-issue-counts", async (c) =>
    c.json(await getOpenIssueCounts())
  )
  .get("/get-assigned-issue-counts", async (c) =>
    c.json(await getAssignedIssueCounts())
  )
  .get("/list-jira-status-maps", async (c) =>
    c.json(await listJiraStatusMaps())
  )
  .get("/list-issue-key-prefixes", async (c) =>
    c.json(await listIssueKeyPrefixes())
  )
  .get(
    "/resolve-issue-key",
    query(z.object({ key: z.string().trim().min(1).max(64) })),
    async (c) => c.json(await resolveIssueKey(c.req.valid("query").key))
  )
  .get(
    "/get-issue-card",
    query(z.object({ key: z.string().trim().min(1).max(64) })),
    async (c) => {
      const card = await getIssueCard(c.req.valid("query").key);
      if (!card) notFound();
      return c.json(card);
    }
  )
  .get(
    "/get-issue-detail",
    query(
      z.object({
        projectKey: z.string().trim().min(1).max(32),
        number: z.coerce.number().int().positive(),
      })
    ),
    async (c) => {
      const { projectKey, number } = c.req.valid("query");
      return c.json(await getIssueDetail(projectKey, number));
    }
  )
  .get("/list-all-issues", jsonQuery(issueQuerySchema), async (c) =>
    c.json(await listAllIssues(c.req.valid("query")))
  )
  .get("/count-issues-by-status", jsonQuery(issueCountQuerySchema), async (c) =>
    c.json(await countIssuesByStatus(c.req.valid("query")))
  )
  .get(
    "/list-issues",
    query(
      z.object({
        projectId: uuidSchema,
        // Comma-separated statuses; absent means every status.
        statuses: z
          .string()
          .transform((s) => s.split(","))
          .pipe(z.array(issueStatusSchema).min(1).max(4))
          .optional(),
      })
    ),
    async (c) => {
      const { projectId, statuses } = c.req.valid("query");
      return c.json(await listIssues(projectId, statuses));
    }
  )
  .get(
    "/get-issue-form-options",
    query(z.object({ projectId: uuidSchema })),
    async (c) =>
      c.json(await getIssueFormOptions(c.req.valid("query").projectId))
  )
  .post(
    "/add-comment",
    // Length is the service's call: it answers with a message the form shows.
    json(
      z.object({
        issueId: uuidSchema,
        body: z.string().max(100_000),
        // A reply: the comment it answers (stored under that thread's root).
        parentCommentId: uuidSchema.optional(),
        // Files uploaded for it (POST /:id/comment-attachments drafts).
        attachmentIds: commentAttachmentIds,
      })
    ),
    async (c) => {
      const { issueId, body, parentCommentId, attachmentIds } =
        c.req.valid("json");
      return c.json(
        await addComment(issueId, body, parentCommentId, attachmentIds)
      );
    }
  )
  .post("/add-comment-reaction", json(reactionSchema), async (c) => {
    const { commentId, emoji } = c.req.valid("json");
    return c.json(await addCommentReaction(commentId, emoji));
  })
  .post("/remove-comment-reaction", json(reactionSchema), async (c) => {
    const { commentId, emoji } = c.req.valid("json");
    return c.json(await removeCommentReaction(commentId, emoji));
  })
  // Edit or delete one's own comment. Empty and overlong bodies are the
  // service's coded refusals (commentEmpty, commentTooLong).
  .post(
    "/update-comment",
    json(
      z.object({
        commentId: uuidSchema,
        body: z.string().max(100_000),
        attachmentIds: commentAttachmentIds,
      })
    ),
    async (c) => {
      const { commentId, body, attachmentIds } = c.req.valid("json");
      return c.json(await updateComment(commentId, body, attachmentIds));
    }
  )
  // Send a comment whose Jira push failed again.
  .post(
    "/retry-comment-push",
    json(z.object({ commentId: uuidSchema })),
    async (c) => c.json(await retryCommentPush(c.req.valid("json").commentId))
  )
  .post(
    "/delete-comment",
    json(z.object({ commentId: uuidSchema })),
    async (c) => c.json(await deleteComment(c.req.valid("json").commentId))
  )
  .post(
    "/create-issue",
    json(z.object({ data: issueInputSchema })),
    async (c) => c.json(await createIssue(c.req.valid("json").data))
  )
  .post(
    "/update-issue",
    json(z.object({ id: uuidSchema, data: issueUpdateSchema })),
    async (c) => {
      const { id, data } = c.req.valid("json");
      return c.json(await updateIssue(id, data));
    }
  )
  .post(
    "/set-issue-status",
    json(z.object({ id: uuidSchema, status: issueStatusSchema })),
    async (c) => {
      const { id, status } = c.req.valid("json");
      return c.json(await setIssueStatus(id, status));
    }
  )
  .post(
    "/bulk-set-status",
    json(z.object({ ids: issueIds, status: issueStatusSchema })),
    async (c) => {
      const { ids, status } = c.req.valid("json");
      return c.json(await bulkSetStatus(ids, status));
    }
  )
  .post(
    "/bulk-set-assignee",
    json(z.object({ ids: issueIds, assigneeId: uuidSchema.nullable() })),
    async (c) => {
      const { ids, assigneeId } = c.req.valid("json");
      return c.json(await bulkSetAssignee(ids, assigneeId));
    }
  )
  .post("/bulk-delete-issues", json(z.object({ ids: issueIds })), async (c) =>
    c.json(await bulkDeleteIssues(c.req.valid("json").ids))
  )
  .post("/delete-issue", json(z.object({ id: uuidSchema })), async (c) =>
    c.json(await deleteIssue(c.req.valid("json").id))
  );
