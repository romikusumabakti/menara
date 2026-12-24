import {
  type BitbucketAuth,
  type BitbucketCommit,
  type BitbucketDiffstatEntry,
  getCommit,
  getDiff,
  getDiffstat,
  listCommits,
  MAX_DIFFSTAT_FILES,
} from "@/lib/ci/forges/bitbucket";
import { CiProviderError } from "@/lib/ci/types";
import { redactPii } from "../pii-filter";
import {
  filterFile,
  filterPatch,
  isSeedSqlPath,
  isWithheldPath,
  REDACTED_LINE,
  redactSecretLines,
} from "../secret-filter";
import { SnapshotUnavailableError, sourceAuth } from "../snapshot";
import type { AssistantSource } from "../sources";
import type { ToolResult } from "./code";

/**
 * Read-only commit history of a component's repository, straight from
 * Bitbucket (list_commits, get_commit). Everything returned may reach the
 * model provider and the user, so: messages pass the file filter as plain
 * text, messages and author names pass the PII filter, files on a withheld
 * path (isWithheldPath) and seed SQL of any size, on either side of a rename,
 * are listed without content, every other file's patch passes filterPatch, the
 * PII filter and the size caps below, and a Bitbucket failure becomes a short
 * tool error without the response body.
 */

export const DEFAULT_COMMITS = 15;
export const MAX_COMMITS = 30;
export const MAX_LIST_MESSAGE_CHARS = 1000;
export const MAX_COMMIT_MESSAGE_CHARS = 4000;
/** Files listed per commit, in diffstat order; the rest are only counted. */
export const MAX_COMMIT_FILES = 200;
export const MAX_FILE_PATCH_BYTES = 12 * 1024;
export const MAX_PATCH_BYTES = 48 * 1024;
const SHORT_HASH = 10;
/**
 * Free text is cut to this before the filters run (bounded work), and to its
 * final size only after them, so a cut never splits a secret into a part the
 * filters no longer recognize.
 */
const MAX_FILTER_CHARS = 16 * 1024;
const SHA_INPUT = /^[0-9a-f]{7,40}$/;

type CommitMeta = {
  component?: string;
  commit?: string;
  commits?: number;
  withheld?: number;
};

export function fail(error: string, meta: CommitMeta = {}): ToolResult<never> {
  return { ok: false, error, meta };
}

/** In place of a message that hiding lines does not make safe to show. */
export const MESSAGE_WITHHELD =
  "[commit message withheld: it may hold credentials]";

/**
 * A commit message without its credential lines: filtered as a text file, and
 * without any line that `redactSecretLines` alone hides. Null when withheld.
 */
function hideSecrets(message: string): string | null {
  const filtered = filterFile("message.txt", message);
  if (filtered.verdict === "withheld") return null;
  const shown = new Set(redactSecretLines(message).text.split("\n"));
  return filtered.text
    .split("\n")
    .map((line) => (shown.has(line) ? line : REDACTED_LINE))
    .join("\n");
}

/** Secrets first (whole lines), then personal identifiers, then the cap. */
function filterMessage(text: string, maxChars: number): string {
  const secretsOut = hideSecrets(text.slice(0, MAX_FILTER_CHARS));
  if (secretsOut === null) return MESSAGE_WITHHELD;
  const clean = redactPii(secretsOut).text;
  return clean.length > maxChars || text.length > MAX_FILTER_CHARS
    ? `${clean.slice(0, maxChars)}…`
    : clean;
}

const authorOf = (commit: BitbucketCommit) => redactPii(commit.authorName).text;

/**
 * The source a call reads and the repository-relative path, from a
 * component-prefixed path (as the code tools return paths) or a component
 * key. Without either, only a single-component context has an answer.
 */
export function pickComponent<T extends { componentKey: string }>(
  sources: T[],
  component: string | null,
  path: string | null
): { source: T; rel: string } | { error: string } {
  const keys = sources.map((s) => s.componentKey).join(", ");
  if (sources.length === 0) {
    return { error: "No component with a source repository to read." };
  }
  let key = component?.trim() || null;
  let rel = "";
  if (path?.trim()) {
    const clean = path.trim().replace(/\/+$/, "");
    const segments = clean.split("/");
    if (
      clean.startsWith("/") ||
      clean.includes("\\") ||
      clean.includes("\0") ||
      segments.some((s) => s === "" || s === "." || s === "..")
    ) {
      return { error: "Invalid path." };
    }
    const [first = "", ...rest] = segments;
    if (key && key !== first) {
      return {
        error: `The path must start with the component key "${key}" (paths are component-prefixed, as list_files returns them).`,
      };
    }
    key = first;
    rel = rest.join("/");
  }
  if (!key) {
    if (sources.length === 1 && sources[0]) {
      return { source: sources[0], rel };
    }
    return {
      error: `Several components; name one as component (or start path with it): ${keys}.`,
    };
  }
  const source = sources.find((s) => s.componentKey === key);
  if (!source) {
    return { error: `Unknown component "${key}". Components: ${keys}.` };
  }
  return { source, rel };
}

