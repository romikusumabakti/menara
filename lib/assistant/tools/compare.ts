import {
  type BitbucketAuth,
  type BitbucketDiffstatEntry,
  diffPathsThatFit,
  getCommit,
  getDiff,
  getDiffstat,
  MAX_DIFFSTAT_FILES,
} from "@/lib/ci/forges/bitbucket";
import type { AssistantSource } from "../sources";
import {
  componentUnavailable,
  namesVersion,
  type ProjectVersions,
  type VersionInput,
  type VersionLabel,
} from "../versions";
import type { ToolResult } from "./code";
import {
  buildPatch,
  type CommitFile,
  fail,
  MAX_COMMIT_FILES,
  pickComponent,
  withAuth,
} from "./history";

/**
 * compare_code: what differs in one component between two versions of a
 * project (environments, branches or the question's own version), from
 * Bitbucket's diff of the two trees. No snapshot is opened. The files and the
 * patch pass the filters and caps of get_commit (tools/history#buildPatch).
 */

/** A version as compared. */
type Side = {
  environment?: string;
  branch?: string;
  /** The full hash. */
  commit: string;
  /** Says so when no running commit is known and a branch head was read. */
  state: string;
};

type Comparison = {
  component: string;
  from: Side;
  to: Side;
  identical: boolean;
  /** Of all changed files, unless more may differ than were read. */
  totalFiles?: number;
  files: CommitFile[];
  omittedFiles?: number;
  /** What the result leaves out, and how to get it. */
  note?: string;
  patch: string;
};

const FULL_HASH = /^[0-9a-f]{40}$/;

/** The component's source in a resolved version, or why it has none. */
function sourceIn(
  { value, label }: { value: AssistantSource[]; label: VersionLabel },
  component: string
): AssistantSource | string {
  const source = value.find((s) => s.componentKey === component);
  if (source) return source;
  const keys = [...new Set(label.components.map((c) => c.component))];
  return (
    componentUnavailable(label, component) ??
    `component "${component}" is not in this version. It has: ${keys.join(", ")}.`
  );
}

function sideOf(
  label: VersionLabel,
  source: AssistantSource,
  commit: string
): Side {
  const state =
    label.components.find(
      (c) =>
        c.component === source.componentKey && c.commit === source.commitSha
    )?.state ?? "commit unknown";
  // The project's own branches: the version has no name, its component does.
  const branch =
    label.branch ?? (state === "branch head" ? source.ref : undefined);
  const read =
    state === "commit unknown" || state === "never deployed"
      ? `${state}: read the head of branch "${source.ref}"`
      : state;
  return {
    ...(label.environment && { environment: label.environment }),
    ...(branch && { branch }),
    commit,
    state:
      label.environment || branch
        ? read
        : `${read} (the question's own version)`,
  };
}

/**
 * An environment can have several deploy targets of a component, and only one
 * is compared: names the others, unless they are at the same commit.
 */
function targetsNote(
  side: "from" | "to",
  label: VersionLabel,
  component: string,
  compared: string
): string | undefined {
  const targets = label.components.filter((c) => c.component === component);
  // A build may have recorded a short hash of the compared commit.
  const others = new Set(
    targets.flatMap(({ commit }) =>
      commit && !compared.startsWith(commit) ? [commit] : []
    )
  );
  const unread = targets.filter((c) => c.commit === null);
  if (others.size === 0 && unread.length === 0) return;
  const left = [...others];
  if (unread.length > 0) {
    const reasons = new Set(unread.map((c) => c.unavailable ?? c.state));
    left.push(
      `${unread.length} target${unread.length > 1 ? "s" : ""} that could not be read (${[...reasons].join(", ")})`
    );
  }
  return `${side}: component "${component}" has several deploy targets in this version. Compared: ${compared}. Not compared: ${left.join(", ")}.`;
}

/** A build may have recorded a short hash. */
const fullHash = async (
  auth: BitbucketAuth,
  repo: string,
  commit: string
): Promise<string> =>
  FULL_HASH.test(commit) ? commit : (await getCommit(auth, repo, commit)).hash;

// The list of the whole comparison, 500 files a request.
const MAX_SEARCHED_FILES = 5000;
// Like git, Bitbucket stops looking for edited renames when there are too many
// pairs of an added and a removed file. Measured on one repository: all found
// at 3,137 x 122 pairs, a third at 5,182 x 2,108.
const MAX_RENAME_PAIRS = 380_000;

