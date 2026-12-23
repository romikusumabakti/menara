import { describe, expect, it, vi } from "vitest";
import {
  type AutoSourceDeps,
  projectAccess,
} from "@/lib/assistant/auto-context";
import {
  type Snapshot,
  SnapshotUnavailableError,
} from "@/lib/assistant/snapshot";
import type { AssistantSource } from "@/lib/assistant/sources";
import {
  MAX_VERSIONS,
  projectVersions,
  type VersionDeps,
  type VersionOptions,
} from "@/lib/assistant/versions";

const ACME = { id: "p-acme", key: "ACME" };
const sha = (c: string) => c.repeat(40);

const API: AssistantSource = {
  componentKey: "api",
  repoFullName: "acme/api",
  ciConnectionId: "conn-1",
  commitSha: null,
  ref: "main",
  deployed: false,
  deployedAt: null,
};
const WEB: AssistantSource = {
  ...API,
  componentKey: "web",
  repoFullName: "acme/web",
};
const running = (source: AssistantSource, commit: string): AssistantSource => ({
  ...source,
  commitSha: commit,
  ref: commit,
  deployed: true,
  deployedAt: "2026-12-01T00:00:00.000Z",
});

/** The environments of every project: only a project's own may be found. */
const ENVIRONMENTS: Record<
  string,
  { id: string; slug: string; name: string }[]
> = {
  "p-acme": [
    { id: "e-dev", slug: "dev", name: "Development" },
    { id: "e-uat", slug: "uat", name: "UAT" },
    { id: "e-empty", slug: "empty", name: "Empty" },
  ],
  "p-beta": [{ id: "e-beta", slug: "beta-prod", name: "Beta Production" }],
};

const ENVIRONMENT_SOURCES: Record<string, AssistantSource[]> = {
  "e-dev": [running(API, sha("a"))],
  "e-uat": [
    running(API, sha("a")),
    // Deployed, its commit unknown; then never deployed.
    { ...WEB, ref: "release", deployed: true },
    { ...WEB, componentKey: "jobs", ref: "main" },
  ],
  "e-beta": [running(API, sha("9"))],
};

const notFound = () => new SnapshotUnavailableError("branch-not-found");

function setup(
  over: Partial<VersionDeps> = {},
  opts: VersionOptions = { ownKind: "branches" }
) {
  const base = {
    loadEnvironments: vi.fn(async (id: string) => ENVIRONMENTS[id] ?? []),
    resolveSources: vi.fn(async (id: string) => ENVIRONMENT_SOURCES[id] ?? []),
    resolveProjectSources: vi.fn(async (_id: string) => [API, WEB]),
    branchHead: vi.fn(async (source: AssistantSource) => {
      if (source.ref === "api-only" && source.repoFullName !== "acme/api") {
        throw notFound();
      }
      if (source.ref === "nowhere") throw notFound();
      return sha("c");
    }),
    ensureSnapshot: vi.fn(
      async (source: AssistantSource): Promise<Snapshot> => {
        const commitSha = source.commitSha ?? sha("f");
        return {
          dir: `/cache/${source.repoFullName}/${commitSha}`,
          commitSha,
          withheld: 0,
        };
      }
    ),
  };
  // The overrides replace the mocks' behavior, so every call is recorded.
  if (over.branchHead) base.branchHead.mockImplementation(over.branchHead);
  if (over.ensureSnapshot) {
    base.ensureSnapshot.mockImplementation(over.ensureSnapshot);
  }
  if (over.resolveProjectSources) {
    base.resolveProjectSources.mockImplementation(over.resolveProjectSources);
  }
  const deps = base satisfies VersionDeps;
  const used: AssistantSource[][] = [];
  const onUsed = vi.fn(async (sources: AssistantSource[]) => {
    used.push(sources);
  });
  const own = vi.fn(async () => [API, WEB]);
  const versions = projectVersions(ACME, own, deps, onUsed, opts);
  return { deps, used, onUsed, own, versions };
}

const branchLabel = (component: string) => ({
  component,
  commit: sha("c"),
  state: "branch head",
});

