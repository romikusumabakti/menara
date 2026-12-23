import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import { createGunzip } from "node:zlib";
import { HTTPException } from "hono/http-exception";
import tar from "tar-stream";
import {
  FILTER_VERSION,
  type FilteredFile,
  fileVerdict,
  filterFile,
  isWithheldPath,
} from "@/lib/assistant/secret-filter";
import type { AssistantSource } from "@/lib/assistant/sources";
import {
  type BitbucketAuth,
  downloadArchive,
  getBranchHead,
} from "@/lib/ci/forges/bitbucket";
import { CiProviderError } from "@/lib/ci/types";
import { errorSummary } from "@/lib/error-summary";
import { getForgeCredentials } from "@/server/services/ci-connections";

const DEFAULT_ROOT = "/var/lib/menara/assistant";
const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
const RETENTION_DAYS = 14;
const MAX_TOTAL_BYTES = 5 * 1024 ** 3;
// A stalled body is cut after this long without data, and any download after
// this long in all, so one hung connection cannot block its cache key forever.
const IDLE_TIMEOUT_MS = 60_000;
const TOTAL_TIMEOUT_MS = 10 * 60_000;
// Filtering is synchronous and a hostile file can take seconds: past this in
// all, the rest of an archive is withheld. A repository of 6,000 files takes
// about 11 s.
const FILTER_BUDGET_MS = 3 * 60_000;
// A partial snapshot is served this long, so that not every call pays for its
// download and filtering again.
const PARTIAL_MS = 60 * 60_000;
const STALE_TEMP_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const READY = ".ready";
const USED = ".used";
const WITHHELD = ".withheld.json";
const REDACTED = ".redacted.json";
/** A marker is the filter's version; this is one of a cut-off snapshot. */
const CURRENT = String(FILTER_VERSION);
const PARTIAL = `${CURRENT} partial`;
const RESERVED = new Set([READY, USED, WITHHELD, REDACTED]);
const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA_PATTERN = /^[0-9a-f]{7,64}$/;
const REPO_DIR_PATTERN = /^[A-Za-z0-9._-]+__[A-Za-z0-9._-]+$/;
const SNAPSHOT_DIR_PATTERN = /^[0-9a-f]{7,64}$/;
const TEMP_DIR_PATTERN = /^[0-9a-f]{7,64}\.tmp-[0-9a-f-]+$/;

export type SnapshotUnavailableReason =
  "no-connection" | "unsupported-forge" | "no-credentials" | "branch-not-found";

/** The source cannot be downloaded; the agent reports the component as unavailable. */
export class SnapshotUnavailableError extends Error {
  readonly reason: SnapshotUnavailableReason;

  constructor(reason: SnapshotUnavailableReason) {
    super(`Source snapshot unavailable: ${reason}`);
    this.name = "SnapshotUnavailableError";
    this.reason = reason;
  }
}

export type SnapshotTimeouts = {
  idleMs?: number;
  totalMs?: number;
  /** Filter time of one archive. */
  filterMs?: number;
};

export type SnapshotDeps = {
  timeouts?: SnapshotTimeouts;
  fetchImpl?: typeof fetch;
  getCredentials?: (
    ciConnectionId: string
  ) => Promise<{ forge: string; auth: BitbucketAuth | null }>;
  root?: string;
};

export type Snapshot = { dir: string; commitSha: string; withheld: number };

function cacheRoot(root?: string): string {
  return root ?? process.env.ASSISTANT_CACHE_DIR ?? DEFAULT_ROOT;
}

// Concurrent callers for one snapshot share a single download.
const inFlight = new Map<string, Promise<Snapshot>>();

const isMissing = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/**
 * The marker of a ready snapshot; null without one. Any other read error is
 * thrown: it says nothing about the version.
 */
async function readMarker(dir: string): Promise<string | null> {
  try {
    return await readFile(join(dir, READY), "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Whether a snapshot can be served; a partial one only for PARTIAL_MS. */
async function isServable(dir: string): Promise<boolean> {
  const marker = await readMarker(dir);
  if (marker !== PARTIAL) return marker === CURRENT;
  return Date.now() - (await stat(join(dir, READY))).mtimeMs < PARTIAL_MS;
}

async function readWithheld(dir: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(dir, WITHHELD), "utf8")
    );
    return Array.isArray(parsed)
      ? parsed.filter((p): p is string => typeof p === "string")
      : [];
  } catch {
    return [];
  }
}

