import { describe, expect, it, vi } from "vitest";
import {
  BranchLimitError,
  branchExists,
  commitFile,
  diffPathsThatFit,
  downloadArchive,
  FILE_TOO_LARGE,
  getBranchHead,
  getCommit,
  getDiff,
  getDiffstat,
  listBranches,
  listCommits,
  listRepoDir,
  readRepoFile,
  readRepoFileOrLarge,
  verifyBitbucketAuth,
} from "@/lib/ci/forges/bitbucket";
import { CiProviderError } from "@/lib/ci/types";

const AUTH = { username: "dev@example.test", token: "super-secret-token" };
const REPO = "acme/widgets";

function mockFetch(res: Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return res;
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const basic = (u: string, t: string) =>
  `Basic ${Buffer.from(`${u}:${t}`).toString("base64")}`;

describe("bitbucket commitFile", () => {
  it("posts multipart fields with Basic auth and parses the sha", async () => {
    const m = mockFetch(
      new Response(null, {
        status: 201,
        headers: {
          Location:
            "https://api.bitbucket.org/2.0/repositories/acme/widgets/commit/abc123def",
        },
      })
    );
    const out = await commitFile(
      AUTH,
      REPO,
      "main",
      ".woodpecker.yaml",
      "steps: []\n",
      "add pipeline",
      m.impl
    );
    expect(out).toEqual({ sha: "abc123def" });
    const call = m.calls[0] as (typeof m.calls)[number];
    expect(call.url).toBe(
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/src"
    );
    expect(call.init.method).toBe("POST");
    expect(new Headers(call.init.headers).get("authorization")).toBe(
      basic(AUTH.username, AUTH.token)
    );
    const form = call.init.body as FormData;
    expect(form.get(".woodpecker.yaml")).toBeTruthy();
    expect(await (form.get(".woodpecker.yaml") as Blob).text()).toBe(
      "steps: []\n"
    );
    expect(form.get("message")).toBe("add pipeline");
    expect(form.get("branch")).toBe("main");
  });

  it("reports status and Bitbucket message without the token", async () => {
    const m = mockFetch(
      Response.json(
        { type: "error", error: { message: "You do not have access" } },
        { status: 403 }
      )
    );
    const err = await commitFile(AUTH, REPO, "main", "a", "b", "m", m.impl)
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(CiProviderError);
    expect(err.status).toBe(403);
    expect(err.message).toContain("403");
    expect(err.message).toContain("You do not have access");
    expect(err.message).not.toContain(AUTH.token);
  });

  it("hides transport errors", async () => {
    const impl = vi.fn(async () => {
      throw new Error(`boom ${AUTH.token}`);
    }) as unknown as typeof fetch;
    const err = await commitFile(AUTH, REPO, "main", "a", "b", "m", impl)
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(CiProviderError);
    expect(err.status).toBe(0);
    expect(err.message).not.toContain(AUTH.token);
  });

  it("fails when Location has no commit sha", async () => {
    const m = mockFetch(new Response(null, { status: 201 }));
    await expect(
      commitFile(AUTH, REPO, "main", "a", "b", "m", m.impl)
    ).rejects.toBeInstanceOf(CiProviderError);
  });
});

describe("bitbucket transport hardening", () => {
  it("does not follow redirects and sets a 15 s timeout", async () => {
    const m = mockFetch(
      new Response(null, {
        status: 201,
        headers: {
          Location:
            "https://api.bitbucket.org/2.0/repositories/acme/widgets/commit/abc1234",
        },
      })
    );
    await commitFile(AUTH, REPO, "main", "a.yaml", "b", "m", m.impl);
    const init = m.calls[0]?.init as RequestInit;
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("reports a redirect instead of following it", async () => {
    const m = mockFetch(
      new Response(null, {
        status: 302,
        headers: { Location: "https://id.atlassian.com/login" },
      })
    );
    const err = await commitFile(AUTH, REPO, "main", "a", "b", "m", m.impl)
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(CiProviderError);
    expect(err.status).toBe(302);
    expect(err.message).toBe(
      "Bitbucket POST acme/widgets/src redirected — check the URL/Access"
    );
    expect(m.calls).toHaveLength(1);
  });

  it("reports a timeout with a fixed message and status 0", async () => {
    const impl = vi.fn(async () => {
      throw new DOMException(`timed out ${AUTH.token}`, "TimeoutError");
    }) as unknown as typeof fetch;
    const err = await commitFile(AUTH, REPO, "main", "a", "b", "m", impl)
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(CiProviderError);
    expect(err.status).toBe(0);
    expect(err.message).toBe("Bitbucket POST acme/widgets/src timed out");
  });
});

describe("bitbucket input validation", () => {
  const never = () => {
    const impl = vi.fn();
    return { impl, fetchImpl: impl as unknown as typeof fetch };
  };

  it.each(["", "message", "branch", "/etc/x", "a/../b", "../x"])(
    "rejects path %j",
    async (path) => {
      const f = never();
      await expect(
        commitFile(AUTH, REPO, "main", path, "c", "m", f.fetchImpl)
      ).rejects.toThrow();
      expect(f.impl).not.toHaveBeenCalled();
    }
  );

  it.each([
    "",
    "ma in",
    "main\n",
    "a\tb",
    "a\u0000b",
    ".",
    "..",
    "a/../b",
    "a/./b",
    "../main",
    "./main",
    "main/..",
    "main/.",
  ])("rejects branch %j", async (branch) => {
    const f = never();
    await expect(
      commitFile(AUTH, REPO, branch, "a.yaml", "c", "m", f.fetchImpl)
    ).rejects.toThrow();
    expect(f.impl).not.toHaveBeenCalled();
  });

  it.each([
    "acme",
    "acme/widgets/extra",
    "../widgets",
    "acme/..",
    "a b/c",
    "acme/w?x=1",
    "",
  ])("rejects repo %j", async (repo) => {
    const f = never();
    await expect(
      commitFile(AUTH, repo, "main", "a.yaml", "c", "m", f.fetchImpl)
    ).rejects.toThrow();
    expect(f.impl).not.toHaveBeenCalled();
  });

  it("truncates long error details to 300 characters", async () => {
    const m = mockFetch(
      Response.json(
        { type: "error", error: { message: "x".repeat(1000) } },
        { status: 500 }
      )
    );
    const err = await commitFile(AUTH, REPO, "main", "a", "b", "m", m.impl)
      .then(() => null)
      .catch((e) => e);
    expect(err.message).toContain("x".repeat(300));
    expect(err.message).not.toContain("x".repeat(301));
  });
});

describe("bitbucket branchExists", () => {
  it("is true on 200 and encodes the branch name", async () => {
    const m = mockFetch(new Response("{}", { status: 200 }));
    expect(await branchExists(AUTH, REPO, "feature/x", m.impl)).toBe(true);
    const call = m.calls[0] as (typeof m.calls)[number];
    expect(call.url).toBe(
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/refs/branches/feature%2Fx"
    );
    expect(call.init.method).toBe("GET");
  });

  it("is false on 404", async () => {
    const m = mockFetch(new Response("{}", { status: 404 }));
    expect(await branchExists(AUTH, REPO, "gone", m.impl)).toBe(false);
  });

  it("throws CiProviderError on other statuses", async () => {
    const m = mockFetch(new Response("{}", { status: 500 }));
    const err = await branchExists(AUTH, REPO, "main", m.impl)
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(CiProviderError);
    expect(err.status).toBe(500);
  });

  it("rejects invalid branch names before fetching", async () => {
    const m = mockFetch(new Response("{}", { status: 200 }));
    // "." and ".." segments collapse in the URL and would ask about another
    // ref (a false "exists").
    for (const branch of ["a b", ".", "..", "release/../main", "a/./b"]) {
      await expect(branchExists(AUTH, REPO, branch, m.impl)).rejects.toThrow(
        /Invalid branch name/
      );
    }
    expect(m.calls).toHaveLength(0);
  });

  it("still accepts dots inside a segment", async () => {
    const m = mockFetch(new Response("{}", { status: 200 }));
    expect(await branchExists(AUTH, REPO, "release/1.2.x", m.impl)).toBe(true);
    expect(await branchExists(AUTH, REPO, "v1..2", m.impl)).toBe(true);
  });
});

describe("bitbucket readRepoFile", () => {
  it("encodes each path segment and keeps the slash between them", async () => {
    const m = mockFetch(new Response("services: {}\n", { status: 200 }));
    const out = await readRepoFile(
      AUTH,
      REPO,
      "feature/x",
      "docker dir/compose file.yaml",
      m.impl
    );
    expect(out).toBe("services: {}\n");
    expect((m.calls[0] as (typeof m.calls)[number]).url).toBe(
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/src/feature/x/docker%20dir/compose%20file.yaml"
    );
  });

  it("returns null on 404", async () => {
    const m = mockFetch(new Response("{}", { status: 404 }));
    expect(await readRepoFile(AUTH, REPO, "main", "nope.yaml", m.impl)).toBe(
      null
    );
  });

  it("returns null for a file over 256 KiB", async () => {
    const m = mockFetch(new Response("a".repeat(256 * 1024 + 1)));
    expect(await readRepoFile(AUTH, REPO, "main", "big.yaml", m.impl)).toBe(
      null
    );
  });

  it("reports a file over 256 KiB as FILE_TOO_LARGE for fail-closed callers", async () => {
    const m = mockFetch(new Response("a".repeat(256 * 1024 + 1)));
    expect(
      await readRepoFileOrLarge(AUTH, REPO, "main", "big.yaml", m.impl)
    ).toBe(FILE_TOO_LARGE);
    const missing = mockFetch(new Response("nope", { status: 404 }));
    expect(
      await readRepoFileOrLarge(AUTH, REPO, "main", "x.yaml", missing.impl)
    ).toBeNull();
  });

  it("still throws on other failures", async () => {
    const m = mockFetch(new Response("{}", { status: 500 }));
    await expect(
      readRepoFile(AUTH, REPO, "main", "a.yaml", m.impl)
    ).rejects.toBeInstanceOf(CiProviderError);
  });

  it("refuses a path that climbs out", async () => {
    const m = mockFetch(new Response(""));
    await expect(
      readRepoFile(AUTH, REPO, "main", "../x", m.impl)
    ).rejects.toThrow();
  });
});

describe("bitbucket listBranches", () => {
  it("follows next links", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/refs/branches?pagelen=100&page=2";
    const pages = [
      Response.json({ values: [{ name: "main" }], next }),
      Response.json({ values: [{ name: "release/2026-11" }] }),
    ];
    const calls: string[] = [];
    const impl = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return pages.shift() as Response;
    }) as unknown as typeof fetch;
    expect(await listBranches(AUTH, REPO, impl)).toEqual([
      "main",
      "release/2026-11",
    ]);
    expect(calls).toEqual([
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/refs/branches?pagelen=100",
      next,
    ]);
  });

  it.each([
    ["another host", "https://evil.example.test/steal"],
    [
      "another casing of the repo",
      "https://api.bitbucket.org/2.0/repositories/ACME/widgets/refs/branches?page=2",
    ],
  ])(
    "throws instead of a partial list when next points to %s",
    async (_label, next) => {
      const m = mockFetch(Response.json({ values: [{ name: "main" }], next }));
      await expect(listBranches(AUTH, REPO, m.impl)).rejects.toBeInstanceOf(
        CiProviderError
      );
      // The credentials never went there.
      expect(m.calls).toHaveLength(1);
    }
  );

  it("throws BranchLimitError past 5000 branches", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/refs/branches?pagelen=100&page=2";
    const impl = vi.fn(async () =>
      Response.json({ values: [{ name: "main" }], next })
    ) as unknown as typeof fetch;
    const result = listBranches(AUTH, REPO, impl);
    await expect(result).rejects.toBeInstanceOf(BranchLimitError);
    await expect(result).rejects.toBeInstanceOf(CiProviderError);
    expect(impl).toHaveBeenCalledTimes(50);
  });

  it("listBranches off-API next is not a BranchLimitError", async () => {
    const m = mockFetch(
      Response.json({
        values: [{ name: "main" }],
        next: "https://evil.example.com/x",
      })
    );
    const result = listBranches(AUTH, REPO, m.impl);
    await expect(result).rejects.toBeInstanceOf(CiProviderError);
    await expect(result).rejects.not.toBeInstanceOf(BranchLimitError);
  });

  it("throws on 404 rather than reporting no branches", async () => {
    const m = mockFetch(new Response("{}", { status: 404 }));
    await expect(listBranches(AUTH, REPO, m.impl)).rejects.toBeInstanceOf(
      CiProviderError
    );
  });
});

