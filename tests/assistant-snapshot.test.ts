import { existsSync } from "node:fs";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { HTTPException } from "hono/http-exception";
import tar from "tar-stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FILTER_VERSION,
  filterFile,
  REDACTED_LINE,
} from "@/lib/assistant/secret-filter";
import {
  branchHead,
  ensureSnapshot,
  evictSnapshots,
  SnapshotUnavailableError,
} from "@/lib/assistant/snapshot";
import type { AssistantSource } from "@/lib/assistant/sources";
import {
  listFiles,
  readFile as readTool,
  searchCode,
} from "@/lib/assistant/tools/code";

// The real filter, wrapped so one test can make it fail.
vi.mock("@/lib/assistant/secret-filter", async (original) => {
  const actual =
    await original<typeof import("@/lib/assistant/secret-filter")>();
  return { ...actual, filterFile: vi.fn(actual.filterFile) };
});

const SHA = "a".repeat(40);
const AUTH = { username: "u", token: "t" };

type Entry = {
  name: string;
  content?: string | Buffer;
  type?: "file" | "symlink" | "link" | "directory";
  linkname?: string;
};

async function makeArchive(entries: Entry[]): Promise<Buffer> {
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve, reject) => {
    pack.on("data", (c) => chunks.push(c as Buffer));
    pack.on("end", resolve);
    pack.on("error", reject);
  });
  for (const e of entries) {
    const type = e.type ?? "file";
    if (type === "file") {
      pack.entry({ name: e.name, type }, e.content ?? "");
    } else {
      pack.entry({ name: e.name, type, linkname: e.linkname });
    }
  }
  pack.finalize();
  await done;
  return gzipSync(Buffer.concat(chunks));
}

const archiveEntries: Entry[] = [
  { name: "repo-abc/", type: "directory" },
  { name: "repo-abc/src/app.ts", content: "export const a = 1;\n" },
  { name: "repo-abc/README.md", content: "# hi\n" },
  { name: "repo-abc/.env", content: "API_KEY=abcdef1234567890\n" },
  { name: "repo-abc/certs/app.pem", content: "-----BEGIN PRIVATE KEY-----\n" },
  { name: "repo-abc/../evil", content: "pwned" },
  { name: "/abs/evil", content: "pwned" },
  { name: "repo-abc/link", type: "symlink", linkname: "/etc/passwd" },
  { name: "repo-abc/hard", type: "link", linkname: "repo-abc/README.md" },
  { name: "repo-abc/docs/big.txt", content: "x".repeat(5 * 1024 * 1024 + 1) },
  { name: "repo-abc/bin/blob.dat", content: Buffer.from([1, 0, 2, 0, 3]) },
];

function source(over: Partial<AssistantSource> = {}): AssistantSource {
  return {
    componentKey: "backend",
    repoFullName: "acme/widgets",
    ciConnectionId: "conn-1",
    commitSha: SHA,
    ref: "main",
    deployed: true,
    deployedAt: null,
    ...over,
  };
}

let root: string;
let archive: Buffer;
let fetchImpl: ReturnType<typeof vi.fn>;
let archiveCalls: { url: string; auth: string | null }[];
const getCredentials = vi.fn<
  (id: string) => Promise<{ forge: string; auth: typeof AUTH | null }>
>(async () => ({ forge: "bitbucket", auth: AUTH }));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "assistant-snapshot-"));
  archive = await makeArchive(archiveEntries);
  archiveCalls = [];
  getCredentials.mockClear();
  fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/refs/branches/")) {
      return Response.json({ target: { hash: "b".repeat(40) } });
    }
    archiveCalls.push({
      url,
      auth: new Headers(init?.headers).get("authorization"),
    });
    await new Promise((r) => setTimeout(r, 10));
    return new Response(new Uint8Array(archive));
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const deps = () => ({
  root,
  fetchImpl: fetchImpl as unknown as typeof fetch,
  getCredentials,
});

