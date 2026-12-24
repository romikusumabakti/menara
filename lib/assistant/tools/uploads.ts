import { getObjectBytes } from "@/lib/storage";
import type { ImageMediaType } from "../attachment-text";
import { ExtractionLimitError } from "../file-text";
import type { ToolContext } from "../tool-defs";
import {
  fileLabel,
  type ReadableUpload,
  readableUpload,
  readPart,
  UploadStorageError,
} from "../upload-reader";
import { kindOfMediaType, uploadLimit } from "../upload-types";
import type { ToolMeta, ToolResult } from "./code";
import type { AttachmentContent } from "./context";
import { replacedError, replacementOf } from "./spreadsheets";

/**
 * read_upload: one file of this chat, uploaded or made in it. Images and
 * PDFs go to a model that reads files natively as file parts; a model that
 * cannot (an OpenAI-compatible endpoint) gets a PDF's text and, for an
 * image, MODEL_NO_IMAGES. Other files are read as text in parts, without
 * the credentials in them (upload-reader.ts).
 */

/** The tool text an OpenAI-compatible model gets for an image. */
export const MODEL_NO_IMAGES =
  "This model cannot view images. Tell the user that you could not see the image and ask them to describe it or paste its text.";

function fail(error: string, meta: ToolMeta = {}): ToolResult<never> {
  return { ok: false, error, meta };
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64"
  );
}

export async function readUploadTool(
  {
    uploads,
    nativeFiles,
    reading,
    signal,
    making,
  }: Pick<
    ToolContext,
    "uploads" | "nativeFiles" | "reading" | "signal" | "making"
  >,
  input: {
    file_id: string;
    sheet: string | null;
    start: number | null;
    columns: string[] | null;
  }
): Promise<ToolResult<AttachmentContent>> {
  const id = input.file_id.trim();
  // Only this chat's files (loaded for the turn, the chat owner's own, and
  // those made in it): any other id is refused, existing or not.
  const file = uploads.find((u) => u.id === id);
  const replaced = (): ToolResult<never> | null => {
    const newer = replacementOf(making, id);
    return newer ? fail(`${replacedError(id, newer)}: read that one`) : null;
  };
  if (!file) {
    return (
      replaced() ??
      fail(
        `file ${id} was not uploaded or made in this chat; use a file_id listed with a question or returned by create_spreadsheet`
      )
    );
  }
  const meta: ToolMeta = { fileIds: [file.id] };
  const kind = kindOfMediaType(file.mediaType);

  if (kind === "image" && !nativeFiles) {
    return { ok: true, data: { kind: "text", text: MODEL_NO_IMAGES }, meta };
  }

  const load = () => getObjectBytes(file.storageKey, uploadLimit(kind));
  const storageFailed = (error: unknown) => {
    console.error(`[assistant] could not read upload ${file.id}:`, error);
    return fail("the file could not be read from storage", meta);
  };

  if (kind === "image" || (kind === "pdf" && nativeFiles)) {
    let bytes: Uint8Array;
    try {
      bytes = await load();
    } catch (error) {
      return storageFailed(error);
    }
    return {
      ok: true,
      data:
        kind === "image"
          ? {
              kind: "image",
              // Sniffed at upload (upload-types.ts): png, jpeg, gif or webp.
              mediaType: file.mediaType as ImageMediaType,
              base64: base64(bytes),
            }
          : {
              kind: "document",
              mediaType: "application/pdf",
              base64: base64(bytes),
            },
      meta,
    };
  }

  const name = fileLabel(file.filename);
  let upload: ReadableUpload;
  try {
    upload = await readableUpload(reading, file, kind, load, signal);
  } catch (error) {
    if (error instanceof UploadStorageError) {
      // Replaced, and removed, while it was loading.
      return replaced() ?? storageFailed(error.cause);
    }
    // A bound tripped (a PDF that does not finish in time, a ZIP that
    // inflates too far): a tool error the model words, not a failed turn.
    if (error instanceof ExtractionLimitError) {
      return fail(
        `the file ${name} is too large or too complex to read; ask the user for a smaller file or the part that matters`,
        meta
      );
    }
    return fail(`the file ${name} could not be read as ${kind}`, meta);
  }
  const part = readPart(reading, name, upload, input);
  if (!part.ok) return fail(part.error, meta);
  return {
    ok: true,
    data: { kind: "text", text: part.text },
    meta: {
      ...meta,
      ...(part.truncated ? { truncated: true } : {}),
      ...(part.hidden > 0 ? { withheld: part.hidden } : {}),
    },
  };
}
