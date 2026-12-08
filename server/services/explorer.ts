import { z } from "zod";
import { type AccessScope, accessScopeFromSession } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import {
  AGENT_MAX_TEXT_BYTES,
  agentFileText,
  isAgentWithheldPath,
} from "@/lib/agent-files";
import {
  type ExplorerEntry,
  type ExplorerSource,
  resolveBackend,
  targetName,
} from "@/lib/explorer";
import { zipStream } from "@/lib/explorer/archive";
import {
  collectSelection,
  collectTree,
  MissingEntryError,
  TreeTooLargeError,
  uniqueName,
} from "@/lib/explorer/ops";
import {
  basename,
  isWithin,
  joinPath,
  moveDestination,
  PathError,
  UNSUPPORTED_OBJECT_NAME,
  UnsafeKeyError,
} from "@/lib/explorer/path";
import { type Eol, readTextFile, writeTextFile } from "@/lib/explorer/text";
import {
  authorizeExplorerSourceIn,
  type ExplorerIntent,
} from "@/lib/restricted-targets";
import { HostKeyMismatchError } from "@/lib/ssh-connect";
import type { ActionResponse } from "@/lib/types";
import {
  explorerEolSchema,
  explorerNameSchema,
  explorerPathSchema,
  explorerSourceSchema,
  explorerTextSchema,
} from "@/lib/validation";
import { getServerTranslator } from "@/server/i18n";

// Storage explorer actions. Filesystem/bucket access is powerful (SFTP runs as
// the SSH user, often root), so every entry point is authorized for what it
// does (read or write) before any credential load: a server by the org files
// permission, an environment's storage by that environment's rights, and the
// restricted targets (infra-only servers, a storage inside the instance
// backup destination) by the org role alone
// (lib/restricted-targets#authorizeExplorerSource). Credentials are
// never in a payload: the client sends a source descriptor of ids, and
// resolveBackend loads creds server-side.
//
// Each action is a scope-taking core (`…For(scope, …, via?)`) that the
// explorer routes call on the session's scope (the plain-named functions)
// and the agent actions (lib/actions/areas/files) on the agent's. An agent
// call (`via`) also meets lib/agent-files: a withheld path is never read nor
// renamed, moved, copied or compressed, and a text read is capped at
// AGENT_MAX_TEXT_BYTES with its credential lines replaced. Every refusal
// carries its code (an `actionErrors` key) besides the message.

type Translator = Awaited<ReturnType<typeof getServerTranslator>>;

/** A refusal: its message for the explorer, its code for an agent. */
type Refusal = Extract<ActionResponse, { success: false }>;

function refusal(t: Translator, code: string): Refusal {
  return { success: false, message: t(code), code };
}

// Parse+authorize the common preamble. Returns the resolved backend or a
// refusal so each action can early-return.
async function open(
  scope: AccessScope,
  source: unknown,
  t: Translator,
  intent: ExplorerIntent,
  via: WriteVia | undefined
) {
  const parsed = explorerSourceSchema.safeParse(source);
  if (!parsed.success) {
    return { ok: false as const, refusal: refusal(t, "invalidInput") };
  }
  const src = parsed.data as ExplorerSource;
  // Authorize by the target kind and its restriction, before any credential
  // load or I/O.
  await authorizeExplorerSourceIn(scope, src, intent, via);
  const backend = await resolveBackend(src, scope.userId);
  if (!backend) {
    return { ok: false as const, refusal: refusal(t, "sourceNotFound") };
  }
  return {
    ok: true as const,
    backend,
    source: src,
    actorId: scope.userId,
    via,
  };
}

// An agent never reads, writes, deletes or moves a withheld path
// (lib/agent-files); the actions' input check refuses it first.
function withheldForAgent(
  via: WriteVia | undefined,
  paths: readonly string[]
): boolean {
  return via !== undefined && paths.some(isAgentWithheldPath);
}

// Mutations and downloads are audited (reads are not), only after they
// succeeded. `data` is display params for the activity page: the target's
// name plus the path, or the first path and a count for a selection.
// Best-effort like recordActivity: a failed name lookup never fails the action.
export async function recordFileAction(
  actorId: string,
  source: ExplorerSource,
  action: string,
  data: Record<string, string | number>,
  via?: WriteVia
): Promise<void> {
  let target = "";
  try {
    target = await targetName(source);
  } catch (error) {
    console.error("Explorer audit name lookup failed:", error);
  }
  await recordActivity({
    actorId,
    action,
    entityType: source.kind === "s3" ? "environment" : "server",
    entityId: source.kind === "s3" ? source.environmentId : source.serverId,
    data: { target, ...data, ...viaActivityData(via) },
  });
}

