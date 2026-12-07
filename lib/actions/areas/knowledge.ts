import type { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type { ActionContext } from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import type { ToolSpec, ViewerRef } from "@/lib/mcp/tool-kit";
import {
  createDocumentCore,
  createDocumentSpec,
  moveDocumentCore,
  moveDocumentSpec,
  updateDocumentCore,
  updateDocumentSpec,
} from "@/lib/mcp/tools/knowledge";
import { definedParams, refusingCoded, viewerRef, writeViaOf } from "./shared";
import { WRITE_PERMISSIONS } from "./write-permissions";

// The knowledge write tools as actions: org-wide (knowledge:write), never
// irreversible, so approval-free. Edits stay exact replacements of text the
// agent can read (the core refuses edits on a document with hidden text).

function knowledgeAction<I extends z.ZodType>(def: {
  id: `${string}.${string}`;
  spec: ToolSpec<I> & {
    name: "create_document" | "update_document" | "move_document";
  };
  core: (
    who: ViewerRef,
    input: z.infer<I>,
    via: WriteVia | undefined
  ) => Promise<Record<string, unknown>>;
  params(input: z.infer<I>): Record<string, string | number | undefined>;
}): AnyActionDefinition {
  return defineAction({
    id: def.id,
    area: "knowledge",
    titleKey: `actions.${def.id}`,
    description: def.spec.description,
    input: def.spec.input,
    permission: WRITE_PERMISSIONS[def.spec.name],
    strong: false,
    environment: "none",
    risk: "write",
    mcpName: def.spec.name,
    mcpTitle: def.spec.title,
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${def.id}`,
      params: definedParams(def.params(input)),
    }),
    run: (scope: AccessScope, input: z.infer<I>, ctx: ActionContext) =>
      refusingCoded(() => def.core(viewerRef(scope), input, writeViaOf(ctx))),
  });
}

export const KNOWLEDGE_ACTIONS: AnyActionDefinition[] = [
  knowledgeAction({
    id: "document.create",
    spec: createDocumentSpec,
    core: createDocumentCore,
    params: (input) => ({ title: input.title, collection: input.collection }),
  }),
  knowledgeAction({
    id: "document.update",
    spec: updateDocumentSpec,
    core: updateDocumentCore,
    params: (input) => ({ document: input.slug }),
  }),
  knowledgeAction({
    id: "document.move",
    spec: moveDocumentSpec,
    core: moveDocumentCore,
    params: (input) => ({
      document: input.slug,
      collection: input.collection,
    }),
  }),
];
