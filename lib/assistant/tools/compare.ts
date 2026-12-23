import {
  type BitbucketAuth,
  type BitbucketDiffstatEntry,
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
  return {
    ...(label.environment && { environment: label.environment }),
    ...(branch && { branch }),
    commit,
    state:
      state === "commit unknown" || state === "never deployed"
        ? `${state}: read the head of branch "${source.ref}"`
        : state,
  };
}

/** A build may have recorded a short hash. */
const fullHash = async (
  auth: BitbucketAuth,
  repo: string,
  commit: string
): Promise<string> =>
  FULL_HASH.test(commit) ? commit : (await getCommit(auth, repo, commit)).hash;

/**
 * The changed files under `path`. Filtered by a path, a rename is only an
 * added or a removed file: its other name, which may be a withheld one, is
 * looked up in the unfiltered list.
 */
async function changedFiles(
  auth: BitbucketAuth,
  repo: string,
  target: { from: string; to: string },
  path: string | undefined
): Promise<BitbucketDiffstatEntry[]> {
  if (!path) return getDiffstat(auth, repo, target, {});
  const stat = await getDiffstat(auth, repo, target, { path });
  if (!stat.some((e) => e.status === "added" || e.status === "removed")) {
    return stat;
  }
  const otherName = new Map<string, string>();
  for (const { path: to, oldPath } of await getDiffstat(auth, repo, target)) {
    if (!oldPath) continue;
    otherName.set(to, oldPath);
    otherName.set(oldPath, to);
  }
  return stat.map((entry) => {
    const oldPath = entry.oldPath ?? otherName.get(entry.path);
    return oldPath ? { ...entry, oldPath } : entry;
  });
}

/** What the result leaves out, if anything, for the model to act on. */
function noteOf(
  found: number,
  files: CommitFile[],
  path: string | undefined
): string | undefined {
  if (found === 0 && path) {
    return "Nothing differs under this path, or neither version has it.";
  }
  if (found >= MAX_DIFFSTAT_FILES) {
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

  const result = (
    commits: { from: string; to: string },
    changes: Pick<Comparison, "files" | "omittedFiles" | "note" | "patch"> & {
      identical: boolean;
      withheld: number;
    }
  ): ToolResult<Comparison> => {
    const { withheld, identical, ...rest } = changes;
    return {
      ok: true,
      data: {
        component,
        from: sideOf(from.label, fromSource, commits.from),
        to: sideOf(to.label, toSource, commits.to),
        identical,
        ...rest,
      },
      meta: { component, ...commits, withheld },
    };
  };
  const same = (commit: string) =>
    result(
      { from: commit, to: commit },
      { identical: true, files: [], patch: "", withheld: 0 }
    );

  // `sources` returns only components read at a commit.
  const fromCommit = fromSource.commitSha ?? fromSource.ref;
  const toCommit = toSource.commitSha ?? toSource.ref;
  if (fromCommit === toCommit && FULL_HASH.test(toCommit)) {
    return same(toCommit);
  }
  return withAuth(
    toSource,
    `Comparison of ${component}`,
    { component },
    async (auth) => {
      const [fromHash, toHash] = await Promise.all([
        fullHash(auth, repo, fromCommit),
        fullHash(auth, repo, toCommit),
      ]);
      if (fromHash === toHash) return same(toHash);
      const target = { from: fromHash, to: toHash };
      const [stat, diff] = await Promise.all([
        changedFiles(auth, repo, target, path),
        getDiff(auth, repo, target, path ? { path } : {}),
      ]);
      const { files, patch, withheld } = buildPatch(
        component,
        stat.slice(0, MAX_COMMIT_FILES),
        diff
      );
      const omittedFiles = stat.length - files.length;
      const note = noteOf(stat.length, files, path);
      return result(target, {
        // Two commits can hold the same files; an unknown path has none.
        identical: stat.length === 0 && !path,
        files,
        ...(omittedFiles > 0 && { omittedFiles }),
        ...(note && { note }),
        patch,
        withheld,
      });
    }
  );
}
