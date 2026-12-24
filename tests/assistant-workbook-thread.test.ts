import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readWorkbookText } from "@/lib/assistant/file-text";
import {
  askWorkbookWorker,
  type ThreadOptions,
  WorkbookTimeoutError,
} from "@/lib/assistant/workbook-thread";
import { xlsxBytes } from "./support/upload-fixtures";

// At most two workbook workers run at once; other requests wait in order.

const support = (name: string) => new URL(`./support/${name}`, import.meta.url);
/** Never answers. */
const stuck = support("ticking-worker.ts");

let alive = 0;
let mostAlive = 0;
let made = 0;

class CountedWorker extends Worker {
  constructor(url: string | URL) {
    super(url);
    made++;
    alive++;
    mostAlive = Math.max(mostAlive, alive);
    this.addEventListener("close", () => {
      alive--;
    });
  }
}

beforeEach(() => {
  alive = 0;
  mostAlive = 0;
  made = 0;
  vi.stubGlobal("Worker", CountedWorker);
});
afterEach(async () => {
  // Every place is free again for the next test.
  await vi.waitFor(() => expect(alive).toBe(0));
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
    expect(await Promise.all([ask(2), ask(3)])).toEqual([TEXT, TEXT]);
    expect(Date.now() - now).toBeLessThan(3000);
    expect(mostAlive).toBeLessThanOrEqual(2);
  });
});
