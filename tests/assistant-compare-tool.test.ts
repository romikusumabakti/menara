import { beforeEach, describe, expect, it, vi } from "vitest";
import { REDACTED_LINE } from "@/lib/assistant/secret-filter";
import {
  type Snapshot,
  SnapshotUnavailableError,
} from "@/lib/assistant/snapshot";
import type { AssistantSource } from "@/lib/assistant/sources";
import { createSpreadsheetCalls } from "@/lib/assistant/tools/spreadsheets";
import { createUploadReading } from "@/lib/assistant/upload-reader";
import {
  MAX_VERSIONS,
  projectVersions,
  type VersionOptions,
} from "@/lib/assistant/versions";
import type { AssistantViewer } from "@/lib/assistant/viewer";
import { CiProviderError } from "@/lib/ci/types";

// compare_code through executeTool, over the real version resolution
// (lib/assistant/versions) and patch filter; only Bitbucket, the credentials
// and the environments are stand-ins.

const bitbucket = vi.hoisted(() => ({
  getCommit: vi.fn(),
  getDiffstat: vi.fn(),
  getDiff: vi.fn(),
  listCommits: vi.fn(),
}));
const credentials = vi.hoisted(() => ({ getForgeCredentials: vi.fn() }));

vi.mock("@/lib/ci/forges/bitbucket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ci/forges/bitbucket")>()),
  ...bitbucket,
}));
vi.mock("@/server/services/ci-connections", () => credentials);

const { executeTool } = await import("@/lib/assistant/tool-defs");
const { createDataTurn } = await import("@/lib/assistant/tools/data");
const { MAX_FILE_PATCH_BYTES } = await import("@/lib/assistant/tools/history");

const AUTH = { username: "acme-bot", token: "tok-not-real" };
const sha = (c: string) => c.repeat(40);
const DEV = sha("a");
const UAT = sha("b");
const HEAD = sha("c");

const viewer: AssistantViewer = {
  userId: "u",
  orgRole: "engineer",
  projectIds: ["p-acme"],
  canManageKnowledge: false,
  scope: {
    userId: "u",
    orgRole: "engineer",
    projectRoles: {},
    seesAllProjects: false,
  },
};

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

const ENVIRONMENTS: Record<string, AssistantSource[]> = {
  dev: [running(API, DEV)],
  uat: [running(API, UAT), running(WEB, UAT)],
  twin: [running(API, DEV)],
  // Deployed, its commit unknown.
  legacy: [{ ...API, ref: "release", deployed: true }],
  fresh: [{ ...API, ref: "release" }],
  // Its build recorded a short hash.
  short: [running(API, DEV.slice(0, 12))],
  short2: [running(API, DEV.slice(0, 12))],
  // Two deploy targets of one component, at two commits and at one.
  split: [running(API, DEV), running(API, UAT)],
  pair: [running(API, DEV), running(API, DEV.slice(0, 12))],
  // The first target's branch head cannot be read.
  halfread: [{ ...API, ref: "nowhere" }, running(API, UAT)],
  moved: [{ ...running(API, UAT), repoFullName: "acme/api-next" }],
};

const branchHead = vi.fn(async (source: AssistantSource) => {
  if (source.ref === "nowhere") {
    throw new SnapshotUnavailableError("branch-not-found");
  }
  if (source.ref === "api-only" && source.componentKey !== "api") {
    throw new SnapshotUnavailableError("branch-not-found");
  }
  if (source.ref === "broken" && source.componentKey === "api") {
    throw new SnapshotUnavailableError("no-credentials");
  }
  return HEAD;
});
const ensureSnapshot = vi.fn(
  async (source: AssistantSource): Promise<Snapshot> => ({
    dir: "/cache",
    commitSha: source.commitSha ?? HEAD,
    withheld: 0,
  })
);

const allEnvironments = async () =>
  Object.keys(ENVIRONMENTS).map((slug) => ({ id: slug, slug, name: slug }));
const loadEnvironments = vi.fn(allEnvironments);

