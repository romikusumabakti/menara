import { isBitbucketBranchName } from "@/lib/ci/forges/bitbucket";
import { errorSummary } from "@/lib/error-summary";
import { type Snapshot, SnapshotUnavailableError } from "./snapshot";
import type { AssistantSource, ProjectEnvironment } from "./sources";
import type { PromptSource } from "./system-prompt";
import type { SnapshotRef } from "./tools/code";

/**
 * The versions of one project's code a question may read: its own, another
 * environment of the same project, or a branch of the project's component
 * repositories. The caller has checked that the user sees the project;
 * nothing here looks outside it.
 */

/** At most one is set; neither names the question's own version. */
export type VersionInput = {
  environment?: string | null;
  branch?: string | null;
};

/** Versions of one project whose snapshots a question may open. */
export const MAX_VERSIONS = 4;

type ComponentState =
  "deployed" | "commit unknown" | "never deployed" | "branch head" | "missing";

/** The version a result was read from. */
export type VersionLabel = {
  environment?: string;
  branch?: string;
  components: {
    component: string;
    commit: string | null;
    /**
     * "missing": the branch was not found, or the connection's token cannot
     * see the repository (Bitbucket answers 404 to both).
     */
    state: ComponentState;
    /** Why the component could not be read (never set on a missing one). */
    unavailable?: string;
  }[];
};

export type VersionResult<T> =
  { ok: true; value: T; label: VersionLabel } | { ok: false; error: string };

export type VersionDeps = {
  /** The project's own environments. */
  loadEnvironments: (projectId: string) => Promise<ProjectEnvironment[]>;
  /** The running sources of an environment. */
  resolveSources: (environmentId: string) => Promise<AssistantSource[]>;
  /** The project's components at their branches. */
  resolveProjectSources: (projectId: string) => Promise<AssistantSource[]>;
  /** The head commit of the source's branch (`ref`). */
  branchHead: (source: AssistantSource) => Promise<string>;
  ensureSnapshot: (source: AssistantSource) => Promise<Snapshot>;
};

type OpenedSources = { prompt: PromptSource[]; snaps: SnapshotRef[] };

export type VersionOptions = {
  /** What the question's own version is: the project's branches or an environment. */
  ownKind: "branches" | "environment";
  /**
   * The environment the question is pinned to: naming it reads the own
   * version. Only with `opened`.
   */
  ownEnvironmentId?: string;
  /** The own snapshots, when they were opened (and saved) up front. */
  opened?: OpenedSources;
  /** The project's sources saved before an approval pause: they still count. */
  stored?: AssistantSource[];
};

export type ProjectVersions = {
  /**
   * The version's readable sources, each at its commit, without opening a
   * snapshot (it takes no slot of MAX_VERSIONS).
   */
  sources(v: VersionInput): Promise<VersionResult<AssistantSource[]>>;
  /** The version's snapshots, opened once per question. */
  snapshots(v: VersionInput): Promise<VersionResult<SnapshotRef[]>>;
};

const given = (value: string | null | undefined) => value?.trim() || null;

/** The version a call names, as given; null for the question's own (or both). */
export function versionName(v: VersionInput): string | null {
  const environment = given(v.environment);
  const branch = given(v.branch);
  return environment && branch ? null : (environment ?? branch);
}

export const namesVersion = (v: VersionInput): boolean =>
  given(v.environment) !== null || given(v.branch) !== null;

/** Why `component` cannot be read in the version, if the label says so. */
export function componentUnavailable(
  label: VersionLabel,
  component: string
): string | null {
  const entries = label.components.filter((c) => c.component === component);
  const [first] = entries;
  if (!first || entries.some((c) => c.state !== "missing" && !c.unavailable)) {
    return null;
  }
  if (!first.unavailable) {
    return `Branch "${label.branch}" of component "${component}" was not found, or its repository cannot be read with the connection's token.`;
  }
  const where = label.environment
    ? `environment ${label.environment}`
    : label.branch
      ? `branch "${label.branch}"`
      : "the question's own version";
  return `Component "${component}" could not be read in ${where}: ${first.unavailable}.`;
}

/** The stable reason a source could not be read; an unexpected error is logged. */
function unavailableReason(source: AssistantSource, error: unknown): string {
  if (error instanceof SnapshotUnavailableError) return error.reason;
  console.error(
    `[assistant] snapshot of ${source.repoFullName}@${source.ref} failed`,
    error
  );
  return "download-failed";
}

