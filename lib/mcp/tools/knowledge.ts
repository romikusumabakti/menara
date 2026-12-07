import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { WriteVia } from "@/lib/activity";
import { knowledgeViewHidden } from "@/lib/assistant/tools/context";
import { instanceOrigin } from "@/lib/assistant/tools/links";
import {
  appendDocumentRank,
  type KnowledgeViewer,
  loadCollections,
  loadDocumentBySlug,
  slugify,
} from "@/lib/knowledge";
import { applyTextEdits } from "@/lib/knowledge/text-edits";
import { docTypeSchema } from "@/lib/validation";
import {
  createDocumentFor,
  type KnowledgeActor,
  moveDocumentFor,
  updateDocumentFor,
} from "@/server/services/knowledge";
import type { McpCaller } from "../gate";
import type { WriteToolName } from "../tool-access";
import {
  refuseAction,
  registerSpecTool,
  type runnerFor,
  ToolRefusal,
  type ToolSpec,
  unknownName,
  type ViewerRef,
} from "../tool-kit";

// Knowledge write tools. A collection is named the way a person names it (its
// name, or the slug of its name) and found among the ones the person can see.
// Edits are exact text replacements applied to the stored text, and only when
// read_knowledge shows all of it: on a document with redacted secret lines or a
// cut tail, a match against hidden text could unmask a secret or reveal it
// through match/no-match answers, so edits are refused before any matching.
// Publishing is allowed: the UI lets the same person do it. Specs and cores
// are exported for the action registry (lib/actions/areas/knowledge).

/** What slugify returns for text with no letters or digits. */
const SLUG_FALLBACK = "untitled";

const slugInput = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .describe("Document slug, as read_knowledge and search_knowledge return it");
const collectionInput = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .describe(
    "Collection name, slug, or id (an ambiguousCollection refusal lists ids)"
  );

export const createDocumentInput = z.object({
  title: z.string().trim().min(1).max(255),
  content: z.string().max(500_000).describe("Markdown body"),
  collection: collectionInput,
  type: docTypeSchema.optional(),
  publish: z
    .boolean()
    .optional()
    .describe("Publish now; the default is a draft only the author sees"),
});

export const updateDocumentInput = z.object({
  slug: slugInput,
  version: z
    .number()
    .int()
    .nonnegative()
    .describe("The version read_knowledge returned; a newer one is refused"),
  title: z.string().trim().min(1).max(255).optional(),
  publish: z
    .boolean()
    .optional()
    .describe("true publishes a draft, false returns it to draft"),
  edits: z
    .array(
      z.object({
        oldText: z
          .string()
          .max(500_000)
          .describe("Exact text to replace; it must occur once"),
        newText: z.string().max(500_000),
      })
    )
    .min(1)
    .max(100)
    .optional()
    .describe("Exact text replacements, applied in order"),
});

export const moveDocumentInput = z.object({
  slug: slugInput,
  collection: collectionInput.describe(
    "Destination collection name, slug or id; the document goes to its top level"
  ),
});

/** The knowledge viewer the caller's reads and writes run as. */
function viewerOf(caller: ViewerRef): KnowledgeViewer {
  const { viewer } = caller;
  return {
    userId: viewer.userId,
    role: viewer.orgRole,
    canManage: viewer.canManageKnowledge,
  };
}

/**
 * A collection the viewer sees. Its id (what an ambiguity refusal lists) wins;
 * else an exact name (any case); only without one, the slug of its name. Names
 * are not unique and slugs collapse punctuation, so more than one match at the
 * deciding step is refused with the candidates rather than picking one. A
 * wanted text that slugifies to the "untitled" fallback never slug-matches.
 */