describe("branchHead", () => {
  const notFound = () =>
    fetchImpl.mockImplementation(async () => new Response("", { status: 404 }));

  it("encodes the branch into one path segment", async () => {
    const head = await branchHead(source({ ref: "feature/a#b" }), deps());
    expect(head).toBe("b".repeat(40));
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/refs/branches/feature%2Fa%23b"
    );
  });

  it("names a branch that is not there, for a snapshot too", async () => {
    notFound();
    const gone = source({ commitSha: null, ref: "gone" });
    for (const read of [branchHead(gone, deps()), ensureSnapshot(gone, deps())])
      await expect(read).rejects.toMatchObject({
        name: "SnapshotUnavailableError",
        reason: "branch-not-found",
      });
  });

  it("keeps any other failure as it is", async () => {
    fetchImpl.mockImplementation(async () => new Response("", { status: 403 }));
    await expect(branchHead(source(), deps())).rejects.toMatchObject({
      name: "CiProviderError",
      status: 403,
    });
  });

  it("a missing archive is not a missing branch", async () => {
    notFound();
    await expect(ensureSnapshot(source(), deps())).rejects.toMatchObject({
      name: "CiProviderError",
      status: 404,
    });
  });
});

describe("ensureSnapshot", () => {
  it("extracts allowed files, strips the top folder and never writes secrets", async () => {
    const out = await ensureSnapshot(source(), deps());
    expect(out.commitSha).toBe(SHA);
    expect(out.dir).toBe(join(root, "acme__widgets", SHA));
    expect(await readFile(join(out.dir, "src/app.ts"), "utf8")).toBe(
      "export const a = 1;\n"
    );
    expect(existsSync(join(out.dir, ".env"))).toBe(false);
    expect(existsSync(join(out.dir, "certs/app.pem"))).toBe(false);
    expect(existsSync(join(out.dir, "bin/blob.dat"))).toBe(false);
    const withheld = JSON.parse(
      await readFile(join(out.dir, ".withheld.json"), "utf8")
    ) as string[];
    expect(withheld).toEqual(
      expect.arrayContaining([".env", "certs/app.pem", "bin/blob.dat"])
    );
    expect(out.withheld).toBe(withheld.length);
    expect(existsSync(join(out.dir, ".ready"))).toBe(true);
  });

  it("withholds an entry just over 5 MiB without writing it", async () => {
    const out = await ensureSnapshot(source(), deps());
    expect(existsSync(join(out.dir, "docs/big.txt"))).toBe(false);
    const withheld = JSON.parse(
      await readFile(join(out.dir, ".withheld.json"), "utf8")
    ) as string[];
    expect(withheld).toContain("docs/big.txt");
  });

  it("maps a deleted connection to no-connection", async () => {
    getCredentials.mockRejectedValueOnce(
      new HTTPException(404, { message: "Not Found" })
    );
    await expect(ensureSnapshot(source(), deps())).rejects.toMatchObject({
      reason: "no-connection",
    });
  });

  it("cuts a stalled body and frees the key for a retry", async () => {
    fetchImpl.mockImplementationOnce(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array(archive.subarray(0, 20)));
            },
          })
        )
    );
    const stalled = { ...deps(), timeouts: { idleMs: 50, totalMs: 5000 } };
    await expect(ensureSnapshot(source(), stalled)).rejects.toThrow(
      "timed out"
    );
    expect(await readdir(join(root, "acme__widgets"))).toEqual([]);
    const retry = await ensureSnapshot(source(), deps());
    expect(existsSync(join(retry.dir, ".ready"))).toBe(true);
  });

  it("caps the total download time even when data keeps trickling", async () => {
    let sent = 0;
    fetchImpl.mockImplementationOnce(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(c) {
              await new Promise((r) => setTimeout(r, 10));
              // One real byte at a time: never idle, never finished.
              c.enqueue(new Uint8Array(archive.subarray(sent, ++sent)));
            },
          })
        )
    );
    const slow = { ...deps(), timeouts: { idleMs: 1000, totalMs: 100 } };
    await expect(ensureSnapshot(source(), slow)).rejects.toThrow("timed out");
  });

  it("skips traversal, absolute, symlink and hardlink entries", async () => {
    const out = await ensureSnapshot(source(), deps());
    const files = (await readdir(out.dir, { recursive: true })).sort();
    expect(files).not.toContain("evil");
    expect(files).not.toContain("link");
    expect(files).not.toContain("hard");
    expect(existsSync(join(root, "acme__widgets", "evil"))).toBe(false);
    expect(existsSync(join(root, "evil"))).toBe(false);
    expect(existsSync("/abs/evil")).toBe(false);
  });

  it("does not refetch a ready snapshot and reports the withheld count", async () => {
    const first = await ensureSnapshot(source(), deps());
    const second = await ensureSnapshot(source(), deps());
    expect(archiveCalls).toHaveLength(1);
    expect(second).toEqual(first);
    expect(second.withheld).toBeGreaterThan(0);
  });

  it("fetches once for concurrent callers", async () => {
    const [a, b] = await Promise.all([
      ensureSnapshot(source(), deps()),
      ensureSnapshot(source(), deps()),
    ]);
    expect(archiveCalls).toHaveLength(1);
    expect(a.dir).toBe(b.dir);
  });

  it("sends the Basic credentials to the archive endpoint", async () => {
    await ensureSnapshot(source(), deps());
    expect(archiveCalls[0]?.url).toBe(
      `https://bitbucket.org/acme/widgets/get/${SHA}.tar.gz`
    );
    expect(archiveCalls[0]?.auth).toBe(
      `Basic ${Buffer.from("u:t").toString("base64")}`
    );
  });

  it("resolves the branch head when the commit is unknown", async () => {
    const out = await ensureSnapshot(
      source({ commitSha: null, deployed: false }),
      deps()
    );
    expect(out.commitSha).toBe("b".repeat(40));
    expect(archiveCalls[0]?.url).toContain(`/get/${"b".repeat(40)}.tar.gz`);
  });

  it("refreshes .used on every call", async () => {
    const out = await ensureSnapshot(source(), deps());
    const old = new Date(Date.now() - 5 * 86_400_000);
    await utimes(join(out.dir, ".used"), old, old);
    await ensureSnapshot(source(), deps());
    const used = (await stat(join(out.dir, ".used"))).mtimeMs;
    expect(Date.now() - used).toBeLessThan(60_000);
  });

  it("leaves nothing behind when the download fails", async () => {
    fetchImpl.mockImplementationOnce(
      async () => new Response("no", { status: 403 })
    );
    await expect(ensureSnapshot(source(), deps())).rejects.toThrow();
    const left = await readdir(join(root, "acme__widgets"));
    expect(left).toEqual([]);
    const retry = await ensureSnapshot(source(), deps());
    expect(existsSync(join(retry.dir, ".ready"))).toBe(true);
  });

  it("is unavailable without a connection, with another forge, or without credentials", async () => {
    await expect(
      ensureSnapshot(source({ ciConnectionId: null }), deps())
    ).rejects.toMatchObject({ reason: "no-connection" });
    getCredentials.mockResolvedValueOnce({ forge: "github", auth: null });
    await expect(ensureSnapshot(source(), deps())).rejects.toMatchObject({
      reason: "unsupported-forge",
    });
    getCredentials.mockResolvedValueOnce({ forge: "bitbucket", auth: null });
    const err = await ensureSnapshot(source(), deps()).catch((e) => e);
    expect(err).toBeInstanceOf(SnapshotUnavailableError);
    expect(err.reason).toBe("no-credentials");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a malformed repository name", async () => {
    await expect(
      ensureSnapshot(source({ repoFullName: "../x/y" }), deps())
    ).rejects.toThrow("Invalid repository");
  });
});

