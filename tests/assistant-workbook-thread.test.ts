import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readWorkbookText } from "@/lib/assistant/file-text";
import { runWorkbookBuild } from "@/lib/assistant/workbook-build";
import {
  askWorkbookWorker,
  type ThreadOptions,
  WorkbookTimeoutError,
} from "@/lib/assistant/workbook-thread";
import { xlsxBytes } from "./support/upload-fixtures";

// Two workbook reads run at once, or one build; other requests wait in order.

const support = (name: string) => new URL(`./support/${name}`, import.meta.url);
/** Never answers. */
const stuck = support("ticking-worker.ts");

let alive = 0;
let mostAlive = 0;
let made = 0;
/** The kind of request each living worker got. */
const kinds = new Map<Worker, string>();
/** How often a build and another worker were alive together. */
let crowded = 0;

class CountedWorker extends Worker {
  constructor(url: string | URL) {
    super(url);
    made++;
    alive++;
    mostAlive = Math.max(mostAlive, alive);
    this.addEventListener("close", () => {
      alive--;
      kinds.delete(this);
    });
  }
  override postMessage(message: { kind: string }, transfer?: unknown) {
    kinds.set(this, message.kind);
    if (alive > 1 && Array.from(kinds.values()).includes("build")) crowded++;
    super.postMessage(message, transfer as Transferable[]);
  }
}

beforeEach(() => {
  alive = 0;
  mostAlive = 0;
  made = 0;
  crowded = 0;
  vi.stubGlobal("Worker", CountedWorker);
});
afterEach(async () => {
  // Every place is free again for the next test.
  await vi.waitFor(() => expect(alive).toBe(0));
  expect(crowded).toBe(0);
  vi.unstubAllGlobals();
});

/** The requests whose files were copied, in order. */
let started: number[] = [];
let file: Uint8Array;
beforeEach(async () => {
  started = [];
  file = await xlsxBytes([["Case", "Result"]]);
});

function ask(id: number, options: Partial<ThreadOptions> = {}) {
  return askWorkbookWorker(
    "text",
    () => {
      started.push(id);
      const bytes = file.slice();
      return {
        request: { kind: "text", bytes, maxBytes: 1000 } as const,
        moved: [bytes.buffer],
      };
    },
    { timeoutMs: 10_000, ...options }
  );
}
const TEXT = { text: "## Sheet: Orders\nCase,Result", truncated: false };

/** A build of one written row. */
function build(id: number, options: Partial<ThreadOptions> = {}) {
  const sources = new Map<string, Uint8Array>();
  // The files are copied when it starts.
  sources[Symbol.iterator] = () => {
    started.push(id);
    return new Map<string, Uint8Array>().entries();
  };
  return runWorkbookBuild(
    {
      filename: "orders.xlsx",
      sheets: [
        {
          name: "Orders",
          header: null,
          blocks: [
            { copy: null, rows: [["Case", "Result"]], highlight: false },
          ],
        },
      ],
    },
    sources,
    options
  );
}
const BUILT = expect.objectContaining({ ok: true });

/** One worker that never answers, until `stop`. */
function hold(start: typeof ask | typeof build, id: number) {
  const stopping = new AbortController();
  const held = start(id, {
    workerUrl: stuck,
    signal: stopping.signal,
  }).catch(() => {});
  return async () => {
    stopping.abort(new Error("stopped"));
    await held;
  };
}

/** Two workers that never answer, until `stop`. */
function fillPlaces() {
  const stopping = new AbortController();
  const both = [901, 902].map((id) =>
    ask(id, { workerUrl: stuck, signal: stopping.signal }).catch(() => {})
  );
  return {
    stop: async () => {
      stopping.abort(new Error("stopped"));
      await Promise.all(both);
    },
  };
}

