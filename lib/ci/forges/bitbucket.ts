import { CI_FETCH_TIMEOUT_MS, ciFetch } from "@/lib/ci/http";
import { CiProviderError } from "@/lib/ci/types";

const API = "https://api.bitbucket.org/2.0/repositories";

export type BitbucketAuth = { username: string; token: string };

const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const MAX_DETAIL = 300;

/** `owner/name` this client accepts (no "." or ".." segment). */
export function isBitbucketRepoName(repoFullName: string): boolean {
  return (
    REPO_PATTERN.test(repoFullName) &&
    !repoFullName.split("/").some((part) => part === "." || part === "..")
  );
}

function assertRepo(repoFullName: string): void {
  if (!isBitbucketRepoName(repoFullName)) {
    throw new Error("Invalid Bitbucket repository name");
  }
}

// A "." or ".." segment ("..", "a/../b") is no git branch, and in a URL it
// can collapse into another path, so it is refused like control characters.
export function isBitbucketBranchName(branch: string): boolean {
  return (
    branch !== "" &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
    !/[\s\u0000-\u001f\u007f]/.test(branch) &&
    !branch.split("/").some((segment) => segment === "." || segment === "..")
  );
}

function assertBranch(branch: string): void {
  if (!isBitbucketBranchName(branch)) {
    throw new Error("Invalid branch name for a Bitbucket commit");
  }
}

function assertCommitInput(path: string, branch: string): void {
  if (
    path === "" ||
    path === "message" ||
    path === "branch" ||
    path.startsWith("/") ||
    path.split("/").includes("..")
  ) {
    throw new Error("Invalid file path for a Bitbucket commit");
  }
  assertBranch(branch);
}

async function request(
  auth: BitbucketAuth,
  method: string,
  repoFullName: string,
  suffix: string,
  body?: FormData,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const label = `Bitbucket ${method} ${repoFullName}${suffix}`;
  const res = await ciFetch(
    label,
    `${API}/${repoFullName}${suffix}`,
    {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.token}`).toString("base64")}`,
      },
      body,
    },
    fetchImpl
  );
  if (!res.ok) {
    let detail = "";
    try {
      const json = (await res.json()) as { error?: { message?: string } };
      detail = json.error?.message
        ? `: ${json.error.message.slice(0, MAX_DETAIL)}`
        : "";
    } catch {
      // Non-JSON error body: the status alone is reported.
    }
    throw new CiProviderError(
      `${label} failed with ${res.status}${detail}`,
      res.status
    );
  }
  return res;
}