const PASSWORD = "Zq9-invented-pw-41";
const CONFIG = "src/main/resources/application.yml";
const CONFIG_LINES = [
  "spring:",
  "  datasource:",
  "    username: acme",
  `    password: ${PASSWORD}`,
  "server:",
  "  port: 8080",
  "",
];
/** Latin-1 bytes: decoding them as UTF-8 and writing back would change them. */
const LATIN1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);

async function filesContaining(dir: string, value: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if ((await readFile(path, "utf8")).includes(value)) found.push(path);
  }
  return found;
}

async function json(dir: string, name: string): Promise<unknown> {
  return JSON.parse(await readFile(join(dir, name), "utf8"));
}

describe("filtered snapshots", () => {
  beforeEach(async () => {
    archive = await makeArchive([
      { name: `repo-abc/${CONFIG}`, content: CONFIG_LINES.join("\n") },
      { name: "repo-abc/notes.txt", content: LATIN1 },
      { name: "repo-abc/.env", content: "A=1\n" },
      { name: "repo-abc/.redacted.json", content: '{"notes.txt":9}' },
    ]);
  });

  const open = async () => {
    const out = await ensureSnapshot(source(), deps());
    const snap = {
      componentKey: "backend",
      dir: out.dir,
      commitSha: out.commitSha,
    };
    return { out, snap };
  };

  it("writes a config file without its password and records the path", async () => {
    const { out } = await open();
    expect(await readFile(join(out.dir, CONFIG), "utf8")).toContain(
      REDACTED_LINE
    );
    expect(await filesContaining(out.dir, PASSWORD)).toEqual([]);
    expect(await json(out.dir, ".redacted.json")).toEqual({ [CONFIG]: 1 });
    expect(await json(out.dir, ".withheld.json")).toEqual([".env"]);
  });

  it("keeps the original bytes of a file with nothing to hide", async () => {
    const { out } = await open();
    expect(await readFile(join(out.dir, "notes.txt"))).toEqual(LATIN1);
  });

  it("reads and searches the filtered text without shifting lines", async () => {
    const { snap } = await open();
    const read = await readTool([snap], { path: `backend/${CONFIG}` });
    expect(read.ok && read.data).toMatchObject({
      hiddenLines: 1,
      totalLines: 6,
    });
    expect(read.ok && read.data.text).toContain("\n6:   port: 8080");
    expect(read.ok && read.data.text).toContain(REDACTED_LINE);
    expect(JSON.stringify(read)).not.toContain(PASSWORD);
    const near = await searchCode([snap], { pattern: "username" });
    expect(near.ok && near.data.matches[0]).toMatchObject({
      path: `backend/${CONFIG}`,
      line: 3,
    });
    const secret = await searchCode([snap], { pattern: PASSWORD });
    expect(secret.ok && secret.data.matches).toEqual([]);
    const listed = await listFiles([snap], "**");
    expect(listed.ok && listed.data.paths).toEqual([
      "backend/notes.txt",
      `backend/${CONFIG}`,
    ]);
  });
});