/** A failure the model can relay: never credentials or a response body. */
function forgeError(error: unknown, what: string): string | null {
  if (error instanceof SnapshotUnavailableError) {
    const why =
      error.reason === "unsupported-forge"
        ? " (only Bitbucket repositories can be read)"
        : "";
    return `${what} is unavailable: ${error.reason}${why}.`;
  }
  if (error instanceof CiProviderError) {
    if (error.status === 404) return `${what}: not found on Bitbucket.`;
    if (error.status === 401 || error.status === 403) {
      return `${what}: Bitbucket refused access (check the CI connection's credentials).`;
    }
    if (error.status === 0) {
      return `${what}: Bitbucket did not answer (unreachable or timed out).`;
    }
    return `${what}: Bitbucket failed (HTTP ${error.status}).`;
  }
  return null;
}

export async function withAuth<T>(
  source: AssistantSource,
  what: string,
  meta: CommitMeta,
  read: (auth: BitbucketAuth) => Promise<ToolResult<T>>
): Promise<ToolResult<T>> {
  try {
    return await read(await sourceAuth(source));
  } catch (error) {
    const message = forgeError(error, what);
    if (message) return fail(message, meta);
    throw error;
  }
}

export type ListedCommit = {
  hash: string;
  short: string;
  date: string;
  author: string;
  message: string;
  running?: true;
};

export async function listCommitsTool(
  sources: AssistantSource[],
  opts: { component: string | null; path: string | null; limit: number | null }
): Promise<
  ToolResult<{ component: string; revision: string; commits: ListedCommit[] }>
> {
  const picked = pickComponent(sources, opts.component, opts.path);
  if ("error" in picked) return fail(picked.error);
  const { source, rel } = picked;
  const component = source.componentKey;
  // An environment's running commit when known, else the branch head.
  const revision = source.commitSha ?? source.ref;
  // A commit other than the ref is a branch's head, not what runs.
  const running =
    source.deployed && source.ref === source.commitSha
      ? source.commitSha
      : null;
  const limit = Math.min(
    MAX_COMMITS,
    Math.max(1, Math.trunc(opts.limit ?? DEFAULT_COMMITS))
  );
  const meta = { component };
  return withAuth(
    source,
    `Commit history of ${component}`,
    meta,
    async (auth) => {
      const commits = await listCommits(auth, source.repoFullName, revision, {
        ...(rel ? { path: rel } : {}),
        limit,
      });
      return {
        ok: true,
        data: {
          component,
          revision,
          commits: commits.map((c) => ({
            hash: c.hash,
            short: c.hash.slice(0, SHORT_HASH),
            date: c.date,
            author: authorOf(c),
            message: filterMessage(c.message, MAX_LIST_MESSAGE_CHARS),
            ...(running && c.hash === running
              ? { running: true as const }
              : {}),
          })),
        },
        meta: { ...meta, commits: commits.length },
      };
    }
  );
}

/** One file's section of a unified diff, every path it names and its new one. */
type DiffSection = {
  text: string;
  paths: Set<string>;
  target: string | undefined;
  /** A `diff --cc` or `diff --combined` one, whose hunks have several old sides. */
  combined: boolean;
};

const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
};

/**
 * A path as git writes it. In a C-quoted one an octal escape is one byte of
 * the UTF-8 name, so `\303\251` is "é".
 */
function unquotePath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes: Buffer[] = [];
  for (const [, octal, letter, plain] of raw
    .slice(1, -1)
    .matchAll(/\\([0-7]{1,3})|\\(.)|([^\\]+)/g)) {
    if (octal) bytes.push(Buffer.from([Number.parseInt(octal, 8)]));
    else if (letter) {
      const code = C_ESCAPES[letter];
      bytes.push(Buffer.from(code === undefined ? letter : [code]));
    } else bytes.push(Buffer.from(plain ?? ""));
  }
  return Buffer.concat(bytes).toString("utf8");
}

