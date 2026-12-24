import { errorSummary } from "@/lib/error-summary";
import { getObjectBytes, putObject } from "@/lib/storage";
import {
  deleteMadeFile,
  insertMadeFile,
  removeStoredUpload,
  type UploadRef,
} from "../file-store";
import type { ToolContext } from "../tool-defs";
import { fileLabel } from "../upload-reader";
import {
  kindOfMediaType,
  UPLOAD_LIMITS,
  uploadFilename,
  XLSX_MEDIA_TYPE,
} from "../upload-types";
import { type BuildResult, runWorkbookBuild } from "../workbook-build";
import { problemText, type Recipe } from "../workbook-recipe";
import type { ToolResult } from "./code";

/**
 * create_spreadsheet: a new workbook (workbook-build.ts) stored on the answer
 * being written, where the chat shows it. The turn can read and copy it like
 * an upload, and a file it copies from that this same answer made is removed:
 * the new one replaces it.
 */

/** Successful calls in one run of an answer, replaced files included. */
export const MAX_MADE_FILES = 5;

/** The turn's calls: how many made a file, and the last one started. */
export type SpreadsheetCalls = { succeeded: number; last: Promise<unknown> };

export function createSpreadsheetCalls(): SpreadsheetCalls {
  return { succeeded: 0, last: Promise.resolve() };
}

type SpreadsheetContext = Pick<
  ToolContext,
  | "viewer"
  | "conversationId"
  | "messageId"
  | "signal"
  | "uploads"
  | "reading"
  | "made"
  | "making"
>;

type MadeSpreadsheet = {
  file_id: string;
  filename: string;
  /** Files of this answer that the new one replaced: they are gone. */
  replaced: string[];
} & Pick<Extract<BuildResult, { ok: true }>, "sheets" | "leftOut">;

function fail(error: string): ToolResult<never> {
  return { ok: false, error, meta: {} };
}

/** The name the file is stored under: cleaned, and always `.xlsx`. */
export function spreadsheetFilename(name: string): string {
  const clean = uploadFilename(name);
  return /.\.xlsx$/i.test(clean) ? clean : uploadFilename(`${clean}.xlsx`);
}

/**
 * Calls of one turn run one after another: the limit is counted, and a file
 * replaced, with no other call in between.
 */
export function createSpreadsheetTool(
  ctx: SpreadsheetContext,
  input: Recipe
): Promise<ToolResult<MadeSpreadsheet>> {
  const call = ctx.making.last.then(() => makeSpreadsheet(ctx, input));
  ctx.making.last = call.catch(() => {});
  return call;
}

async function makeSpreadsheet(
  ctx: SpreadsheetContext,
  input: Recipe
): Promise<ToolResult<MadeSpreadsheet>> {
  const { conversationId, messageId, signal } = ctx;
  if (!conversationId || !messageId) {
    return fail("files can only be made in a chat");
  }
  if (ctx.making.succeeded >= MAX_MADE_FILES) {
    return fail(
      `at most ${MAX_MADE_FILES} files can be made in one answer: tell the user what is missing, and that they can ask for it next`
    );
  }
  if (signal?.aborted) return fail(STOPPED);

  const loaded = await loadSources(ctx.uploads, input);
  if ("error" in loaded) return fail(loaded.error);
  let built: BuildResult;
  try {
    built = await runWorkbookBuild(input, loaded.sources, { signal });
  } catch (error) {
    if (signal?.aborted) return fail(STOPPED);
    throw error;
  }
  if (!built.ok) return fail(built.error);
  if (signal?.aborted) return fail(STOPPED);

  const { userId } = ctx.viewer;
  const id = Bun.randomUUIDv7();
  const { bytes } = built;
  const file: UploadRef = {
    id,
    filename: spreadsheetFilename(input.filename),
    mediaType: XLSX_MEDIA_TYPE,
    size: bytes.byteLength,
    storageKey: `assistant/${userId}/${id}`,
  };
  try {
    await putObject(
      file.storageKey,
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      file.mediaType
    );
  } catch (error) {
    console.error("[assistant] could not store a made file:", error);
    return fail(NOT_STORED);
  }
  let kept = false;
  try {
    // False when the answer was stopped or its chat deleted meanwhile.
    kept =
      !signal?.aborted &&
      (await insertMadeFile({ ...file, userId, conversationId, messageId }));
  } catch (error) {
    // Never the error object: a failed query carries its parameters.
    console.error(
      `[assistant] could not save a made file: ${errorSummary(error)}`
    );
    await removeStoredUpload(file.storageKey);
    return fail(NOT_STORED);
  }
  if (!kept) {
    await removeStoredUpload(file.storageKey);
    return fail(STOPPED);
  }

  ctx.making.succeeded++;
  ctx.uploads.push(file);
  ctx.made.add(id);
  const replaced = await removeReplaced(ctx, userId, messageId, [
    ...loaded.sources.keys(),
  ]);
  return {
    ok: true,
    data: {
      file_id: id,
      filename: fileLabel(file.filename),
      sheets: built.sheets,
      leftOut: built.leftOut,
      replaced,
    },
    meta: { madeFileId: id },
  };
}