describe("filter time", () => {
  const actual = vi.mocked(filterFile).getMockImplementation();
  afterEach(() => {
    if (actual) vi.mocked(filterFile).mockImplementation(actual);
  });
  const text = (name: string) => ({
    name: `repo-abc/${name}`,
    content: `note: ${name}\n`,
  });

  it("lets other work run between two files", async () => {
    archive = await makeArchive([text("a.yml"), text("b.yml")]);
    const events: string[] = [];
    vi.mocked(filterFile).mockImplementation((path) => {
      events.push(path);
      setImmediate(() => events.push("other work"));
      // Withheld: no write to disk that would let it run anyway.
      return { verdict: "withheld" };
    });
    await ensureSnapshot(source(), deps());
    expect(events.slice(0, 3)).toEqual(["a.yml", "other work", "b.yml"]);
  });

  /** Slows the real filter down by `ms(path)` of synchronous work. */
  const slowBy = (ms: (path: string) => number) =>
    vi.mocked(filterFile).mockImplementation((path, content, size) => {
      const until = performance.now() + ms(path);
      while (performance.now() < until);
      return actual?.(path, content, size) ?? { verdict: "withheld" };
    });

  it("does not take filtering for a stalled download", async () => {
    const names = Array.from({ length: 6 }, (_, i) => `f${i}.yml`);
    // More text than the streams buffer, from an archive received at once.
    const content = "note: acme\n".repeat(50_000);
    archive = await makeArchive(
      names.map((name) => ({ name: `repo-abc/${name}`, content }))
    );
    slowBy(() => 80);
    const idle = { ...deps(), timeouts: { idleMs: 200 } };
    const out = await ensureSnapshot(source(), idle);
    expect(out.withheld).toBe(0);
    expect(existsSync(join(out.dir, "f5.yml"))).toBe(true);
  });

  it("withholds the files left when the archive's budget is used up, and filters them again after an hour", async () => {
    const names = ["a.yml", "slow.yml", "c.yml", "d.yml"];
    archive = await makeArchive(names.map(text));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let slow = true;
    slowBy((path) => (slow && path === "slow.yml" ? 60 : 0));
    const short = { ...deps(), timeouts: { filterMs: 50 } };
    try {
      const cut = await ensureSnapshot(source(), short);
      expect(await json(cut.dir, ".withheld.json")).toEqual(["c.yml", "d.yml"]);
      expect(cut.withheld).toBe(2);
      expect(existsSync(join(cut.dir, "slow.yml"))).toBe(true);
      expect(existsSync(join(cut.dir, "c.yml"))).toBe(false);
      expect(log).toHaveBeenCalledOnce();
      expect(String(log.mock.calls[0]?.[0])).toContain("2 files withheld");
      // The answer that opened it still reads it: a sweep leaves it alone.
      expect(await evictSnapshots(new Date(), { root })).toBe(0);
      expect(existsSync(join(cut.dir, "slow.yml"))).toBe(true);

      slow = false;
      const age = async (minutes: number) => {
        const at = new Date(Date.now() - minutes * 60_000);
        await utimes(join(cut.dir, ".ready"), at, at);
      };
      await age(59);
      expect(await ensureSnapshot(source(), short)).toEqual(cut);
      expect(archiveCalls).toHaveLength(1);
      await age(61);
      const whole = await ensureSnapshot(source(), short);
      expect(archiveCalls).toHaveLength(2);
      expect(whole.withheld).toBe(0);
      expect(existsSync(join(whole.dir, "c.yml"))).toBe(true);
      await age(61);
      await ensureSnapshot(source(), short);
      expect(archiveCalls).toHaveLength(2);
    } finally {
      log.mockRestore();
    }
  });
});