/** A question pinned to uat, its one snapshot opened up front. */
const PINNED_UAT: VersionOptions = {
  ownKind: "environment",
  ownEnvironmentId: "e-uat",
  opened: {
    prompt: [running(API, sha("a"))],
    snaps: [{ componentKey: "api", dir: "/own", commitSha: sha("a") }],
  },
};

describe("projectVersions", () => {
  it("reads the pinned environment named explicitly as the own version", async () => {
    const { deps, versions, onUsed } = setup({}, PINNED_UAT);
    const label = {
      environment: "uat",
      components: [{ component: "api", commit: sha("a"), state: "deployed" }],
    };
    for (const environment of ["uat", "ACME/uat"]) {
      expect(await versions.snapshots({ environment })).toEqual({
        ok: true,
        value: [{ componentKey: "api", dir: "/own", commitSha: sha("a") }],
        label,
      });
      expect(await versions.sources({ environment })).toEqual({
        ok: true,
        value: [running(API, sha("a"))],
        label,
      });
    }
    // Unnamed, the label names no environment.
    expect(await versions.snapshots({})).toMatchObject({
      label: { components: label.components },
    });
    // Not resolved again (a deploy may have landed) nor listed twice.
    expect(deps.resolveSources).not.toHaveBeenCalled();
    expect(onUsed).not.toHaveBeenCalled();
    for (const branch of ["b1", "b2", "b3"]) {
      expect((await versions.snapshots({ branch })).ok, branch).toBe(true);
    }
    expect((await versions.snapshots({ environment: "uat" })).ok).toBe(true);
    expect((await versions.snapshots({ branch: "b4" })).ok).toBe(false);
  });

  it("says why the pinned environment could not be read when it is named", async () => {
    const { versions } = setup(
      {},
      {
        ...PINNED_UAT,
        opened: {
          prompt: [
            { ...running(API, sha("a")), unavailableReason: "no-connection" },
          ],
          snaps: [],
        },
      }
    );
    const error = {
      ok: false,
      error:
        "Environment uat of project ACME could not be read: api: no-connection.",
    };
    expect(await versions.snapshots({ environment: "uat" })).toEqual(error);
    expect(await versions.sources({ environment: "uat" })).toEqual(error);
    // It holds no slot, and four others do not change the answer.
    for (const branch of ["b1", "b2", "b3", "b4"]) {
      expect((await versions.snapshots({ branch })).ok, branch).toBe(true);
    }
    expect(await versions.snapshots({ environment: "uat" })).toEqual(error);
  });

  it("says when the pinned environment has no source code", async () => {
    const { versions } = setup(
      {},
      {
        ownKind: "environment",
        ownEnvironmentId: "e-empty",
        opened: { prompt: [], snaps: [] },
      }
    );
    for (const read of [versions.sources, versions.snapshots]) {
      expect(await read({ environment: "empty" })).toEqual({
        ok: false,
        error: "Environment empty has no component with source code.",
      });
    }
  });

  it("waits for a failing open before refusing the one after it", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const opened = new Set<string>();
    let peak = 0;
    const { versions } = setup(
      {
        ensureSnapshot: async (source) => {
          opened.add(source.ref);
          peak = Math.max(peak, opened.size);
          await new Promise((r) => setTimeout(r, 5));
          if (source.ref.startsWith("bad")) {
            opened.delete(source.ref);
            throw new Error("reset");
          }
          return { dir: "/d", commitSha: sha("c"), withheld: 0 };
        },
      },
      PINNED_UAT
    );
    const open = (branches: string[]) =>
      Promise.all(
        branches.map(
          async (branch) => (await versions.snapshots({ branch })).ok
        )
      );
    // All fail: every one gets its own answer.
    expect(await open(["bad1", "bad2", "bad3", "bad4", "bad5"])).toEqual(
      Array(5).fill(false)
    );
    expect(await open(["bad", "b1", "b2", "b3"])).toEqual([
      false,
      true,
      true,
      true,
    ]);
    expect(await open(["b4", "b5"])).toEqual([false, false]);
    // The question's own version holds the fourth slot.
    expect(peak).toBe(MAX_VERSIONS - 1);
    spy.mockRestore();
  });

  it("reads the own version with today's requests when neither is given", async () => {
    const { deps, versions, used } = setup();
    const result = await versions.snapshots({});
    expect(result).toMatchObject({
      ok: true,
      value: [
        { componentKey: "api", commitSha: sha("f") },
        { componentKey: "web", commitSha: sha("f") },
      ],
    });
    expect(deps.ensureSnapshot.mock.calls).toEqual([[API], [WEB]]);
    expect(deps.branchHead).not.toHaveBeenCalled();
    expect(deps.loadEnvironments).not.toHaveBeenCalled();
    expect(used).toEqual([
      [
        { ...API, commitSha: sha("f"), opened: true },
        { ...WEB, commitSha: sha("f"), opened: true },
      ],
    ]);
  });

  it("refuses both inputs before any lookup", async () => {
    const { deps, versions } = setup();
    const both = { environment: "uat", branch: "main" };
    for (const read of [versions.sources(both), versions.snapshots(both)]) {
      expect(await read).toEqual({
        ok: false,
        error: "Give environment or branch, not both.",
      });
    }
    expect(deps.loadEnvironments).not.toHaveBeenCalled();
    expect(deps.branchHead).not.toHaveBeenCalled();
  });

  it("reads an environment's running commits in each of the three states", async () => {
    const { deps, versions, used } = setup();
    const result = await versions.snapshots({ environment: "uat" });
    expect(result).toMatchObject({
      ok: true,
      label: {
        environment: "uat",
        components: [
          { component: "api", commit: sha("a"), state: "deployed" },
          { component: "web", commit: sha("c"), state: "commit unknown" },
          { component: "jobs", commit: sha("c"), state: "never deployed" },
        ],
      },
    });
    expect(deps.resolveSources).toHaveBeenCalledExactlyOnceWith("e-uat");
    expect(deps.loadEnvironments).toHaveBeenCalledExactlyOnceWith("p-acme");
    const version = { kind: "environment", slug: "uat", name: "UAT" };
    expect(used).toEqual([
      [
        { ...running(API, sha("a")), version, opened: true },
        {
          ...WEB,
          ref: "release",
          deployed: true,
          commitSha: sha("c"),
          version,
          opened: true,
        },
        {
          ...WEB,
          componentKey: "jobs",
          commitSha: sha("c"),
          version,
          opened: true,
        },
      ],
    ]);
  });

  it("takes the reference list_environments returns, of this project only", async () => {
    const { deps, versions } = setup();
    expect((await versions.sources({ environment: "ACME/uat" })).ok).toBe(true);
    expect((await versions.sources({ environment: "BETA/uat" })).ok).toBe(
      false
    );
    expect(deps.resolveSources).toHaveBeenCalledExactlyOnceWith("e-uat");
  });

  it("takes an environment's slug in capitals, and lists the slugs for a display name", async () => {
    const { deps, versions } = setup();
    for (const environment of ["UAT", " Uat ", "acme/UAT"]) {
      expect(
        await versions.sources({ environment }),
        environment
      ).toMatchObject({ ok: true, label: { environment: "uat" } });
    }
    expect(deps.resolveSources).toHaveBeenCalledExactlyOnceWith("e-uat");
    for (const environment of ["Development", "DEVELOPMENT"]) {
      const error = {
        ok: false,
        error:
          "Unknown environment for project ACME. Its environments: dev (Development), uat (UAT), empty (Empty).",
      };
      expect(await versions.sources({ environment })).toEqual(error);
      expect(await versions.snapshots({ environment })).toEqual(error);
    }
  });

  it("refuses another project's environment exactly like an unknown one", async () => {
    const { deps, versions } = setup();
    const errors = await Promise.all(
      ["beta-prod", "no-such", "BETA/beta-prod", "e-uat"].flatMap(
        (environment) => [
          versions.sources({ environment }),
          versions.snapshots({ environment }),
        ]
      )
    );
    for (const error of errors) {
      expect(error).toEqual({
        ok: false,
        error:
          "Unknown environment for project ACME. Its environments: dev (Development), uat (UAT), empty (Empty).",
      });
    }
    expect(deps.resolveSources).not.toHaveBeenCalled();
    expect(deps.loadEnvironments.mock.calls.flat()).not.toContain("p-beta");
  });

  it("says when an environment has no source code", async () => {
    const { versions } = setup();
    expect(await versions.sources({ environment: "empty" })).toEqual({
      ok: false,
      error: "Environment empty has no component with source code.",
    });
  });

  it("reads a branch where it exists and names the other components missing", async () => {
    const { deps, versions, used } = setup();
    const result = await versions.snapshots({ branch: "api-only" });
    expect(result).toMatchObject({
      ok: true,
      value: [{ componentKey: "api", commitSha: sha("c") }],
      label: {
        branch: "api-only",
        components: [
          branchLabel("api"),
          { component: "web", commit: null, state: "missing" },
        ],
      },
    });
    expect(deps.ensureSnapshot).toHaveBeenCalledOnce();
    expect(used).toEqual([
      [
        {
          ...API,
          ref: "api-only",
          commitSha: sha("c"),
          version: { kind: "branch", name: "api-only" },
          opened: true,
        },
      ],
    ]);
  });

  it("fails when no component has the branch", async () => {
    const { versions, onUsed } = setup();
    expect(await versions.sources({ branch: "nowhere" })).toEqual({
      ok: false,
      error:
        'Branch "nowhere" was not found in project ACME, or its repositories cannot be read with the connection\'s token.',
    });
    expect(onUsed).not.toHaveBeenCalled();
  });

  it("does not call a component missing when its read failed for another reason", async () => {
    const { versions } = setup({
      branchHead: async (source) => {
        if (source.componentKey === "web") {
          throw new SnapshotUnavailableError("no-connection");
        }
        return sha("c");
      },
    });
    const result = await versions.sources({ branch: "main" });
    expect(result).toMatchObject({
      ok: true,
      value: [{ componentKey: "api" }],
      label: {
        components: [
          branchLabel("api"),
          {
            component: "web",
            commit: null,
            state: "branch head",
            unavailable: "no-connection",
          },
        ],
      },
    });
  });

  it("refuses an invalid branch name before any request", async () => {
    const { deps, versions } = setup();
    for (const branch of ["../x", "a/../b", "a b", ".."]) {
      expect(await versions.snapshots({ branch }), branch).toEqual({
        ok: false,
        error: "Invalid branch name.",
      });
    }
    expect(deps.branchHead).not.toHaveBeenCalled();
    expect(deps.resolveProjectSources).not.toHaveBeenCalled();
  });

  it("asks for one repository's branch head once", async () => {
    const jobs = { ...API, componentKey: "jobs" };
    const { deps, versions } = setup({
      resolveProjectSources: async () => [API, jobs],
    });
    await versions.sources({ branch: "main" });
    await versions.snapshots({ branch: "main" });
    expect(deps.branchHead).toHaveBeenCalledOnce();
  });

  it("refuses the fifth opened version and keeps the first four", async () => {
    const { deps, versions } = setup();
    // All at once: parallel calls of one step count too.
    const results = await Promise.all(
      ["b1", "b2", "b3", "b4", "b5"].map((branch) =>
        versions.snapshots({ branch })
      )
    );
    expect(results.filter((r) => r.ok)).toHaveLength(MAX_VERSIONS);
    const refused = results.find((r) => !r.ok);
    expect(refused).toMatchObject({
      error: expect.stringContaining("at most 4 versions"),
    });
    const downloads = deps.ensureSnapshot.mock.calls.length;
    expect((await versions.snapshots({ branch: "b1" })).ok).toBe(true);
    expect(deps.ensureSnapshot).toHaveBeenCalledTimes(downloads);
    // The question's own version is one of the four.
    expect((await versions.snapshots({})).ok).toBe(false);
    // Reading commits opens nothing.
    expect((await versions.sources({ branch: "b6" })).ok).toBe(true);
    expect((await versions.sources({})).ok).toBe(true);
  });

  it("counts a version named twice once", async () => {
    const { deps, versions } = setup();
    await Promise.all([
      versions.snapshots({ environment: "uat" }),
      versions.snapshots({ environment: " UAT " }),
    ]);
    for (const branch of ["b1", "b2", "b3"]) {
      expect((await versions.snapshots({ branch })).ok, branch).toBe(true);
    }
    expect((await versions.snapshots({ branch: "b4" })).ok).toBe(false);
    expect(deps.resolveSources).toHaveBeenCalledOnce();
  });

  it("frees the slot of a version that failed to open, and retries it", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    let broken = true;
    const { versions } = setup({
      ensureSnapshot: async (source) => {
        if (broken) throw new Error("reset");
        return { dir: "/d", commitSha: source.commitSha ?? "", withheld: 0 };
      },
    });
    for (const branch of ["b1", "b2", "b3", "b4", "b5"]) {
      expect(await versions.snapshots({ branch })).toEqual({
        ok: false,
        error: `Branch "${branch}" of project ACME could not be read: api: download-failed; web: download-failed.`,
      });
    }
    broken = false;
    expect((await versions.snapshots({ branch: "b1" })).ok).toBe(true);
    spy.mockRestore();
  });

  it("frees the slot when the version could not be recorded", async () => {
    const { versions, onUsed } = setup();
    onUsed.mockRejectedValueOnce(new Error("db blip"));
    await expect(versions.snapshots({ branch: "b0" })).rejects.toThrow();
    for (const branch of ["b1", "b2", "b3", "b4"]) {
      expect((await versions.snapshots({ branch })).ok, branch).toBe(true);
    }
  });

  it("counts a pinned question's snapshots, opened up front", async () => {
    const { deps, versions, onUsed } = setup(
      {},
      {
        ownKind: "environment",
        opened: {
          prompt: [running(API, sha("a"))],
          snaps: [{ componentKey: "api", dir: "/own", commitSha: sha("a") }],
        },
      }
    );
    expect(await versions.snapshots({})).toMatchObject({
      ok: true,
      value: [{ dir: "/own" }],
      label: {
        components: [{ component: "api", commit: sha("a"), state: "deployed" }],
      },
    });
    expect(await versions.sources({})).toMatchObject({
      ok: true,
      value: [running(API, sha("a"))],
    });
    expect(deps.ensureSnapshot).not.toHaveBeenCalled();
    // Already on the answer.
    expect(onUsed).not.toHaveBeenCalled();
    for (const branch of ["b1", "b2", "b3"]) {
      expect((await versions.snapshots({ branch })).ok, branch).toBe(true);
    }
    expect((await versions.snapshots({ branch: "b4" })).ok).toBe(false);
  });

  it("counts the versions opened before a pause", async () => {
    const stored = ["b1", "b2", "b3", "b4"].map(
      (name): AssistantSource => ({
        ...API,
        ref: name,
        commitSha: sha("c"),
        version: { kind: "branch", name },
        // b4 only listed its commits.
        ...(name !== "b4" && { opened: true }),
      })
    );
    const { versions } = setup({}, { ownKind: "branches", stored });
    expect((await versions.snapshots({ branch: "b4" })).ok).toBe(true);
    expect((await versions.snapshots({ branch: "b5" })).ok).toBe(false);
    expect((await versions.snapshots({ branch: "b1" })).ok).toBe(true);
  });

  it("gives the commit and state of each source without opening a snapshot", async () => {
    const { deps, versions, used } = setup();
    expect(await versions.sources({ branch: "main" })).toMatchObject({
      ok: true,
      value: [
        { componentKey: "api", ref: "main", commitSha: sha("c") },
        { componentKey: "web", ref: "main", commitSha: sha("c") },
      ],
      label: {
        branch: "main",
        components: [branchLabel("api"), branchLabel("web")],
      },
    });
    expect(deps.ensureSnapshot).not.toHaveBeenCalled();
    expect(used.flat()).toHaveLength(2);
    for (const source of used.flat()) {
      expect(source.version).toEqual({ kind: "branch", name: "main" });
      expect(source).not.toHaveProperty("opened");
    }
    // The own version too, for compare_code.
    expect(await versions.sources({})).toMatchObject({
      ok: true,
      label: { components: [branchLabel("api"), branchLabel("web")] },
    });
  });
});

