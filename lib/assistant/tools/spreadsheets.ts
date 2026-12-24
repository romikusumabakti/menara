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
  MiB,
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
 * an upload. A file that this same answer made under the same name is removed
 * when the new one copies from it: the new one replaces it.
 */

/**
 * Successful calls in one answer, replaced files included. Of its parts before
 * an approval only the files they still have count.
 */
export const MAX_MADE_FILES = 5;

/** Stored bytes of all files one call copies from: they are open at once. */
export const MAX_SOURCE_BYTES = 20 * MiB;

export type SpreadsheetCalls = {
  /** How many made a file. */
  succeeded: number;
  /** The last one started. */
  last: Promise<unknown>;
  /** The file that replaced a file of this answer, by the old one's id. */
  replacedBy: Map<string, string>;
};

/** `succeeded`: the files of the answer's parts before this one. */
export function createSpreadsheetCalls(succeeded = 0): SpreadsheetCalls {
  return { succeeded, last: Promise.resolve(), replacedBy: new Map() };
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
  /** Files of this answer with the same name that this one replaced. */
  replaced: string[];
  /** Those that could not be removed: they still show. */
  notReplaced: string[];
} & Pick<Extract<BuildResult, { ok: true }>, "sheets" | "leftOut">;

function fail(error: string): ToolResult<never> {
  return { ok: false, error, meta: {} };
}

/**
 * The name the file is stored under: cleaned, and always `.xlsx`. The model
 * gives no path, so a slash is part of the name (a date).
 */
export function spreadsheetFilename(name: string): string {
  const clean = uploadFilename(name.replace(/[\\/]+/g, "-"));
  const extension = /\.xlsx$/i.exec(clean)?.[0] ?? "";
  const base = clean
    .slice(0, clean.length - extension.length)
    .replace(/^[-. ]+/, "");
  return uploadFilename(`${base || "file"}${extension || ".xlsx"}`);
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

  const loaded = await loadSources(ctx, input);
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
    // It may have been written all the same.
    await removeStoredUpload(file.storageKey);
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
  const removed = await removeReplaced(
    ctx,
    file,
    { conversationId, messageId },
    [...loaded.sources.keys()]
  );
  return {
    ok: true,
    data: {
      file_id: id,
      filename: fileLabel(file.filename),
      sheets: built.sheets,
      leftOut: built.leftOut,
      ...removed,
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
 * loaded unless all of them can be copied from and are small enough together.
 */
async function loadSources(
  { uploads, making }: SpreadsheetContext,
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
      const newer = replacementOf(making, fileId);
      if (newer) {
        return `${where}: ${replacedError(fileId, newer)}: copy from that one`;
      }
      return `${where}: there is no file "${fileId.slice(0, 100)}" in this chat to copy from`;
    }
    return kindOfMediaType(file.mediaType) === "xlsx"
      ? []
      : `${where}: file ${file.id} is not a workbook (.xlsx): read it with read_upload and give what is needed of it as new rows`;
  });
  if (problems.length > 0) return { error: problemText(problems) };

  const files = new Map(copies.map(({ file }) => [file?.id, file?.size ?? 0]));
  const size = Array.from(files.values()).reduce((sum, n) => sum + n, 0);
  if (size > MAX_SOURCE_BYTES) {
    return {
      error: `the files to copy from are ${(size / MiB).toFixed(1)} MiB together, and at most ${MAX_SOURCE_BYTES / MiB} MiB can be copied from in one call: copy from fewer files per call, and go on with the file made so far under the same filename`,
    };
  }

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

export const replacedError = (id: string, newer: string) =>
  `file ${id} was replaced in this answer by file ${newer}`;

/** The file that stands for a replaced one now, after any number of times. */
export function replacementOf(
  { replacedBy }: SpreadsheetCalls,
  id: string
): string | undefined {
  let newer = replacedBy.get(id);
  while (newer !== undefined && replacedBy.has(newer)) {
    newer = replacedBy.get(newer);
  }
  return newer;
}

const sameFilename = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();

/**
 * Removes the files among `sourceIds` that this answer made under the new
 * file's name, and returns the ids that no longer exist. One whose row cannot
 * be deleted stays a file of the answer (`notReplaced`): the new file is
 * stored either way.
 */
async function removeReplaced(
  ctx: SpreadsheetContext,
  made: UploadRef,
  answer: { conversationId: string; messageId: string },
  sourceIds: string[]
): Promise<Pick<MadeSpreadsheet, "replaced" | "notReplaced">> {
  const replaced: string[] = [];
  const notReplaced: string[] = [];
  const old = ctx.uploads.filter(
    ({ id, filename }) =>
      sourceIds.includes(id) &&
      ctx.made.has(id) &&
      sameFilename(filename, made.filename)
  );
  for (const { id } of old) {
    let storageKey: string | null;
    try {
      storageKey = await deleteMadeFile({
        ...answer,
        userId: ctx.viewer.userId,
        fileId: id,
      });
    } catch (error) {
      console.error(
        `[assistant] could not remove replaced file ${id}: ${errorSummary(error)}`
      );
      notReplaced.push(id);
      continue;
    }
    ctx.uploads.splice(
      ctx.uploads.findIndex((u) => u.id === id),
      1
    );
    ctx.made.delete(id);
    ctx.reading.texts.delete(id);
    // Before the object goes: a read that finds it missing looks here.
    ctx.making.replacedBy.set(id, made.id);
    if (storageKey) await removeStoredUpload(storageKey);
    replaced.push(id);
  }
  return { replaced, notReplaced };
}