describe("files the filter cannot finish", () => {
  it("withholds a file on which the filter fails, and logs only its path", async () => {
    archive = await makeArchive([
      { name: "repo-abc/bad.yml", content: "note: acme-content\n" },
      { name: "repo-abc/good.yml", content: "note: fine\n" },
    ]);
    const actual = vi.mocked(filterFile).getMockImplementation();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(filterFile).mockImplementation((path, content, size) => {
      // An error message can quote the text it failed on.
      if (path === "bad.yml") throw new RangeError(`failed on ${content}`);
      return actual?.(path, content, size) ?? { verdict: "withheld" };
    });
    try {
      const out = await ensureSnapshot(source(), deps());
      expect(existsSync(join(out.dir, "bad.yml"))).toBe(false);
      expect(await readFile(join(out.dir, "good.yml"), "utf8")).toBe(
        "note: fine\n"
      );
      expect(await json(out.dir, ".withheld.json")).toEqual(["bad.yml"]);
      expect(out.withheld).toBe(1);
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).toContain("bad.yml");
      expect(logged).not.toContain("acme-content");
    } finally {
      if (actual) vi.mocked(filterFile).mockImplementation(actual);
      log.mockRestore();
    }
  });

  // Each hidden line is shorter than the text that replaces it.
  // Long filler lines keep the 5 MiB case fast.
  const grown = (bytes: number) => {
    const secret = "password: Zq7x\n";
    const filler = `# ${"acme note ".repeat(1000)}\n`;
    const secrets = secret.repeat(200);
    const rest = bytes - secrets.length;
    return `${secrets}${filler.repeat(Math.floor(rest / filler.length))}${"#".repeat(rest % filler.length)}`;
  };

  it.each([
    ["config/app.yml", 5],
    ["db/seed/users.sql", 1],
  ])(
    "withholds %s when its replaced lines take it past %i MiB",
    async (path, mib) => {
      const limit = mib * 1024 * 1024;
      const content = grown(limit);
      expect(content.length).toBe(limit);
      archive = await makeArchive([
        { name: `repo-abc/${path}`, content },
        { name: `repo-abc/small/${path}`, content: grown(20_000) },
      ]);
      vi.mocked(filterFile).mockClear();
      const out = await ensureSnapshot(source(), deps());
      // The filter itself allowed it: only the replaced text is too large.
      const [first] = vi.mocked(filterFile).mock.results;
      const text = (first?.value as { text?: string } | undefined)?.text ?? "";
      expect(Buffer.byteLength(text)).toBeGreaterThan(limit);
      expect(existsSync(join(out.dir, path))).toBe(false);
      expect(await json(out.dir, ".withheld.json")).toEqual([path]);
      expect(await json(out.dir, ".redacted.json")).toEqual({
        [`small/${path}`]: 200,
      });
    }
  );
});