async function touchUsed(dir: string): Promise<void> {
  const now = new Date();
  try {
    await utimes(join(dir, USED), now, now);
  } catch {
    await writeFile(join(dir, USED), "");
  }
}

/** The repo-relative path of an archive entry, or null when it must be skipped. */
function relativePath(name: string): string | null {
  if (name.startsWith("/") || name.includes("\0") || name.includes("\\")) {
    return null;
  }
  const segments = name.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) return null;
  // The first segment is the archive's single top-level folder.
  const rest = segments.slice(1);
  return rest.length === 0 ? null : rest.join("/");
}

/**
 * The text of one file as the snapshot may hold it. Withheld too when the
 * filter fails on it, and when its replacement lines take it past a size
 * limit, as reading it would refuse it then (tools/code).
 */
function filterEntry(rel: string, content: Buffer): FilteredFile {
  let filtered: FilteredFile;
  try {
    filtered = filterFile(rel, content.toString("utf8"), content.length);
  } catch (error) {
    // Only the error's name: its message can quote the content.
    console.error(
      `[assistant] filtering ${JSON.stringify(rel)} failed, file withheld: ${error instanceof Error ? error.name : typeof error}`
    );
    return { verdict: "withheld" };
  }
  if (filtered.verdict === "withheld" || filtered.redacted === 0) {
    return filtered;
  }
  const size = Buffer.byteLength(filtered.text);
  const refused =
    size > MAX_ENTRY_BYTES ||
    (size > content.length &&
      fileVerdict(rel, filtered.text, size) === "withheld");
  return refused ? { verdict: "withheld" } : filtered;
}

/** Lets timers, requests and other I/O run. */
const yieldToOthers = () => new Promise<void>((r) => setImmediate(r));

async function extractArchive(
  body: ReadableStream<Uint8Array>,
  dir: string,
  timeouts: SnapshotTimeouts = {}
): Promise<{
  withheld: string[];
  redacted: Record<string, number>;
  /** Files withheld unread, because the filter's time was used up. */
  unfiltered: number;
}> {
  let filterMs = timeouts.filterMs ?? FILTER_BUDGET_MS;
  let unfiltered = 0;
  const withheld: string[] = [];
  const redacted = new Map<string, number>();
  const extract = tar.extract();
  const controller = new AbortController();
  const expire = (what: string) =>
    controller.abort(new Error(`Snapshot download timed out (${what})`));
  const idle = setTimeout(
    () => expire("idle"),
    timeouts.idleMs ?? IDLE_TIMEOUT_MS
  );
  const total = setTimeout(
    () => expire("total"),
    timeouts.totalMs ?? TOTAL_TIMEOUT_MS
  );
  const watchdog = new Transform({
    transform(chunk, _encoding, callback) {
      idle.refresh();
      callback(null, chunk);
    },
  });
  const finished = pipeline(
    Readable.fromWeb(body as unknown as NodeWebStream),
    watchdog,
    createGunzip(),
    extract,
    { signal: controller.signal }
  );
  // An unhandled rejection must not outlive a failed iteration below.
  finished.catch(() => undefined);
  const base = resolve(dir) + sep;
  try {
    for await (const entry of extract) {
      const { header } = entry;
      const rel =
        header.type === "file" || header.type === "contiguous-file"
          ? relativePath(header.name)
          : null;
      if (rel === null || RESERVED.has(rel)) {
        entry.resume();
        continue;
      }
      if (isWithheldPath(rel) || header.size > MAX_ENTRY_BYTES) {
        withheld.push(rel);
        entry.resume();
        continue;
      }
      if (filterMs <= 0) {
        withheld.push(rel);
        unfiltered++;
        entry.resume();
        continue;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of entry) chunks.push(chunk as Buffer);
      const content = Buffer.concat(chunks);
      const started = performance.now();
      const filtered = filterEntry(rel, content);
      filterMs -= performance.now() - started;
      // No data arrived meanwhile, but the download did not stall.
      idle.refresh();
      await yieldToOthers();
      if (filtered.verdict === "withheld") {
        withheld.push(rel);
        continue;
      }
      const target = resolve(dir, rel);
      if (!target.startsWith(base)) continue;
      await mkdir(dirname(target), { recursive: true });
      // Nothing hidden: the original bytes, whatever their encoding.
      if (filtered.redacted === 0) {
        await writeFile(target, content);
      } else {
        await writeFile(target, filtered.text);
        redacted.set(rel, filtered.redacted);
      }
    }
    await finished;
  } catch (error) {
    extract.destroy();
    // The abort reason (a timeout) is the useful error, not AbortError.
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    clearTimeout(idle);
    clearTimeout(total);
  }
  return {
    withheld: withheld.sort(),
    redacted: Object.fromEntries(redacted),
    unfiltered,
  };
}

