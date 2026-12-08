import { generateKeyBetween } from "fractional-indexing";
import { z } from "zod";
import { type AccessScope, requireOrgPermissionIn } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type { ActionContext, AgentOutputFilter } from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import {
  listRecentlyEdited,
  loadBacklinks,
  loadCollections,
  loadRevisions,
  loadTreeNodes,
} from "@/lib/knowledge";
import type { ToolSpec, ViewerRef } from "@/lib/mcp/tool-kit";
import {
  createDocumentCore,
  createDocumentSpec,
  moveDocumentCore,
  moveDocumentSpec,
  resolveCollection,
  resolveDocument,
  updateDocumentCore,
  updateDocumentSpec,
} from "@/lib/mcp/tools/knowledge";
import type { OrgPermissions } from "@/lib/permissions";
import type { ActionResponse } from "@/lib/types";
import {
  collectionInputSchema,
  collectionUpdateSchema,
  knowledgeIdSchema,
} from "@/lib/validation";
import {
  createCollectionFor,
  deleteCollectionFor,
  deleteDocumentFor,
  type KnowledgeActor,
  knowledgeViewerOf,
  moveCollectionFor,
  restoreRevisionFor,
  updateCollectionFor,
} from "@/server/services/knowledge";
import {
  definedParams,
  refusingCoded,
  toolRefused,
  viewerRef,
  writeViaOf,
} from "./shared";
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

/**
 * The refusals of the knowledge cores and tool cores, by code (each is an
 * `actionErrors` key): a collection or document named that the person does
 * not see, a stale version, an edit that does not apply, a core's failed
 * result (toolRefused, invalidRequest).
 */
export const REFUSALS: readonly string[] = [
  "invalidInput",
  "toolRefused",
  "invalidRequest",
  "knowledgeVisibilityInvalid",
  "unknownCollection",
  "ambiguousCollection",
  "documentNotFound",
  "versionConflict",
  "nothingToUpdate",
  "documentHasHiddenText",
  "editNoMatch",
  "editAmbiguous",
  "editEmpty",
];

const KNOWLEDGE_READ = { org: { knowledge: ["read"] } } as const;
// The history page needs write, not just read (as the UI).
const KNOWLEDGE_WRITE = { org: { knowledge: ["write"] } } as const;
const KNOWLEDGE_MANAGE = { org: { knowledge: ["manage"] } } as const;

// Collections, the tree, recent edits, backlinks and revisions, and the
// collection and delete writes of the knowledge base, on the same cores and
// loaders the knowledge routes call. What a person may not see (a collection
// limited to other roles, another person's draft) is never listed or found:
// the loaders apply the viewer's visibility rule, and a hidden document is
// "not found" exactly like a missing one.

const MAX_TREE_NODES = 500;
const MAX_RECENT = 50;
const MAX_REVISIONS = 100;

const TITLES: AgentOutputFilter = { secretLines: ["title", "name"] };

const collectionRef = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .describe(
    "Collection name, slug, or id (an ambiguousCollection refusal lists ids)"
  );
const documentRef = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .describe("Document slug, as read_knowledge and search_knowledge return it");

const actorOf = (scope: AccessScope): KnowledgeActor => ({
  userId: scope.userId,
  role: scope.orgRole,
});

/** A core's failed result (a refused id, a missed row) as the agent's refusal. */
function succeeded<T>(
  tool: string,
  result: ActionResponse<T>
): Extract<ActionResponse<T>, { success: true }> {
  if (!result.success) throw toolRefused(tool, result.message);
  return result;
}