describe("projectAccess with versions", () => {
  const entry = (id: string, key: string) => ({
    id,
    key,
    name: key,
    group: null,
    description: null,
    hasSources: true,
  });
  const access = (stored: AssistantSource[] = []) => {
    const saved: AssistantSource[][] = [];
    const { deps } = setup();
    const autoDeps: AutoSourceDeps = { ...deps, loadProjects: async () => [] };
    const context = projectAccess(
      [entry("p-acme", "ACME")],
      autoDeps,
      async (list) => {
        saved.push(list);
      },
      stored
    );
    return { context, saved, deps };
  };
  const versionsOf = (
    context: ReturnType<typeof projectAccess>,
    key: string
  ) => {
    const versions = context.versionsFor(key);
    if ("error" in versions) throw new Error(versions.error);
    return versions;
  };

  it("knows no version of a project outside the visible ones", () => {
    expect(access().context.versionsFor("BETA")).toEqual({
      error: "unknown_project",
    });
  });

  it("saves each version once, opened when its snapshot was read", async () => {
    const { context, saved } = access();
    const versions = versionsOf(context, "ACME");
    await versions.sources({ environment: "dev" });
    expect(saved.at(-1)).toEqual([
      {
        ...running(API, sha("a")),
        version: { kind: "environment", slug: "dev", name: "Development" },
        projectKey: "ACME",
        projectName: "ACME",
      },
    ]);
    await Promise.all([
      versions.snapshots({ environment: "dev" }),
      context.snapshotsFor("ACME"),
    ]);
    await versions.sources({ environment: "dev" });
    const last = saved.at(-1) ?? [];
    expect(
      last.map((s) => [s.componentKey, s.version?.kind, s.opened])
    ).toEqual(
      expect.arrayContaining([
        ["api", "environment", true],
        ["api", undefined, true],
        ["web", undefined, true],
      ])
    );
    expect(last).toHaveLength(3);
  });

  it("refuses the own version as the fifth, by project", async () => {
    const { context } = access();
    const versions = versionsOf(context, "ACME");
    for (const branch of ["b1", "b2", "b3", "b4"]) {
      await versions.snapshots({ branch });
    }
    expect(await context.snapshotsFor("ACME")).toEqual({
      error: "version_limit",
      message: expect.stringContaining("at most 4 versions"),
    });
  });

  it("does not count an own version that was only listed before a pause", async () => {
    const before = access();
    await versionsOf(before.context, "ACME").sources({});
    const listed = before.saved.at(-1) ?? [];
    expect(listed).toHaveLength(2);
    for (const source of listed) expect(source).not.toHaveProperty("opened");
    const { context } = access(listed);
    const versions = versionsOf(context, "ACME");
    for (const branch of ["b1", "b2", "b3", "b4"]) {
      expect((await versions.snapshots({ branch })).ok, branch).toBe(true);
    }
    expect((await versions.snapshots({ branch: "b5" })).ok).toBe(false);
  });

  it("keeps what was stored before a pause and counts it per project", async () => {
    const own: AssistantSource = {
      ...API,
      commitSha: sha("f"),
      projectKey: "ACME",
      projectName: "ACME",
      opened: true,
    };
    const other: AssistantSource = { ...own, projectKey: "BETA" };
    const extras = ["b1", "b2"].map(
      (name): AssistantSource => ({
        ...own,
        ref: name,
        version: { kind: "branch", name },
        opened: true,
      })
    );
    const stored = [own, other, ...extras];
    const { context, saved } = access(stored);
    const versions = versionsOf(context, "ACME");
    expect((await versions.snapshots({ branch: "b3" })).ok).toBe(true);
    expect((await versions.snapshots({ branch: "b4" })).ok).toBe(false);
    expect(saved.at(-1)?.slice(0, stored.length)).toEqual(stored);
    // Read again at the same commit: no second entry.
    const count = saved.at(-1)?.length ?? 0;
    expect(Array.isArray(await context.snapshotsFor("ACME"))).toBe(true);
    // web was not stored before.
    expect(saved.at(-1)).toHaveLength(count + 1);
  });
});