/**
 * A ready snapshot as a build with other filter rules left it. Made by hand: a
 * real build starts an eviction in the background, which would race the test.
 */
async function outdated(ready: string): Promise<string> {
  const dir = await fakeSnapshot("acme__widgets", SHA, 1, 10, ready);
  await writeFile(join(dir, "stale.txt"), "old rules");
  return dir;
}

describe("snapshot filter version", () => {
  it("marks a snapshot with the version and reuses a current one", async () => {
    const out = await ensureSnapshot(source(), deps());
    expect(await readFile(join(out.dir, ".ready"), "utf8")).toBe(
      String(FILTER_VERSION)
    );
    await ensureSnapshot(source(), deps());
    expect(archiveCalls).toHaveLength(1);
  });

  it.each(["", String(FILTER_VERSION - 1), String(FILTER_VERSION + 1)])(
    "rebuilds a snapshot whose marker is %j with one download",
    async (ready) => {
      const dir = await outdated(ready);
      await ensureSnapshot(source(), deps());
      expect(archiveCalls).toHaveLength(1);
      expect(existsSync(join(dir, "stale.txt"))).toBe(false);
      expect(await readFile(join(dir, ".ready"), "utf8")).toBe(
        String(FILTER_VERSION)
      );
    }
  );

  it("shares one rebuild between concurrent callers", async () => {
    const dir = await outdated("");
    const [a, b] = await Promise.all([
      ensureSnapshot(source(), deps()),
      ensureSnapshot(source(), deps()),
    ]);
    expect(archiveCalls).toHaveLength(1);
    expect(a).toEqual(b);
    expect(existsSync(join(dir, "stale.txt"))).toBe(false);
  });

  it("fails instead of serving an outdated snapshot when the rebuild fails", async () => {
    await outdated("");
    fetchImpl.mockImplementationOnce(
      async () => new Response("no", { status: 403 })
    );
    await expect(ensureSnapshot(source(), deps())).rejects.toThrow();
  });

  it("is not evicted while it is being rebuilt", async () => {
    const dir = await outdated("");
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fetchImpl.mockImplementationOnce(async () => {
      await gate;
      return new Response(new Uint8Array(archive));
    });
    const calls = fetchImpl.mock.calls.length;
    const pending = ensureSnapshot(source(), deps());
    await vi.waitFor(() => expect(fetchImpl.mock.calls.length).toBe(calls + 1));
    expect(await evictSnapshots(new Date(), { root })).toBe(0);
    expect(existsSync(join(dir, "stale.txt"))).toBe(true);
    release();
    await pending;
    expect(existsSync(join(dir, "stale.txt"))).toBe(false);
  });
});

async function fakeSnapshot(
  repo: string,
  sha: string,
  ageDays: number,
  bytes = 10,
  ready = String(FILTER_VERSION)
) {
  const dir = join(root, repo, sha);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "f"), Buffer.alloc(bytes));
  await writeFile(join(dir, ".ready"), ready);
  await writeFile(join(dir, ".used"), "");
  const when = new Date(Date.now() - ageDays * 86_400_000);
  await utimes(join(dir, ".used"), when, when);
  return dir;
}