/** A named path, null for /dev/null. */
function namedPath(raw: string): string | null {
  const path = unquotePath(raw.replace(/\t.*$/, "").trim());
  return path === "/dev/null" || path === "" ? null : path;
}

/** `a/x` / `b/x` → `x`. */
function diffPath(raw: string): string | null {
  return namedPath(raw)?.replace(/^[ab]\//, "") ?? null;
}

const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`;
// Git quotes a name with a `"`, so a quoted side tells where the other ends.
const HEADER_SIDES = [
  new RegExp(`^(${QUOTED}) (.+)$`),
  new RegExp(`^(.+) (${QUOTED})$`),
  /^(\S+) (\S+)$/,
];

/** The paths of a `diff --git a/<old> b/<new>` header line. */
function headerPaths(rest: string): string[] {
  // Unquoted and unchanged: "a/<p> b/<p>", whatever spaces <p> holds.
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest.slice(0, half).startsWith("a/")) {
    const left = rest.slice(2, half);
    if (rest.slice(half) === ` b/${left}`) return [left];
  }
  const sides = HEADER_SIDES.map((re) => re.exec(rest)).find(Boolean);
  const sep = rest.lastIndexOf(" b/");
  const parts = sides
    ? [sides[1] ?? "", sides[2] ?? ""]
    : sep > 0
      ? [rest.slice(0, sep), rest.slice(sep + 1)]
      : [rest];
  return parts.map(diffPath).filter((p): p is string => p !== null);
}

/** A section of any kind: a `diff --cc` one has a single, unprefixed path. */
function startSection(header: string): DiffSection {
  const git = "diff --git ";
  const combined = /^diff --(?:cc|combined) (.*)$/.exec(header);
  const paths = header.startsWith(git)
    ? headerPaths(header.slice(git.length))
    : [namedPath(combined?.[1] ?? "")].filter((p): p is string => p !== null);
  return {
    text: "",
    paths: new Set(paths),
    target: paths.at(-1),
    combined: combined !== null,
  };
}

const PATH_LINES = /^(---|\+\+\+|(?:rename|copy) (?:from|to)) (.*)$/;

/** Splits a unified diff into per-file sections; text before the first is dropped. */
export function splitDiff(text: string): DiffSection[] {
  const sections: DiffSection[] = [];
  let current: DiffSection | null = null;
  let inHeader = false;
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    // A hunk body line starts with "+", "-", " " or "\", never with this.
    if (line.startsWith("diff --")) {
      current = startSection(line);
      sections.push(current);
      inHeader = true;
    } else if (current && inHeader) {
      if (line.startsWith("@@")) {
        inHeader = false;
      } else {
        const [, kind = "", raw = ""] = PATH_LINES.exec(line) ?? [];
        // Only the --- and +++ lines carry the a/ and b/ prefixes.
        const path =
          kind === "---" || kind === "+++" ? diffPath(raw) : namedPath(raw);
        if (path) {
          current.paths.add(path);
          if (kind === "+++" || kind.endsWith(" to")) current.target = path;
        }
      }
    }
    if (current) current.text += `${line}\n`;
  }
  // The split adds a newline after the diff's last line.
  const last = sections.at(-1);
  if (last && !text.endsWith("\n")) last.text = last.text.slice(0, -1);
  return sections;
}

/** The longest prefix of `text` within `bytes`, cut at a line end. */
function cutToBytes(text: string, bytes: number): string {
  const buf = Buffer.from(text);
  if (buf.length <= bytes) return text;
  const head = buf.subarray(0, bytes).toString("utf8").replace(/�$/, "");
  const end = head.lastIndexOf("\n");
  return end > 0 ? head.slice(0, end + 1) : "";
}

export type CommitFile = {
  path: string;
  status: string;
  added: number;
  removed: number;
  withheld?: true;
  truncated?: true;
};

const truncatedNote = (path: string) => `[… patch of ${path} truncated]\n`;

// A patch does not show a file's size, so seed SQL is never shown.
const isHiddenPath = (path: string) =>
  isWithheldPath(path) || isSeedSqlPath(path);

/**
 * The file list (from the diffstat) with each file's withheld/truncated
 * state, and the patch of the files that may be shown. A file is withheld
 * when a path of its diffstat entry or its diff section is withheld or seed
 * SQL, or when it is one of `closed`; its patch gets the rules of every one of
 * those paths. `otherNames` adds names of a path that its entry does not tell.
 * A file with a combined section is listed as truncated.
 */