function setup(
  opts: VersionOptions = { ownKind: "branches" },
  own: AssistantSource[] = [API, WEB]
) {
  const used: AssistantSource[] = [];
  const versions = projectVersions(
    { id: "p-acme", key: "ACME" },
    async () => own,
    {
      loadEnvironments,
      resolveSources: async (id) => ENVIRONMENTS[id] ?? [],
      resolveProjectSources: async () => [API, WEB],
      branchHead,
      ensureSnapshot,
    },
    async (sources) => {
      used.push(...sources);
    },
    opts
  );
  const shared = {
    viewer,
    attachments: [],
    uploads: [],
    nativeFiles: false,
    reading: createUploadReading(),
    made: new Set<string>(),
    making: createSpreadsheetCalls(),
    data: createDataTurn(viewer, { projects: async () => [], cores: {} }),
  };
  const pinned = {
    ...shared,
    mode: "pinned" as const,
    snaps: [],
    sources: own,
    versions,
  };
  const auto = {
    ...shared,
    mode: "auto" as const,
    snapshotsFor: async () => ({ error: "unknown_project" }) as const,
    sourcesFor: async () => ({ error: "unknown_project" }) as const,
    versionsFor: (key: string) =>
      key === "ACME" ? versions : ({ error: "unknown_project" } as const),
    listProjects: async () => [],
  };
  return { versions, used, pinned, auto };
}

/** A question pinned to the environment "dev", read up front. */
const pinnedToDev = () =>
  setup(
    {
      ownKind: "environment",
      ownEnvironmentId: "dev",
      opened: {
        prompt: [running(API, DEV)],
        snaps: [{ componentKey: "api", dir: "/own", commitSha: DEV }],
      },
    },
    [running(API, DEV)]
  );

type Side = {
  environment?: string;
  branch?: string;
  commit: string;
  state: string;
};
type Compared = {
  component: string;
  from: Side;
  to: Side;
  identical: boolean;
  totalFiles?: number;
  files: { path: string; withheld?: true; truncated?: true }[];
  omittedFiles?: number;
  note?: string;
  patch: string;
};

async function compare(
  input: Record<string, unknown>,
  { pinned } = setup()
): Promise<Compared> {
  const result = await executeTool("compare_code", input, pinned);
  if (!result.ok) throw new Error(result.error);
  return result.data as Compared;
}

async function refusal(
  input: Record<string, unknown>,
  { pinned } = setup()
): Promise<string> {
  const result = await executeTool("compare_code", input, pinned);
  if (result.ok) throw new Error("not refused");
  return result.error;
}

/** One file's section of a unified diff. */
const section = (path: string, body: string, from = path) =>
  `diff --git a/${from} b/${path}\nindex 1111111..2222222 100644\n--- a/${from}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n${body}\n`;
const entry = (path: string, over: Record<string, unknown> = {}) => ({
  path,
  status: "modified",
  added: 1,
  removed: 1,
  ...over,
});
function stubDiff(files: object[], text: string, truncated = false) {
  bitbucket.getDiffstat.mockResolvedValue(files);
  bitbucket.getDiff.mockResolvedValue({ text, truncated });
}
/** Like Bitbucket: filtered, the list holds that file or, for a folder, nothing. */
function stubBitbucket(all: object[], filtered: object[] = []) {
  bitbucket.getDiffstat.mockImplementation(
    async (
      _auth,
      _repo,
      _target,
      opts: { path?: string; limit?: number } = {}
    ) => (opts.path ? filtered : all.slice(0, opts.limit ?? 500))
  );
}
const APP_DIFF = section("src/App.java", "-int a = 1;\n+int a = 2;");

beforeEach(() => {
  for (const fn of Object.values(bitbucket)) fn.mockReset();
  branchHead.mockClear();
  loadEnvironments.mockReset();
  loadEnvironments.mockImplementation(allEnvironments);
  ensureSnapshot.mockClear();
  credentials.getForgeCredentials.mockReset();
  credentials.getForgeCredentials.mockResolvedValue({
    forge: "bitbucket",
    auth: AUTH,
  });
  stubDiff([entry("src/App.java")], APP_DIFF);
});

const DEV_TO_UAT = {
  component: "api",
  from_environment: "dev",
  to_environment: "uat",
};