/**
 * Downloads (or finds in the cache) the snapshot of each source, in
 * parallel, keeping their order: the prompt line of each (with the commit
 * read, or why it is unavailable) and the snapshots the tools may read.
 */
export async function snapshotSources(
  sources: AssistantSource[],
  ensureSnapshot: VersionDeps["ensureSnapshot"]
): Promise<OpenedSources> {
  // Downloads run in parallel; the order of the sources is kept.
  type Outcome =
    | { source: AssistantSource; snap: Snapshot }
    | { source: AssistantSource; reason: string };
  const outcomes = await Promise.all(
    sources.map(async (source): Promise<Outcome> => {
      try {
        return { source, snap: await ensureSnapshot(source) };
      } catch (error) {
        return { source, reason: unavailableReason(source, error) };
      }
    })
  );
  const prompt: PromptSource[] = [];
  const snaps: SnapshotRef[] = [];
  for (const outcome of outcomes) {
    const { source } = outcome;
    if ("snap" in outcome) {
      prompt.push({ ...source, commitSha: outcome.snap.commitSha });
      snaps.push({
        componentKey: source.componentKey,
        dir: outcome.snap.dir,
        commitSha: outcome.snap.commitSha,
      });
    } else {
      prompt.push({ ...source, unavailableReason: outcome.reason });
    }
  }
  return { prompt, snaps };
}

/** A source as stored on the answer: unavailable ones keep a null commit. */
export function storedSource({
  unavailableReason,
  ...source
}: PromptSource): AssistantSource {
  return unavailableReason ? { ...source, commitSha: null } : source;
}

/**
 * The cached promise for `key`, else a new one from `load`. A rejected
 * promise, or a result `keep` declines, is dropped, so a transient failure
 * can be retried in the turn.
 */
export function memoised<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
  keep: (value: T) => boolean = () => true
): Promise<T> {
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = load();
  cache.set(key, pending);
  const drop = () => {
    if (cache.get(key) === pending) cache.delete(key);
  };
  pending.then((value) => {
    if (!keep(value)) drop();
  }, drop);
  return pending;
}

type StoredVersion = NonNullable<AssistantSource["version"]>;

const OWN = "own";
const versionKey = (version: StoredVersion | undefined): string => {
  if (!version) return OWN;
  return version.kind === "environment"
    ? `environment:${version.slug}`
    : `branch:${version.name}`;
};

/**
 * Adds a source to the answer's list. One already there (same project,
 * version, component and commit) is not repeated: it only becomes opened. A
 * read that failed never replaces a commit that was read.
 */
function addSource(
  list: AssistantSource[],
  source: AssistantSource
): AssistantSource[] {
  const index = list.findIndex(
    (s) =>
      s.projectKey === source.projectKey &&
      versionKey(s.version) === versionKey(source.version) &&
      s.componentKey === source.componentKey &&
      s.repoFullName === source.repoFullName &&
      (s.commitSha === source.commitSha ||
        s.commitSha === null ||
        source.commitSha === null)
  );
  const known = list[index];
  if (!known) return [...list, source];
  const merged = {
    ...(source.commitSha === null ? known : source),
    ...((known.opened || source.opened) && { opened: true as const }),
  };
  return list.with(index, merged);
}

/**
 * The sources saved on one answer. Writes are chained, so they run one at a
 * time and each extends the last list written. Sources join the list only
 * once their write succeeded: a failed write fails its own read, and the
 * retried read adds them again without a duplicate.
 */
export function sourceLog(
  initial: AssistantSource[],
  save?: (sources: AssistantSource[]) => Promise<void>
): (used: AssistantSource[]) => Promise<void> {
  let saved = initial;
  let saving: Promise<void> = Promise.resolve();
  return (used) => {
    const write = saving
      .catch(() => {})
      .then(async () => {
        const next = used.reduce(addSource, saved);
        await save?.(next);
        saved = next;
      });
    saving = write;
    return write;
  };
}

/** One component of a version as it was resolved. */
type Component = {
  /** With `commitSha` set, unless the component is missing or unavailable. */
  source: PromptSource;
  state: ComponentState;
};

const readable = ({ source, state }: Component) =>
  state !== "missing" && !source.unavailableReason;

function labelOf(
  version: StoredVersion | undefined,
  components: Component[]
): VersionLabel {
  return {
    ...(version?.kind === "environment" && { environment: version.slug }),
    ...(version?.kind === "branch" && { branch: version.name }),
    components: components.map(({ source, state }) => ({
      component: source.componentKey,
      commit: source.commitSha,
      state,
      ...(source.unavailableReason && {
        unavailable: source.unavailableReason,
      }),
    })),
  };
}

