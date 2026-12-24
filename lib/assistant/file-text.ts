import mammoth from "mammoth";
import { MAX_ATTACHMENT_TEXT_BYTES } from "./attachment-text";
import type { PdfWorkerRequest, PdfWorkerResponse } from "./pdf-text-worker";
import { MAX_UPLOAD_TEXT_CHARS, type UploadKind } from "./upload-types";
import type { SheetText } from "./workbook-text";
import {
  askWorkbookWorker,
  type ThreadOptions,
  WorkbookTimeoutError,
} from "./workbook-thread";
import type { WorkbookRequest } from "./workbook-worker";
import { zipWithinBounds } from "./zip-bounds";

/**
 * The text the model reads in place of an uploaded file: a PDF's text
 * (for a model that cannot read PDFs), a Word document's raw text, a
 * workbook as CSV per sheet (attachment-text.ts), or a text file as is.
 * At most MAX_UPLOAD_TEXT_CHARS characters, with `truncated` set when cut.
 * A file past a bound (a PDF that does not finish in PDF_TIMEOUT_MS, a
 * workbook in WORKBOOK_TIMEOUT_MS, a ZIP outside zip-bounds.ts) throws
 * ExtractionLimitError.
 */

/** Wall-clock bound of one PDF's extraction; the worker is then killed. */
export const PDF_TIMEOUT_MS = 15_000;
/** The same for one workbook. */
export const WORKBOOK_TIMEOUT_MS = 15_000;
/** Pages of a PDF read at most. */
export const MAX_PDF_PAGES = 300;

/** The file is too large or too complex to read within the bounds. */
export class ExtractionLimitError extends Error {
  constructor(readonly reason: "timeout" | "zip") {
    super(`extraction bound: ${reason}`);
    this.name = "ExtractionLimitError";
  }
}

/**
 * The worker script: its source next to this file in development and
 * tests, the separately built `pdf-text-worker.js` next to the server
 * bundle in production.
 */
const PDF_WORKER_URL = new URL(
  import.meta.url.endsWith(".ts")
    ? "./pdf-text-worker.ts"
    : "./pdf-text-worker.js",
  import.meta.url
);

export type ExtractedText = { text: string; truncated: boolean };

/**
 * The first `maxChars` code points (a cut never splits a surrogate pair),
 * walked with the string iterator so a long text is never copied whole.
 */
export function cap(text: string, maxChars: number): ExtractedText {
  let chars = 0;
  let end = 0;
  for (const char of text) {
    if (chars === maxChars)
      return { text: text.slice(0, end), truncated: true };
    chars += 1;
    end += char.length;
  }
  return { text, truncated: false };
}

/**
 * UTF-8 text capped at `maxChars`: only the first `maxChars * 4` bytes are
 * decoded (a character is at most 4 bytes, so they always hold `maxChars`
 * whole characters when the file is longer).
 */
function capUtf8(bytes: Uint8Array, maxChars: number): ExtractedText {
  const head = bytes.subarray(0, maxChars * 4);
  const capped = cap(new TextDecoder("utf-8").decode(head), maxChars);
  return {
    text: capped.text,
    truncated: capped.truncated || head.byteLength < bytes.byteLength,
  };
}