async function resolveCollection(
  caller: ViewerRef,
  wanted: string
): Promise<{ id: string; name: string }> {
  const collections = await loadCollections(viewerOf(caller));
  const text = wanted.trim();
  const byId = collections.find((c) => c.id === text);
  if (byId) return byId;
  const name = text.toLowerCase();
  let matches = collections.filter((c) => c.name.toLowerCase() === name);
  if (matches.length === 0) {
    const slug = slugify(text);
    if (slug !== SLUG_FALLBACK) {
      matches = collections.filter((c) => slugify(c.name) === slug);
    }
  }
  const [only, ...others] = matches;
  if (!only) {
    throw unknownName(
      "unknownCollection",
      "knowledge collection",
      wanted,
      collections.map((c) => c.name)
    );
  }
  if (others.length > 0) {
    const candidates = matches.map((c) => ({ name: c.name, id: c.id }));
    throw new ToolRefusal(
      "ambiguousCollection",
      `"${wanted}" matches more than one collection: ${candidates
        .map((c) => `${c.name} (${c.id})`)
        .join(", ")}. Retry with the id.`,
      { name: wanted, candidates }
    );
  }
  return only;
}

/** A document the viewer sees, with its stored content. */
export async function resolveDocument(caller: ViewerRef, slug: string) {
  const doc = await loadDocumentBySlug(slug.trim(), viewerOf(caller));
  if (!doc) {
    throw new ToolRefusal("documentNotFound", `Document "${slug}" not found.`, {
      slug,
    });
  }
  return doc;
}

const documentUrl = (slug: string) =>
  `${instanceOrigin()}/knowledge/${encodeURIComponent(slug)}`;

/** The document as a write tool returns it. */
function documentSummary(
  doc: { slug: string; title: string; version: number; publishedAt: unknown },
  collection: string
) {
  return {
    slug: doc.slug,
    url: documentUrl(doc.slug),
    title: doc.title,
    collection,
    version: doc.version,
    published: doc.publishedAt != null,
  };
}

const WRITE = {
  readOnlyHint: false,
  openWorldHint: false,
  destructiveHint: false,
} as const;

/** Who the knowledge cores record as acting. */
function actorOf(who: ViewerRef): KnowledgeActor {
  return { userId: who.viewer.userId, role: who.viewer.orgRole };
}

export const createDocumentSpec = {
  name: "create_document",
  title: "Create document",
  description:
    "Create a knowledge document in a collection (by name, slug or id). It is a draft only you see unless publish is true. An unknown collection is refused with the valid names.",
  input: createDocumentInput,
  annotations: WRITE,
} as const satisfies ToolSpec<typeof createDocumentInput>;

export async function createDocumentCore(
  who: ViewerRef,
  input: z.infer<typeof createDocumentInput>,
  via: WriteVia | undefined
): Promise<Record<string, unknown>> {
  const collection = await resolveCollection(who, input.collection);
  const response = await createDocumentFor(
    actorOf(who),
    {
      collectionId: collection.id,
      title: input.title,
      content: input.content,
      ...(input.type && { docType: input.type }),
      publishedAt: input.publish ? new Date().toISOString() : null,
    },
    { via }
  );
  if (!response.success) refuseAction(response);
  return documentSummary(response.data, collection.name);
}

export const updateDocumentSpec = {
  name: "update_document",
  title: "Update document",
  description:
    "Change a knowledge document's title or publish state, or edit its text by exact replacement (edits: oldText must occur once). Give the version you read; a newer one is refused (versionConflict). Text edits are refused on a document whose read_knowledge view hides text, redacted lines or a cut tail (documentHasHiddenText); edit those in the web UI. Nothing is written when any edit fails.",
  input: updateDocumentInput,
  annotations: WRITE,
} as const satisfies ToolSpec<typeof updateDocumentInput>;