describe("evictSnapshots", () => {
  it("removes a snapshot last used 15 days ago and keeps a recent one", async () => {
    const old = await fakeSnapshot("acme__widgets", "1".repeat(40), 15);
    const fresh = await fakeSnapshot("acme__widgets", "2".repeat(40), 1);
    expect(await evictSnapshots(new Date(), { root })).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("evicts the least recently used first when over the size cap", async () => {
    const a = await fakeSnapshot("acme__widgets", "1".repeat(40), 5, 1000);
    const b = await fakeSnapshot("acme__widgets", "2".repeat(40), 3, 1000);
    const c = await fakeSnapshot("acme__widgets", "3".repeat(40), 1, 1000);
    expect(await evictSnapshots(new Date(), { root, maxBytes: 2500 })).toBe(1);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(true);
    expect(existsSync(c)).toBe(true);
  });

  it("never removes anything outside its own naming", async () => {
    const { mkdir } = await import("node:fs/promises");
    const old = new Date(Date.now() - 400 * 86_400_000);
    const strayDir = join(root, "backups");
    await mkdir(join(strayDir, "2020"), { recursive: true });
    await writeFile(join(strayDir, "2020", "dump.sql"), "x");
    await writeFile(join(root, "notes.txt"), "x");
    const wrongChild = join(root, "acme__widgets", "keep-me");
    await mkdir(wrongChild, { recursive: true });
    for (const p of [strayDir, join(strayDir, "2020"), wrongChild]) {
      await utimes(p, old, old);
    }
    await fakeSnapshot("acme__widgets", "1".repeat(40), 15);
    expect(await evictSnapshots(new Date(), { root })).toBe(1);
    expect(existsSync(join(strayDir, "2020", "dump.sql"))).toBe(true);
    expect(existsSync(join(root, "notes.txt"))).toBe(true);
    expect(existsSync(wrongChild)).toBe(true);
  });

  it("removes snapshots of another filter version and keeps current ones", async () => {
    const empty = await fakeSnapshot(
      "acme__widgets",
      "1".repeat(40),
      1,
      10,
      ""
    );
    const older = await fakeSnapshot(
      "acme__widgets",
      "2".repeat(40),
      1,
      10,
      String(FILTER_VERSION - 1)
    );
    const current = await fakeSnapshot("acme__widgets", "3".repeat(40), 1);
    expect(await evictSnapshots(new Date(), { root })).toBe(2);
    expect(existsSync(empty)).toBe(false);
    expect(existsSync(older)).toBe(false);
    expect(existsSync(current)).toBe(true);
  });

  it("goes on after a snapshot that vanished during the sweep", async () => {
    const old = [
      await fakeSnapshot("acme__widgets", "1".repeat(40), 15),
      await fakeSnapshot("acme__widgets", "3".repeat(40), 15),
      await fakeSnapshot("beta__widgets", "1".repeat(40), 15),
    ];
    // Listed by readdir, gone for stat.
    await symlink(
      join(root, "gone"),
      join(root, "acme__widgets", "2".repeat(40))
    );
    expect(await evictSnapshots(new Date(), { root })).toBe(3);
    expect(old.filter(existsSync)).toEqual([]);
  });

  it("keeps a snapshot whose marker cannot be read, and removes one without a marker", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const unreadable = await fakeSnapshot("acme__widgets", "1".repeat(40), 15);
    const missing = await fakeSnapshot("acme__widgets", "2".repeat(40), 1);
    const { mkdir } = await import("node:fs/promises");
    await rm(join(missing, ".ready"));
    await rm(join(unreadable, ".ready"));
    // Reading a folder fails with EISDIR, not ENOENT.
    await mkdir(join(unreadable, ".ready"));
    try {
      expect(await evictSnapshots(new Date(), { root })).toBe(1);
      expect(existsSync(unreadable)).toBe(true);
      expect(existsSync(missing)).toBe(false);
      expect(log).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });

  // Root may write into any folder.
  it.skipIf(process.getuid?.() === 0)(
    "goes on after a snapshot that cannot be removed",
    async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const stuck = [
        await fakeSnapshot("acme__widgets", "1".repeat(40), 15),
        await fakeSnapshot("acme__widgets", "2".repeat(40), 5, 1000),
      ];
      const old = await fakeSnapshot("beta__widgets", "1".repeat(40), 15);
      const large = await fakeSnapshot(
        "beta__widgets",
        "2".repeat(40),
        3,
        1000
      );
      const recent = await fakeSnapshot(
        "beta__widgets",
        "3".repeat(40),
        1,
        1000
      );
      for (const dir of stuck) await chmod(dir, 0o500);
      try {
        // Over by two: the stuck one counts as the first of them.
        expect(await evictSnapshots(new Date(), { root, maxBytes: 1500 })).toBe(
          2
        );
        expect(stuck.every(existsSync)).toBe(true);
        expect(existsSync(old)).toBe(false);
        expect(existsSync(large)).toBe(false);
        expect(existsSync(recent)).toBe(true);
      } finally {
        for (const dir of stuck) await chmod(dir, 0o700);
        log.mockRestore();
      }
    }
  );

  it("returns 0 when the cache root does not exist", async () => {
    expect(
      await evictSnapshots(new Date(), { root: join(root, "missing") })
    ).toBe(0);
  });
});
