import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  REDACTED_LINE,
  redactSecretLines,
} from "@/lib/assistant/secret-filter";
import type { AssistantSource } from "@/lib/assistant/sources";
import type { ProjectVersions } from "@/lib/assistant/versions";
import type { AssistantViewer } from "@/lib/assistant/viewer";
import { CiProviderError } from "@/lib/ci/types";

const bitbucket = vi.hoisted(() => ({
  listCommits: vi.fn(),
  getCommit: vi.fn(),
  getDiffstat: vi.fn(),
  getDiff: vi.fn(),
}));
const credentials = vi.hoisted(() => ({ getForgeCredentials: vi.fn() }));

vi.mock("@/lib/ci/forges/bitbucket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ci/forges/bitbucket")>()),
  ...bitbucket,
}));
vi.mock("@/server/services/ci-connections", () => credentials);
/** The files whose patch was filtered, in order. */
const filteredPaths = vi.hoisted((): string[] => []);
vi.mock("@/lib/assistant/secret-filter", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/assistant/secret-filter")>();
  return {
    ...actual,
    filterPatch: (...args: Parameters<typeof actual.filterPatch>) => {
      filteredPaths.push([args[0]].flat()[0] ?? "");
      return actual.filterPatch(...args);
    },
  };
});

const { executeTool } = await import("@/lib/assistant/tool-defs");
const { projectAccess } = await import("@/lib/assistant/auto-context");
const { createDataTurn } = await import("@/lib/assistant/tools/data");
const { unknownProjectError } = await import(
  "@/lib/assistant/tools/data-shared"
);
const {
  buildPatch,
  splitDiff,
  MAX_FILE_PATCH_BYTES,
  MAX_PATCH_BYTES,
  MESSAGE_WITHHELD,
} = await import("@/lib/assistant/tools/history");

const AUTH = { username: "acme-bot", token: "tok-not-real" };
const RUNNING = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const OLDER = "0f1e2d3c4b5a69788796a5b4c3d2e1f001234567";

const viewer: AssistantViewer = {
  userId: "u",
  orgRole: "engineer",
  projectIds: ["p1"],
  canManageKnowledge: false,
  scope: {
    userId: "u",
    orgRole: "engineer",
    projectRoles: {},
    seesAllProjects: false,
  },
};

const branchSource: AssistantSource = {
  componentKey: "backend",
  repoFullName: "acme/web",
  ciConnectionId: "conn-1",
  commitSha: null,
  ref: "main",
  deployed: false,
  deployedAt: null,
};
const runningSource: AssistantSource = {
  ...branchSource,
  commitSha: RUNNING,
  ref: RUNNING,
  deployed: true,
  deployedAt: "2026-11-30T03:00:00.000Z",
};
const frontendSource: AssistantSource = {
  ...branchSource,
  componentKey: "frontend",
  repoFullName: "acme/web-ui",
};

const shared = {
  viewer,
  attachments: [],
  uploads: [],
  nativeFiles: false,
  data: createDataTurn(viewer, { projects: async () => [], cores: {} }),
};
/** Every version named reads `sources`, as environment "uat" would. */
const versionsOver = (sources: AssistantSource[]): ProjectVersions => ({
  sources: async () => ({
    ok: true,
    value: sources,
    label: { environment: "uat", components: [] },
  }),
  snapshots: async () => ({ ok: false, error: "not opened here" }),
});
const pinned = (sources: AssistantSource[]) => ({
  mode: "pinned" as const,
  snaps: [],
  sources,
  versions: versionsOver(sources),
  ...shared,
});
const sourcesFor = vi.fn(async (key: string) =>
  key === "ACME"
    ? [branchSource, frontendSource]
    : ({ error: "unknown_project" } as const)
);
const auto = {
  mode: "auto" as const,
  ...shared,
  snapshotsFor: async () => ({ error: "unknown_project" }) as const,
  sourcesFor,
  versionsFor: () => ({ error: "unknown_project" }) as const,
  listProjects: async () => [],
};

const commit = (hash: string, message: string, authorName = "Jane Dev") => ({
  hash,
  date: "2026-11-30T02:00:00+00:00",
  authorName,
  message,
});