/** An environment's three states, as lib/running-sources describes them. */
function environmentState(source: AssistantSource): ComponentState {
  if (!source.deployed) return "never deployed";
  // A running commit is its own ref; else the ref is the source branch.
  return source.commitSha !== null && source.ref === source.commitSha
    ? "deployed"
    : "commit unknown";
}

type Named = { version: StoredVersion; components: Component[] };
type Resolved = ({ ok: true } & Named) | { ok: false; error: string };

/**
 * The versions of one project for one question (or one MCP call). Each is
 * resolved, and its snapshots opened, once however many calls name it. One
 * none of whose components could be read is tried again by the next call; a
 * component that failed beside others stays unavailable. `onUsed` receives the
 * sources of every version used, for the answer's list, and a read waits for
 * it.
 */
export function projectVersions(
  project: { id: string; key: string },
  own: () => Promise<AssistantSource[]>,
  deps: VersionDeps,
  onUsed: (sources: AssistantSource[]) => Promise<void>,
  opts: VersionOptions
): ProjectVersions {
  const resolvedOf = new Map<string, Promise<Resolved>>();
  const sourcesOf = new Map<
    string,
    Promise<VersionResult<AssistantSource[]>>
  >();
  const snapshotsOf = new Map<string, Promise<VersionResult<SnapshotRef[]>>>();
  const headOf = new Map<string, Promise<string>>();
  let ownOpened = opts.opened;

  // The versions opened or being opened: a slot is taken before the download
  // starts, so parallel calls cannot pass the limit together.
  const slots = new Set<string>();
  if (ownOpened && ownOpened.snaps.length > 0) slots.add(OWN);
  for (const { version, opened } of opts.stored ?? []) {
    if (opened) slots.add(versionKey(version));
  }
  // The opens in flight; each settles (never rejects) after it gave its slot
  // back, if it did.
  const opening = new Set<Promise<void>>();
  const limit = {
    ok: false as const,
    error: `This question already opened ${MAX_VERSIONS} versions of project ${project.key}'s code, and it can open at most ${MAX_VERSIONS} versions. Keep to those; list_commits still works for others.`,
  };
  const full = (key: string) => slots.size >= MAX_VERSIONS && !slots.has(key);

  /**
   * Runs `open` in a slot, given back when nothing was opened. When every
   * slot is taken, one in flight may still be given back: the refusal waits
   * for those. An open in flight never waits for a slot itself.
   */
  async function inSlot(
    key: string,
    open: () => Promise<VersionResult<SnapshotRef[]>>
  ): Promise<VersionResult<SnapshotRef[]>> {
    while (full(key)) {
      if (opening.size === 0) return limit;
      await Promise.race(opening);
    }
    // No await since the check above: the slot is taken at once.
    const taken = !slots.has(key);
    slots.add(key);
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    opening.add(settled);
    let opened = false;
    try {
      const result = await open();
      opened = result.ok && result.value.length > 0;
      return result;
    } finally {
      if (taken && !opened) slots.delete(key);
      opening.delete(settled);
      settle();
    }
  }

  /** Each source at its commit: the head of its branch where none is known. */
  const atCommits = (
    sources: AssistantSource[],
    stateOf: (source: AssistantSource) => ComponentState,
    namedBranch = false
  ): Promise<Component[]> =>
    Promise.all(
      sources.map(async (source): Promise<Component> => {
        const state = stateOf(source);
        if (source.commitSha !== null) return { source, state };
        try {
          const commitSha = await memoised(
            headOf,
            JSON.stringify([
              source.ciConnectionId,
              source.repoFullName,
              source.ref,
            ]),
            () => deps.branchHead(source)
          );
          return { source: { ...source, commitSha }, state };
        } catch (error) {
          const reason = unavailableReason(source, error);
          return namedBranch && reason === "branch-not-found"
            ? { source, state: "missing" }
            : { source: { ...source, unavailableReason: reason }, state };
        }
      })
    );

  // Only this project's environments are ever looked at, so another
  // project's slug is refused with the words of an unknown one.
  const environmentsOf = new Map<string, Promise<ProjectEnvironment[]>>();
  const loadEnvironments = () =>
    memoised(environmentsOf, project.id, () =>
      deps.loadEnvironments(project.id)
    );
  const noSources = (slug: string) => ({
    ok: false as const,
    error: `Environment ${slug} has no component with source code.`,
  });

  async function resolveEnvironment(name: string): Promise<Resolved> {
    const environments = await loadEnvironments();
    const environment = environments.find((e) => e.slug === name);
    if (!environment) {
      const list = environments.map((e) => `${e.slug} (${e.name})`).join(", ");
      return {
        ok: false,
        error: `Unknown environment for project ${project.key}. ${list ? `Its environments: ${list}.` : "It has no environments."}`,
      };
    }
    const sources = await deps.resolveSources(environment.id);
    if (sources.length === 0) return noSources(environment.slug);
    return {
      ok: true,
      version: {
        kind: "environment",
        slug: environment.slug,
        name: environment.name,
      },
      components: await atCommits(sources, environmentState),
    };
  }

  async function resolveBranch(name: string): Promise<Resolved> {
    // Only the branch comes from the caller, never the repository.
    const sources = (await deps.resolveProjectSources(project.id)).map(
      (source) => ({
        ...source,
        ref: name,
        commitSha: null,
        deployed: false,
        deployedAt: null,
      })
    );
    const components = await atCommits(sources, () => "branch head", true);
    if (components.every((c) => c.state === "missing")) {
      return {
        ok: false,
        error: `Branch "${name}" was not found in project ${project.key}, or its repositories cannot be read with the connection's token.`,
      };
    }
    return { ok: true, version: { kind: "branch", name }, components };
  }

  /** The version a call names, by its key; null is the question's own. */
  type Wanted = {
    key: string;
    /** The environment's slug, when one is named. */
    slug?: string;
    resolve: () => Promise<Resolved>;
  } | null;
  function wanted(v: VersionInput): Wanted | { error: string } {
    const environment = given(v.environment);
    const branch = given(v.branch);
    if (environment && branch) {
      return { error: "Give environment or branch, not both." };
    }
    if (environment) {
      // list_environments names one "PROJECTKEY/slug": this project's key is
      // dropped, any other stays and is unknown.
      const lower = environment.toLowerCase();
      const prefix = `${project.key.toLowerCase()}/`;
      const slug = lower.startsWith(prefix)
        ? lower.slice(prefix.length)
        : lower;
      return {
        key: `environment:${slug}`,
        slug,
        resolve: () => resolveEnvironment(slug),
      };
    }
    if (branch) {
      if (!isBitbucketBranchName(branch)) {
        return { error: "Invalid branch name." };
      }
      return { key: `branch:${branch}`, resolve: () => resolveBranch(branch) };
    }
    return null;
  }
  const isOk = (result: { ok: boolean }) => result.ok;
  const resolve = ({ key, resolve: load }: NonNullable<Wanted>) =>
    memoised(resolvedOf, key, load, isOk);

  /** No component could be read: why, for each. */
  const unreadable = (
    version: StoredVersion | undefined,
    components: Component[]
  ) => {
    const what = !version
      ? "The question's own version"
      : version.kind === "environment"
        ? `Environment ${version.slug}`
        : `Branch "${version.name}"`;
    const reasons = components.map(
      ({ source, state }) =>
        `${source.componentKey}: ${source.unavailableReason ?? state}`
    );
    return {
      ok: false as const,
      error: `${what} of project ${project.key} could not be read: ${reasons.join("; ")}.`,
    };
  };

  /** The entries of a named version for the answer's list. */
  const used = (
    { version, components }: Named,
    isOpened: (component: Component) => boolean
  ): AssistantSource[] =>
    components
      .filter((c) => c.state !== "missing")
      .map((c) => ({
        ...storedSource(c.source),
        version,
        ...(isOpened(c) && { opened: true as const }),
      }));

  const ownState = (source: AssistantSource): ComponentState =>
    opts.ownKind === "branches" ? "branch head" : environmentState(source);
  const ownComponents = (prompt: PromptSource[]): Component[] =>
    prompt.map((source) => ({ source, state: ownState(source) }));

  /** The pinned environment's slug; a failed lookup only leaves it unnamed. */
  async function ownSlug(): Promise<string | undefined> {
    const { ownEnvironmentId } = opts;
    if (!ownEnvironmentId) return;
    try {
      const environments = await loadEnvironments();
      return environments.find((e) => e.id === ownEnvironmentId)?.slug;
    } catch (error) {
      console.error(
        `[assistant] environment lookup for a label failed: ${errorSummary(error)}`
      );
    }
  }

  async function ownSources(): Promise<VersionResult<AssistantSource[]>> {
    // Once its snapshots were read, the commits they hold (saved already).
    const components = ownOpened
      ? ownComponents(ownOpened.prompt)
      : await atCommits(await own(), ownState);
    const value = components.filter(readable).map((c) => c.source);
    if (components.length > 0 && value.length === 0) {
      return unreadable(undefined, components);
    }
    if (!ownOpened) {
      await onUsed(components.map((c) => storedSource(c.source)));
    }
    const environment = await ownSlug();
    return {
      ok: true,
      value,
      label: {
        ...(environment && { environment }),
        ...labelOf(undefined, components),
      },
    };
  }

  async function ownSnapshots(): Promise<VersionResult<SnapshotRef[]>> {
    let opened = ownOpened;
    if (!opened) {
      opened = await snapshotSources(await own(), deps.ensureSnapshot);
      await onUsed(
        opened.prompt.map((source) => ({
          ...storedSource(source),
          ...(!source.unavailableReason && { opened: true as const }),
        }))
      );
      ownOpened = opened;
    }
    return {
      ok: true,
      value: opened.snaps,
      label: labelOf(undefined, ownComponents(opened.prompt)),
    };
  }

  /**
   * The own version when the call names the pinned environment: what was read
   * up front, its label naming the environment; null for any other version.
   */
  async function pinnedByName<T>(
    want: NonNullable<Wanted>,
    read: () => Promise<VersionResult<T[]>>
  ): Promise<VersionResult<T[]> | null> {
    const { opened, ownEnvironmentId } = opts;
    if (!want.slug || !opened || !ownEnvironmentId) return null;
    const environment = (await loadEnvironments()).find(
      (e) => e.slug === want.slug
    );
    if (environment?.id !== ownEnvironmentId) return null;
    const { slug, name } = environment;
    if (opened.prompt.length === 0) return noSources(slug);
    if (opened.snaps.length === 0) {
      return unreadable(
        { kind: "environment", slug, name },
        ownComponents(opened.prompt)
      );
    }
    const result = await read();
    return result.ok
      ? { ...result, label: { environment: slug, ...result.label } }
      : result;
  }

  async function namedSources(
    want: NonNullable<Wanted>
  ): Promise<VersionResult<AssistantSource[]>> {
    const resolved = await resolve(want);
    if (!resolved.ok) return resolved;
    const { version, components } = resolved;
    const value = components.filter(readable).map((c) => c.source);
    if (value.length === 0) {
      resolvedOf.delete(want.key);
      return unreadable(version, components);
    }
    await onUsed(used(resolved, () => false));
    return { ok: true, value, label: labelOf(version, components) };
  }

  async function namedSnapshots(
    want: NonNullable<Wanted>
  ): Promise<VersionResult<SnapshotRef[]>> {
    // Spares the requests of a refusal that is already certain.
    if (full(want.key) && opening.size === 0) return limit;
    const resolved = await resolve(want);
    if (!resolved.ok) return resolved;
    return inSlot(want.key, async () => {
      const { version } = resolved;
      const { prompt, snaps } = await snapshotSources(
        resolved.components.filter(readable).map((c) => c.source),
        deps.ensureSnapshot
      );
      // The prompt lines are in the order of the readable components.
      const lines = prompt.values();
      const components = resolved.components.map((c) =>
        readable(c) ? { ...c, source: lines.next().value ?? c.source } : c
      );
      if (snaps.length === 0) {
        resolvedOf.delete(want.key);
        return unreadable(version, components);
      }
      await onUsed(used({ version, components }, readable));
      return { ok: true, value: snaps, label: labelOf(version, components) };
    });
  }

  return {
    sources: async (v) => {
      const want = wanted(v);
      if (want && "error" in want) return { ok: false, error: want.error };
      if (!want) return ownSources();
      return (
        (await pinnedByName(want, ownSources)) ??
        memoised(sourcesOf, want.key, () => namedSources(want), isOk)
      );
    },
    snapshots: async (v) => {
      const want = wanted(v);
      if (want && "error" in want) return { ok: false, error: want.error };
      const openOwn = () =>
        memoised(
          snapshotsOf,
          OWN,
          // Opened up front: there is nothing left to take a slot for.
          () => (ownOpened ? ownSnapshots() : inSlot(OWN, ownSnapshots)),
          isOk
        );
      if (!want) return openOwn();
      return (
        (await pinnedByName(want, openOwn)) ??
        memoised(snapshotsOf, want.key, () => namedSnapshots(want), isOk)
      );
    },
  };
}
