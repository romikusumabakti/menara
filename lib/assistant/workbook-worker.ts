import { xlsxToText } from "./attachment-text";
import { type BuildResult, buildWorkbook } from "./workbook-build";
import type { Recipe } from "./workbook-recipe";
import { type SheetText, workbookSheets } from "./workbook-text";

/**
 * The workbook worker (workbook-thread.ts): exceljs opens files here, to read
 * them (file-text.ts) and to build a new one (workbook-build.ts
 * runWorkbookBuild), off the web app's event loop, and work that takes too
 * long can be stopped by terminating the thread. Built as its own file next to
 * the server bundle (package.json build), like pdf-text-worker.ts.
 */

declare const self: Worker;

export type WorkbookRequest =
  | {
      kind: "build";
      recipe: Recipe;
      sources: (readonly [fileId: string, bytes: Uint8Array])[];
    }
  | { kind: "sheets"; bytes: Uint8Array }
  | { kind: "text"; bytes: Uint8Array; maxBytes: number };

type Answers = {
  build: BuildResult;
  /** As `workbookSheets` gives them. */
  sheets: { sheets: SheetText[]; truncated: boolean };
  /** As `xlsxToText` gives it. */
  text: { text: string; truncated: boolean };
};
export type WorkbookAnswer<K extends WorkbookRequest["kind"]> = Answers[K];
/** `failed`: an error nobody expected, not one for the model. */
export type WorkbookResponse<K extends WorkbookRequest["kind"]> =
  { answer: WorkbookAnswer<K> } | { failed: string };

function answerTo(
  request: WorkbookRequest
): Promise<Answers[WorkbookRequest["kind"]]> {
  switch (request.kind) {
    case "build":
      return buildWorkbook(request.recipe, new Map(request.sources));
    case "sheets":
      return workbookSheets(request.bytes);
    case "text":
      return xlsxToText(request.bytes, request.maxBytes);
  }
}

self.onmessage = async (event: MessageEvent<WorkbookRequest>) => {
  const request = event.data;
  try {
    const answer = await answerTo(request);
    self.postMessage(
      { answer },
      "bytes" in answer ? [answer.bytes.buffer as ArrayBuffer] : []
    );
  } catch (error) {
    // Only its class: a message could quote the file.
    const name = error instanceof Error ? error.name : typeof error;
    const what = request.kind === "build" ? "built" : "read";
    self.postMessage({ failed: `the workbook could not be ${what} (${name})` });
  }
};