/**
 * The changed files under `path`. Bitbucket filters by one file only, so a
 * folder is picked out of the unfiltered list; `cut` says that this list
 * stopped at its limit. Filtered by a file, a rename is only an added or a
 * removed file: its other names, any of which may be a withheld one, are
 * looked up in the unfiltered list. When that list is cut, or too large for
 * Bitbucket to find every rename, an added or removed file without another
 * name there may still have one: it is `unchecked`.
 */
async function changedFiles(
  auth: BitbucketAuth,
  repo: string,
  target: { from: string; to: string },
  path: string | undefined
): Promise<{
  stat: BitbucketDiffstatEntry[];
  unchecked: Set<string>;
  otherNames: Map<string, Set<string>>;
  cut: boolean;
}> {
  const unchecked = new Set<string>();
  const otherNames = new Map<string, Set<string>>();
  const stat = await getDiffstat(auth, repo, target, path ? { path } : {});
  const halfRename = (e: BitbucketDiffstatEntry) =>
    !e.oldPath && (e.status === "added" || e.status === "removed");
  if (!path) {
    const cut = stat.length >= MAX_DIFFSTAT_FILES;
    return { stat, unchecked, otherNames, cut };
  }
  if (stat.length > 0 && !stat.some(halfRename)) {
    return { stat, unchecked, otherNames, cut: false };
  }
  const all = await getDiffstat(auth, repo, target, {
    limit: MAX_SEARCHED_FILES,
  });
  const cut = all.length >= MAX_SEARCHED_FILES;
  const folder = `${path.replace(/\/+$/, "")}/`;
  const isFile = stat.length > 0;
  const found = isFile
    ? stat
    : all.filter(
        (e) => e.path.startsWith(folder) || e.oldPath?.startsWith(folder)
      );
  // One path can be the new name of one file and the old name of another.
  const addName = (of: string, name: string) =>
    otherNames.set(of, (otherNames.get(of) ?? new Set()).add(name));
  for (const { path: to, oldPath } of all) {
    if (!oldPath) continue;
    addName(to, oldPath);
    addName(oldPath, to);
  }
  const sides = (status: string) =>
    all.filter((e) => e.status === status || e.oldPath).length;
  if (cut || sides("added") * sides("removed") > MAX_RENAME_PAIRS) {
    for (const entry of found) {
      if (halfRename(entry) && !otherNames.has(entry.path)) {
        unchecked.add(entry.path);
      }
    }
  }
  return { stat: found, unchecked, otherNames, cut: cut && !isFile };
}

/** The patch of these files: of the first `asked`, as many as fit a request. */
async function diffOf(
  auth: BitbucketAuth,
  repo: string,
  target: { from: string; to: string },
  stat: BitbucketDiffstatEntry[]
): Promise<{ text: string; truncated: boolean; asked: number }> {
  const names = stat.map((e) => (e.oldPath ? [e.path, e.oldPath] : [e.path]));
  const asked = diffPathsThatFit(names);
  // Without a path, Bitbucket would answer with the whole comparison.
  if (asked === 0) return { text: "", truncated: false, asked };
  const paths = names.slice(0, asked).flat();
  return { ...(await getDiff(auth, repo, target, { paths })), asked };
}

/** What the file list or the patch leaves out, for the model to act on. */
function filesNote(
  found: number,
  files: CommitFile[],
  path: string | undefined,
  cut: boolean
): string | undefined {
  if (cut && path) {
    return `Only the first ${MAX_SEARCHED_FILES} changed files of the whole comparison were searched. If the path is a file, it does not differ; if it is a folder, its list may be incomplete: pass the path of one file in it.`;
  }
  if (found === 0 && path) {
    return "Nothing differs under this path, or neither version has it.";
  }
  if (cut) {
    return `Only the first ${MAX_DIFFSTAT_FILES} changed files were read, so the list may be incomplete. Pass path to compare one folder or file.`;
  }
  // One file cut at its cap: a path cannot narrow it further.
  if (found > 1 && (found > files.length || files.some((f) => f.truncated))) {
    return "Some files or patches are left out. Pass path to compare one folder or file.";
  }
}

