import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The copy of mirrored Jira files to object storage, without a database: `db`
// is a small stand-in that answers the copy's own queries from `state.rows`.
// The queries themselves run in jira-attachments-scratch.test.ts.

type Row = {
  id: string;
  jiraAttachmentId: string;
  mime: string;
  sizeBytes: number;
  storageKey: string | null;
};

const state = vi.hoisted(() => ({
  rows: [] as Row[],
  link: null as Record<string, unknown> | null,
  download: vi.fn(),
  putObject: vi.fn(),
  deleteStoredObjects: vi.fn(),
}));

function params(where: SQL): unknown[] {
  return new PgDialect().sqlToQuery(where).params;
}

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: (where: SQL) => ({
            orderBy: () => ({
              limit: async (limit: number) => {
                const [, after] = params(where) as [string, string?];
                return state.rows
                  .filter((r) => r.storageKey === null)
                  .filter((r) => after === undefined || r.id > after)
                  .slice(0, limit)
                  .map((r) => ({ ...r }));
              },
            }),
          }),
        }),
      }),
    }),
    update: () => ({
      set: ({ storageKey }: { storageKey: string }) => ({
        where: (where: SQL) => ({
          returning: async () => {
            const row = state.rows.find((r) => params(where).includes(r.id));
            if (!row || row.storageKey !== null) return [];
            row.storageKey = storageKey;
            return [{ id: row.id }];
          },
        }),
      }),
    }),
  },
}));

vi.mock("@/lib/storage", () => ({
  putObject: state.putObject,
  deleteStoredObjects: state.deleteStoredObjects,
}));

vi.mock("@/lib/jira/sync", () => ({
  resolveLink: vi.fn(async () => state.link),
}));

vi.mock("@/lib/jira/client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  JiraClient: class {
    downloadAttachment = state.download;
  },
}));

const { copyAttachments } = await import("@/lib/jira/attachment-copy");
const { AttachmentTooLargeError, JiraError } = await import(
  "@/lib/jira/client"
);

const KEY = /^issues\/[0-9a-f-]{36}$/;
const copy = () => copyAttachments("project-1", { minIntervalMs: 0 });

function row(id: string, jiraAttachmentId: string): Row {
  return {
    id,
    jiraAttachmentId,
    mime: "image/png",
    sizeBytes: 3,
    storageKey: null,
  };
}