type KnowledgeSpec<I extends z.ZodType> = {
  id: `knowledge.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: { org: OrgPermissions };
  risk: "read" | "write" | "destructive";
  outputFilter?: AgentOutputFilter;
  params?(input: z.infer<I>): Record<string, string | number | undefined>;
  run(
    scope: AccessScope,
    input: z.infer<I>,
    via: WriteVia | undefined
  ): Promise<Record<string, unknown>>;
};

function knowledgeArea<I extends z.ZodType>(
  spec: KnowledgeSpec<I>
): AnyActionDefinition {
  return defineAction({
    id: spec.id,
    area: "knowledge",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: spec.permission,
    strong: false,
    environment: "none",
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    outputFilter: spec.outputFilter,
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams(spec.params?.(input) ?? {}),
    }),
    run: (scope: AccessScope, input: z.infer<I>, ctx: ActionContext) =>
      refusingCoded(async () => {
        // The runner checks a write's permission only; a read's guard is its
        // core's, as the knowledge routes apply theirs before loading.
        requireOrgPermissionIn(scope, spec.permission.org);
        return spec.run(scope, input, writeViaOf(ctx));
      }),
  });
}

/** The position between a collection's neighbours, as the tree's drag does. */
async function rankAfter(
  scope: AccessScope,
  movedId: string,
  after: string | undefined
): Promise<string> {
  const list = (await loadCollections(knowledgeViewerOf(actorOf(scope))))
    .filter((c) => c.id !== movedId)
    .map((c) => ({ id: c.id, rank: c.rank }));
  let previous: string | null = null;
  let next: string | null = list[0]?.rank ?? null;
  if (after !== undefined) {
    const anchor = await resolveCollection(viewerRef(scope), after);
    if (anchor.id === movedId) {
      throw toolRefused(
        "move_knowledge_collection",
        "A collection cannot be placed after itself."
      );
    }
    const at = list.findIndex((c) => c.id === anchor.id);
    previous = list[at]?.rank ?? null;
    next = list[at + 1]?.rank ?? null;
  }
  try {
    return generateKeyBetween(previous, next);
  } catch {
    throw toolRefused(
      "move_knowledge_collection",
      "The collections' order cannot be changed here; reorder them in the web UI."
    );
  }
}

const KNOWLEDGE_AREA_ACTIONS: AnyActionDefinition[] = [
  knowledgeArea({
    id: "knowledge.listCollections",
    mcpName: "list_knowledge_collections",
    mcpTitle: "List knowledge collections",
    description:
      "The knowledge collections the person can see, in the tree's order: id, name, description, icon, and whether the collection is limited to some roles (restricted). Administrators also see which roles.",
    input: z.object({}),
    permission: KNOWLEDGE_READ,
    risk: "read",
    outputFilter: { secretLines: ["name", "description"] },
    run: async (scope) => {
      const collections = await loadCollections(
        knowledgeViewerOf(actorOf(scope))
      );
      return {
        collections: collections.map((c) => ({
          id: c.id,
          name: c.name,
          description: c.description,
          icon: c.icon,
          restricted: c.restricted,
          ...(c.visibleToRoles && { visibleToRoles: c.visibleToRoles }),
        })),
      };
    },
  }),
  knowledgeArea({
    id: "knowledge.tree",
    mcpName: "get_knowledge_tree",
    mcpTitle: "Get the knowledge tree",
    description: `The documents of one collection (or all the ones the person can see) as a flat list with each document's parent, ordered as the tree shows them: id, slug, title, type, whether it is published. At most ${MAX_TREE_NODES} documents (truncated says more exist). Drafts of other people are left out. Read one with read_knowledge.`,
    input: z.object({
      collection: collectionRef
        .optional()
        .describe("Only this collection; the default is every visible one"),
    }),
    permission: KNOWLEDGE_READ,
    risk: "read",
    outputFilter: TITLES,
    run: async (scope, input) => {
      const viewer = knowledgeViewerOf(actorOf(scope));
      const collection = input.collection
        ? await resolveCollection(viewerRef(scope), input.collection)
        : null;
      const nodes = await loadTreeNodes(collection?.id, viewer);
      return {
        documents: nodes.slice(0, MAX_TREE_NODES).map((n) => ({
          id: n.id,
          slug: n.slug,
          title: n.title,
          type: n.docType,
          collectionId: n.collectionId,
          parentId: n.parentId,
          published: n.publishedAt !== null,
        })),
        truncated: nodes.length > MAX_TREE_NODES,
      };
    },
  }),
  knowledgeArea({
    id: "knowledge.recent",
    mcpName: "list_recent_knowledge",
    mcpTitle: "List recently edited knowledge",
    description:
      "The published knowledge documents the person can see, newest edit first: slug, title, type, collection, when and by whom it was edited.",
    input: z.object({
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_RECENT)
        .optional()
        .describe(`Documents to list (default 8, at most ${MAX_RECENT})`),
    }),
    permission: KNOWLEDGE_READ,
    risk: "read",
    outputFilter: { secretLines: ["title", "collection"] },
    run: async (scope, input) => {
      const items = await listRecentlyEdited(
        knowledgeViewerOf(actorOf(scope)),
        input.limit ?? 8
      );
      return {
        documents: items.map((item) => ({
          slug: item.slug,
          title: item.title,
          type: item.docType,
          collection: item.collection.name,
          editedAt: item.editedAt.toISOString(),
          editedBy: item.editedBy?.name ?? null,
        })),
      };
    },
  }),
  knowledgeArea({
    id: "knowledge.backlinks",
    mcpName: "list_knowledge_backlinks",
    mcpTitle: "List knowledge backlinks",
    description:
      "The documents that link to a knowledge document (the 'Referenced by' list): slug and title. Documents the person cannot see are left out.",
    input: z.object({ document: documentRef }),
    permission: KNOWLEDGE_READ,
    risk: "read",
    outputFilter: TITLES,
    run: async (scope, input) => {
      const viewer = knowledgeViewerOf(actorOf(scope));
      const doc = await resolveDocument(viewerRef(scope), input.document);
      const links = await loadBacklinks(doc.id, viewer);
      return {
        backlinks: links.map((link) => ({
          slug: link.slug,
          title: link.title,
        })),
      };
    },
  }),
  knowledgeArea({
    id: "knowledge.revisions",
    mcpName: "list_document_revisions",
    mcpTitle: "List document revisions",
    description: `A knowledge document's earlier versions, newest first (at most ${MAX_REVISIONS}): revisionId, title, when and by whom. Restore one with restore_document_revision. Needs the right to edit knowledge, as the history page does.`,
    input: z.object({ document: documentRef }),
    permission: KNOWLEDGE_WRITE,
    risk: "read",
    outputFilter: TITLES,
    run: async (scope, input) => {
      const viewer = knowledgeViewerOf(actorOf(scope));
      const doc = await resolveDocument(viewerRef(scope), input.document);
      const revisions = await loadRevisions(doc.id, viewer);
      return {
        revisions: revisions.map((r) => ({
          revisionId: r.id,
          title: r.title,
          editedAt: r.createdAt.toISOString(),
          editedBy: r.editedBy?.name ?? null,
        })),
      };
    },
  }),
  knowledgeArea({
    id: "knowledge.createCollection",
    mcpName: "create_knowledge_collection",
    mcpTitle: "Create knowledge collection",
    description:
      "Create a knowledge collection, added after the last one. visibleToRoles limits who sees it (organization roles; empty or absent = everyone who can read knowledge; administrators always see every collection). Needs the right to manage knowledge.",
    input: collectionInputSchema,
    permission: KNOWLEDGE_MANAGE,
    risk: "write",
    params: (input) => ({ collection: input.name }),
    run: async (scope, input, via) => {
      const { data } = succeeded(
        "create_knowledge_collection",
        await createCollectionFor(actorOf(scope), input, via)
      );
      return { id: data.id, name: data.name };
    },
  }),
  knowledgeArea({
    id: "knowledge.updateCollection",
    mcpName: "update_knowledge_collection",
    mcpTitle: "Change knowledge collection",
    description:
      "Change a knowledge collection's name, description or icon (null clears the last two), or who sees it (visibleToRoles: organization roles; an empty list = everyone who can read knowledge). A new list applies at once to every document in it. Needs the right to manage knowledge.",
    input: collectionUpdateSchema.extend({ collection: collectionRef }),
    permission: KNOWLEDGE_MANAGE,
    risk: "write",
    params: (input) => ({ collection: input.collection }),
    run: async (scope, { collection, ...data }, via) => {
      const target = await resolveCollection(viewerRef(scope), collection);
      const result = succeeded(
        "update_knowledge_collection",
        await updateCollectionFor(actorOf(scope), target.id, data, via)
      );
      return { id: target.id, name: result.data.name };
    },
  }),
  knowledgeArea({
    id: "knowledge.moveCollection",
    mcpName: "move_knowledge_collection",
    mcpTitle: "Reorder knowledge collection",
    description:
      "Move a knowledge collection in the tree's order: right after the collection named by `after`, or to the top when `after` is left out. Needs the right to manage knowledge.",
    input: z.object({
      collection: collectionRef,
      after: collectionRef
        .optional()
        .describe("Place it right after this collection; omit for the top"),
    }),
    permission: KNOWLEDGE_MANAGE,
    risk: "write",
    params: (input) => ({ collection: input.collection }),
    run: async (scope, input, via) => {
      const target = await resolveCollection(
        viewerRef(scope),
        input.collection
      );
      const rank = await rankAfter(scope, target.id, input.after);
      succeeded(
        "move_knowledge_collection",
        await moveCollectionFor(
          actorOf(scope),
          { collectionId: target.id, rank },
          via
        )
      );
      return { id: target.id, name: target.name };
    },
  }),
  knowledgeArea({
    id: "knowledge.restoreRevision",
    mcpName: "restore_document_revision",
    mcpTitle: "Restore document revision",
    description:
      "Restore a knowledge document to an earlier version (the revisionId list_document_revisions returned). The current text is saved as a new revision first, so the restore can be undone the same way.",
    input: z.object({
      document: documentRef,
      revisionId: knowledgeIdSchema.describe(
        "The revisionId list_document_revisions returned"
      ),
    }),
    permission: KNOWLEDGE_WRITE,
    risk: "write",
    params: (input) => ({ document: input.document }),
    run: async (scope, input, via) => {
      const doc = await resolveDocument(viewerRef(scope), input.document);
      const result = succeeded(
        "restore_document_revision",
        await restoreRevisionFor(actorOf(scope), doc.id, input.revisionId, via)
      );
      return {
        slug: doc.slug,
        version: result.data.version,
      };
    },
  }),
  knowledgeArea({
    id: "knowledge.deleteCollection",
    mcpName: "delete_knowledge_collection",
    mcpTitle: "Delete knowledge collection",
    description:
      "Delete a knowledge collection for good, with all its documents, their revisions and links (it cannot be restored). Waits for the person's approval. Needs the right to manage knowledge.",
    input: z.object({ collection: collectionRef }),
    permission: KNOWLEDGE_MANAGE,
    risk: "destructive",
    params: (input) => ({ collection: input.collection }),
    run: async (scope, input, via) => {
      const target = await resolveCollection(
        viewerRef(scope),
        input.collection
      );
      succeeded(
        "delete_knowledge_collection",
        await deleteCollectionFor(actorOf(scope), target.id, via)
      );
      return { deleted: target.name };
    },
  }),
  knowledgeArea({
    id: "knowledge.deleteDocument",
    mcpName: "delete_document",
    mcpTitle: "Delete knowledge document",
    description:
      "Delete a knowledge document for good, with its revisions (it cannot be restored); its child documents move to the collection's top level. Waits for the person's approval. Needs the right to manage knowledge.",
    input: z.object({ document: documentRef }),
    permission: KNOWLEDGE_MANAGE,
    risk: "destructive",
    params: (input) => ({ document: input.document }),
    run: async (scope, input, via) => {
      const doc = await resolveDocument(viewerRef(scope), input.document);
      succeeded(
        "delete_document",
        await deleteDocumentFor(actorOf(scope), doc.id, via)
      );
      return { deleted: doc.slug };
    },
  }),
];

export const KNOWLEDGE_ACTIONS: AnyActionDefinition[] = [
  ...KNOWLEDGE_AREA_ACTIONS,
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