describe("bitbucket listRepoDir", () => {
  it("lists the root and maps entry types", async () => {
    const m = mockFetch(
      Response.json({
        values: [
          { path: "compose.yaml", type: "commit_file" },
          { path: "backend", type: "commit_directory" },
        ],
      })
    );
    expect(await listRepoDir(AUTH, REPO, "main", "", m.impl)).toEqual([
      { path: "compose.yaml", type: "file" },
      { path: "backend", type: "dir" },
    ]);
    expect((m.calls[0] as (typeof m.calls)[number]).url).toBe(
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/src/main/?pagelen=100"
    );
  });

  it("follows next links", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/src/main/backend/?pagelen=100&page=2";
    const pages = [
      Response.json({
        values: [{ path: "backend/Dockerfile", type: "commit_file" }],
        next,
      }),
      Response.json({ values: [{ path: "backend/a", type: "commit_file" }] }),
    ];
    const calls: string[] = [];
    const impl = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return pages.shift() as Response;
    }) as unknown as typeof fetch;
    const out = await listRepoDir(AUTH, REPO, "main", "backend", impl);
    expect(out.map((e) => e.path)).toEqual(["backend/Dockerfile", "backend/a"]);
    expect(calls[1]).toBe(next);
  });

  it("does not follow a next link to another host", async () => {
    const m = mockFetch(
      Response.json({
        values: [{ path: "a", type: "commit_file" }],
        next: "https://evil.example.test/steal",
      })
    );
    await listRepoDir(AUTH, REPO, "main", "", m.impl);
    expect(m.calls).toHaveLength(1);
  });

  it("is empty on 404", async () => {
    const m = mockFetch(new Response("{}", { status: 404 }));
    expect(await listRepoDir(AUTH, REPO, "main", "x", m.impl)).toEqual([]);
  });
});