// A selection is logged as its first path plus a count when it holds more.
function selectionData(paths: string[]): Record<string, string | number> {
  return paths.length > 1
    ? { path: paths[0] ?? "", count: paths.length }
    : { path: paths[0] ?? "" };
}

// Map a thrown backend error to its refusal code. PathError (a confinement
// violation) is surfaced distinctly, and an unsupported object name (a key
// that decodes or folds into a separator) has its own code so the explorer
// can word it; everything else is a generic failure so we don't leak remote
// paths / bucket internals.
function explain(error: unknown): string {
  if (error instanceof UnsafeKeyError) return UNSUPPORTED_OBJECT_NAME;
  if (error instanceof PathError) return "invalidPath";
  if (error instanceof MissingEntryError) return "entryGone";
  if (error instanceof TreeTooLargeError) return "treeTooLarge";
  if (error instanceof HostKeyMismatchError) return "hostKeyMismatch";
  console.error("Explorer operation failed:", error);
  return "explorerFailed";
}

// The refusal for a thrown backend error.
function failure(error: unknown, t: Translator): Refusal {
  return refusal(t, explain(error));
}

// A failed answer always names its code (a listing refused on a changed host
// key says `hostKeyMismatch`, so the explorer can link to the server page
// where an admin reviews the key).
export async function listEntriesFor(
  scope: AccessScope,
  source: unknown,
  path: unknown,
  via?: WriteVia
): Promise<ActionResponse<ExplorerEntry[]>> {
  const t = await getServerTranslator("actionErrors");
  const opened = await open(scope, source, t, "read", via);
  if (!opened.ok) return opened.refusal;
  const parsedPath = explorerPathSchema.safeParse(path ?? "");
  if (!parsedPath.success) return refusal(t, "invalidPath");
  try {
    const data = await opened.backend.list(parsedPath.data);
    return { success: true, data };
  } catch (error) {
    return failure(error, t);
  }
}

// A short-TTL presigned URL (S3) or a marker telling the client to hit the
// proxy download route (SFTP). The UI's alone: agents download nothing.
type DownloadResult =
  | {
      success: true;
      target: { kind: "presigned"; url: string } | { kind: "proxy" };
    }
  | Refusal;

export async function getDownloadTarget(
  source: unknown,
  path: unknown
): Promise<DownloadResult> {
  const t = await getServerTranslator("actionErrors");
  const scope = await accessScopeFromSession();
  const opened = await open(scope, source, t, "read", undefined);
  if (!opened.ok) return opened.refusal;
  const parsedPath = explorerPathSchema.safeParse(path);
  if (!parsedPath.success || !parsedPath.data) return refusal(t, "invalidPath");
  try {
    const target = await opened.backend.downloadTarget(parsedPath.data);
    // A presigned URL is the download itself; the proxy route logs its own.
    if (target.kind === "presigned") {
      await recordFileAction(opened.actorId, opened.source, "files.download", {
        path: parsedPath.data,
      });
    }
    return { success: true, target };
  } catch (error) {
    return failure(error, t);
  }
}

// Editing reads/writes the whole file through the action layer instead of the
// streaming upload route: the payload is bounded (MAX_EDITABLE_BYTES) and this
// keeps the mutation on the same permission-gated, path-validated path as the
// rest. An agent's read (`via`) is the tighter one of lib/agent-files: a
// withheld path is refused before any I/O, the cap is AGENT_MAX_TEXT_BYTES,
// and credential lines come back replaced (`redacted` counts them).
type ReadTextResult =
  | { success: true; content: string; eol: Eol; redacted?: number }
  | Refusal;

