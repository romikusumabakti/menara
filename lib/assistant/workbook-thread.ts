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

/**
 * Workers take their memory from the web app's process: a large read takes
 * hundreds of MB, and a CPU of its own. The largest build takes more than a
 * GB, so it runs alone.
 */
const PLACES = 2;
const PLACES_OF: Record<WorkbookRequest["kind"], number> = {
  build: PLACES,
  sheets: 1,
  text: 1,
};
/**
 * A terminated thread keeps its memory, and so its places, until it has ended:
 * a fraction of a second. One that does not end gives them up after this.
 */
const MAX_CLOSE_MS = 5000;
let free = PLACES;
/** Requests that wait for their places, the oldest first. */
const waiting: { places: number; start: () => void }[] = [];

/** Resolves when the places are taken; rejects when aborted while it waits. */
function takePlaces(
  places: number,
  signal: AbortSignal | undefined
): Promise<void> {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const request = {
      places,
      start: () => {
        signal?.removeEventListener("abort", leave);
        resolve();
      },
    };
    const leave = () => {
      waiting.splice(waiting.indexOf(request), 1);
      reject(signal?.reason);
      // It may have held up smaller requests behind it.
      startWaiting();
    };
    signal?.addEventListener("abort", leave, { once: true });
    waiting.push(request);
    startWaiting();
  });
}

function leavePlaces(places: number): void {
  free += places;
  startWaiting();
}

/**
 * Starts requests in order, as many as fit. None overtakes the oldest, even
 * if it would fit: a build would wait for as long as reads keep coming.
 */
function startWaiting(): void {
  for (let next = waiting[0]; next && next.places <= free; next = waiting[0]) {
    waiting.shift();
    free -= next.places;
    next.start();
  }
}

export type ThreadOptions = {
  /** From the start of the worker: waiting for its turn does not count. */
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
 * The worker's answer. One build or two reads run at once in the process, and
 * others wait in order; `prepare` copies a request's files only when it is its
 * turn. The thread is terminated after the answer, after `timeoutMs` and on
 * `signal`. Rejects with WorkbookTimeoutError, with the signal's reason, and
 * when the worker fails.
 */
export async function askWorkbookWorker<R extends WorkbookRequest>(
  kind: R["kind"],
  prepare: () => Prepared<R>,
  options: ThreadOptions
): Promise<WorkbookAnswer<R["kind"]>> {
  const { signal, workerUrl = WORKBOOK_WORKER_URL } = options;
  const places = PLACES_OF[kind];
  await takePlaces(places, signal);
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
    Promise.race([closed, late]).then(() => leavePlaces(places));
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