describe("bitbucket verifyBitbucketAuth", () => {
  it("reads a registered repository with Basic auth", async () => {
    const m = mockFetch(new Response("{}", { status: 200 }));
    await verifyBitbucketAuth(AUTH, REPO, m.impl);
    expect(m.calls[0]?.url).toBe(
      "https://api.bitbucket.org/2.0/repositories/acme/widgets"
    );
    expect(new Headers(m.calls[0]?.init.headers).get("Authorization")).toBe(
      basic(AUTH.username, AUTH.token)
    );
  });

  it("reads the account when no repository is registered", async () => {
    const m = mockFetch(new Response("{}", { status: 200 }));
    await verifyBitbucketAuth(AUTH, null, m.impl);
    expect(m.calls[0]?.url).toBe("https://api.bitbucket.org/2.0/user");
  });

  it("throws a CiProviderError with the status, never the token", async () => {
    const m = mockFetch(new Response("{}", { status: 401 }));
    const error = await verifyBitbucketAuth(AUTH, null, m.impl).catch((e) => e);
    expect(error).toBeInstanceOf(CiProviderError);
    expect(error.status).toBe(401);
    expect(error.message).not.toContain(AUTH.token);
  });
});

describe("bitbucket getBranchHead", () => {
  it("reads target.hash of the branch with Basic auth", async () => {
    const m = mockFetch(
      Response.json({ name: "release/x", target: { hash: "a".repeat(40) } })
    );
    expect(await getBranchHead(AUTH, REPO, "release/x", m.impl)).toBe(
      "a".repeat(40)
    );
    const call = m.calls[0] as (typeof m.calls)[number];
    expect(call.url).toBe(
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/refs/branches/release%2Fx"
    );
    expect(new Headers(call.init.headers).get("authorization")).toBe(
      basic(AUTH.username, AUTH.token)
    );
  });

  it("fails when the response carries no hash", async () => {
    const m = mockFetch(Response.json({ name: "main" }));
    await expect(getBranchHead(AUTH, REPO, "main", m.impl)).rejects.toThrow(
      CiProviderError
    );
  });
});