export async function readFileTextFor(
  scope: AccessScope,
  source: unknown,
  path: unknown,
  via?: WriteVia
): Promise<ReadTextResult> {
  const t = await getServerTranslator("actionErrors");
  const opened = await open(scope, source, t, "read", via);
  if (!opened.ok) return opened.refusal;
  const parsedPath = explorerPathSchema.safeParse(path);
  if (!parsedPath.success || !parsedPath.data) return refusal(t, "invalidPath");
  if (withheldForAgent(via, [parsedPath.data])) {
    return refusal(t, "fileWithheld");
  }
  try {
    const result = await readTextFile(
      opened.backend,
      parsedPath.data,
      via ? AGENT_MAX_TEXT_BYTES : undefined
    );
    if (!result.ok) {
      return refusal(
        t,
        result.reason === "binary"
          ? "fileNotText"
          : via
            ? "fileTooLargeForAgent"
            : "fileTooLarge"
      );
    }
    // The content leaves the server here, so it is audited like a download.
    await recordFileAction(
      opened.actorId,
      opened.source,
      "files.read",
      { path: parsedPath.data },
      via
    );
    if (!via) {
      return { success: true, content: result.content, eol: result.eol };
    }
    const filtered = agentFileText(result.content);
    return {
      success: true,
      content: filtered.content,
      eol: result.eol,
      redacted: filtered.redacted,
    };
  } catch (error) {
    return failure(error, t);
  }
}

export async function saveFileTextFor(
  scope: AccessScope,
  input: { source: unknown; path: unknown; content: unknown; eol: unknown },
  via?: WriteVia
): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");
  const opened = await open(scope, input.source, t, "write", via);
  if (!opened.ok) return opened.refusal;
  const parsedPath = explorerPathSchema.safeParse(input.path);
  const parsedContent = explorerTextSchema.safeParse(input.content);
  const parsedEol = explorerEolSchema.safeParse(input.eol);
  if (!parsedPath.success || !parsedPath.data || !parsedEol.success) {
    return refusal(t, "invalidInput");
  }
  if (!parsedContent.success) return refusal(t, "fileTooLarge");
  if (withheldForAgent(via, [parsedPath.data])) {
    return refusal(t, "fileWithheld");
  }
  try {
    await writeTextFile(
      opened.backend,
      parsedPath.data,
      parsedContent.data,
      parsedEol.data
    );
    await recordFileAction(
      opened.actorId,
      opened.source,
      "files.save",
      { path: parsedPath.data },
      via
    );
    return { success: true, message: t("fileSaved") };
  } catch (error) {
    return failure(error, t);
  }
}

export async function createFolderFor(
  scope: AccessScope,
  input: { source: unknown; parentPath?: unknown; name: unknown },
  via?: WriteVia
): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");
  const opened = await open(scope, input.source, t, "write", via);
  if (!opened.ok) return opened.refusal;
  const parent = explorerPathSchema.safeParse(input.parentPath ?? "");
  const parsedName = explorerNameSchema.safeParse(input.name);
  if (!parent.success || !parsedName.success) return refusal(t, "invalidInput");
  const base = parent.data.replace(/\/+$/, "");
  const target = base ? `${base}/${parsedName.data}/` : `${parsedName.data}/`;
  try {
    await opened.backend.mkdir(target);
    await recordFileAction(
      opened.actorId,
      opened.source,
      "files.createFolder",
      { path: target },
      via
    );
    return { success: true, message: t("folderCreated") };
  } catch (error) {
    return failure(error, t);
  }
}

export async function deleteEntryFor(
  scope: AccessScope,
  input: { source: unknown; path: unknown },
  via?: WriteVia
): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");
  const opened = await open(scope, input.source, t, "write", via);
  if (!opened.ok) return opened.refusal;
  const parsedPath = explorerPathSchema.safeParse(input.path);
  if (!parsedPath.success || !parsedPath.data) return refusal(t, "invalidPath");
  if (withheldForAgent(via, [parsedPath.data])) {
    return refusal(t, "fileWithheld");
  }
  try {
    await opened.backend.remove(parsedPath.data);
    await recordFileAction(
      opened.actorId,
      opened.source,
      "files.delete",
      { path: parsedPath.data },
      via
    );
    return { success: true, message: t("entryDeleted") };
  } catch (error) {
    return failure(error, t);
  }
}