describe("compare_code: the two sides", () => {
  it("compares two environments at the commits they run", async () => {
    expect(await compare(DEV_TO_UAT)).toEqual({
      component: "api",
      from: { environment: "dev", commit: DEV, state: "deployed" },
      to: { environment: "uat", commit: UAT, state: "deployed" },
      identical: false,
      totalFiles: 1,
      files: [
        { path: "api/src/App.java", status: "modified", added: 1, removed: 1 },
      ],
      patch: APP_DIFF,
    });
    const target = { from: DEV, to: UAT };
    expect(bitbucket.getDiffstat).toHaveBeenCalledExactlyOnceWith(
      AUTH,
      "acme/api",
      target,
      {}
    );
    expect(bitbucket.getDiff).toHaveBeenCalledExactlyOnceWith(
      AUTH,
      "acme/api",
      target
    );
    expect(bitbucket.getCommit).not.toHaveBeenCalled();
  });

  it("compares an environment with a branch", async () => {
    const data = await compare({
      component: "api",
      from_environment: "uat",
      to_branch: "feature/x",
    });
    expect(data.from).toEqual({
      environment: "uat",
      commit: UAT,
      state: "deployed",
    });
    expect(data.to).toEqual({
      branch: "feature/x",
      commit: HEAD,
      state: "branch head",
    });
  });

  it("reads the question's own version for an empty side", async () => {
    const branches = await compare({
      component: "api",
      from_environment: " ",
      from_branch: null,
      to_environment: "uat",
    });
    // The project's branches: the side names the one read.
    expect(branches.from).toEqual({
      branch: "main",
      commit: HEAD,
      state: "branch head",
    });
    const data = await compare(
      { to_environment: "uat", component: "api" },
      pinnedToDev()
    );
    expect(data.from).toEqual({
      environment: "dev",
      commit: DEV,
      state: "deployed",
    });
  });

  it("names the pinned environment by its slug, never by its name", async () => {
    // Its name is another environment's slug: slugs stay on a rename.
    loadEnvironments.mockResolvedValue([
      { id: "dev", slug: "uat-old", name: "uat" },
      { id: "uat", slug: "uat", name: "New UAT" },
    ]);
    const context = pinnedToDev();
    const data = await compare(
      { component: "api", to_environment: "uat" },
      context
    );
    expect(data.from).toEqual({
      environment: "uat-old",
      commit: DEV,
      state: "deployed",
    });
    expect(data.to).toMatchObject({ environment: "uat", commit: UAT });
    // Passed back, the slug is the same version.
    const self = await compare({ to_environment: "uat-old" }, context);
    expect(self).toMatchObject({ identical: true, from: data.from });
    expect(self.to).toEqual(self.from);
    // list_commits names it alike in the result and the audit.
    bitbucket.listCommits.mockResolvedValue([]);
    expect(
      await executeTool(
        "list_commits",
        { environment: "uat-old" },
        context.pinned
      )
    ).toMatchObject({
      ok: true,
      data: { revision: DEV, version: { environment: "uat-old" } },
      meta: { version: "uat-old" },
    });
    expect(loadEnvironments).toHaveBeenCalledOnce();
  });

  it("still compares when the pinned environment's slug cannot be found", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const lookup of [
      async () => [],
      async () => {
        throw new Error("connection lost");
      },
    ]) {
      loadEnvironments.mockImplementation(lookup);
      const data = await compare(
        { component: "api", to_branch: "main" },
        pinnedToDev()
      );
      expect(data.from).toEqual({
        commit: DEV,
        state: "deployed (the question's own version)",
      });
      expect(data.patch).toBe(APP_DIFF);
    }
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("refuses a call that names no side, before reading anything", async () => {
    const context = setup();
    expect(
      await refusal(
        { component: "api", from_branch: null, to_environment: "" },
        context
      )
    ).toMatch(/^Name at least one side/);
    expect(context.used).toEqual([]);
    expect(branchHead).not.toHaveBeenCalled();
  });

  it("answers identical without a request when both sides are at one commit", async () => {
    const data = await compare({
      component: "api",
      from_environment: "dev",
      to_environment: "twin",
      path: "api/src",
    });
    expect(data).toEqual({
      component: "api",
      from: { environment: "dev", commit: DEV, state: "deployed" },
      to: { environment: "twin", commit: DEV, state: "deployed" },
      identical: true,
      totalFiles: 0,
      files: [],
      patch: "",
    });
    for (const fn of Object.values(bitbucket)) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(credentials.getForgeCredentials).not.toHaveBeenCalled();
  });

  it("resolves a short hash first, so the same commit is still identical", async () => {
    bitbucket.getCommit.mockResolvedValue({ hash: DEV });
    const data = await compare({
      component: "api",
      from_environment: "short",
      to_environment: "dev",
    });
    expect(data).toMatchObject({ identical: true, from: { commit: DEV } });
    expect(bitbucket.getCommit).toHaveBeenCalledExactlyOnceWith(
      AUTH,
      "acme/api",
      DEV.slice(0, 12)
    );
    expect(bitbucket.getDiff).not.toHaveBeenCalled();
  });

  it("resolves the same short hash of both sides once", async () => {
    bitbucket.getCommit.mockResolvedValue({ hash: DEV });
    const data = await compare({
      from_environment: "short",
      to_environment: "short2",
    });
    expect(data).toMatchObject({ identical: true, to: { commit: DEV } });
    expect(bitbucket.getCommit).toHaveBeenCalledOnce();
  });

  it("names the targets left out when a component runs at several commits", async () => {
    // The compared commits are the same: not the same environments.
    const same = await compare({
      from_environment: "dev",
      to_environment: "split",
    });
    expect(same).toMatchObject({
      identical: false,
      to: { environment: "split", commit: DEV },
      files: [],
      patch: "",
    });
    expect(same.note).toBe(
      `to: component "api" has several deploy targets in this version. Compared: ${DEV}. Not compared: ${UAT}. The two compared commits have the same files.`
    );
    expect(same).not.toHaveProperty("totalFiles");
    expect(bitbucket.getDiff).not.toHaveBeenCalled();

    const differs = await compare({
      from_environment: "split",
      to_branch: "main",
      component: "api",
    });
    expect(differs.patch).toBe(APP_DIFF);
    expect(differs.note).toBe(
      `from: component "api" has several deploy targets in this version. Compared: ${DEV}. Not compared: ${UAT}.`
    );
  });

  it("says when another target could not be read", async () => {
    const data = await compare({
      from_environment: "uat",
      to_environment: "halfread",
      component: "api",
    });
    expect(data).toMatchObject({ identical: false, to: { commit: UAT } });
    expect(data.note).toContain(
      `Compared: ${UAT}. Not compared: 1 target that could not be read (branch-not-found).`
    );
  });

  it("needs no note for several targets at one commit", async () => {
    const data = await compare({
      from_environment: "dev",
      to_environment: "pair",
    });
    expect(data.identical).toBe(true);
    expect(data).not.toHaveProperty("note");
  });

  it("gives every note that applies", async () => {
    stubDiff(
      Array.from({ length: 205 }, (_, i) => entry(`src/F${i}.java`)),
      APP_DIFF
    );
    const { note } = await compare({
      from_environment: "split",
      to_environment: "halfread",
    });
    expect(note).toMatch(/^from: .* to: .* Some files .*Pass path/);
  });

  it("says when a side's commit is unknown and which branch head was read", async () => {
    const data = await compare({
      component: "api",
      from_environment: "legacy",
      to_environment: "fresh",
    });
    expect(data.from).toEqual({
      environment: "legacy",
      commit: HEAD,
      state: 'commit unknown: read the head of branch "release"',
    });
    expect(data.to.state).toBe(
      'never deployed: read the head of branch "release"'
    );
  });

  it("names the side a component is missing on", async () => {
    // The environment does not have it.
    expect(
      await refusal({
        component: "web",
        from_environment: "dev",
        to_environment: "uat",
      })
    ).toBe('from: component "web" is not in this version. It has: api.');
    // Its repository does not have the branch.
    expect(
      await refusal({
        component: "web",
        from_environment: "uat",
        to_branch: "api-only",
      })
    ).toMatch(/^to: Branch "api-only" of component "web" was not found/);
    // It could not be read.
    expect(
      await refusal({
        component: "api",
        from_branch: "broken",
        to_environment: "uat",
      })
    ).toBe(
      'from: Component "api" could not be read in branch "broken": no-credentials.'
    );
    expect(bitbucket.getDiff).not.toHaveBeenCalled();
  });

  it("names the pinned environment when the component failed there", async () => {
    const prompt = [
      { ...running(API, DEV), unavailableReason: "no-connection" },
      running(WEB, DEV),
    ];
    const context = setup({
      ownKind: "environment",
      ownEnvironmentId: "dev",
      opened: {
        prompt,
        snaps: [{ componentKey: "web", dir: "/own", commitSha: DEV }],
      },
    });
    expect(
      await refusal({ component: "api", to_environment: "uat" }, context)
    ).toBe(
      'from: Component "api" could not be read in environment dev: no-connection.'
    );
  });

  it("relays why a side cannot be resolved, naming the side", async () => {
    expect(
      await refusal({ from_environment: "dev", to_environment: "beta-prod" })
    ).toMatch(/^to: Unknown environment for project ACME\. Its environments: /);
    expect(
      await refusal({ from_environment: "dev", from_branch: "main" })
    ).toBe("from: Give environment or branch, not both.");
    expect(await refusal({ from_environment: "dev", to_branch: "../x" })).toBe(
      "to: Invalid branch name."
    );
  });

  it("asks for the component when there are several, and refuses an unknown one", async () => {
    const sides = { from_environment: "dev", to_environment: "uat" };
    expect(await refusal(sides)).toMatch(/^Several components.*api, web\.$/);
    expect(await refusal({ ...sides, component: "jobs" })).toBe(
      'Unknown component "jobs". Components: api, web.'
    );
    // One on both sides needs no name.
    const data = await compare({
      from_environment: "dev",
      to_environment: "legacy",
    });
    expect(data.component).toBe("api");
  });

  it("does not compare across repositories", async () => {
    expect(
      await refusal({
        component: "api",
        from_environment: "dev",
        to_environment: "moved",
      })
    ).toMatch(/different repositories/);
    expect(bitbucket.getDiff).not.toHaveBeenCalled();
  });

  it("opens no snapshot and takes no slot, and lists both versions as used", async () => {
    const context = setup();
    await compare({ component: "api", to_environment: "uat" }, context);
    await compare(DEV_TO_UAT, context);
    expect(ensureSnapshot).not.toHaveBeenCalled();
    expect(
      context.used
        .filter((s) => s.componentKey === "api")
        .map((s) => [s.version?.kind, s.commitSha, s.opened])
    ).toEqual(
      expect.arrayContaining([
        [undefined, HEAD, undefined],
        ["environment", UAT, undefined],
        ["environment", DEV, undefined],
      ])
    );
    for (let i = 0; i < MAX_VERSIONS; i++) {
      const branch = `b${i}`;
      expect((await context.versions.snapshots({ branch })).ok, branch).toBe(
        true
      );
    }
    // The limit is reached, and comparing still works.
    expect((await context.versions.snapshots({ branch: "b9" })).ok).toBe(false);
    await compare({ component: "api", to_branch: "b9" }, context);
  });
});