export function buildPatch(
  component: string,
  stat: BitbucketDiffstatEntry[],
  diff: { text: string; truncated: boolean },
  closed: ReadonlySet<string> = new Set(),
  otherNames: ReadonlyMap<string, ReadonlySet<string>> = new Map()
): { files: CommitFile[]; patch: string; withheld: number } {
  const sections = splitDiff(diff.text);
  // A path can be named twice (renamed away, then added again): the section
  // that leads to it comes first.
  const sectionOf = (path: string) =>
    sections.find((s) => s.target === path) ??
    sections.find((s) => s.paths.has(path));
  const cutSection = diff.truncated ? sections.at(-1) : undefined;
  const patch: string[] = [];
  let total = 0;
  let full = false;
  let withheld = 0;
  const files = stat.map((entry): CommitFile => {
    const file: CommitFile = {
      path: `${component}/${entry.path}`,
      status: entry.status,
      added: entry.added,
      removed: entry.removed,
    };
    const section = sectionOf(entry.path);
    const named = [
      entry.path,
      ...(entry.oldPath ? [entry.oldPath] : []),
      ...(otherNames.get(entry.path) ?? []),
    ];
    const paths = [...named, ...(section?.paths ?? [])];
    if (closed.has(entry.path) || paths.some(isHiddenPath)) {
      withheld++;
      return { ...file, withheld: true };
    }
    // filterPatch does not read the hunks of a combined diff, so none is shown.
    if (sections.some((s) => s.combined && named.some((p) => s.paths.has(p)))) {
      return { ...file, truncated: true };
    }
    if (!section) {
      // Past the diff's own 2 MiB cut: named, no patch.
      return diff.truncated ? { ...file, truncated: true } : file;
    }
    // Past the total cap: named, no patch, and so not filtered either.
    if (full) return { ...file, truncated: true };
    let truncated = section === cutSection;
    // The diff's own cut can end inside a secret, too short for the filters
    // to recognize: that last, incomplete line is dropped.
    const whole = truncated
      ? section.text.slice(0, section.text.lastIndexOf("\n") + 1)
      : section.text;
    let text = redactPii(filterPatch(paths, whole).text).text;
    if (Buffer.byteLength(text) > MAX_FILE_PATCH_BYTES) {
      const note = truncatedNote(entry.path);
      text =
        cutToBytes(text, MAX_FILE_PATCH_BYTES - Buffer.byteLength(note)) + note;
      truncated = true;
    }
    const size = Buffer.byteLength(text);
    if (total + size > MAX_PATCH_BYTES) {
      full = true;
      return { ...file, truncated: true };
    }
    total += size;
    patch.push(text);
    return truncated ? { ...file, truncated: true } : file;
  });
  return { files, patch: patch.join(""), withheld };
}

export async function getCommitTool(
  sources: AssistantSource[],
  opts: { component: string | null; sha: string }
): Promise<
  ToolResult<{
    hash: string;
    date: string;
    author: string;
    message: string;
    /** Of all changed files, unless more may have changed than were read. */
    totalFiles?: number;
    files: CommitFile[];
    omittedFiles?: number;
    patch: string;
  }>
> {
  const sha = opts.sha.trim();
  if (!SHA_INPUT.test(sha)) {
    return fail(
      "Invalid sha: give 7 to 40 lowercase hexadecimal characters of a commit hash."
    );
  }
  const picked = pickComponent(sources, opts.component, null);
  if ("error" in picked) return fail(picked.error);
  const { source } = picked;
  const component = source.componentKey;
  const meta = { component, commit: sha };
  return withAuth(
    source,
    `Commit ${sha} of ${component}`,
    meta,
    async (auth) => {
      const [commit, stat, diff] = await Promise.all([
        getCommit(auth, source.repoFullName, sha),
        getDiffstat(auth, source.repoFullName, sha),
        getDiff(auth, source.repoFullName, sha),
      ]);
      const { files, patch, withheld } = buildPatch(
        component,
        stat.slice(0, MAX_COMMIT_FILES),
        diff
      );
      const omittedFiles = stat.length - files.length;
      return {
        ok: true,
        data: {
          hash: commit.hash,
          date: commit.date,
          author: authorOf(commit),
          message: filterMessage(commit.message, MAX_COMMIT_MESSAGE_CHARS),
          ...(stat.length < MAX_DIFFSTAT_FILES && {
            totalFiles: stat.length,
          }),
          files,
          ...(omittedFiles > 0 ? { omittedFiles } : {}),
          patch,
        },
        meta: { ...meta, commit: commit.hash, withheld },
      };
    }
  );
}