function view(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * A PDF's text, read in a worker thread (pdf-text-worker.ts) that is
 * terminated after `timeoutMs`: pdf.js on a hostile file cannot hold the
 * assistant worker. Pages past MAX_PDF_PAGES are not read.
 */
export function pdfToText(
  bytes: Uint8Array,
  options: {
    maxChars?: number;
    maxPages?: number;
    timeoutMs?: number;
    workerUrl?: URL;
  } = {}
): Promise<ExtractedText> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(options.workerUrl ?? PDF_WORKER_URL);
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new ExtractionLimitError("timeout"));
    }, options.timeoutMs ?? PDF_TIMEOUT_MS);
    const done = () => {
      clearTimeout(timer);
      worker.terminate();
    };
    worker.onmessage = (event: MessageEvent<PdfWorkerResponse>) => {
      done();
      const result = event.data;
      if (result.ok)
        resolve({ text: result.text, truncated: result.truncated });
      else reject(new Error("the PDF could not be read"));
    };
    worker.onerror = () => {
      done();
      reject(new Error("the PDF worker failed"));
    };
    // A copy, moved to the worker (pdf.js detaches what it is given).
    const copy = new Uint8Array(bytes);
    const request: PdfWorkerRequest = {
      bytes: copy,
      maxChars: options.maxChars ?? MAX_UPLOAD_TEXT_CHARS,
      maxPages: options.maxPages ?? MAX_PDF_PAGES,
    };
    worker.postMessage(request, [copy.buffer]);
  });
}

export async function docxToText(bytes: Uint8Array): Promise<string> {
  // extractRawText never follows external links (mammoth's
  // externalFileAccess defaults to off).
  const { value } = await mammoth.extractRawText({ buffer: view(bytes) });
  return value;
}

/** Throws ExtractionLimitError for a ZIP outside zip-bounds.ts. */
async function requireZipBounds(bytes: Uint8Array): Promise<void> {
  if (!(await zipWithinBounds(bytes))) throw new ExtractionLimitError("zip");
}

/** `workbookSheets` (workbook-text.ts) in the workbook worker. */
export function readWorkbookSheets(
  bytes: Uint8Array,
  options?: Partial<ThreadOptions>
): Promise<{ sheets: SheetText[]; truncated: boolean }> {
  return readWorkbook({ kind: "sheets", bytes }, options);
}

/** `xlsxToText` (attachment-text.ts) in the workbook worker. */
export function readWorkbookText(
  bytes: Uint8Array,
  maxBytes = MAX_ATTACHMENT_TEXT_BYTES,
  options?: Partial<ThreadOptions>
): Promise<ExtractedText> {
  return readWorkbook({ kind: "text", bytes, maxBytes }, options);
}

/**
 * Checks the ZIP bounds first. Throws ExtractionLimitError when the file is
 * past them, or when the worker does not finish in time and is terminated.
 */
async function readWorkbook<
  R extends Exclude<WorkbookRequest, { kind: "build" }>,
>(request: R, options: Partial<ThreadOptions> = {}) {
  await requireZipBounds(request.bytes);
  const prepare = () => {
    // A copy, moved to the worker.
    const bytes = new Uint8Array(request.bytes);
    return { request: { ...request, bytes }, moved: [bytes.buffer] };
  };
  try {
    return await askWorkbookWorker(request.kind, prepare, {
      timeoutMs: WORKBOOK_TIMEOUT_MS,
      ...options,
    });
  } catch (error) {
    if (!(error instanceof WorkbookTimeoutError)) throw error;
    throw new ExtractionLimitError("timeout");
  }
}

/**
 * Throws when the file cannot be parsed as its kind, ExtractionLimitError
 * when it is past a bound.
 */
export async function extractUploadText(
  bytes: Uint8Array,
  kind: Exclude<UploadKind, "image">,
  maxChars = MAX_UPLOAD_TEXT_CHARS
): Promise<ExtractedText> {
  switch (kind) {
    case "pdf":
      return pdfToText(bytes, { maxChars });
    case "docx":
      await requireZipBounds(bytes);
      return cap(await docxToText(bytes), maxChars);
    case "xlsx": {
      // UTF-8 bytes bound characters, so 4 bytes per character always covers
      // maxChars; the workbook's own marker is kept when it truncated.
      const sheet = await readWorkbookText(bytes, maxChars * 4);
      const capped = cap(sheet.text, maxChars);
      return {
        text: capped.text,
        truncated: capped.truncated || sheet.truncated,
      };
    }
    case "text":
      return capUtf8(bytes, maxChars);
  }
}