const SHA = "abc123def456abc123def456abc123def456abcd";

describe("bitbucket downloadArchive", () => {
  it("gets the tar.gz from bitbucket.org with Basic auth", async () => {
    const m = mockFetch(new Response("bytes", { status: 200 }));
    const stream = await downloadArchive(AUTH, REPO, SHA, m.impl);
    expect(await new Response(stream).text()).toBe("bytes");
    const call = m.calls[0] as (typeof m.calls)[number];
    expect(call.url).toBe(
      `https://bitbucket.org/acme/widgets/get/${SHA}.tar.gz`
    );
    expect(new Headers(call.init.headers).get("authorization")).toBe(
      basic(AUTH.username, AUTH.token)
    );
  });

  it("follows a redirect to https without forwarding the credentials", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return calls.length === 1
        ? new Response(null, {
            status: 302,
            headers: { Location: "https://cdn.example.test/signed.tar.gz" },
          })
        : new Response("tgz");
    }) as unknown as typeof fetch;
    const stream = await downloadArchive(AUTH, REPO, SHA, impl);
    expect(await new Response(stream).text()).toBe("tgz");
    expect(calls[1]?.url).toBe("https://cdn.example.test/signed.tar.gz");
    expect(new Headers(calls[1]?.init.headers).get("authorization")).toBeNull();
  });

  it("refuses a redirect to a non-https location", async () => {
    const m = mockFetch(
      new Response(null, {
        status: 302,
        headers: { Location: "http://evil.example.test/x" },
      })
    );
    await expect(downloadArchive(AUTH, REPO, SHA, m.impl)).rejects.toThrow(
      CiProviderError
    );
  });

  it("throws a CiProviderError on a failure status", async () => {
    const m = mockFetch(new Response("no", { status: 403 }));
    await expect(
      downloadArchive(AUTH, REPO, SHA, m.impl)
    ).rejects.toMatchObject({
      status: 403,
    });
  });

  it("rejects a sha that is not hex", async () => {
    const m = mockFetch(new Response("x"));
    await expect(
      downloadArchive(AUTH, REPO, "../main", m.impl)
    ).rejects.toThrow("Invalid");
  });
});