export async function renameEntryFor(
  scope: AccessScope,
  input: { source: unknown; path: unknown; newName: unknown },
  via?: WriteVia
): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");
  const opened = await open(scope, input.source, t, "write", via);
  if (!opened.ok) return opened.refusal;
  const parsedPath = explorerPathSchema.safeParse(input.path);
  const parsedName = explorerNameSchema.safeParse(input.newName);
  if (!parsedPath.success || !parsedPath.data || !parsedName.success) {
    return refusal(t, "invalidInput");
  }
  if (withheldForAgent(via, [parsedPath.data])) {
    return refusal(t, "fileWithheld");
  }
  // Rename in place: swap the final segment, preserving a trailing slash so a
  // folder stays a folder.
  const isDir = parsedPath.data.endsWith("/");
  const trimmed = parsedPath.data.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  const parent = slash >= 0 ? trimmed.slice(0, slash) : "";
  const dest = `${parent ? `${parent}/` : ""}${parsedName.data}${isDir ? "/" : ""}`;
  try {
    await opened.backend.rename(parsedPath.data, dest);
    await recordFileAction(
      opened.actorId,
      opened.source,
      "files.rename",
      { path: parsedPath.data, to: dest },
      via
    );
    return { success: true, message: t("entryRenamed") };
  } catch (error) {
    return failure(error, t);
  }
}

// Drag-and-drop move: relocate an entry under `destDir` keeping its own name.
// Backed by the same rename primitive as the rename action — on SFTP that is a
// native rename, on S3 a prefix rewrite.
export async function moveEntryFor(
  scope: AccessScope,
  input: { source: unknown; path: unknown; destDir?: unknown },
  via?: WriteVia
): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");
  const opened = await open(scope, input.source, t, "write", via);
  if (!opened.ok) return opened.refusal;
  const parsedPath = explorerPathSchema.safeParse(input.path);
  const parsedDest = explorerPathSchema.safeParse(input.destDir ?? "");
  if (!parsedPath.success || !parsedPath.data || !parsedDest.success) {
    return refusal(t, "invalidPath");
  }
  const from = parsedPath.data;
  const dest = parsedDest.data;
  if (withheldForAgent(via, [from])) return refusal(t, "fileWithheld");
  // Dropping a folder on itself or on something inside it would ask the backend
  // to copy a tree into its own subtree.
  if (from.endsWith("/") && isWithin(dest, from)) {
    return refusal(t, "moveIntoSelf");
  }
  const target = moveDestination(from, dest);
  // Dropped back where it already is — nothing to do, and no error either.
  if (target === from) return { success: true };
  try {
    await opened.backend.rename(from, target);
    await recordFileAction(
      opened.actorId,
      opened.source,
      "files.move",
      { path: from, to: target },
      via
    );
    return { success: true, message: t("entryMoved") };
  } catch (error) {
    return failure(error, t);
  }
}

// Copy an entry into `destDir`, keeping its own name unless that name is taken
// — a copy landing next to its original gets the "(copy)" treatment rather than
// overwriting it. Recursive for folders; the backend does it server-side where
// it can (S3) and streams where it can't (SFTP).
export async function copyEntryFor(
  scope: AccessScope,
  input: { source: unknown; path: unknown; destDir?: unknown },
  via?: WriteVia
): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");
  const opened = await open(scope, input.source, t, "write", via);
  if (!opened.ok) return opened.refusal;
  const parsedPath = explorerPathSchema.safeParse(input.path);
  const parsedDest = explorerPathSchema.safeParse(input.destDir ?? "");
  if (!parsedPath.success || !parsedPath.data || !parsedDest.success) {
    return refusal(t, "invalidPath");
  }
  const from = parsedPath.data;
  const dest = parsedDest.data;
  if (withheldForAgent(via, [from])) return refusal(t, "fileWithheld");
  const isDir = from.endsWith("/");
  // Copying a folder into its own subtree would recurse into what it is
  // writing. Same rule the move action enforces.
  if (isDir && isWithin(dest, from)) return refusal(t, "copyIntoSelf");
  try {
    const name = await uniqueName(opened.backend, dest, basename(from), isDir);
    const to = `${joinPath(dest, name)}${isDir ? "/" : ""}`;
    await opened.backend.copy(from, to);
    await recordFileAction(
      opened.actorId,
      opened.source,
      "files.copy",
      { path: from, to },
      via
    );
    return { success: true, message: t("entryCopied") };
  } catch (error) {
    return failure(error, t);
  }
}

