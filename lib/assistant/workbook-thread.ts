import type {
  WorkbookAnswer,
  WorkbookRequest,
  WorkbookResponse,
} from "./workbook-worker";

/**
 * Starts the workbook worker (workbook-worker.ts) for one request: exceljs on
 * a hostile file must not hold the web app, which shares this process.
 */

/**
 * The worker script: its source next to this file in development and tests,
 * the separately built `workbook-worker.js` next to the server bundle in
 * production.
 */
const WORKBOOK_WORKER_URL = new URL(
  import.meta.url.endsWith(".ts")
    ? "./workbook-worker.ts"
    : "./workbook-worker.js",
  import.meta.url
);

/** The worker did not answer in time, and was killed. */
export class WorkbookTimeoutError extends Error {
  constructor() {
    super("the workbook worker did not answer in time");
    this.name = "WorkbookTimeoutError";
  }
}

export type ThreadOptions = {
  timeoutMs: number;
  signal?: AbortSignal;
  workerUrl?: URL;
};

/**
 * The worker's answer to `request`. The thread is terminated after it, after
 * `timeoutMs` and on `signal`. `moved` are buffers of the request that the
 * caller no longer needs. Rejects with WorkbookTimeoutError, with the signal's
 * reason, and when the worker fails.
 */
export function askWorkbookWorker<R extends WorkbookRequest>(
  request: R,
  moved: ArrayBuffer[],
  { timeoutMs, signal, workerUrl = WORKBOOK_WORKER_URL }: ThreadOptions
): Promise<WorkbookAnswer<R["kind"]>> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(workerUrl);
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      worker.terminate();
    };
    const abort = () => {
      done();
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      done();
      reject(new WorkbookTimeoutError());
    }, timeoutMs);
    signal?.addEventListener("abort", abort);
    worker.onmessage = (event: MessageEvent<WorkbookResponse<R["kind"]>>) => {
      done();
      if ("failed" in event.data) reject(new Error(event.data.failed));
      else resolve(event.data.answer);
    };
    worker.onerror = () => {
      done();
      reject(new Error("the workbook worker failed"));
    };
    // Also after terminate(), when the promise is long settled.
    worker.addEventListener("close", () => {
      done();
      reject(new Error("the workbook worker ended without an answer"));
    });
    worker.postMessage(request, moved);
  });
}
