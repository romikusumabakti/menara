import { z } from "zod";
import type { DraftKind } from "./draft-store";

/**
 * The stored shapes of a BRD section and a Jira ticket draft, and their
 * limits. Their own module (not drafts.ts) so the draft tools in tool-defs can
 * use them without importing the request code, which imports tool-defs back.
 */

// --- shapes and limits ------------------------------------------------------

export const JIRA_SUMMARY_MAX = 255;
export const JIRA_DESCRIPTION_MAX = 32_000;
export const JIRA_CRITERIA_MAX = 20;
export const JIRA_CRITERION_MAX = 1_000;
export const BRD_TITLE_MAX = 255;
export const BRD_SECTIONS_MAX = 30;
export const BRD_HEADING_MAX = 200;
export const BRD_BODY_MAX = 8_000;

export const JIRA_ISSUE_TYPES = ["Story", "Task", "Bug"] as const;

/**
 * The section headings of a BRD draft, in order (docs/assistant-brd-outline.md).
 * `<entity>` is replaced by the record the module manages.
 */
export const BRD_SECTION_HEADINGS = [
  "Business Requirement Summary",
  "Organization Profile",
  "Deliverables/Scope",
  "Roles",
  "Status Role",
  "User Activity",
  "Flow Diagram",
  "Business Process",
  "List of <entity>",
  "Form Create New <entity>",
  "Detail <entity>",
  "Import Data",
] as const;

/** A stored (and user-edited) Jira draft. */
export const jiraDraftSchema = z.object({
  summary: z.string().trim().min(1).max(JIRA_SUMMARY_MAX),
  issueType: z.enum(JIRA_ISSUE_TYPES),
  description: z.string().max(JIRA_DESCRIPTION_MAX),
  acceptanceCriteria: z
    .array(z.string().trim().min(1).max(JIRA_CRITERION_MAX))
    .max(JIRA_CRITERIA_MAX),
});

/** A stored (and user-edited) BRD draft. */
export const brdDraftSchema = z.object({
  title: z.string().trim().min(1).max(BRD_TITLE_MAX),
  sections: z
    .array(
      z.object({
        heading: z.string().trim().min(1).max(BRD_HEADING_MAX),
        body: z.string().max(BRD_BODY_MAX),
      })
    )
    .max(BRD_SECTIONS_MAX),
});

export type JiraDraft = z.infer<typeof jiraDraftSchema>;
export type BrdDraft = z.infer<typeof brdDraftSchema>;

export function draftContentSchema(kind: DraftKind) {
  return kind === "jira" ? jiraDraftSchema : brdDraftSchema;
}
