import { type BuildResult, buildWorkbook } from "./workbook-build";
import type { Recipe } from "./workbook-recipe";

/**
 * The workbook worker (workbook-build.ts runWorkbookBuild): exceljs opens the
 * sources and writes the new file here, off the web app's event loop, and a
 * build that takes too long can be stopped by terminating the thread. Built
 * as its own file next to the server bundle (package.json build), like
 * pdf-text-worker.ts.
 */

declare const self: Worker;

export type WorkbookRequest = {
  recipe: Recipe;
  sources: (readonly [fileId: string, bytes: Uint8Array])[];
};
/** `failed`: an error nobody expected, not one for the model. */
export type WorkbookResponse = BuildResult | { failed: string };

self.onmessage = async (event: MessageEvent<WorkbookRequest>) => {
  const { recipe, sources } = event.data;
  let response: WorkbookResponse;
  try {
    response = await buildWorkbook(recipe, new Map(sources));
  } catch (error) {
    // Only its class: a message could quote the file.
    const name = error instanceof Error ? error.name : typeof error;
    response = { failed: `the workbook could not be built (${name})` };
  }
  self.postMessage(
    response,
    "ok" in response && response.ok ? [response.bytes.buffer] : []
  );
};
