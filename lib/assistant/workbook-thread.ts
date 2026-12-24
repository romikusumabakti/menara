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

/** A large workbook takes hundreds of MB, and a CPU of its own. */
const MAX_WORKERS = 2;
/**
 * A terminated thread keeps its memory, and so its place, until it has ended:
 * a fraction of a second. One that does not end gives its place up after this.
 */
const MAX_CLOSE_MS = 5000;
let running = 0;
/** Requests that wait for a place, the oldest first. */
const waiting: (() => void)[] = [];

/** Resolves when there is a place; rejects when aborted while it waits. */
async function takePlace(signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  if (running < MAX_WORKERS) {
    running++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const start = () => {
      signal?.removeEventListener("abort", leave);
      resolve();
    };
    const leave = () => {
      waiting.splice(waiting.indexOf(start), 1);
      reject(signal?.reason);
    };
    waiting.push(start);
    signal?.addEventListener("abort", leave, { once: true });
  });
}

/** Gives the place to the next request, if one waits. */
function leavePlace(): void {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

export type ThreadOptions = {
  /** From the start of the worker: waiting for a place does not count. */
  timeoutMs: number;
  signal?: AbortSignal;
  workerUrl?: URL;
};

/** A request and the buffers in it that are moved to the worker. */
export type Prepared<R extends WorkbookRequest> = {
  request: R;
  moved: ArrayBuffer[];
};

/**
 * The worker's answer. At most MAX_WORKERS run at once in the process, and
 * others wait in order; `prepare` copies a request's files only when it has a
 * place. The thread is terminated after the answer, after `timeoutMs` and on
 * `signal`. Rejects with WorkbookTimeoutError, with the signal's reason, and
 * when the worker fails.
 */
export async function askWorkbookWorker<R extends WorkbookRequest>(
  prepare: () => Prepared<R>,
  options: ThreadOptions
): Promise<WorkbookAnswer<R["kind"]>> {
  const { signal, workerUrl = WORKBOOK_WORKER_URL } = options;
  await takePlace(signal);
  let closed: Promise<unknown> = Promise.resolve();
  try {
    signal?.throwIfAborted();
    const prepared = prepare();
    const worker = new Worker(workerUrl);
    closed = new Promise((resolve) =>
      worker.addEventListener("close", resolve)
    );
    return await ask(worker, prepared, options);
  } finally {
    // The caller does not wait for it.
    const late = new Promise((resolve) =>
      setTimeout(resolve, MAX_CLOSE_MS).unref()
    );
    Promise.race([closed, late]).then(leavePlace);
  }
}

function ask<R extends WorkbookRequest>(
  worker: Worker,
  { request, moved }: Prepared<R>,
  { timeoutMs, signal }: ThreadOptions
): Promise<WorkbookAnswer<R["kind"]>> {
  return new Promise((resolve, reject) => {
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
    try {
      worker.postMessage(request, moved);
    } catch (error) {
      done();
      reject(error);
    }
  });
}