/** One file's section of a unified diff. */
const section = (path: string, body: string, from = path) =>
  `diff --git a/${from} b/${path}\nindex 1111111..2222222 100644\n--- a/${from}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n${body}\n`;

beforeEach(() => {
  for (const fn of Object.values(bitbucket)) fn.mockReset();
  credentials.getForgeCredentials.mockReset();
  credentials.getForgeCredentials.mockResolvedValue({
    forge: "bitbucket",
    auth: AUTH,
  });
  sourcesFor.mockClear();
});

describe("list_commits", () => {
  it("reads the named version, and marks no branch head as running", async () => {
    bitbucket.listCommits.mockResolvedValue([commit(RUNNING, "Latest")]);
    // Deployed, its commit unknown: RUNNING is only the branch's head.
    const head = { ...runningSource, ref: "release" };
    for (const [source, marked] of [
      [head, false],
      [runningSource, true],
    ] as const) {
      const result = await executeTool(
        "list_commits",
        { environment: "uat" },
        pinned([source])
      );
      expect(result).toMatchObject({
        ok: true,
        data: { revision: RUNNING, version: { environment: "uat" } },
        meta: { component: "backend", version: "uat" },
      });
      const [listed] = (result as { data: { commits: object[] } }).data.commits;
      expect("running" in (listed ?? {})).toBe(marked);
    }
  });

  it("lists commits for a path", async () => {
    bitbucket.listCommits.mockResolvedValue([
      commit(OLDER, "Fix the iuran rounding"),
    ]);
    const result = await executeTool(
      "list_commits",
      { component: null, path: "backend/src/Iuran.java", limit: null },
      pinned([branchSource])
    );
    expect(credentials.getForgeCredentials).toHaveBeenCalledWith("conn-1");
    expect(bitbucket.listCommits).toHaveBeenCalledExactlyOnceWith(
      AUTH,
      "acme/web",
      "main",
      { path: "src/Iuran.java", limit: 15 }
    );
    expect(result).toEqual({
      ok: true,
      data: {
        component: "backend",
        revision: "main",
        commits: [
          {
            hash: OLDER,
            short: OLDER.slice(0, 10),
            date: "2026-11-30T02:00:00+00:00",
            author: "Jane Dev",
            message: "Fix the iuran rounding",
          },
        ],
      },
      meta: { component: "backend", commits: 1 },
    });
  });

  it("caps the limit at 30 and needs a component when there are several", async () => {
    bitbucket.listCommits.mockResolvedValue([]);
    await executeTool(
      "list_commits",
      { project: "ACME", component: "frontend", path: null, limit: 99 },
      auto
    );
    expect(bitbucket.listCommits).toHaveBeenCalledWith(
      AUTH,
      "acme/web-ui",
      "main",
      { limit: 30 }
    );
    const ambiguous = await executeTool(
      "list_commits",
      { project: "ACME", component: null, path: null, limit: null },
      auto
    );
    expect(ambiguous.ok).toBe(false);
    expect(!ambiguous.ok && ambiguous.error).toContain("backend, frontend");
  });

  it("marks the running commit", async () => {
    bitbucket.listCommits.mockResolvedValue([
      commit(RUNNING, "Release 1.4"),
      commit(OLDER, "Fix the iuran rounding"),
    ]);
    const result = await executeTool(
      "list_commits",
      { component: null, path: null, limit: 2 },
      pinned([runningSource])
    );
    expect(bitbucket.listCommits).toHaveBeenCalledWith(
      AUTH,
      "acme/web",
      RUNNING,
      { limit: 2 }
    );
    if (!result.ok) throw new Error(result.error);
    const data = result.data as {
      revision: string;
      commits: { hash: string; running?: true }[];
    };
    expect(data.revision).toBe(RUNNING);
    expect(data.commits[0]).toMatchObject({ hash: RUNNING, running: true });
    expect(data.commits[1]).not.toHaveProperty("running");
  });

  it("refuses a project the viewer cannot see", async () => {
    const result = await executeTool(
      "list_commits",
      { project: "secret", component: null, path: null, limit: null },
      auto
    );
    expect(sourcesFor).toHaveBeenCalledExactlyOnceWith("SECRET");
    expect(result).toEqual({
      ok: false,
      error: unknownProjectError("SECRET", "auto"),
      meta: { project: "SECRET" },
    });
    expect(credentials.getForgeCredentials).not.toHaveBeenCalled();
    expect(bitbucket.listCommits).not.toHaveBeenCalled();
  });

  it("records the project's own branches in an automatic question", async () => {
    bitbucket.listCommits.mockResolvedValue([commit(OLDER, "Latest")]);
    const saved: AssistantSource[][] = [];
    const branchHead = vi.fn(async () => RUNNING);
    const project = {
      id: "p1",
      key: "ACME",
      name: "Acme",
      group: null,
      description: null,
      hasSources: true,
    };
    const access = projectAccess(
      [project],
      {
        loadProjects: async () => [project],
        loadEnvironments: async () => [],
        resolveSources: async () => [],
        resolveProjectSources: async () => [branchSource],
        branchHead,
        ensureSnapshot: async () => {
          throw new Error("no snapshot is opened");
        },
      },
      async (list) => {
        saved.push(list);
      }
    );
    const list = (context: { conversationId?: string }) =>
      executeTool(
        "list_commits",
        { project: "ACME" },
        { ...auto, ...access, ...context }
      );
    const listed = {
      ok: true,
      data: { revision: "main", commits: [{ hash: OLDER }] },
      meta: { project: "ACME", component: "backend", commits: 1 },
    };
    // Outside a chat (MCP) there is no answer, so nothing is looked up for it.
    expect(await list({})).toMatchObject(listed);
    expect(branchHead).not.toHaveBeenCalled();
    expect(await list({ conversationId: "c1" })).toMatchObject(listed);
    expect(saved).toEqual([
      [
        {
          ...branchSource,
          commitSha: RUNNING,
          projectKey: "ACME",
          projectName: "Acme",
        },
      ],
    ]);
  });

  it("reports an unsupported forge", async () => {
    credentials.getForgeCredentials.mockResolvedValue({
      forge: "gitlab",
      auth: null,
    });
    const result = await executeTool(
      "list_commits",
      { component: null, path: null, limit: null },
      pinned([branchSource])
    );
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("unsupported-forge");
    expect(bitbucket.listCommits).not.toHaveBeenCalled();
  });

  it("relays a Bitbucket failure without its response detail", async () => {
    bitbucket.listCommits.mockRejectedValue(
      new CiProviderError(
        "Bitbucket GET acme/web/commits/main failed with 404: secret detail",
        404
      )
    );
    const result = await executeTool(
      "list_commits",
      { component: null, path: "backend/nope", limit: null },
      pinned([branchSource])
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("not found");
    expect(result.error).not.toContain("secret detail");
  });
});

describe("get_commit", () => {
  const stubCommit = (opts: {
    message?: string;
    authorName?: string;
    files: { path: string; added?: number }[];
    diff: string;
    truncated?: boolean;
  }) => {
    bitbucket.getCommit.mockResolvedValue(
      commit(RUNNING, opts.message ?? "Change", opts.authorName)
    );
    bitbucket.getDiffstat.mockResolvedValue(
      opts.files.map((f) => ({
        path: f.path,
        status: "modified",
        added: f.added ?? 1,
        removed: 1,
      }))
    );
    bitbucket.getDiff.mockResolvedValue({
      text: opts.diff,
      truncated: opts.truncated ?? false,
    });
  };

  it("withholds secret files from the patch", async () => {
    stubCommit({
      files: [
        { path: "src/App.java" },
        { path: ".env" },
        { path: "notes.txt" },
      ],
      diff:
        section("src/App.java", "-int a = 1;\n+int a = 2;") +
        section(".env", "-DB_HOST=old\n+DB_HOST=db.internal") +
        // A rename out of a withheld path keeps the content withheld.
        section("notes.txt", "-KEY=1\n+KEY=2", "config/.env.production"),
    });
    const result = await executeTool(
      "get_commit",
      { component: null, sha: RUNNING },
      pinned([branchSource])
    );
    if (!result.ok) throw new Error(result.error);
    const data = result.data as {
      files: { path: string; withheld?: true }[];
      patch: string;
    };
    expect(data.files).toEqual([
      {
        path: "backend/src/App.java",
        status: "modified",
        added: 1,
        removed: 1,
      },
      {
        path: "backend/.env",
        status: "modified",
        added: 1,
        removed: 1,
        withheld: true,
      },
      {
        path: "backend/notes.txt",
        status: "modified",
        added: 1,
        removed: 1,
        withheld: true,
      },
    ]);
    expect(data.patch).toContain("+int a = 2;");
    expect(data.patch).not.toContain("db.internal");
    expect(data.patch).not.toContain("KEY=2");
    expect(data.patch).not.toContain(".env");
    expect(result.meta).toMatchObject({ withheld: 2, commit: RUNNING });
  });

  it("hides a value that sits on another line than its key", async () => {
    stubCommit({
      files: [{ path: "deploy/app.yml" }],
      diff: section(
        "deploy/app.yml",
        " - name: DB_PASSWORD\n-  value: acme-old-pass\n+  value: acme-new-pass"
      ),
    });
    const result = await executeTool(
      "get_commit",
      { component: null, sha: RUNNING },
      pinned([branchSource])
    );
    if (!result.ok) throw new Error(result.error);
    const { patch } = result.data as { patch: string };
    expect(patch).toContain("name: DB_PASSWORD");
    expect(patch).not.toContain("acme-old-pass");
    expect(patch).not.toContain("acme-new-pass");
  });

  it("withholds seed SQL whatever its size, also as a rename source", async () => {
    stubCommit({
      files: [{ path: "db/seed/users.sql" }, { path: "db/moved.sql" }],
      diff:
        section("db/seed/users.sql", "+INSERT INTO t VALUES ('ACME');") +
        section(
          "db/moved.sql",
          "+INSERT INTO t VALUES ('BETA');",
          "db/seed/beta.sql"
        ),
    });
    const result = await executeTool(
      "get_commit",
      { component: null, sha: RUNNING },
      pinned([branchSource])
    );
    if (!result.ok) throw new Error(result.error);
    const data = result.data as {
      files: { withheld?: true }[];
      patch: string;
    };
    expect(data.files.map((f) => f.withheld)).toEqual([true, true]);
    expect(data.patch).toBe("");
    expect(result.meta).toMatchObject({ withheld: 2 });
  });

  it("lists at most 200 files, in diffstat order, and says how many were left out", async () => {
    const paths = Array.from({ length: 205 }, (_, i) => `src/F${i}.java`);
    stubCommit({
      files: paths.map((path) => ({ path })),
      diff: section("src/F0.java", "-a\n+b"),
    });
    const result = await executeTool(
      "get_commit",
      { component: null, sha: RUNNING },
      pinned([branchSource])
    );
    if (!result.ok) throw new Error(result.error);
    const data = result.data as {
      files: { path: string }[];
      omittedFiles?: number;
    };
    expect(data.files).toHaveLength(200);
    expect(data.files[0]?.path).toBe("backend/src/F0.java");
    expect(data.files[199]?.path).toBe("backend/src/F199.java");
    expect(data.omittedFiles).toBe(5);
  });

  it("has no omittedFiles when every file is listed", async () => {
    stubCommit({
      files: [{ path: "src/A.java" }],
      diff: section("src/A.java", "-a\n+b"),
    });
    const result = await executeTool(
      "get_commit",
      { component: null, sha: RUNNING },
      pinned([branchSource])
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.data).not.toHaveProperty("omittedFiles");
  });

  it("redacts secret lines and PII in messages", async () => {
    const message =
      "Rotate the mail relay\n\npassword=hunter2hunter2 sent to ops@example.com, call +6281234567890";
    stubCommit({
      message,
      authorName: "jane@example.com",
      files: [{ path: "src/Mail.java" }],
      diff: section(
        "src/Mail.java",
        '-String x = "a";\n+String apiKey = "s3cr3t-value-1234";\n+// owner: ops@example.com'
      ),
    });
    const result = await executeTool(
      "get_commit",
      { component: null, sha: RUNNING.slice(0, 12) },
      pinned([branchSource])
    );
    expect(bitbucket.getCommit).toHaveBeenCalledWith(
      AUTH,
      "acme/web",
      RUNNING.slice(0, 12)
    );
    if (!result.ok) throw new Error(result.error);
    const text = JSON.stringify(result.data);
    expect(text).not.toContain("hunter2hunter2");
    expect(text).not.toContain("example.com");
    expect(text).not.toContain("6281234567890");
    expect(text).not.toContain("s3cr3t-value-1234");
    expect(text).toContain("Rotate the mail relay");

    bitbucket.listCommits.mockResolvedValue([
      commit(OLDER, message, "jane@example.com"),
    ]);
    const listed = await executeTool(
      "list_commits",
      { component: null, path: null, limit: null },
      pinned([branchSource])
    );
    const listedText = JSON.stringify(listed);
    expect(listedText).toContain("Rotate the mail relay");
    expect(listedText).not.toContain("hunter2hunter2");
    expect(listedText).not.toContain("example.com");
  });

  // Assembled, so that no secret scanner takes them for real ones.
  const jwt = [
    `ey${"JhbGciOiJIUzI1NiJ9"}`,
    `ey${"JzdWIiOiJhY21lIn0"}`,
    "acme-invented-signature-1",
  ].join(".");
  const value = ["Zq7", "invented", "41"].join("-");
  const both = async (message: string): Promise<string[]> => {
    stubCommit({ message, files: [], diff: "" });
    bitbucket.listCommits.mockResolvedValue([commit(OLDER, message)]);
    const one = await executeTool(
      "get_commit",
      { component: null, sha: RUNNING },
      pinned([branchSource])
    );
    const list = await executeTool(
      "list_commits",
      { component: null, path: null, limit: null },
      pinned([branchSource])
    );
    if (!(one.ok && list.ok)) throw new Error("a commit tool failed");
    const { commits } = list.data as { commits: { message: string }[] };
    return [
      (one.data as { message: string }).message,
      commits[0]?.message ?? "",
    ];
  };

  it.each([
    ["a JWT", `Call it with ${jwt}`, jwt],
    ["a curl password", `curl -u admin:${value} https://example.com`, value],
    ["a value below its key", `password:\n  ${value}`, value],
    ["a repeated value", `password: ${value}\nand ${value} for BETA`, value],
  ])("hides %s in a message, as in a file", async (_what, text, secret) => {
    for (const shown of await both(`Fix the login\n\n${text}\n\nCloses it`)) {
      expect(shown).not.toContain(secret);
      expect(shown).toContain(REDACTED_LINE);
      expect(shown).toMatch(/^Fix the login\n[\s\S]*\nCloses it$/);
    }
  });

  it("says that a message is withheld when the filter refuses it", async () => {
    for (const rest of ["", " again".repeat(4000)]) {
      expect(await both(`Fix\0 the login${rest}`)).toEqual([
        MESSAGE_WITHHELD,
        MESSAGE_WITHHELD,
      ]);
    }
  });

  it("still hides every line that the plain line rules hide", async () => {
    const dashes = "-".repeat(5);
    const message = [
      "Rotate the key",
      `${dashes}BEGIN RSA PRIVATE KEY${dashes}`,
      "first",
      // Not the END of that block for the plain rules.
      `${dashes}END PGP PRIVATE KEY BLOCK${dashes}`,
      "second",
    ].join("\n");
    expect(redactSecretLines(message).text).not.toContain("second");
    for (const shown of await both(message)) {
      expect(shown).toContain("Rotate the key");
      expect(shown).not.toMatch(/first|second/);
    }
  });

  it("caps a large patch per file and in total", async () => {
    const big = (n: number) =>
      Array.from(
        { length: 800 },
        (_, i) => `+line ${n}-${i} ${"x".repeat(30)}`
      ).join("\n");
    const paths = Array.from({ length: 6 }, (_, i) => `src/F${i}.java`);
    stubCommit({
      files: paths.map((path) => ({ path, added: 800 })),
      diff: paths.map((path, i) => section(path, big(i))).join(""),
    });
    const result = await executeTool(
      "get_commit",
      { component: null, sha: RUNNING },
      pinned([branchSource])
    );
    if (!result.ok) throw new Error(result.error);
    const data = result.data as {
      files: { path: string; truncated?: true }[];
      patch: string;
    };
    expect(Buffer.byteLength(data.patch)).toBeLessThanOrEqual(MAX_PATCH_BYTES);
    expect(data.files.every((f) => f.truncated === true)).toBe(true);
    const included = data.files.filter((f) =>
      data.patch.includes(`b/${f.path.slice("backend/".length)}`)
    );
    expect(included.length).toBeGreaterThan(0);
    expect(included.length).toBeLessThan(paths.length);
    // Past the total cap a file is named but has no patch.
    expect(data.patch).not.toContain("b/src/F5.java");
    for (const piece of data.patch.split(/(?=^diff --git )/m)) {
      expect(Buffer.byteLength(piece)).toBeLessThanOrEqual(
        MAX_FILE_PATCH_BYTES + 200
      );
    }
  });

  it("drops the incomplete last line of a diff Bitbucket cut", async () => {
    stubCommit({
      files: [{ path: "src/App.java" }, { path: "src/Late.java" }],
      diff: section("src/App.java", "+int ok = 1;\n+aws = AKIAABCD").trimEnd(),
      truncated: true,
    });
    const result = await executeTool(
      "get_commit",
      { component: null, sha: RUNNING },
      pinned([branchSource])
    );
    if (!result.ok) throw new Error(result.error);
    const data = result.data as {
      files: { path: string; truncated?: true }[];
      patch: string;
    };
    expect(data.patch).toContain("+int ok = 1;");
    expect(data.patch).not.toContain("AKIA");
    expect(data.files.map((f) => f.truncated)).toEqual([true, true]);
    expect(data.patch).not.toContain("Late.java");
  });

  it("rejects a malformed sha", async () => {
    for (const sha of ["abc", "HEAD", "a1b2c3d4e5f6/../x", "A1B2C3D4E5"]) {
      const result = await executeTool(
        "get_commit",
        { component: null, sha },
        pinned([branchSource])
      );
      expect(result.ok, sha).toBe(false);
    }
    expect(bitbucket.getCommit).not.toHaveBeenCalled();
  });

  it("reports an unknown commit as a tool error", async () => {
    bitbucket.getCommit.mockRejectedValue(
      new CiProviderError(
        "Bitbucket GET acme/web/commit/x failed with 404",
        404
      )
    );
    bitbucket.getDiffstat.mockRejectedValue(
      new CiProviderError("failed with 404", 404)
    );
    bitbucket.getDiff.mockRejectedValue(
      new CiProviderError("failed with 404", 404)
    );
    const result = await executeTool(
      "get_commit",
      { component: null, sha: OLDER },
      pinned([branchSource])
    );
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("not found");
  });
});

describe("buildPatch", () => {
  const entry = (path: string) => ({
    path,
    status: "renamed",
    added: 1,
    removed: 1,
  });
  const body = " - name: DB_PASSWORD\n+  value: acme-new-pass";

  it("applies the non-code rules when either side of a rename is not code", () => {
    for (const [from, to] of [
      ["deploy/app.yml", "src/app.ts"],
      ["src/app.ts", "deploy/app.yml"],
    ] as const) {
      const { patch } = buildPatch("backend", [entry(to)], {
        text: section(to, body, from),
        truncated: false,
      });
      expect(patch, `${from} -> ${to}`).toContain("name: DB_PASSWORD");
      expect(patch, `${from} -> ${to}`).not.toContain("acme-new-pass");
    }
  });
});

describe("buildPatch: past the total cap", () => {
  it("names the files left without filtering them, withheld ones as such", () => {
    const big = `+${"ordinary text ".repeat(70)}\n`.repeat(5).trimEnd();
    const count = Math.ceil(MAX_PATCH_BYTES / Buffer.byteLength(big)) + 3;
    const paths = Array.from({ length: count }, (_, i) => `f${i}.txt`);
    const last = [...paths, ".env", "z.txt"];
    filteredPaths.length = 0;
    const { files, patch, withheld } = buildPatch(
      "c",
      [...last.map((path) => stat(path)), stat("mode.sh")],
      {
        text: last
          .map((path) => section(path, path === "z.txt" ? "+z" : big))
          .join(""),
        truncated: false,
      }
    );
    const shown = files.filter((f) => !(f.truncated || f.withheld));
    // The file that passed the cap is the last one filtered; "mode.sh" has no
    // patch to leave out.
    expect(shown.map((f) => f.path)).toEqual([
      ...paths.slice(0, shown.length - 1).map((path) => `c/${path}`),
      "c/mode.sh",
    ]);
    expect(filteredPaths).toEqual(paths.slice(0, shown.length));
    expect(shown.length).toBeLessThan(count);
    expect(files.slice(-3)).toEqual([
      expect.objectContaining({ path: "c/.env", withheld: true }),
      expect.objectContaining({ path: "c/z.txt", truncated: true }),
      expect.not.objectContaining({ truncated: true }),
    ]);
    expect(withheld).toBe(1);
    expect(Buffer.byteLength(patch)).toBeLessThanOrEqual(MAX_PATCH_BYTES);
  });
});

/** A path as git writes it: C-quoted with octal bytes when not plain ASCII. */
const gitPath = (side: string, path: string) =>
  /^[\x20-\x7e]*$/.test(path)
    ? side + path
    : `"${side}${[...Buffer.from(path)]
        .map((b) => (b > 126 ? `\\${b.toString(8)}` : String.fromCharCode(b)))
        .join("")}"`;

const renamed = (from: string, to: string, body: string) =>
  `diff --git ${gitPath("a/", from)} ${gitPath("b/", to)}\nsimilarity index 60%\nrename from ${gitPath("", from)}\nrename to ${gitPath("", to)}\n--- ${gitPath("a/", from)}\n+++ ${gitPath("b/", to)}\n@@ -1,9 +1,9 @@\n${body}\n`;

const stat = (path: string, extra: { oldPath?: string } = {}) => ({
  path,
  status: "renamed",
  added: 1,
  removed: 1,
  ...extra,
});

const run = (text: string, ...entries: ReturnType<typeof stat>[]) =>
  buildPatch("c", entries, { text, truncated: false });

describe("buildPatch: renames and paths", () => {
  const plain =
    " db:\n-  password: opening\n-    acmecontinued\n+  password: opening2\n+    acmecont2";
  const props =
    " a=1\n-db.password=acme one\\\n-  acmetail two\n+db.password=acme \\\n+  acmetail2 three";
  const xml =
    " <config>\n-  <password>\n-    acmepw\n+  <password>\n+    acmenew";
  const table = " | user | password |\n |---|---|\n+| amy | acmesummer |";

  it.each([
    ["app.yml", "app.md", plain, ["acmecontinued", "acmecont2"]],
    ["app.yml", "app.json", plain, ["acmecontinued", "acmecont2"]],
    ["app.yml", "app.conf", plain, ["acmecontinued", "acmecont2"]],
    ["app.yml", "app.properties", plain, ["acmecontinued", "acmecont2"]],
    ["app.properties", "app.yml", props, ["acmetail two", "acmetail2"]],
    ["app.properties", "app.txt", props, ["acmetail two", "acmetail2"]],
    ["app.xml", "app.md", xml, ["acmepw", "acmenew"]],
    ["u.md", "u.csv", table, ["acmesummer"]],
  ])("applies the rules of both %s and %s", (one, other, body, secrets) => {
    for (const [from, to] of [
      [one, other],
      [other, one],
    ] as const) {
      const { patch } = run(renamed(from, to, body), stat(to));
      expect(patch).toContain("@@");
      for (const secret of secrets) {
        expect(patch, `${from} -> ${to}`).not.toContain(secret);
      }
    }
  });

  it.each(["credentials-é.json", ".env.é", "id_rsa_é"])(
    "withholds a rename from %s, which git quotes",
    (from) => {
      const result = run(
        renamed(from, "notes.md", " a\n+Zq visible"),
        stat("notes.md")
      );
      expect(result.files[0]?.withheld).toBe(true);
      expect(result.patch).toBe("");
    }
  );

  it.each(["config/.env", "db/seed/users.sql"])(
    "withholds by the diffstat's old path %s",
    (oldPath) => {
      for (const text of [section("notes.md", "+Zq visible"), ""]) {
        const result = run(text, stat("notes.md", { oldPath }));
        expect(result.files[0]?.withheld).toBe(true);
        expect(result.patch).toBe("");
      }
    }
  );

  it("shows the patch of a file whose path git quotes", () => {
    const text = `diff --git ${gitPath("a/", "café.yml")} ${gitPath("b/", "café.yml")}\n--- ${gitPath("a/", "café.yml")}\n+++ ${gitPath("b/", "café.yml")}\n@@ -1 +1 @@\n+v: 2\n`;
    expect(run(text, stat("café.yml")).patch).toContain("+v: 2");
  });

  it("gives a reused path the section of its new file", () => {
    const text =
      renamed("a.yml", "b.yml", " k: 1\n+old: moved") +
      "diff --git a/a.yml b/a.yml\nnew file mode 100644\n--- /dev/null\n+++ b/a.yml\n@@ -0,0 +1 @@\n+brand: new\n";
    const { patch } = run(text, stat("b.yml"), stat("a.yml"));
    expect(patch).toContain("+brand: new");
    expect(patch.split("rename from")).toHaveLength(2);
  });

  it.each(["cc", "combined"])("splits off a diff --%s section", (kind) => {
    const text = `${section("a.yml", "+v: 2")}diff --${kind} .env\nindex 1,2..3\n--- a/.env\n+++ b/.env\n@@@ -1,1 -1,1 +1,1 @@@\n++GREETING hi there\n`;
    expect(splitDiff(text).map((s) => [...s.paths])).toEqual([
      ["a.yml"],
      [".env"],
    ]);
    const result = run(text, stat("a.yml"), stat(".env"));
    expect(result.patch).not.toContain("GREETING");
    expect(result.files[1]?.withheld).toBe(true);
  });

  it.each(["cc", "combined"])(
    "lists the file of a diff --%s section as having no patch shown",
    (kind) => {
      const combined = (path: string) =>
        `diff --${kind} ${path}\nindex 1,2..3\n--- a/${path}\n+++ b/${path}\n@@@ -1,1 -1,1 +1,2 @@@\n++GREETING hi there\n`;
      const { files, patch, withheld } = run(
        section("a.yml", "+v: 2") + combined("b.yml") + combined("new.yml"),
        stat("a.yml"),
        stat("b.yml"),
        // Named by its old path only.
        stat("moved.yml", { oldPath: "new.yml" })
      );
      expect(patch).toContain("+v: 2");
      expect(patch).not.toContain("GREETING");
      expect(files.map((f) => f.truncated)).toEqual([undefined, true, true]);
      expect(withheld).toBe(0);
    }
  );

  it("shows no patch of a file that also has a combined section", () => {
    const text = `${section("a.yml", "+v: 2")}diff --cc a.yml\n@@@ -1 -1 +1 @@@\n++GREETING\n`;
    const { files, patch } = run(text, stat("a.yml"));
    expect(patch).toBe("");
    expect(files[0]?.truncated).toBe(true);
  });

  it("reads git's C escapes in a header", () => {
    const paths = (header: string) => [
      ...(splitDiff(`${header}\nold mode 100644\n`)[0]?.paths ?? []),
    ];
    expect(paths('diff --git "a/q\\"x\\t\\\\y" "b/q\\"x\\t\\\\y"')).toEqual([
      'q"x\t\\y',
    ]);
    expect(paths('diff --git a/old name.yml "b/\\303\\251 b/x.yml"')).toEqual([
      "old name.yml",
      "é b/x.yml",
    ]);
  });
});