describe("compare_code: the project", () => {
  it("refuses a project the user cannot see as get_commit does", async () => {
    const { auto, used } = setup();
    const refused = await executeTool(
      "compare_code",
      { ...DEV_TO_UAT, project: "beta" },
      auto
    );
    expect(refused).toEqual(
      await executeTool("get_commit", { project: "beta", sha: DEV }, auto)
    );
    expect(refused).toEqual({
      ok: false,
      error: "Unknown project BETA. Call list_projects.",
      meta: { project: "BETA" },
    });
    expect(used).toEqual([]);
  });

  it("compares in the named project and records it with both commits", async () => {
    const { auto } = setup();
    const result = await executeTool(
      "compare_code",
      { ...DEV_TO_UAT, project: "acme" },
      auto
    );
    expect(result).toMatchObject({
      ok: true,
      meta: {
        project: "ACME",
        component: "api",
        from: DEV,
        to: UAT,
        withheld: 0,
      },
    });
  });

  it("takes the project in the automatic context only", async () => {
    const { auto, pinned } = setup();
    for (const [input, context] of [
      [DEV_TO_UAT, auto],
      [{ ...DEV_TO_UAT, project: "ACME" }, pinned],
    ] as const) {
      expect(await executeTool("compare_code", input, context)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/^invalid input for compare_code/),
      });
    }
  });
});