const PREFIX = "https://api.bitbucket.org/2.0/repositories/acme/widgets";
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function sequenceFetch(responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const queue = [...responses];
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = queue.shift();
    if (!next) throw new Error("unexpected extra request");
    return next;
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const rawCommit = (over: Record<string, unknown> = {}) => ({
  hash: "abc1234def",
  date: "2026-11-30T10:00:00+00:00",
  message: "fix: thing\n\nbody",
  author: {
    raw: "Jane Doe <jane@example.com>",
    user: { display_name: "Jane D." },
  },
  ...over,
});

describe("bitbucket history reads", () => {
  it("listCommits builds the URL with an encoded revision, limit and path", async () => {
    const m = sequenceFetch([json({ values: [rawCommit()] })]);
    const out = await listCommits(
      AUTH,
      REPO,
      "feature/x#y",
      { path: "src/a b.ts", limit: 15 },
      m.impl
    );
    expect(m.calls[0]?.url).toBe(
      `${PREFIX}/commits/feature/x%23y?pagelen=15&path=src%2Fa%20b.ts`
    );
    expect(out).toEqual([
      {
        hash: "abc1234def",
        date: "2026-11-30T10:00:00+00:00",
        authorName: "Jane D.",
        message: "fix: thing\n\nbody",
      },
    ]);
  });

  it("listCommits omits path when absent and rejects a bad revision", async () => {
    const m = sequenceFetch([json({ values: [] })]);
    await listCommits(AUTH, REPO, "main", { limit: 5 }, m.impl);
    expect(m.calls[0]?.url).toBe(`${PREFIX}/commits/main?pagelen=5`);
    await expect(
      listCommits(AUTH, REPO, "a/../b", { limit: 5 }, m.impl)
    ).rejects.toThrow();
  });

  it("takes the author name from raw without the e-mail", async () => {
    const m = sequenceFetch([
      json({
        values: [
          rawCommit({ author: { raw: "Jane Doe <jane@example.com>" } }),
          rawCommit({ author: { raw: "<ghost@example.com>" } }),
          rawCommit({ author: { raw: "ghost@example.com" } }),
          rawCommit({ author: undefined }),
        ],
      }),
    ]);
    const out = await listCommits(AUTH, REPO, "main", { limit: 4 }, m.impl);
    expect(out.map((c) => c.authorName)).toEqual([
      "Jane Doe",
      "Unknown",
      "Unknown",
      "Unknown",
    ]);
    expect(JSON.stringify(out)).not.toContain("@");
  });

  it("getCommit reads /commit/{sha} and validates the sha", async () => {
    const m = sequenceFetch([json(rawCommit())]);
    const out = await getCommit(AUTH, REPO, "abc1234def", m.impl);
    expect(m.calls[0]?.url).toBe(`${PREFIX}/commit/abc1234def`);
    expect(out.authorName).toBe("Jane D.");
    await expect(getCommit(AUTH, REPO, "../x", m.impl)).rejects.toThrow();
  });

  it("getDiffstat follows next links and caps at 500 files", async () => {
    const entry = (n: number) => ({
      status: "modified",
      lines_added: n,
      lines_removed: 1,
      new: { path: `f${n}.ts` },
    });
    const m = sequenceFetch([
      json({
        values: [
          entry(1),
          {
            status: "removed",
            lines_added: 0,
            lines_removed: 9,
            old: { path: "gone.ts" },
          },
        ],
        next: `${PREFIX}/diffstat/abc1234def?page=2`,
      }),
      json({ values: [entry(3)] }),
    ]);
    const out = await getDiffstat(AUTH, REPO, "abc1234def", {}, m.impl);
    expect(m.calls.map((c) => c.url)).toEqual([
      `${PREFIX}/diffstat/abc1234def?pagelen=500`,
      `${PREFIX}/diffstat/abc1234def?page=2`,
    ]);
    expect(out).toEqual([
      { path: "f1.ts", status: "modified", added: 1, removed: 1 },
      { path: "gone.ts", status: "removed", added: 0, removed: 9 },
      { path: "f3.ts", status: "modified", added: 3, removed: 1 },
    ]);

    const big = Array.from({ length: 100 }, (_, i) => entry(i));
    const pages = Array.from({ length: 6 }, () =>
      json({ values: big, next: `${PREFIX}/diffstat/abc1234def?page=n` })
    );
    const m2 = sequenceFetch(pages);
    const capped = await getDiffstat(AUTH, REPO, "abc1234def", {}, m2.impl);
    expect(capped).toHaveLength(500);
    expect(m2.calls).toHaveLength(5);

    const m3 = sequenceFetch([json({ values: big }), json({ values: big })]);
    const opts = { limit: 30 };
    const few = await getDiffstat(AUTH, REPO, "abc1234def", opts, m3.impl);
    expect(few).toHaveLength(30);
    expect(m3.calls).toHaveLength(1);

    const m4 = sequenceFetch(
      Array.from({ length: 7 }, () =>
        json({ values: big, next: `${PREFIX}/diffstat/abc1234def?page=n` })
      )
    );
    const more = await getDiffstat(
      AUTH,
      REPO,
      "abc1234def",
      { limit: 700 },
      m4.impl
    );
    expect(more).toHaveLength(700);
  });

  it("diffPathsThatFit keeps the request line under Bitbucket's 4,094 characters", () => {
    const groups = Array.from({ length: 200 }, (_, i) => [
      `src/main/java/com/example/a folder/File${i}.java`,
      `src/main/java/com/example/b/File${i}.java`,
    ]);
    const fit = diffPathsThatFit(groups);
    const line = (n: number) =>
      groups
        .slice(0, n)
        .flat()
        .map((p) => `path=${encodeURIComponent(p)}`)
        .join("&").length;
    expect(line(fit)).toBeLessThanOrEqual(3500);
    expect(line(fit + 1)).toBeGreaterThan(3400);
    expect(diffPathsThatFit(groups.slice(0, 3))).toBe(3);
    expect(diffPathsThatFit([])).toBe(0);
    expect(diffPathsThatFit([["x".repeat(4000)]])).toBe(0);
  });

  it("getDiffstat refuses a next link outside the API", async () => {
    const m = sequenceFetch([
      json({ values: [], next: "https://evil.example.com/x" }),
    ]);
    await expect(
      getDiffstat(AUTH, REPO, "abc1234def", {}, m.impl)
    ).rejects.toBeInstanceOf(CiProviderError);
  });

  it("getDiff follows an API redirect with credentials and reads the text", async () => {
    const m = sequenceFetch([
      new Response(null, {
        status: 302,
        headers: { location: `${PREFIX}/diff/acme/widgets:abc1234def..p?x=1` },
      }),
      new Response("diff --git a/x b/x\n", { status: 200 }),
    ]);
    const out = await getDiff(AUTH, REPO, "abc1234def", {}, m.impl);
    expect(out).toEqual({ text: "diff --git a/x b/x\n", truncated: false });
    expect(m.calls[0]?.url).toBe(`${PREFIX}/diff/abc1234def`);
    expect(new Headers(m.calls[1]?.init.headers).get("authorization")).toBe(
      basic(AUTH.username, AUTH.token)
    );
  });

  it("getDiff does not send credentials to a redirect outside the API", async () => {
    const m = sequenceFetch([
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example.com/d" },
      }),
    ]);
    await expect(
      getDiff(AUTH, REPO, "abc1234def", {}, m.impl)
    ).rejects.toBeInstanceOf(CiProviderError);
    expect(m.calls).toHaveLength(1);
  });

  it("getDiff caps the read at 2 MiB and marks truncation", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    const m = sequenceFetch([new Response(body, { status: 200 })]);
    const out = await getDiff(AUTH, REPO, "abc1234def", {}, m.impl);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBe(2 * 1024 * 1024);
  });

  const RANGE = { from: "abc1234def", to: "fed4321cba" };
  // "From A to B" is the spec B..A, two trees (topic=false).
  const SPEC = "fed4321cba..abc1234def";

  it("getDiffstat and getDiff compare two commits, destination first", async () => {
    const m = sequenceFetch([
      json({ values: [] }),
      new Response("diff --git a/x b/x\n", { status: 200 }),
    ]);
    await getDiffstat(AUTH, REPO, RANGE, {}, m.impl);
    await getDiff(AUTH, REPO, RANGE, {}, m.impl);
    expect(m.calls.map((c) => c.url)).toEqual([
      `${PREFIX}/diffstat/${SPEC}?pagelen=500&topic=false`,
      `${PREFIX}/diff/${SPEC}?topic=false`,
    ]);
  });

  it("getDiffstat and getDiff filter by path, the diff by several", async () => {
    const m = sequenceFetch([
      json({ values: [] }),
      new Response("", { status: 200 }),
    ]);
    const path = "src/a b+c.ts";
    await getDiffstat(AUTH, REPO, RANGE, { path }, m.impl);
    await getDiff(AUTH, REPO, RANGE, { paths: [path, "b.ts"] }, m.impl);
    expect(m.calls.map((c) => c.url)).toEqual([
      `${PREFIX}/diffstat/${SPEC}?pagelen=500&topic=false&path=src%2Fa%20b%2Bc.ts`,
      `${PREFIX}/diff/${SPEC}?topic=false&path=src%2Fa%20b%2Bc.ts&path=b.ts`,
    ]);
  });

  it("getDiffstat and getDiff refuse a bad hash or path before any request", async () => {
    const m = sequenceFetch([]);
    const bad = [
      [{ from: "main", to: "fed4321cba" }, undefined],
      [{ from: "abc1234def", to: "fed4321cba..0" }, undefined],
      [RANGE, "../x"],
      [RANGE, "/etc/x"],
    ] as const;
    for (const [target, path] of bad) {
      await expect(
        getDiffstat(AUTH, REPO, target, { path }, m.impl)
      ).rejects.toThrow("Invalid");
      await expect(
        getDiff(AUTH, REPO, target, { paths: path ? [path] : [] }, m.impl)
      ).rejects.toThrow("Invalid");
    }
    expect(m.calls).toHaveLength(0);
  });

  it("getDiff of two commits refuses a redirect outside the API", async () => {
    const m = sequenceFetch([
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example.com/d" },
      }),
    ]);
    await expect(getDiff(AUTH, REPO, RANGE, {}, m.impl)).rejects.toBeInstanceOf(
      CiProviderError
    );
    expect(m.calls).toHaveLength(1);
  });
});

describe("bitbucket diffstat paths", () => {
  it("keeps the old path of a rename only", async () => {
    const value = (from: string, to: string) => ({
      status: "renamed",
      lines_added: 1,
      lines_removed: 1,
      old: { path: from },
      new: { path: to },
    });
    const m = sequenceFetch([
      json({ values: [value("a.yml", "b.yml"), value("c.yml", "c.yml")] }),
    ]);
    const out = await getDiffstat(AUTH, REPO, "abc1234def", {}, m.impl);
    expect(out.map((e) => e.oldPath)).toEqual(["a.yml", undefined]);
    expect(out[1]).not.toHaveProperty("oldPath");
  });
});