beforeEach(() => {
  state.rows = [row("a1", "10001"), row("a2", "10002")];
  state.link = { link: { enabled: true }, credentials: { token: "t" } };
  state.download.mockReset();
  state.download.mockResolvedValue({
    mime: "application/octet-stream",
    bytes: new Uint8Array([1, 2, 3]),
  });
  state.putObject.mockReset();
  state.putObject.mockResolvedValue(undefined);
  state.deleteStoredObjects.mockReset();
  state.deleteStoredObjects.mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("copyAttachments", () => {
  it("stores each file under issues/<uuid> with the row's media type and sets the key", async () => {
    expect(await copy()).toEqual({ copied: 2, skipped: 0 });
    expect(state.putObject).toHaveBeenCalledTimes(2);
    for (const call of state.putObject.mock.calls) {
      expect(call).toEqual([
        expect.stringMatching(KEY),
        Buffer.from([1, 2, 3]),
        "image/png",
      ]);
    }
    expect(state.rows.map((r) => r.storageKey)).toEqual(
      state.putObject.mock.calls.map(([key]) => key)
    );
    expect(state.rows[0]?.storageKey).not.toBe(state.rows[1]?.storageKey);
    expect(state.deleteStoredObjects).not.toHaveBeenCalled();
  });

  it.each(["image/png\nx: y", "image/p\u0100ng"])(
    "stores a file whose mime is no media type (%j) as octet-stream and copies the next",
    async (mime) => {
      state.rows = [{ ...row("a1", "10001"), mime }, row("a2", "10002")];
      expect(await copy()).toEqual({ copied: 2, skipped: 0 });
      expect(state.putObject.mock.calls.map((call) => call[2])).toEqual([
        "application/octet-stream",
        "image/png",
      ]);
    }
  );

  it("stores a mime with parameters as its essence", async () => {
    state.rows = [{ ...row("a1", "10001"), mime: "Text/Plain; charset=utf-8" }];
    await copy();
    expect(state.putObject.mock.calls[0]?.[2]).toBe("text/plain");
  });

  it("downloads with the 25 MiB cap", async () => {
    await copy();
    expect(state.download).toHaveBeenCalledWith("10001", {
      maxBytes: 25 * 1024 * 1024,
    });
  });

  it.each([404, 403])(
    "skips a file Jira refuses with %i and copies the rest",
    async (status) => {
      state.download.mockRejectedValueOnce(new JiraError(status, "refused"));
      expect(await copy()).toEqual({ copied: 1, skipped: 1 });
      expect(state.rows[0]?.storageKey).toBeNull();
      expect(state.rows[1]?.storageKey).toMatch(KEY);
      expect(console.warn).toHaveBeenCalledTimes(1);
    }
  );

  it("skips a file over the cap", async () => {
    state.download.mockRejectedValueOnce(new AttachmentTooLargeError(1));
    expect(await copy()).toEqual({ copied: 1, skipped: 1 });
    expect(state.rows[0]?.storageKey).toBeNull();
  });

  it("meets a skipped file once when the run spans several batches", async () => {
    state.rows = Array.from({ length: 60 }, (_, i) =>
      row(`a${String(i).padStart(2, "0")}`, `${20_000 + i}`)
    );
    state.download.mockImplementation(async (id: string) => {
      if (id === "20049") throw new JiraError(404, "gone");
      return { mime: "image/png", bytes: new Uint8Array(3) };
    });
    expect(await copy()).toEqual({ copied: 59, skipped: 1 });
    expect(state.download).toHaveBeenCalledTimes(60);
  });

  it.each([
    ["an empty answer", new Uint8Array()],
    ["a cut-off file", new Uint8Array(2)],
    ["an HTML page", new TextEncoder().encode("<html>Sign in</html>")],
  ])(
    "stores nothing for %s when Jira lists another size, and copies the rest",
    async (_what, bytes) => {
      state.download.mockResolvedValueOnce({ mime: "text/html", bytes });
      expect(await copy()).toEqual({ copied: 1, skipped: 1 });
      expect(state.putObject).toHaveBeenCalledTimes(1);
      expect(state.rows[0]?.storageKey).toBeNull();
      expect(state.rows[1]?.storageKey).toMatch(KEY);
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(
        `[jira] attachment copy skipped file a1: ${bytes.byteLength} bytes, Jira lists 3`
      );
    }
  );

  it("accepts any length when the listed size is 0 (unknown)", async () => {
    state.rows = [{ ...row("a1", "10001"), sizeBytes: 0 }];
    expect(await copy()).toEqual({ copied: 1, skipped: 0 });
  });

  it.each([401, 429])(
    "throws on %i at once so the job retries",
    async (status) => {
      const error = new JiraError(status, "failed");
      state.download.mockRejectedValueOnce(error);
      await expect(copy()).rejects.toBe(error);
      expect(state.download).toHaveBeenCalledTimes(1);
      expect(state.putObject).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["500", () => new JiraError(500, "failed")],
    ["a refused redirect", () => new JiraError(302, "", "Refusing")],
    ["a network error", () => new TypeError("fetch failed")],
    ["a timeout", () => new DOMException("timed out", "TimeoutError")],
  ])(
    "copies the files after one that fails with %s, then throws that error",
    async (_what, make) => {
      const error = make();
      state.download.mockRejectedValueOnce(error);
      await expect(copy()).rejects.toBe(error);
      expect(state.rows[0]?.storageKey).toBeNull();
      expect(state.rows[1]?.storageKey).toMatch(KEY);
    }
  );

  /** Six files; the ones named in `failing` answer 500 with their id. */
  const failOn = (...failing: string[]) => {
    state.rows = ["1", "2", "3", "4", "5", "6"].map((n) => row(`a${n}`, n));
    state.download.mockImplementation(async (id: string) => {
      if (failing.includes(id)) throw new JiraError(500, "", `failed ${id}`);
      return { mime: "image/png", bytes: new Uint8Array(3) };
    });
  };

  it("stops after 3 failures in a row and throws the first", async () => {
    failOn("2", "3", "4");
    await expect(copy()).rejects.toThrow("failed 2");
    expect(state.download.mock.calls.map(([id]) => id)).toEqual([
      "1",
      "2",
      "3",
      "4",
    ]);
  });

  it("counts from zero again after a download that worked", async () => {
    failOn("1", "2", "4", "5");
    await expect(copy()).rejects.toThrow("failed 1");
    expect(state.download).toHaveBeenCalledTimes(6);
    expect(
      state.rows.filter((r) => r.storageKey !== null).map((r) => r.id)
    ).toEqual(["a3", "a6"]);
  });

  it("throws on 429 at once, also after a failure it walked past", async () => {
    const limited = new JiraError(429, "slow down");
    state.download
      .mockRejectedValueOnce(new JiraError(500, "failed"))
      .mockRejectedValueOnce(limited);
    await expect(copy()).rejects.toBe(limited);
  });

  it("throws when storage refuses the object", async () => {
    // A SyntaxError would be skippable from Jira, never from storage.
    const error = new SyntaxError("storage answered garbage");
    state.putObject.mockRejectedValueOnce(error);
    await expect(copy()).rejects.toBe(error);
    expect(state.putObject).toHaveBeenCalledTimes(1);
    expect(state.rows.map((r) => r.storageKey)).toEqual([null, null]);
  });

  it("deletes the new object when the row is gone or already has a key", async () => {
    state.putObject.mockImplementationOnce(async () => {
      state.rows = state.rows.filter((r) => r.id !== "a1");
    });
    state.putObject.mockImplementationOnce(async () => {
      const second = state.rows.find((r) => r.id === "a2");
      if (second) second.storageKey = "issues/other";
    });
    expect(await copy()).toEqual({ copied: 0, skipped: 0 });
    expect(state.deleteStoredObjects.mock.calls).toEqual(
      state.putObject.mock.calls.map(([key]) => [[key]])
    );
    expect(state.rows.map((r) => r.storageKey)).toEqual(["issues/other"]);
  });

  it("answers disabled or not-linked without a download", async () => {
    state.link = { link: { enabled: false }, credentials: {} };
    expect(await copy()).toEqual({ skipped: "disabled" });
    state.link = null;
    expect(await copy()).toEqual({ skipped: "not-linked" });
    expect(state.download).not.toHaveBeenCalled();
  });
});