describe("compare_code: files and patch", () => {
  it("passes path to both requests without its component prefix", async () => {
    await compare({
      from_environment: "dev",
      to_environment: "uat",
      path: "api/src/App.java",
    });
    for (const [fn, opts] of [
      [bitbucket.getDiffstat, { path: "src/App.java" }],
      [bitbucket.getDiff, { paths: ["src/App.java"] }],
    ] as const) {
      expect(fn).toHaveBeenCalledExactlyOnceWith(
        AUTH,
        "acme/api",
        { from: DEV, to: UAT },
        opts
      );
    }
  });

  it("refuses a path outside the component, and never sends one that climbs", async () => {
    expect(await refusal({ ...DEV_TO_UAT, path: "web/src" })).toMatch(
      /must start with the component key "api"/
    );
    expect(await refusal({ ...DEV_TO_UAT, path: "api/../web" })).toBe(
      "Invalid path."
    );
    expect(bitbucket.getDiffstat).not.toHaveBeenCalled();
  });

  it("counts the files over 200 and says to pass path", async () => {
    stubDiff(
      Array.from({ length: 205 }, (_, i) => entry(`src/F${i}.java`)),
      APP_DIFF
    );
    const data = await compare(DEV_TO_UAT);
    expect(data.files).toHaveLength(200);
    expect(data.omittedFiles).toBe(5);
    expect(data.totalFiles).toBe(205);
    expect(data.note).toMatch(/Pass path/);
    expect(data.note).not.toMatch(/incomplete/);
  });

  it("says the list is incomplete at the 500-file limit", async () => {
    stubDiff(
      Array.from({ length: 500 }, (_, i) => entry(`src/F${i}.java`)),
      APP_DIFF
    );
    const data = await compare(DEV_TO_UAT);
    expect(data.omittedFiles).toBe(300);
    // More may have changed than were read.
    expect(data).not.toHaveProperty("totalFiles");
    expect(data.note).toMatch(/500.*incomplete.*Pass path/);
  });

  it("marks a patch cut at the cap and says to pass path", async () => {
    const long = `+${"x = 1; ".repeat(3000)}`;
    stubDiff(
      [entry("src/A.java"), entry("src/B.java")],
      section("src/A.java", `+a\n${long}`) + section("src/B.java", "+b")
    );
    const data = await compare(DEV_TO_UAT);
    expect(data.files.map((f) => f.truncated)).toEqual([true, undefined]);
    expect(data.note).toMatch(/Pass path/);
    expect(Buffer.byteLength(data.patch)).toBeLessThan(
      MAX_FILE_PATCH_BYTES + 500
    );
  });

  it("does not call two commits with nothing under path identical", async () => {
    stubDiff([], "");
    const none = await compare({ ...DEV_TO_UAT, path: "api/sources" });
    expect(none).toMatchObject({ identical: false, files: [] });
    expect(none.note).toMatch(/under this path/);
    // Two commits with the same tree.
    expect(await compare(DEV_TO_UAT)).toMatchObject({
      identical: true,
      files: [],
    });
  });

  it("hides a changed credential on both sides", async () => {
    stubDiff(
      [entry("config/app.yml"), entry("src/Mail.java")],
      section(
        "config/app.yml",
        " url: https://example.com\n-password: acme-old-pass\n+password: acme-new-pass"
      ) +
        section(
          "src/Mail.java",
          '-String apiKey = "acme-old-key-1234";\n+String apiKey = "acme-new-key-1234";'
        )
    );
    const { patch } = await compare(DEV_TO_UAT);
    expect(patch).toContain("url: https://example.com");
    expect(patch).not.toMatch(/acme-(old|new)/);
    // The old and the new line of both files.
    expect(patch.split(REDACTED_LINE)).toHaveLength(5);
  });

  it("withholds a file with a closed path on either side of a rename", async () => {
    stubDiff(
      [
        entry("notes.txt", { status: "renamed", oldPath: "config/.env" }),
        entry("secrets/plain.txt", { status: "renamed", oldPath: "plain.txt" }),
      ],
      section("notes.txt", "-HOST=acme-1\n+HOST=acme-2", "config/.env") +
        section("secrets/plain.txt", "-acme-3\n+acme-4", "plain.txt")
    );
    const data = await compare(DEV_TO_UAT);
    expect(data.files.map((f) => f.withheld)).toEqual([true, true]);
    expect(data.patch).toBe("");
  });

  it("keeps a renamed file closed when path hides its other name", async () => {
    // Filtered by path, a rename is only an added (or a removed) file.
    for (const [status, path, renamed] of [
      ["added", "notes.txt", { path: "notes.txt", oldPath: "config/.env" }],
      ["removed", "notes.txt", { path: "config/.env", oldPath: "notes.txt" }],
    ] as const) {
      bitbucket.getDiffstat.mockReset();
      bitbucket.getDiffstat.mockImplementation(
        async (_auth, _repo, _target, opts: { path?: string } = {}) =>
          opts.path
            ? [entry(path, { status })]
            : [entry("src/App.java"), { ...entry(""), status, ...renamed }]
      );
      bitbucket.getDiff.mockResolvedValue({
        text: section(path, "+HOST=acme-2"),
        truncated: false,
      });
      const data = await compare({ ...DEV_TO_UAT, path: "api/notes.txt" });
      expect(data.files, status).toEqual([
        {
          path: "api/notes.txt",
          status,
          added: 1,
          removed: 1,
          withheld: true,
        },
      ]);
      expect(data.patch, status).toBe("");
    }
  });

  it("keeps every name of a path that two renames name", async () => {
    const renames = [
      entry("notes.txt", { status: "renamed", oldPath: "config/.env" }),
      entry("docs/notes.txt", { status: "renamed", oldPath: "notes.txt" }),
    ];
    for (const all of [renames, [...renames].reverse()]) {
      bitbucket.getDiffstat.mockImplementation(
        async (_auth, _repo, _target, opts: { path?: string } = {}) =>
          opts.path ? [entry("notes.txt", { status: "added" })] : all
      );
      bitbucket.getDiff.mockResolvedValue({
        text: section("notes.txt", "+HOST=acme-2"),
        truncated: false,
      });
      const data = await compare({ ...DEV_TO_UAT, path: "api/notes.txt" });
      expect(data.files).toMatchObject([
        { path: "api/notes.txt", withheld: true },
      ]);
      expect(data.patch).toBe("");
    }
  });

  it("withholds an added or removed file when the renames cannot all be read", async () => {
    // 5,000 other files fill the unfiltered list: a rename may be past them.
    const other = Array.from({ length: 4999 }, (_, i) => entry(`f${i}`));
    const known = entry("docs/new.txt", {
      status: "renamed",
      oldPath: "old/new.txt",
    });
    for (const [name, status, withheld] of [
      ["notes.txt", "added", true],
      ["gone.txt", "removed", true],
      ["new.txt", "added", undefined],
      ["App.java", "modified", undefined],
    ] as const) {
      stubBitbucket([...other, known], [entry(`docs/${name}`, { status })]);
      bitbucket.getDiff.mockResolvedValue({
        text: section(`docs/${name}`, "+plain"),
        truncated: false,
      });
      const data = await compare({ ...DEV_TO_UAT, path: `api/docs/${name}` });
      expect(
        data.files.map((f) => f.withheld),
        name
      ).toEqual([withheld]);
      expect(data.patch.includes("+plain"), name).toBe(!withheld);
      expect(
        data.note?.startsWith("1 added or removed file is withheld") ?? false,
        name
      ).toBe(withheld === true);
    }
  });

  it("finds a folder in the whole comparison, since Bitbucket filters by file only", async () => {
    stubBitbucket([
      entry("docs/a.md"),
      entry("docs-old/b.md"),
      entry("lib/moved.md", { status: "renamed", oldPath: "docs/moved.md" }),
      entry("docs/env.txt", { status: "renamed", oldPath: "config/.env" }),
      entry("src/App.java"),
    ]);
    bitbucket.getDiff.mockResolvedValue({
      text:
        section("docs/a.md", "-one\n+two") +
        section("lib/moved.md", "-three\n+four", "docs/moved.md") +
        section("docs/env.txt", "-HOST=acme-1\n+HOST=acme-2", "config/.env"),
      truncated: false,
    });
    for (const path of ["api/docs", "api/docs/"]) {
      const data = await compare({ ...DEV_TO_UAT, path });
      expect(data.files.map((f) => [f.path, f.withheld])).toEqual([
        ["api/docs/a.md", undefined],
        ["api/lib/moved.md", undefined],
        ["api/docs/env.txt", true],
      ]);
      expect(data.patch).toContain("+two");
      expect(data.patch).toContain("+four");
      expect(data.patch).not.toContain("HOST");
      expect(data.note).toBeUndefined();
    }
    expect(bitbucket.getDiff).toHaveBeenLastCalledWith(
      AUTH,
      "acme/api",
      { from: DEV, to: UAT },
      {
        paths: [
          "docs/a.md",
          "lib/moved.md",
          "docs/moved.md",
          "docs/env.txt",
          "config/.env",
        ],
      }
    );
  });

  it("asks no patch for a folder without changes, and says when its list may be cut", async () => {
    stubBitbucket([entry("src/App.java")]);
    const none = await compare({ ...DEV_TO_UAT, path: "api/docs" });
    expect(none).toMatchObject({ identical: false, files: [], patch: "" });
    expect(none.note).toMatch(/^Nothing differs under this path/);

    // One past the limit: the last file is not reached.
    stubBitbucket([
      ...Array.from({ length: 5000 }, (_, i) => entry(`f${i}`)),
      entry("docs/a.md"),
    ]);
    const cut = await compare({ ...DEV_TO_UAT, path: "api/docs" });
    expect(cut.files).toEqual([]);
    expect(cut.note).toMatch(/5000.*does not differ.*incomplete/);
    expect(cut.note).not.toMatch(/Nothing differs/);
    expect(bitbucket.getDiff).not.toHaveBeenCalled();
  });

  it("finds a folder past the 500 files of one page", async () => {
    stubBitbucket([
      ...Array.from({ length: 600 }, (_, i) => entry(`a${i}`)),
      entry("docs/a.md"),
    ]);
    const data = await compare({ ...DEV_TO_UAT, path: "api/docs" });
    expect(data.files.map((f) => f.path)).toEqual(["api/docs/a.md"]);
  });

  it("withholds a folder's added and removed files when the list is cut", async () => {
    stubBitbucket([
      entry("docs/new.txt", { status: "added" }),
      entry("docs/gone.txt", { status: "removed" }),
      entry("docs/App.java"),
      ...Array.from({ length: 5000 }, (_, i) => entry(`f${i}`)),
    ]);
    bitbucket.getDiff.mockResolvedValue({
      text:
        section("docs/new.txt", "+HOST=acme-1") +
        section("docs/gone.txt", "-HOST=acme-2") +
        section("docs/App.java", "+plain"),
      truncated: false,
    });
    const data = await compare({ ...DEV_TO_UAT, path: "api/docs" });
    expect(data.files.map((f) => f.withheld)).toEqual([true, true, undefined]);
    expect(data.patch).toContain("+plain");
    expect(data.patch).not.toContain("HOST");
    expect(data.note).toMatch(/^2 added or removed files are withheld/);
  });

  it("withholds added files when there are too many pairs to find every rename", async () => {
    bitbucket.getDiff.mockResolvedValue({
      text: section("docs/new.txt", "+plain"),
      truncated: false,
    });
    for (const [removed, withheld] of [
      [180, undefined],
      [200, true],
    ] as const) {
      stubBitbucket([
        entry("docs/new.txt", { status: "added" }),
        ...Array.from({ length: 1999 }, (_, i) =>
          entry(`a${i}`, { status: "added" })
        ),
        ...Array.from({ length: removed }, (_, i) =>
          entry(`r${i}`, { status: "removed" })
        ),
      ]);
      const data = await compare({ ...DEV_TO_UAT, path: "api/docs" });
      expect(data.files.map((f) => f.withheld)).toEqual([withheld]);
      expect(data.patch.includes("+plain")).toBe(!withheld);
    }
  });

  it("marks the files of a large folder that one diff request cannot name", async () => {
    const files = Array.from({ length: 150 }, (_, i) =>
      entry(`docs/a-rather-long-folder-name/File${i}.md`)
    );
    stubBitbucket(files);
    bitbucket.getDiff.mockImplementation(
      async (_auth, _repo, _target, opts: { paths: string[] }) => ({
        text: opts.paths.map((p) => section(p, "+x")).join(""),
        truncated: false,
      })
    );
    const data = await compare({ ...DEV_TO_UAT, path: "api/docs" });
    const asked = bitbucket.getDiff.mock.calls[0]?.[3].paths.length;
    expect(asked).toBeGreaterThan(40);
    expect(asked).toBeLessThan(150);
    expect(data.files.map((f) => f.truncated === true)).toEqual(
      files.map((_, i) => i >= asked)
    );
    expect(data.note).toMatch(/Pass path/);
  });

  it("turns a Bitbucket failure into a short error", async () => {
    bitbucket.getDiff.mockRejectedValue(
      new CiProviderError("GET failed: body text", 404)
    );
    expect(await refusal(DEV_TO_UAT)).toBe(
      "Comparison of api: not found on Bitbucket."
    );
  });
});