describe("workbook workers at once", () => {
  it("reads ten files with two workers, in order", async () => {
    const answers = await Promise.all(
      Array.from({ length: 10 }, (_, i) => ask(i))
    );
    expect(answers).toEqual(new Array(10).fill(TEXT));
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(made).toBe(10);
    expect(mostAlive).toBe(2);
  });

  it("limits what the callers start", async () => {
    await Promise.all(Array.from({ length: 5 }, () => readWorkbookText(file)));
    expect(made).toBe(5);
    expect(mostAlive).toBe(2);
  });

  it("copies nothing and spends no time while a request waits", async () => {
    const places = fillPlaces();
    // Longer than its worker needs, shorter than its wait.
    const waits = ask(1, { timeoutMs: 1000 });
    await Bun.sleep(1300);
    expect(started).toEqual([901, 902]);
    expect(made).toBe(2);
    await places.stop();
    expect(await waits).toEqual(TEXT);
  });

  it("lets an aborted request leave the queue at once", async () => {
    const places = fillPlaces();
    const controller = new AbortController();
    const first = ask(1);
    const aborted = ask(2, { signal: controller.signal });
    const last = ask(3);
    controller.abort(new Error("not needed"));
    await expect(aborted).rejects.toThrow("not needed");
    expect(alive).toBe(2);
    await places.stop();
    expect(await Promise.all([first, last])).toEqual([TEXT, TEXT]);
    expect(started).toEqual([901, 902, 1, 3]);
    expect(made).toBe(4);
  });

  const endings: [string, () => Promise<unknown>, unknown][] = [
    [
      "a timeout",
      () => ask(1, { workerUrl: stuck, timeoutMs: 50 }),
      new WorkbookTimeoutError(),
    ],
    [
      "an abort",
      () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error("stopped")), 50);
        return ask(1, { workerUrl: stuck, signal: controller.signal });
      },
      new Error("stopped"),
    ],
    [
      "a failed read",
      () =>
        askWorkbookWorker(
          "text",
          () => ({
            request: { kind: "text", bytes: new Uint8Array(4), maxBytes: 9 },
            moved: [],
          }),
          { timeoutMs: 5000 }
        ),
      new Error("the workbook could not be read (Error)"),
    ],
    [
      "a worker that fails",
      () => ask(1, { workerUrl: support("no-such-worker.ts") }),
      new Error("the workbook worker failed"),
    ],
    [
      "a worker that ends early",
      () => ask(1, { workerUrl: support("exiting-worker.ts") }),
      new Error("the workbook worker ended without an answer"),
    ],
    [
      "files that cannot be copied",
      () =>
        askWorkbookWorker(
          "text",
          () => {
            throw new Error("out of memory");
          },
          { timeoutMs: 5000 }
        ),
      new Error("out of memory"),
    ],
    [
      "a worker that cannot be made",
      () => {
        vi.stubGlobal(
          "Worker",
          class {
            constructor() {
              throw new Error("no thread");
            }
          }
        );
        return ask(1).finally(() => vi.stubGlobal("Worker", CountedWorker));
      },
      new Error("no thread"),
    ],
    [
      "a request that cannot be sent",
      () => {
        const post = vi
          .spyOn(Worker.prototype, "postMessage")
          .mockImplementation(() => {
            throw new Error("not cloneable");
          });
        return ask(1).finally(() => post.mockRestore());
      },
      new Error("not cloneable"),
    ],
  ];
  it.each(endings)("frees the place after %s", async (_, end, error) => {
    // More often than there are places.
    for (let i = 0; i < 3; i++) await expect(end()).rejects.toEqual(error);
    const now = Date.now();
    // The build needs every place.
    expect(await Promise.all([ask(2), build(3), ask(4), ask(5)])).toEqual([
      TEXT,
      BUILT,
      TEXT,
      TEXT,
    ]);
    expect(Date.now() - now).toBeLessThan(3000);
    expect(mostAlive).toBeLessThanOrEqual(2);
  });
});

describe("a build among the workbook workers", () => {
  it("runs alone, one build after another", async () => {
    const answers = await Promise.all([build(1), build(2), ask(3), build(4)]);
    expect(answers).toEqual([BUILT, BUILT, TEXT, BUILT]);
    expect(started).toEqual([1, 2, 3, 4]);
    expect(mostAlive).toBe(1);
  });

  it("is not overtaken by later reads while it waits", async () => {
    const stop = hold(ask, 901);
    const waits = [build(1), ask(2), ask(3)];
    // One place is free, and the build needs both.
    await Bun.sleep(300);
    expect(started).toEqual([901]);
    await stop();
    expect(await Promise.all(waits)).toEqual([BUILT, TEXT, TEXT]);
    expect(started).toEqual([901, 1, 2, 3]);
    expect(mostAlive).toBe(2);
  });

  it("lets the reads behind it start when it is canceled", async () => {
    const stop = hold(ask, 901);
    const controller = new AbortController();
    const canceled = build(1, { signal: controller.signal });
    const read = ask(2);
    controller.abort(new Error("not needed"));
    await expect(canceled).rejects.toThrow("not needed");
    // The first read still has its place.
    expect(await read).toEqual(TEXT);
    expect(started).toEqual([901, 2]);
    await stop();
  });

  it("starts both reads that wait behind it", async () => {
    const stop = hold(build, 901);
    const stops = [hold(ask, 1), hold(ask, 2)];
    await vi.waitFor(() => expect(started).toEqual([901]));
    await stop();
    await vi.waitFor(() => expect(started).toEqual([901, 1, 2]));
    expect(alive).toBe(2);
    await Promise.all(stops.map((end) => end()));
  });

  it("times out from its start, not while it waits", async () => {
    const stop = hold(ask, 901);
    const waits = build(1, { timeoutMs: 1000 });
    await Bun.sleep(1300);
    await stop();
    expect(await waits).toEqual(BUILT);
  });

  it("frees its places in any order of endings", async () => {
    // A fixed sequence, so a failure repeats.
    let seed = 7;
    const next = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % below;
    };
    const endings: Partial<ThreadOptions>[] = [
      {},
      { workerUrl: stuck, timeoutMs: 40 },
      { workerUrl: support("exiting-worker.ts") },
      { workerUrl: support("no-such-worker.ts") },
    ];
    const requests = Array.from({ length: 60 }, async (_, id) => {
      const start = next(3) === 0 ? build : ask;
      const options = endings[next(endings.length)] ?? {};
      const controller = new AbortController();
      // Some while they wait, some while they run, some too late.
      const abortAfter = next(3) === 0 ? next(1500) : null;
      if (abortAfter !== null) {
        setTimeout(() => controller.abort(new Error("stopped")), abortAfter);
      }
      await start(id, { ...options, signal: controller.signal });
    });
    const ended = await Promise.allSettled(requests);
    expect(ended).toHaveLength(60);
    expect(new Set(ended.map(({ status }) => status)).size).toBe(2);
    expect(started).toEqual(started.toSorted((a, b) => a - b));
    expect(mostAlive).toBe(2);
    expect(await Promise.all([build(100), ask(101), ask(102)])).toEqual([
      BUILT,
      TEXT,
      TEXT,
    ]);
  }, 30_000);
});