/** Commits one file to a branch; returns the new commit sha. */
export async function commitFile(
  auth: BitbucketAuth,
  repoFullName: string,
  branch: string,
  path: string,
  content: string,
  message: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ sha: string }> {
  assertRepo(repoFullName);
  assertCommitInput(path, branch);
  const form = new FormData();
  form.set(path, new Blob([content], { type: "text/plain" }), path);
  form.set("message", message);
  form.set("branch", branch);
  const res = await request(
    auth,
    "POST",
    repoFullName,
    "/src",
    form,
    fetchImpl
  );
  const sha = res.headers.get("location")?.match(/\/commit\/([^/?#]+)$/)?.[1];
  if (!sha) {
    throw new CiProviderError(
      `Bitbucket POST ${repoFullName}/src returned no commit sha`,
      res.status
    );
  }
  return { sha };
}

/**
 * Checks that the credentials work: reads a repository Menara commits to
 * (the access commits need) or, with none registered yet, the account itself.
 * Throws CiProviderError (status 0 when unreachable).
 */
export async function verifyBitbucketAuth(
  auth: BitbucketAuth,
  repoFullName: string | null,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  if (repoFullName !== null) {
    assertRepo(repoFullName);
    await request(auth, "GET", repoFullName, "", undefined, fetchImpl);
    return;
  }
  const res = await ciFetch(
    "Bitbucket GET /user",
    "https://api.bitbucket.org/2.0/user",
    {
      method: "GET",
      headers: {
        Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.token}`).toString("base64")}`,
      },
    },
    fetchImpl
  );
  if (!res.ok) {
    throw new CiProviderError(
      `Bitbucket GET /user failed with ${res.status}`,
      res.status
    );
  }
}

/** True when the branch exists, false on 404; any other failure throws. */
export async function branchExists(
  auth: BitbucketAuth,
  repoFullName: string,
  branch: string,
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  assertRepo(repoFullName);
  assertBranch(branch);
  try {
    await request(
      auth,
      "GET",
      repoFullName,
      `/refs/branches/${encodeURIComponent(branch)}`,
      undefined,
      fetchImpl
    );
    return true;
  } catch (error) {
    if (error instanceof CiProviderError && error.status === 404) return false;
    throw error;
  }
}

const MAX_FILE_BYTES = 256 * 1024;
const DIR_PAGE_LENGTH = 100;
// A directory listing is paged; a repository this wide is no compose project.
const MAX_DIR_PAGES = 20;

// Each segment is encoded, the "/" between segments stays.
function encodePath(path: string): string {
  return path
    .split("/")
    .filter((segment) => segment !== "")
    .map(encodeURIComponent)
    .join("/");
}

function assertReadPath(path: string): void {
  if (path.startsWith("/") || path.split("/").includes("..")) {
    throw new Error("Invalid file path for a Bitbucket read");
  }
}

function srcSuffix(ref: string, path: string): string {
  assertBranch(ref);
  assertReadPath(path);
  const encoded = encodePath(path);
  return `/src/${encodePath(ref)}${encoded ? `/${encoded}` : ""}`;
}

/** Marks a file over the size limit, for callers that must fail closed. */
export const FILE_TOO_LARGE = Symbol("FILE_TOO_LARGE");

/**
 * Reads one file at a ref (branch, tag or commit) as text. Null on 404, and
 * null when the file is larger than 256 KiB (never a truncated file).
 */
export async function readRepoFile(
  auth: BitbucketAuth,
  repoFullName: string,
  ref: string,
  path: string,
  fetchImpl: typeof fetch = fetch
): Promise<string | null> {
  const content = await readRepoFileOrLarge(
    auth,
    repoFullName,
    ref,
    path,
    fetchImpl
  );
  return content === FILE_TOO_LARGE ? null : content;
}

/** Like readRepoFile, but reports a too-large file as FILE_TOO_LARGE. */
export async function readRepoFileOrLarge(
  auth: BitbucketAuth,
  repoFullName: string,
  ref: string,
  path: string,
  fetchImpl: typeof fetch = fetch
): Promise<string | typeof FILE_TOO_LARGE | null> {
  assertRepo(repoFullName);
  let res: Response;
  try {
    res = await request(
      auth,
      "GET",
      repoFullName,
      srcSuffix(ref, path),
      undefined,
      fetchImpl
    );
  } catch (error) {
    if (error instanceof CiProviderError && error.status === 404) return null;
    throw error;
  }
  const declared = Number(res.headers.get("content-length"));
  if (declared > MAX_FILE_BYTES) {
    await res.body?.cancel();
    return FILE_TOO_LARGE;
  }
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_FILE_BYTES) {
      await reader.cancel();
      return FILE_TOO_LARGE;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type SrcListing = {
  values?: { path: string; type: string }[];
  next?: string;
};

/**
 * Lists one directory at a ref (the root for an empty path), following the
 * listing's `next` links. Empty on 404. Entries carry their full repo path.
 */
export async function listRepoDir(
  auth: BitbucketAuth,
  repoFullName: string,
  ref: string,
  path: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ path: string; type: "file" | "dir" }[]> {
  assertRepo(repoFullName);
  const prefix = `${API}/${repoFullName}`;
  let suffix = `${srcSuffix(ref, path)}/?pagelen=${DIR_PAGE_LENGTH}`;
  const entries: { path: string; type: "file" | "dir" }[] = [];
  for (let page = 0; page < MAX_DIR_PAGES; page++) {
    let listing: SrcListing;
    try {
      const res = await request(
        auth,
        "GET",
        repoFullName,
        suffix,
        undefined,
        fetchImpl
      );
      listing = (await res.json()) as SrcListing;
    } catch (error) {
      if (error instanceof CiProviderError && error.status === 404) {
        return entries;
      }
      throw error;
    }
    for (const value of listing.values ?? []) {
      if (value.type === "commit_file") {
        entries.push({ path: value.path, type: "file" });
      } else if (value.type === "commit_directory") {
        entries.push({ path: value.path, type: "dir" });
      }
    }
    // The credentials only go to the Bitbucket API, whatever `next` says.
    if (!listing.next?.startsWith(`${prefix}/`)) break;
    suffix = listing.next.slice(prefix.length);
  }
  return entries;
}

type BranchListing = { values?: { name?: unknown }[]; next?: string };

const BRANCH_PAGE_LENGTH = 100;
const MAX_BRANCH_PAGES = 50;

/** The repository has more branches than `listBranches` will read. */
export class BranchLimitError extends CiProviderError {}

/**
 * Every branch of the repository, following the listing's `next` links (at
 * most 5000 branches). Throws CiProviderError on any failure (BranchLimitError past the limit), a 404 included,
 * and when a page links outside the API: a caller deciding from the list
 * must never take a partial or failed read for every branch.
 */
export async function listBranches(
  auth: BitbucketAuth,
  repoFullName: string,
  fetchImpl: typeof fetch = fetch
): Promise<string[]> {
  assertRepo(repoFullName);
  const prefix = `${API}/${repoFullName}`;
  let suffix = `/refs/branches?pagelen=${BRANCH_PAGE_LENGTH}`;
  const names: string[] = [];
  for (let page = 0; page < MAX_BRANCH_PAGES; page++) {
    const res = await request(
      auth,
      "GET",
      repoFullName,
      suffix,
      undefined,
      fetchImpl
    );
    const listing = (await res.json()) as BranchListing;
    for (const value of listing.values ?? []) {
      if (typeof value.name === "string" && value.name !== "") {
        names.push(value.name);
      }
    }
    if (!listing.next) return names;
    // The credentials only go to the Bitbucket API; a `next` anywhere else
    // leaves the list incomplete, which a caller must not take for all.
    if (!listing.next.startsWith(`${prefix}/`)) {
      throw new CiProviderError(
        `Bitbucket GET ${repoFullName}/refs/branches paged to another location; the branch list is incomplete`,
        0
      );
    }
    suffix = listing.next.slice(prefix.length);
  }
  throw new BranchLimitError(
    `Bitbucket GET ${repoFullName}/refs/branches has more than ${BRANCH_PAGE_LENGTH * MAX_BRANCH_PAGES} branches`,
    0
  );
}

/** The commit a branch points at now. Throws CiProviderError on any failure. */
export async function getBranchHead(
  auth: BitbucketAuth,
  repoFullName: string,
  branch: string,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  assertRepo(repoFullName);
  assertBranch(branch);
  const res = await request(
    auth,
    "GET",
    repoFullName,
    `/refs/branches/${encodeURIComponent(branch)}`,
    undefined,
    fetchImpl
  );
  const hash = ((await res.json()) as { target?: { hash?: unknown } }).target
    ?.hash;
  if (typeof hash !== "string" || !/^[0-9a-f]{7,64}$/.test(hash)) {
    throw new CiProviderError(
      `Bitbucket GET ${repoFullName}/refs/branches returned no commit hash`,
      res.status
    );
  }
  return hash;
}

const MAX_ARCHIVE_REDIRECTS = 3;
// Covers connecting and the response headers only; the body then streams
// without a deadline (an archive can be large).
const ARCHIVE_TIMEOUT_MS = 60_000;

/**
 * The repository at a commit as a tar.gz byte stream, from
 * bitbucket.org/{repo}/get/{sha}.tar.gz. That host redirects to a signed
 * download URL: the Basic credentials go only to the first request, and a
 * redirect is followed only over https.
 */
export async function downloadArchive(
  auth: BitbucketAuth,
  repoFullName: string,
  sha: string,
  fetchImpl: typeof fetch = fetch
): Promise<ReadableStream<Uint8Array>> {
  assertRepo(repoFullName);
  if (!/^[0-9a-f]{7,64}$/.test(sha)) {
    throw new Error("Invalid commit sha for a Bitbucket archive");
  }
  const label = `Bitbucket GET ${repoFullName}/get/${sha}.tar.gz`;
  let url = `https://bitbucket.org/${repoFullName}/get/${sha}.tar.gz`;
  let headers: Record<string, string> | undefined = {
    Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.token}`).toString("base64")}`,
  };
  for (let hop = 0; hop <= MAX_ARCHIVE_REDIRECTS; hop++) {
    let res: Response;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ARCHIVE_TIMEOUT_MS);
    try {
      res = await fetchImpl(url, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch {
      throw new CiProviderError(`${label} unreachable`, 0);
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const location = res.headers.get("location");
      const next = location ? new URL(location, url) : null;
      if (next?.protocol !== "https:") {
        throw new CiProviderError(
          `${label} redirected to an unusable location`,
          res.status
        );
      }
      url = next.toString();
      headers = undefined;
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new CiProviderError(
        `${label} failed with ${res.status}`,
        res.status
      );
    }
    return res.body;
  }
  throw new CiProviderError(`${label} redirected too many times`, 0);
}

export type BitbucketCommit = {
  hash: string;
  date: string;
  authorName: string;
  message: string;
};

export type BitbucketDiffstatEntry = {
  path: string;
  /** The path before the change, only when it differs (a rename). */
  oldPath?: string;
  status: string;
  added: number;
  removed: number;
};

type RawCommit = {
  hash?: unknown;
  date?: unknown;
  message?: unknown;
  author?: { raw?: unknown; user?: { display_name?: unknown } };
};

const SHA_PATTERN = /^[0-9a-f]{7,64}$/;
const UNKNOWN_AUTHOR = "Unknown";

function assertSha(sha: string): void {
  if (!SHA_PATTERN.test(sha)) {
    throw new Error("Invalid commit sha for a Bitbucket read");
  }
}

// The display name, else the part of "Name <mail>" before "<"; the e-mail
// never leaves this function.
function authorNameOf(author: RawCommit["author"]): string {
  const display = author?.user?.display_name;
  if (typeof display === "string" && display.trim() !== "") {
    return display.trim();
  }
  const raw = author?.raw;
  if (typeof raw === "string") {
    const name = raw.split("<")[0]?.trim() ?? "";
    if (name !== "" && !name.includes("@")) return name;
  }
  return UNKNOWN_AUTHOR;
}

function toCommit(raw: RawCommit): BitbucketCommit {
  return {
    hash: typeof raw.hash === "string" ? raw.hash : "",
    date: typeof raw.date === "string" ? raw.date : "",
    authorName: authorNameOf(raw.author),
    message: typeof raw.message === "string" ? raw.message : "",
  };
}

/** Newest-first commits reachable from a branch, tag or sha, optionally of one path. */
export async function listCommits(
  auth: BitbucketAuth,
  repoFullName: string,
  revision: string,
  opts: { path?: string; limit: number },
  fetchImpl: typeof fetch = fetch
): Promise<BitbucketCommit[]> {
  assertRepo(repoFullName);
  assertBranch(revision);
  const query = new URLSearchParams({ pagelen: String(opts.limit) });
  if (opts.path) {
    assertReadPath(opts.path);
    query.set("path", opts.path);
  }
  const res = await request(
    auth,
    "GET",
    repoFullName,
    `/commits/${encodePath(revision)}?${query.toString().replaceAll("+", "%20")}`,
    undefined,
    fetchImpl
  );
  const listing = (await res.json()) as { values?: RawCommit[] };
  return (listing.values ?? []).map(toCommit);
}

/** One commit by sha. */
export async function getCommit(
  auth: BitbucketAuth,
  repoFullName: string,
  sha: string,
  fetchImpl: typeof fetch = fetch
): Promise<BitbucketCommit> {
  assertRepo(repoFullName);
  assertSha(sha);
  const res = await request(
    auth,
    "GET",
    repoFullName,
    `/commit/${sha}`,
    undefined,
    fetchImpl
  );
  return toCommit((await res.json()) as RawCommit);
}

type DiffstatListing = {
  values?: {
    status?: unknown;
    lines_added?: unknown;
    lines_removed?: unknown;
    new?: { path?: unknown } | null;
    old?: { path?: unknown } | null;
  }[];
  next?: string;
};

const DIFFSTAT_PAGE_LENGTH = 500;
export const MAX_DIFFSTAT_FILES = 500;

/** One commit, or the changes that turn `from` into `to`. */
export type DiffTarget = string | { from: string; to: string };

// Bitbucket refuses a request line over 4,094 characters; the rest is for the
// repository and the two hashes.
const MAX_DIFF_PATHS_CHARS = 3500;

const pathParam = (path: string) => `path=${encodeURIComponent(path)}`;

/** How many of these groups of paths one diff request can name, from the first. */
export function diffPathsThatFit(groups: string[][]): number {
  let chars = 0;
  const over = groups.findIndex((paths) => {
    for (const path of paths) chars += pathParam(path).length + 1;
    return chars > MAX_DIFF_PATHS_CHARS;
  });
  return over === -1 ? groups.length : over;
}

/**
 * The `spec` of /diff and /diffstat, and the query parameters it needs. A path
 * names one file: for a folder Bitbucket answers 200 with nothing.
 */
function diffSpec(
  target: DiffTarget,
  paths: string[]
): { spec: string; query: string[] } {
  const query: string[] = [];
  let spec: string;
  if (typeof target === "string") {
    assertSha(target);
    spec = target;
  } else {
    assertSha(target.from);
    assertSha(target.to);
    // Bitbucket reads a spec destination first: "from A to B" is B..A. Without
    // topic=false it diffs against the merge base and silently misses what
    // only `from` changed.
    spec = `${target.to}..${target.from}`;
    query.push("topic=false");
  }
  for (const path of paths) {
    assertReadPath(path);
    query.push(pathParam(path));
  }
  return { spec, query };
}

/** Per-file changes of a diff, following `next` links, at most `limit` files. */
export async function getDiffstat(
  auth: BitbucketAuth,
  repoFullName: string,
  target: DiffTarget,
  opts: { path?: string; limit?: number } = {},
  fetchImpl: typeof fetch = fetch
): Promise<BitbucketDiffstatEntry[]> {
  assertRepo(repoFullName);
  const { spec, query } = diffSpec(target, opts.path ? [opts.path] : []);
  const limit = opts.limit ?? MAX_DIFFSTAT_FILES;
  const prefix = `${API}/${repoFullName}`;
  let suffix = `/diffstat/${spec}?${[`pagelen=${DIFFSTAT_PAGE_LENGTH}`, ...query].join("&")}`;
  const files: BitbucketDiffstatEntry[] = [];
  while (files.length < limit) {
    const res = await request(
      auth,
      "GET",
      repoFullName,
      suffix,
      undefined,
      fetchImpl
    );
    const listing = (await res.json()) as DiffstatListing;
    for (const value of listing.values ?? []) {
      const path = value.new?.path ?? value.old?.path;
      if (typeof path !== "string" || path === "") continue;
      const old = value.old?.path;
      files.push({
        path,
        ...(typeof old === "string" && old !== "" && old !== path
          ? { oldPath: old }
          : {}),
        status: typeof value.status === "string" ? value.status : "unknown",
        added: Number(value.lines_added) || 0,
        removed: Number(value.lines_removed) || 0,
      });
    }
    if (!listing.next) break;
    // The credentials only go to the Bitbucket API, whatever `next` says.
    if (!listing.next.startsWith(`${prefix}/`)) {
      throw new CiProviderError(
        `Bitbucket GET ${repoFullName}/diffstat paged to another location`,
        0
      );
    }
    suffix = listing.next.slice(prefix.length);
  }
  return files.slice(0, limit);
}

const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_REDIRECTS = 3;

/**
 * A unified diff as text, at most 2 MiB (`truncated` marks a cut). Bitbucket
 * redirects /diff/{sha} to a spec URL; a redirect is followed only inside the
 * Bitbucket API, so the credentials never leave it.
 */
export async function getDiff(
  auth: BitbucketAuth,
  repoFullName: string,
  target: DiffTarget,
  opts: { paths?: string[] } = {},
  fetchImpl: typeof fetch = fetch
): Promise<{ text: string; truncated: boolean }> {
  assertRepo(repoFullName);
  const { spec, query } = diffSpec(target, opts.paths ?? []);
  const prefix = `${API}/${repoFullName}/`;
  const label = `Bitbucket GET ${repoFullName}/diff/${spec}`;
  const headers = {
    Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.token}`).toString("base64")}`,
  };
  const search = query.length > 0 ? `?${query.join("&")}` : "";
  let url = `${API}/${repoFullName}/diff/${spec}${search}`;
  for (let hop = 0; hop <= MAX_DIFF_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(CI_FETCH_TIMEOUT_MS),
      });
    } catch {
      throw new CiProviderError(`${label} unreachable`, 0);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const location = res.headers.get("location");
      const next = location ? new URL(location, url).toString() : null;
      if (!next?.startsWith(prefix)) {
        throw new CiProviderError(
          `${label} redirected to an unusable location`,
          res.status
        );
      }
      url = next;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new CiProviderError(
        `${label} failed with ${res.status}`,
        res.status
      );
    }
    return await readCapped(res);
  }
  throw new CiProviderError(`${label} redirected too many times`, 0);
}

async function readCapped(
  res: Response
): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > MAX_DIFF_BYTES) {
      chunks.push(value.subarray(0, MAX_DIFF_BYTES - size));
      truncated = true;
      await reader.cancel();
      break;
    }
    size += value.byteLength;
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}