async function build(
  root: string,
  repoFullName: string,
  sha: string,
  auth: BitbucketAuth,
  fetchImpl: typeof fetch,
  dir: string,
  timeouts?: SnapshotTimeouts
): Promise<Snapshot> {
  const temp = `${dir}.tmp-${randomUUID()}`;
  await mkdir(temp, { recursive: true });
  try {
    const body = await downloadArchive(auth, repoFullName, sha, fetchImpl);
    const { withheld, redacted, unfiltered } = await extractArchive(
      body,
      temp,
      timeouts
    );
    if (unfiltered > 0) {
      console.error(
        `[assistant] filtering ${repoFullName}@${sha} took too long: ${unfiltered} files withheld`
      );
    }
    await writeFile(join(temp, WITHHELD), JSON.stringify(withheld));
    await writeFile(join(temp, REDACTED), JSON.stringify(redacted));
    await writeFile(join(temp, USED), "");
    await writeFile(join(temp, READY), unfiltered > 0 ? PARTIAL : CURRENT);
    // Replaces a snapshot of another filter version or a crashed leftover.
    await rm(dir, { recursive: true, force: true });
    await rename(temp, dir);
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
  // Best effort: eviction never fails a download that succeeded.
  evictSnapshots(new Date(), { root }).catch(() => undefined);
  return { dir, commitSha: sha, withheld: (await readWithheld(dir)).length };
}

/**
 * The Bitbucket credentials of a source's CI connection, checked the way every
 * repository read needs them: a connection (a deleted one counts as none), a
 * Bitbucket forge, stored credentials and a well-formed repository name.
 * Shared by the snapshot download and the commit history tools.
 */
export async function sourceAuth(
  source: AssistantSource,
  getCredentials: NonNullable<
    SnapshotDeps["getCredentials"]
  > = getForgeCredentials
): Promise<BitbucketAuth> {
  if (source.ciConnectionId === null) {
    throw new SnapshotUnavailableError("no-connection");
  }
  let credentials: { forge: string; auth: BitbucketAuth | null };
  try {
    credentials = await getCredentials(source.ciConnectionId);
  } catch (error) {
    // A deleted connection: findConnection throws a 404.
    if (error instanceof HTTPException && error.status === 404) {
      throw new SnapshotUnavailableError("no-connection");
    }
    throw error;
  }
  const { forge, auth } = credentials;
  if (forge !== "bitbucket") {
    throw new SnapshotUnavailableError("unsupported-forge");
  }
  if (!auth) throw new SnapshotUnavailableError("no-credentials");
  if (!REPO_PATTERN.test(source.repoFullName)) {
    throw new Error("Invalid repository name for a snapshot");
  }
  return auth;
}

async function headOf(
  auth: BitbucketAuth,
  source: AssistantSource,
  fetchImpl: typeof fetch
): Promise<string> {
  try {
    return await getBranchHead(
      auth,
      source.repoFullName,
      source.ref,
      fetchImpl
    );
  } catch (error) {
    if (error instanceof CiProviderError && error.status === 404) {
      throw new SnapshotUnavailableError("branch-not-found");
    }
    throw error;
  }
}

/** The head commit of the source's branch (`ref`); nothing is downloaded. */
export async function branchHead(
  source: AssistantSource,
  deps: Pick<SnapshotDeps, "fetchImpl" | "getCredentials"> = {}
): Promise<string> {
  const auth = await sourceAuth(
    source,
    deps.getCredentials ?? getForgeCredentials
  );
  return headOf(auth, source, deps.fetchImpl ?? fetch);
}

/**
 * Downloads the source at its commit into the cache (once per repo, commit and
 * filter version) and returns its directory. Withheld files (secrets) are never
 * written; their paths are listed in `<dir>/.withheld.json`. Other files are
 * written with their credential lines replaced; `<dir>/.redacted.json` counts
 * those lines per path. A snapshot cut off by FILTER_BUDGET_MS is
 * built again by the first call after PARTIAL_MS.
 */
export async function ensureSnapshot(
  source: AssistantSource,
  deps: SnapshotDeps = {}
): Promise<Snapshot> {
  const auth = await sourceAuth(
    source,
    deps.getCredentials ?? getForgeCredentials
  );
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sha = source.commitSha ?? (await headOf(auth, source, fetchImpl));
  if (!SHA_PATTERN.test(sha))
    throw new Error("Invalid commit sha for a snapshot");

  const root = cacheRoot(deps.root);
  const dir = join(root, source.repoFullName.replace("/", "__"), sha);
  // No await between the lookup and the set: that is what makes callers share.
  let pending = inFlight.get(dir);
  if (!pending) {
    pending = (async () => {
      // A marker that cannot be read is no reason to serve the snapshot.
      if (await isServable(dir).catch(() => false)) {
        const cached = {
          dir,
          commitSha: sha,
          withheld: (await readWithheld(dir)).length,
        };
        await touchUsed(dir);
        return cached;
      }
      await mkdir(dirname(dir), { recursive: true });
      const built = await build(
        root,
        source.repoFullName,
        sha,
        auth,
        fetchImpl,
        dir,
        deps.timeouts
      );
      // Inside the shared promise, so eviction never sees a stale .used.
      await touchUsed(dir);
      return built;
    })().finally(() => inFlight.delete(dir));
    inFlight.set(dir, pending);
  }
  return pending;
}

async function directorySize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    total += entry.isDirectory()
      ? await directorySize(path)
      : (await stat(path)).size;
  }
  return total;
}