export async function updateDocumentCore(
  who: ViewerRef,
  input: z.infer<typeof updateDocumentInput>,
  via: WriteVia | undefined
): Promise<Record<string, unknown>> {
  const doc = await resolveDocument(who, input.slug);
  if (doc.version !== input.version) {
    throw versionConflict(doc.version);
  }
  if (
    input.title === undefined &&
    input.publish === undefined &&
    input.edits === undefined
  ) {
    throw new ToolRefusal(
      "nothingToUpdate",
      "Give a title, publish or edits to change."
    );
  }
  let content: string | undefined;
  if (input.edits) {
    // Checked before any matching: a match or no-match answer must never
    // depend on text the agent cannot see.
    const hidden = knowledgeViewHidden(doc.content);
    if (hidden.redactedLines > 0 || hidden.truncated) {
      throw new ToolRefusal(
        "documentHasHiddenText",
        "read_knowledge hides part of this document (redacted secret lines or a cut tail), so text edits are refused. Change its title or publish state here, or edit its text in the web UI.",
        hidden
      );
    }
    const applied = applyTextEdits(doc.content, input.edits);
    if (!applied.ok) {
      throw new ToolRefusal(
        applied.code,
        `Edit ${applied.index + 1} ${EDIT_FAILURES[applied.code]}. Nothing was changed.`,
        { index: applied.index }
      );
    }
    content = applied.content;
  }
  const response = await updateDocumentFor(
    actorOf(who),
    doc.id,
    {
      expectedVersion: input.version,
      ...(input.title !== undefined && { title: input.title }),
      ...(content !== undefined && { content }),
      // Publishing an already published document keeps its date.
      ...(input.publish !== undefined &&
        input.publish !== (doc.publishedAt != null) && {
          publishedAt: input.publish ? new Date().toISOString() : null,
        }),
    },
    { via }
  );
  if (!response.success) {
    // The write lost a race with another save: say so with the version.
    const current = await loadDocumentBySlug(doc.slug, viewerOf(who));
    if (current && current.version !== input.version) {
      throw versionConflict(current.version);
    }
    refuseAction(response);
  }
  return documentSummary(response.data, doc.collection?.name ?? "");
}

export const moveDocumentSpec = {
  name: "move_document",
  title: "Move document",
  description:
    "Move a knowledge document, with its sub-documents, to the top level of another collection (by name, slug or id).",
  input: moveDocumentInput,
  annotations: WRITE,
} as const satisfies ToolSpec<typeof moveDocumentInput>;

export async function moveDocumentCore(
  who: ViewerRef,
  input: z.infer<typeof moveDocumentInput>,
  via: WriteVia | undefined
): Promise<Record<string, unknown>> {
  const doc = await resolveDocument(who, input.slug);
  const collection = await resolveCollection(who, input.collection);
  const response = await moveDocumentFor(
    actorOf(who),
    {
      documentId: doc.id,
      collectionId: collection.id,
      parentId: null,
      rank: await appendDocumentRank(collection.id, null),
    },
    { via }
  );
  if (!response.success) refuseAction(response);
  return {
    slug: doc.slug,
    url: documentUrl(doc.slug),
    collection: collection.name,
    moved: true,
  };
}

/** Registers the knowledge write tools the caller's role could use. */
export function registerKnowledgeTools(
  server: McpServer,
  caller: McpCaller,
  run: ReturnType<typeof runnerFor>,
  allowed: (name: WriteToolName) => boolean
): void {
  const via: WriteVia = {
    client: caller.clientName,
    clientId: caller.clientId,
  };

  if (allowed("create_document")) {
    registerSpecTool(server, caller, run, createDocumentSpec, (input) =>
      createDocumentCore(caller, input, via)
    );
  }

  if (allowed("update_document")) {
    registerSpecTool(server, caller, run, updateDocumentSpec, (input) =>
      updateDocumentCore(caller, input, via)
    );
  }

  if (allowed("move_document")) {
    registerSpecTool(server, caller, run, moveDocumentSpec, (input) =>
      moveDocumentCore(caller, input, via)
    );
  }
}

const EDIT_FAILURES = {
  editNoMatch: "matches no text in the document",
  editAmbiguous: "matches more than one place; quote more text so it is unique",
  editEmpty: "has an empty oldText",
} as const;

function versionConflict(currentVersion: number): ToolRefusal {
  return new ToolRefusal(
    "versionConflict",
    `The document is at version ${currentVersion}, not the one you read. Read it again and retry.`,
    { currentVersion }
  );
}