// Zip a selection into `destDir` as `name`.zip. The archive is built and
// streamed straight back into the backend — nothing lands on this machine's
// disk, and on S3 nothing but the stream itself is buffered.
export async function compressEntriesFor(
  scope: AccessScope,
  input: { source: unknown; paths: unknown; destDir?: unknown; name: unknown },
  via?: WriteVia
): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");
  const opened = await open(scope, input.source, t, "write", via);
  if (!opened.ok) return opened.refusal;
  const parsedPaths = z
    .array(explorerPathSchema)
    .nonempty()
    .safeParse(input.paths);
  const parsedDest = explorerPathSchema.safeParse(input.destDir ?? "");
  const parsedName = explorerNameSchema.safeParse(input.name);
  if (!parsedPaths.success || !parsedDest.success || !parsedName.success) {
    return refusal(t, "invalidInput");
  }
  if (withheldForAgent(via, parsedPaths.data)) {
    return refusal(t, "fileWithheld");
  }
  const dest = parsedDest.data;
  const file = parsedName.data.toLowerCase().endsWith(".zip")
    ? parsedName.data
    : `${parsedName.data}.zip`;
  try {
    // Never flat: compressing a folder yields an archive containing that
    // folder, which is what every file manager does and what makes unzipping
    // next to the original safe.
    const tree = await collectSelection(
      opened.backend,
      parsedPaths.data,
      false
    );
    const target = await uniqueName(opened.backend, dest, file, false);
    const archive = joinPath(dest, target);
    await opened.backend.writeStream(archive, zipStream(opened.backend, tree));
    await recordFileAction(
      opened.actorId,
      opened.source,
      "files.compress",
      { ...selectionData(parsedPaths.data), archive },
      via
    );
    return { success: true, message: t("entriesCompressed") };
  } catch (error) {
    return failure(error, t);
  }
}

// What a folder holds, for the properties dialog: a recursive walk, so it is
// requested explicitly rather than computed for every listing row.
type FolderStats = { files: number; folders: number; bytes: number };

export async function folderStatsFor(
  scope: AccessScope,
  source: unknown,
  path: unknown,
  via?: WriteVia
): Promise<ActionResponse<FolderStats>> {
  const t = await getServerTranslator("actionErrors");
  const opened = await open(scope, source, t, "read", via);
  if (!opened.ok) return opened.refusal;
  const parsedPath = explorerPathSchema.safeParse(path ?? "");
  if (!parsedPath.success) return refusal(t, "invalidPath");
  try {
    const tree = await collectTree(opened.backend, parsedPath.data);
    // Every path segment above a file is a folder; counting the distinct ones
    // is cheaper than walking the tree a second time to list them.
    const folders = new Set<string>(tree.emptyDirs);
    for (const file of tree.files) {
      const parts = file.relPath.split("/").slice(0, -1);
      let cur = "";
      for (const part of parts) {
        cur = cur ? `${cur}/${part}` : part;
        folders.add(`${cur}/`);
      }
    }
    return {
      success: true,
      data: {
        files: tree.files.length,
        folders: folders.size,
        bytes: tree.files.reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0),
      },
    };
  } catch (error) {
    return failure(error, t);
  }
}

// --- The explorer routes' calls: each core on the session's scope. ------------

export const listEntries = async (source: unknown, path: unknown) =>
  listEntriesFor(await accessScopeFromSession(), source, path);

export const readFileText = async (source: unknown, path: unknown) =>
  readFileTextFor(await accessScopeFromSession(), source, path);

export const folderStats = async (source: unknown, path: unknown) =>
  folderStatsFor(await accessScopeFromSession(), source, path);

export const saveFileText = async (
  source: unknown,
  path: unknown,
  content: unknown,
  eol: unknown
) =>
  saveFileTextFor(await accessScopeFromSession(), {
    source,
    path,
    content,
    eol,
  });

export const createFolder = async (
  source: unknown,
  parentPath: unknown,
  name: unknown
) =>
  createFolderFor(await accessScopeFromSession(), { source, parentPath, name });

export const deleteEntry = async (source: unknown, path: unknown) =>
  deleteEntryFor(await accessScopeFromSession(), { source, path });

export const renameEntry = async (
  source: unknown,
  path: unknown,
  newName: unknown
) => renameEntryFor(await accessScopeFromSession(), { source, path, newName });

export const moveEntry = async (
  source: unknown,
  path: unknown,
  destDir: unknown
) => moveEntryFor(await accessScopeFromSession(), { source, path, destDir });

export const copyEntry = async (
  source: unknown,
  path: unknown,
  destDir: unknown
) => copyEntryFor(await accessScopeFromSession(), { source, path, destDir });

export const compressEntries = async (
  source: unknown,
  paths: unknown,
  destDir: unknown,
  name: unknown
) =>
  compressEntriesFor(await accessScopeFromSession(), {
    source,
    paths,
    destDir,
    name,
  });