/** When a cached folder was last used; a partial download may have no marker. */
async function lastUsed(dir: string): Promise<number> {
  try {
    return (await stat(join(dir, USED))).mtimeMs;
  } catch (error) {
    if (!isMissing(error)) throw error;
    return (await stat(dir)).mtimeMs;
  }
}

/**
 * Runs one folder's part of an eviction. A folder that is gone or cannot be
 * read or removed is left out, so it never ends the sweep of the others.
 */
async function sweepOne(
  dir: string,
  sweep: () => Promise<void>
): Promise<void> {
  try {
    await sweep();
  } catch (error) {
    if (isMissing(error)) return;
    console.error(
      `[assistant] eviction skipped ${dir}: ${errorSummary(error)}`
    );
  }
}

/**
 * Removes snapshots of another filter version and those not used for 14 days,
 * then the least recently used until the cache fits in 5 GiB (one that cannot
 * be removed counts as removed, so no other goes in its place). Also clears
 * abandoned partial downloads. Returns the number of snapshots removed.
 */
export async function evictSnapshots(
  now: Date = new Date(),
  options: { root?: string; maxBytes?: number } = {}
): Promise<number> {
  const base = cacheRoot(options.root);
  const maxBytes = options.maxBytes ?? MAX_TOTAL_BYTES;
  type Item = { dir: string; usedAt: number; size: number };
  const items: Item[] = [];
  let removed = 0;
  let repos: string[];
  try {
    repos = await readdir(base);
  } catch {
    return 0;
  }
  const visit = async (dir: string, isTemp: boolean) => {
    const usedAt = await lastUsed(dir);
    if (isTemp) {
      if (now.getTime() - usedAt > STALE_TEMP_MS) {
        await rm(dir, { recursive: true, force: true });
      }
      return;
    }
    const marker = await readMarker(dir);
    // Checked after the last await, so a rebuild that started is left alone.
    if (inFlight.has(dir)) return;
    // An answer may still be reading a partial one.
    const known = marker === CURRENT || marker === PARTIAL;
    if (!known || now.getTime() - usedAt > RETENTION_DAYS * DAY_MS) {
      await rm(dir, { recursive: true, force: true });
      removed++;
      return;
    }
    items.push({ dir, usedAt, size: await directorySize(dir) });
  };
  for (const repo of repos) {
    // Only what this module creates; anything else under the root is not ours.
    if (!REPO_DIR_PATTERN.test(repo)) continue;
    const repoDir = join(base, repo);
    let children: string[];
    try {
      children = await readdir(repoDir);
    } catch {
      continue;
    }
    for (const name of children) {
      const isTemp = TEMP_DIR_PATTERN.test(name);
      if (!isTemp && !SNAPSHOT_DIR_PATTERN.test(name)) continue;
      const dir = join(repoDir, name);
      await sweepOne(dir, () => visit(dir, isTemp));
    }
  }
  let total = items.reduce((sum, i) => sum + i.size, 0);
  for (const item of items.sort((a, b) => a.usedAt - b.usedAt)) {
    if (total <= maxBytes) break;
    total -= item.size;
    await sweepOne(item.dir, async () => {
      await rm(item.dir, { recursive: true, force: true });
      removed++;
    });
  }
  return removed;
}
