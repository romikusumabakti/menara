import { z } from "zod";

/**
 * Zod shapes for the slice of the Jira REST API we consume.
 *
 * Deliberately narrow and permissive: every object is `.loose()` (unknown keys
 * pass through) and everything we don't strictly need is optional/nullable.
 * Jira adds fields constantly and a strict schema would turn a harmless new
 * key into a failed sync. What IS pinned is the handful of fields the mapper
 * reads — if `fields.updated` or `id` goes missing, failing loudly is correct.
 */

/**
 * Atlassian Document Format node. Recursive and open-ended by design — the
 * converter in ./adf.ts walks it structurally and degrades unknown node types
 * to their text content, so there is nothing to gain from enumerating types.
 */
export type AdfNode = {
  type: string;
  // Only the top-level "doc" node carries this; markdownToAdf emits version 1.
  version?: number;
  text?: string;
  content?: AdfNode[];
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
};

export const adfNodeSchema: z.ZodType<AdfNode> = z.lazy(() =>
  z
    .object({
      type: z.string(),
      text: z.string().optional(),
      content: z.array(adfNodeSchema).optional(),
      attrs: z.record(z.string(), z.unknown()).optional(),
      marks: z
        .array(
          z
            .object({
              type: z.string(),
              attrs: z.record(z.string(), z.unknown()).optional(),
            })
            .loose()
        )
        .optional(),
    })
    .loose()
);

/**
 * A rich-text field. Jira Cloud (API v3) returns ADF; Data Center (API v2)
 * returns a wiki-markup string. Both shapes are accepted and normalized by
 * ./adf.ts#richTextToMarkdown, which is why this is a union rather than two
 * client code paths.
 */
export const jiraRichTextSchema = z
  .union([z.string(), adfNodeSchema])
  .nullish();

export const jiraUserSchema = z
  .object({
    accountId: z.string().optional(),
    // Data Center has no accountId; `name` (username) is its stable handle.
    name: z.string().optional(),
    emailAddress: z.string().nullish(),
    displayName: z.string().nullish(),
  })
  .loose();

export const jiraStatusSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    statusCategory: z
      .object({
        // "new" | "indeterminate" | "done" — the stable, workflow-independent
        // grouping. Names are renamed freely by admins; keys are not.
        key: z.string(),
      })
      .loose()
      .optional(),
  })
  .loose();

/**
 * One entry of an issue's `attachment` field. Cloud and Data Center return the
 * same shape; `id` is a numeric string on both, coerced in case a version
 * returns a number.
 */
export const jiraAttachmentSchema = z
  .object({
    id: z.union([z.string(), z.number()]).transform(String),
    filename: z.string(),
    mimeType: z.string().nullish(),
    size: z.number().nullish(),
    created: z.string().nullish(),
  })
  .loose();

export const jiraIssueSchema = z
  .object({
    id: z.string(),
    key: z.string(),
    fields: z
      .object({
        summary: z.string().nullish(),
        description: jiraRichTextSchema,
        // ISO 8601 with offset, e.g. 2026-08-11T10:22:31.000+0700.
        updated: z.string(),
        created: z.string().nullish(),
        status: jiraStatusSchema.nullish(),
        issuetype: z.object({ name: z.string() }).loose().nullish(),
        priority: z.object({ name: z.string() }).loose().nullish(),
        assignee: jiraUserSchema.nullish(),
        reporter: jiraUserSchema.nullish(),
        labels: z.array(z.string()).nullish(),
        attachment: z.array(jiraAttachmentSchema).nullish(),
        parent: z.object({ id: z.string(), key: z.string() }).loose().nullish(),
      })
      .loose(),
    // With `expand=renderedFields` (Cloud): the description as HTML, for its
    // media ids → attachment ids.
    renderedFields: z
      .object({ description: z.string().nullish() })
      .loose()
      .nullish(),
  })
  .loose();

export type JiraIssue = z.infer<typeof jiraIssueSchema>;

export const jiraCommentSchema = z
  .object({
    id: z.string(),
    body: jiraRichTextSchema,
    // With `expand=renderedBody`: the body as HTML, which is where Jira says
    // which attachment each media node shows (see adf.ts#mediaMapFromRendered).
    renderedBody: z.string().nullish(),
    // Undocumented on Cloud: the root comment a reply belongs to (one level).
    parentId: z.union([z.string(), z.number()]).transform(String).nullish(),
    author: jiraUserSchema.nullish(),
    created: z.string().nullish(),
    updated: z.string().nullish(),
  })
  .loose();

export type JiraComment = z.infer<typeof jiraCommentSchema>;

export const jiraCommentPageSchema = z
  .object({
    comments: z.array(jiraCommentSchema).default([]),
    startAt: z.number().nullish(),
    maxResults: z.number().nullish(),
    total: z.number().nullish(),
  })
  .loose();

/** Cloud's `/search/jql`: token cursor. `isLast` is absent on older responses. */
export const jiraSearchPageSchema = z
  .object({
    issues: z.array(jiraIssueSchema).default([]),
    nextPageToken: z.string().nullish(),
    isLast: z.boolean().nullish(),
    // Data Center's offset paging.
    startAt: z.number().nullish(),
    maxResults: z.number().nullish(),
    total: z.number().nullish(),
  })
  .loose();

export const jiraMyselfSchema = z
  .object({
    accountId: z.string().optional(),
    name: z.string().optional(),
    displayName: z.string().nullish(),
    emailAddress: z.string().nullish(),
  })
  .loose();

