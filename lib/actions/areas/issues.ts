import type { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type { ActionContext } from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import {
  resolveIssue,
  resolveProject,
  type ToolSpec,
  type ViewerRef,
} from "@/lib/mcp/tool-kit";
import {
  bulkUpdateCore,
  bulkUpdateSpec,
  recordTestRunCore,
  recordTestRunSpec,
  resolveIssues,
} from "@/lib/mcp/tools/issues";
import {
  addCommentCore,
  addCommentSpec,
  createIssueCore,
  createIssueSpec,
  updateIssueCore,
  updateIssueSpec,
} from "@/lib/mcp/write-tools";
import { definedParams, refusingCoded, viewerRef, writeViaOf } from "./shared";
import { WRITE_PERMISSIONS } from "./write-permissions";

// The issue write tools as actions: approval-free (nothing irreversible, no
// environment rule), checked on the project or issue the input names before
// the core runs its own checks.

type IssueCore<I extends z.ZodType> = (
  who: ViewerRef,
  input: z.infer<I>,
  via: WriteVia | undefined
) => Promise<Record<string, unknown>>;

type IssueToolName =
  | "create_issue"
  | "update_issue"
  | "add_issue_comment"
  | "bulk_update_issues"
  | "record_test_run";

function issueAction<I extends z.ZodType>(def: {
  id: `${string}.${string}`;
  spec: ToolSpec<I> & { name: IssueToolName };
  core: IssueCore<I>;
  target(
    who: ViewerRef,
    input: z.infer<I>
  ): Promise<{ projectId: string } | { issueId: string }>;
  params(input: z.infer<I>): Record<string, string | number | undefined>;
}): AnyActionDefinition {
  return defineAction({
    id: def.id,
    area: "issues",
    titleKey: `actions.${def.id}`,
    description: def.spec.description,
    input: def.spec.input,
    permission: WRITE_PERMISSIONS[def.spec.name],
    strong: false,
    environment: "none",
    risk: "write",
    mcpName: def.spec.name,
    ...(def.spec.idempotent && { idempotent: true }),
    ...(def.spec.destructiveHint && { destructiveHint: true }),
    mcpTitle: def.spec.title,
    projectOf: (input: z.infer<I>, scope: AccessScope) =>
      refusingCoded(() => def.target(viewerRef(scope), input)),
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${def.id}`,
      params: definedParams(def.params(input)),
    }),
    run: (scope: AccessScope, input: z.infer<I>, ctx: ActionContext) =>
      refusingCoded(() => def.core(viewerRef(scope), input, writeViaOf(ctx))),
  });
}

const byIssueKey = async (who: ViewerRef, input: { key: string }) => ({
  issueId: (await resolveIssue(who, input.key)).id,
});

export const ISSUE_ACTIONS: AnyActionDefinition[] = [
  issueAction({
    id: "issue.create",
    spec: createIssueSpec,
    core: createIssueCore,
    target: async (who, input) => ({
      projectId: (await resolveProject(who, input.projectKey)).id,
    }),
    params: (input) => ({ project: input.projectKey, title: input.title }),
  }),
  issueAction({
    id: "issue.update",
    spec: updateIssueSpec,
    core: updateIssueCore,
    target: byIssueKey,
    params: (input) => ({ issue: input.key }),
  }),
  issueAction({
    id: "issueComment.add",
    spec: addCommentSpec,
    core: addCommentCore,
    target: byIssueKey,
    params: (input) => ({ issue: input.key }),
  }),
  issueAction({
    id: "issues.bulkUpdate",
    spec: bulkUpdateSpec,
    core: bulkUpdateCore,
    // The first issue's project; the core checks every issue (all or nothing).
    target: async (who, input) => {
      const [first] = await resolveIssues(who, input.keys);
      if (!first) throw new Error("resolveIssues returned no issue");
      return { issueId: first.id };
    },
    params: (input) => ({ count: input.keys.length }),
  }),
  issueAction({
    id: "testRun.record",
    spec: recordTestRunSpec,
    core: recordTestRunCore,
    target: byIssueKey,
    params: (input) => ({ issue: input.key }),
  }),
];