const STOPPED = "the answer was stopped: no file was made";
const NOT_STORED =
  "the file could not be stored; tell the user and offer to try again";

/**
 * The bytes of every workbook the recipe copies from, or what is wrong, by
 * sheet and block. Only the chat's own files are in `uploads`; nothing is
 * loaded unless all of them can be copied from.
 */
async function loadSources(
  uploads: readonly UploadRef[],
  { sheets }: Recipe
): Promise<{ sources: Map<string, Uint8Array> } | { error: string }> {
  const copies = sheets.flatMap(({ name, blocks }) =>
    blocks.flatMap(({ copy }, b) =>
      copy
        ? {
            where: `sheet "${name}", block ${b + 1}`,
            fileId: copy.file_id,
            file: uploads.find((u) => u.id === copy.file_id),
          }
        : []
    )
  );
  const problems = copies.flatMap(({ where, fileId, file }) => {
    if (!file) {
      return `${where}: there is no file "${fileId.slice(0, 100)}" in this chat to copy from`;
    }
    return kindOfMediaType(file.mediaType) === "xlsx"
      ? []
      : `${where}: file ${file.id} is not a workbook (.xlsx): read it with read_upload and give what is needed of it as new rows`;
  });
  if (problems.length > 0) return { error: problemText(problems) };

  const sources = new Map<string, Uint8Array>();
  for (const { where, file } of copies) {
    if (!file || sources.has(file.id)) continue;
    try {
      sources.set(
        file.id,
        await getObjectBytes(file.storageKey, UPLOAD_LIMITS.other)
      );
    } catch (error) {
      console.error(`[assistant] could not read upload ${file.id}:`, error);
      return {
        error: `${where}: file ${file.id} could not be read from storage`,
      };
    }
  }
  return { sources };
}

/**
 * Removes the files among `sourceIds` that this answer made, and returns the
 * ids that no longer exist. One whose row cannot be deleted stays a file of
 * the answer: the new file is stored either way.
 */
async function removeReplaced(
  ctx: SpreadsheetContext,
  userId: string,
  messageId: string,
  sourceIds: string[]
): Promise<string[]> {
  const replaced: string[] = [];
  for (const id of sourceIds.filter((source) => ctx.made.has(source))) {
    let storageKey: string | null;
    try {
      storageKey = await deleteMadeFile(userId, id, messageId);
    } catch (error) {
      console.error(
        `[assistant] could not remove replaced file ${id}: ${errorSummary(error)}`
      );
      continue;
    }
    if (storageKey) await removeStoredUpload(storageKey);
    ctx.uploads.splice(
      ctx.uploads.findIndex((u) => u.id === id),
      1
    );
    ctx.made.delete(id);
    ctx.reading.texts.delete(id);
    replaced.push(id);
  }
  return replaced;
}