export async function compareCodeTool(
  versions: ProjectVersions,
  input: {
    component: string | null;
    from: VersionInput;
    to: VersionInput;
    path: string | null;
  }
): Promise<ToolResult<Comparison>> {
  if (!namesVersion(input.from) && !namesVersion(input.to)) {
    return fail(
      "Name at least one side: an environment or a branch in from_environment, from_branch, to_environment or to_branch."
    );
  }
  const [from, to] = await Promise.all([
    versions.sources(input.from),
    versions.sources(input.to),
  ]);
  if (!from.ok) return fail(`from: ${from.error}`);
  if (!to.ok) return fail(`to: ${to.error}`);

  // Every component of either version, so one missing on a side is named.
  const keys = [from, to].flatMap(({ label }) =>
    label.components.map((c) => c.component)
  );
  const picked = pickComponent(
    [...new Set(keys)].map((componentKey) => ({ componentKey })),
    input.component,
    input.path
  );
  if ("error" in picked) return fail(picked.error);
  const component = picked.source.componentKey;
  const path = picked.rel || undefined;
  const fromSource = sourceIn(from, component);
  if (typeof fromSource === "string") {
    return fail(`from: ${fromSource}`, { component });
  }
  const toSource = sourceIn(to, component);
  if (typeof toSource === "string") {
    return fail(`to: ${toSource}`, { component });
  }
  const repo = toSource.repoFullName;
  if (fromSource.repoFullName.toLowerCase() !== repo.toLowerCase()) {
    return fail(
      `Component "${component}" comes from different repositories in the two versions, so they cannot be compared.`,
      { component }
    );
  }

  const targetNotes = (commits: { from: string; to: string }) =>
    [
      targetsNote("from", from.label, component, commits.from),
      targetsNote("to", to.label, component, commits.to),
    ].filter((note) => note !== undefined);
  /** `same`: the compared commits hold the same files. */
  const result = (
    commits: { from: string; to: string },
    changes: Pick<
      Comparison,
      "totalFiles" | "files" | "omittedFiles" | "patch"
    > & {
      same: boolean;
      notes: string[];
      withheld: number;
    }
  ): ToolResult<Comparison> => {
    const { withheld, same, totalFiles, notes: fileNotes, ...rest } = changes;
    const partial = targetNotes(commits);
    const notes = [
      ...partial,
      ...(same && partial.length > 0
        ? ["The two compared commits have the same files."]
        : []),
      ...fileNotes,
    ];
    return {
      ok: true,
      data: {
        component,
        from: sideOf(from.label, fromSource, commits.from),
        to: sideOf(to.label, toSource, commits.to),
        // Never of a version of which only a part was compared.
        identical: same && partial.length === 0,
        ...(partial.length === 0 && totalFiles !== undefined && { totalFiles }),
        ...rest,
        ...(notes.length > 0 && { note: notes.join(" ") }),
      },
      meta: { component, ...commits, withheld },
    };
  };
  const sameCommit = (commit: string) =>
    result(
      { from: commit, to: commit },
      {
        same: true,
        totalFiles: 0,
        files: [],
        patch: "",
        notes: [],
        withheld: 0,
      }
    );

  // `sources` returns only components read at a commit.
  const fromCommit = fromSource.commitSha ?? fromSource.ref;
  const toCommit = toSource.commitSha ?? toSource.ref;
  if (fromCommit === toCommit && FULL_HASH.test(toCommit)) {
    return sameCommit(toCommit);
  }
  return withAuth(
    toSource,
    `Comparison of ${component}`,
    { component },
    async (auth) => {
      const resolving = fullHash(auth, repo, fromCommit);
      const [fromHash, toHash] = await Promise.all([
        resolving,
        fromCommit === toCommit ? resolving : fullHash(auth, repo, toCommit),
      ]);
      if (fromHash === toHash) return sameCommit(toHash);
      const target = { from: fromHash, to: toHash };
      const changes = changedFiles(auth, repo, target, path);
      const [{ stat, unchecked, otherNames, cut }, diff] = await Promise.all([
        changes,
        path
          ? changes.then((c) => diffOf(auth, repo, target, c.stat))
          : getDiff(auth, repo, target).then((d) => ({
              ...d,
              asked: Infinity,
            })),
      ]);
      const {
        files: listed,
        patch,
        withheld,
      } = buildPatch(
        component,
        stat.slice(0, MAX_COMMIT_FILES),
        diff,
        unchecked,
        otherNames
      );
      const files = listed.map((file, i) =>
        i < diff.asked || file.withheld
          ? file
          : { ...file, truncated: true as const }
      );
      const omittedFiles = stat.length - files.length;
      const notes = [
        unchecked.size > 0 &&
          `${unchecked.size} added or removed file${unchecked.size > 1 ? "s are" : " is"} withheld: the whole comparison has too many changed files to check whether a file was renamed from or to a path that may hold secrets.`,
        filesNote(stat.length, files, path, cut),
      ].filter((note) => typeof note === "string");
      return result(target, {
        // Two commits can hold the same files; an unknown path has none.
        same: stat.length === 0 && !path,
        ...(!cut && { totalFiles: stat.length }),
        files,
        ...(omittedFiles > 0 && { omittedFiles }),
        notes,
        patch,
        withheld,
      });
    }
  );
}