/** One user of `GET /user/search` or `GET /user` (Cloud hides emails by privacy setting). */
export const jiraAccountSchema = z
  .object({
    accountId: z.string().optional(),
    // Data Center has no accountId; `name` (username) is its stable handle.
    name: z.string().optional(),
    emailAddress: z.string().nullish(),
    displayName: z.string().nullish(),
    active: z.boolean().optional(),
  })
  .loose();

export const jiraAccountListSchema = z.array(jiraAccountSchema);

export const jiraProjectSchema = z
  .object({ id: z.string(), key: z.string(), name: z.string() })
  .loose();

/** `GET /project/{key}/statuses`: statuses grouped per issue type. */
export const jiraProjectStatusesSchema = z.array(
  z
    .object({
      statuses: z
        .array(
          z
            .object({
              id: z.string(),
              name: z.string(),
              statusCategory: z.object({ key: z.string() }).loose().nullish(),
            })
            .loose()
        )
        .default([]),
    })
    .loose()
);

export const jiraTransitionsSchema = z
  .object({
    transitions: z
      .array(
        z
          .object({
            id: z.string(),
            name: z.string(),
            to: jiraStatusSchema.optional(),
          })
          .loose()
      )
      .default([]),
  })
  .loose();

/**
 * The `fields` we ask Jira for. An explicit list (rather than `*navigable`)
 * keeps responses small and, more importantly, stable — a new custom field on
 * the remote project can't silently inflate every sync page.
 */
export const ISSUE_FIELDS = [
  "summary",
  "description",
  "updated",
  "created",
  "status",
  "issuetype",
  "priority",
  "assignee",
  "reporter",
  "labels",
  "parent",
  "attachment",
] as const;

export const jiraIssueAttachmentsSchema = z
  .object({
    fields: z
      .object({ attachment: z.array(jiraAttachmentSchema).nullish() })
      .loose()
      .default({}),
  })
  .loose();

export type JiraAttachmentMeta = {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  created: string | null;
};

// --- Create metadata (Cloud: /issue/createmeta/{project}/issuetypes) --------

export const jiraCreateMetaIssueTypesSchema = z
  .object({
    // Cloud names the page `issueTypes`; Data Center 9 calls it `values`.
    issueTypes: z
      .array(
        z
          .object({
            id: z.string(),
            name: z.string(),
            subtask: z.boolean().optional(),
          })
          .loose()
      )
      .optional(),
    values: z
      .array(
        z
          .object({
            id: z.string(),
            name: z.string(),
            subtask: z.boolean().optional(),
          })
          .loose()
      )
      .optional(),
  })
  .loose();

const jiraCreateMetaFieldSchema = z
  .object({
    fieldId: z.string(),
    key: z.string().optional(),
    name: z.string(),
    required: z.boolean().optional(),
    schema: z
      .object({
        type: z.string(),
        custom: z.string().optional(),
        system: z.string().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

export const jiraCreateMetaFieldsSchema = z
  .object({
    fields: z.array(jiraCreateMetaFieldSchema).optional(),
    results: z.array(jiraCreateMetaFieldSchema).optional(),
    values: z.array(jiraCreateMetaFieldSchema).optional(),
  })
  .loose();

export type JiraCreateMetaField = z.infer<typeof jiraCreateMetaFieldSchema>;

export const jiraCreatedIssueSchema = z
  .object({ id: z.string(), key: z.string() })
  .loose();

// --- Changelog (Cloud: /issue/{id}/changelog; Data Center: expand=changelog) --

/**
 * One changed field of a changelog entry. Jira names the display values
 * `fromString`/`toString`; they are renamed `fromText`/`toText` here, since an
 * absent `toString` key would otherwise read as `Object.prototype.toString`.
 * `from`/`to` are the raw values (a status id, an account id, a username on
 * Data Center).
 */
export const jiraChangelogItemSchema = z
  .object({
    field: z.string(),
    // Cloud only: the field's id ("status", "customfield_10010").
    fieldId: z.string().nullish(),
    // "jira" for system fields, "custom" for custom fields.
    fieldtype: z.string().nullish(),
    from: z.string().nullish(),
    fromString: z.string().nullish(),
    to: z.string().nullish(),
    toString: z.string().nullish(),
  })
  .loose()
  .transform((item) => ({
    field: item.field,
    fieldId: item.fieldId ?? null,
    fieldtype: item.fieldtype ?? null,
    from: item.from ?? null,
    fromText: item.fromString ?? null,
    to: item.to ?? null,
    toText: item.toString ?? null,
  }));

export const jiraChangelogEntrySchema = z
  .object({
    id: z.union([z.string(), z.number()]).transform(String),
    // Absent for changes made by an anonymous or deleted account.
    author: jiraUserSchema.nullish(),
    created: z.string(),
    items: z.array(jiraChangelogItemSchema).default([]),
  })
  .loose();

export type JiraChangelogItem = z.infer<typeof jiraChangelogItemSchema>;
export type JiraChangelogEntry = z.infer<typeof jiraChangelogEntrySchema>;

/** Cloud's `GET /issue/{id}/changelog`: offset pages, oldest first. */
export const jiraChangelogPageSchema = z
  .object({
    values: z.array(jiraChangelogEntrySchema).default([]),
    startAt: z.number().nullish(),
    maxResults: z.number().nullish(),
    total: z.number().nullish(),
    isLast: z.boolean().nullish(),
  })
  .loose();

/** Data Center's `GET /issue/{id}?expand=changelog`: the histories inline. */
export const jiraIssueChangelogSchema = z
  .object({
    changelog: z
      .object({
        histories: z.array(jiraChangelogEntrySchema).default([]),
        startAt: z.number().nullish(),
        maxResults: z.number().nullish(),
        total: z.number().nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();
