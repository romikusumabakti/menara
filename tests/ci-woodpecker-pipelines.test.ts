import { describe, expect, it, vi } from "vitest";
import { CiProviderError } from "@/lib/ci/types";
import { createWoodpeckerProvider } from "@/lib/ci/woodpecker";

const BASE = "https://ci.example.test";
const TOKEN = "super-secret-token";

type Call = { url: string; method: string; headers: Headers };

function mockFetch(responses: Response[]) {
  const calls: Call[] = [];
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra request");
    return next;
  });
  return {
    calls,
    provider: createWoodpeckerProvider(BASE, TOKEN, impl as never),
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

// Shaped like the Woodpecker v3 pipeline object, with fictional values.
const raw = (over: Record<string, unknown> = {}) => ({
  id: 501,
  number: 7,
  author: "alice",
  parent: 0,
  event: "push",
  event_reason: null,
  status: "success",
  errors: null,
  created: 1_700_000_000,
  updated: 1_700_000_100,
  started: 1_700_000_010,
  finished: 1_700_000_090,
  deploy_to: "",
  deploy_task: "",
  commit: "0123456789abcdef0123456789abcdef01234567",
  branch: "main",
  rerun_count: 0,
  ref: "refs/heads/main",
  refspec: "main:main",
  author_avatar: "",
  forge_url: "",
  reviewed_by: "",
  reviewed: 0,
  changed_files: [],
  version: "",
  title: "",
  message: "Add a widget",
  timestamp: 1_700_000_000,
  sender: "alice",
  author_email: "alice@example.test",
  ...over,
});

const b64 = (text: string | Uint8Array) => Buffer.from(text).toString("base64");

describe("woodpecker listPipelines", () => {
  it("parses pipelines and keeps push/manual of the branch only", async () => {
    const { calls, provider } = mockFetch([
      json([
        raw({ number: 5 }),
        raw({ number: 9, event: "manual", status: "running" }),
        raw({ number: 8, event: "tag" }),
        raw({ number: 7, event: "pull_request" }),
        raw({ number: 6, branch: "other" }),
        raw({ number: 4, status: "weird" }),
      ]),
    ]);
    const list = await provider.listPipelines("2", "main", 30);
    expect(list.map((p) => [p.number, p.event, p.status])).toEqual([
      [9, "manual", "running"],
      [5, "push", "success"],
    ]);
    expect(list[1]).toMatchObject({
      branch: "main",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      message: "Add a widget",
      author: "alice",
      errors: [],
    });
    const url = new URL(calls[0]?.url ?? "");
    expect(`${url.origin}${url.pathname}`).toBe(
      `${BASE}/api/repos/2/pipelines`
    );
    expect(url.searchParams.get("branch")).toBe("main");
    expect(url.searchParams.get("perPage")).toBe("30");
    expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("answers an empty list when the answer is not a list", async () => {
    const { provider } = mockFetch([json(null)]);
    await expect(provider.listPipelines("2", "main", 5)).resolves.toEqual([]);
  });

  it("maps unix seconds and zero to null", async () => {
    const { provider } = mockFetch([
      json([
        raw({
          started: 0,
          finished: 0,
          status: "pending",
          errors: [
            { type: "linter", message: "bad config", is_warning: false },
          ],
        }),
      ]),
    ]);
    const [p] = await provider.listPipelines("2", "main", 5);
    expect(p?.createdAt).toEqual(new Date(1_700_000_000_000));
    expect(p?.startedAt).toBeNull();
    expect(p?.finishedAt).toBeNull();
    expect(p?.errors).toEqual(["bad config"]);
  });

  it("throws CiProviderError without the token on failure", async () => {
    const { provider } = mockFetch([json({}, 500)]);
    const err = await provider
      .listPipelines("2", "main", 5)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CiProviderError);
    expect((err as CiProviderError).status).toBe(500);
    expect((err as CiProviderError).message).not.toContain(TOKEN);
  });
});

describe("woodpecker getPipelineDetail", () => {
  it("parses workflows and steps", async () => {
    const { calls, provider } = mockFetch([
      json({
        ...raw({ branch: "feature/x", event: "manual" }),
        workflows: [
          {
            id: 11,
            pipeline_id: 501,
            pid: 1,
            name: "build",
            state: "failure",
            started: 1_700_000_010,
            finished: 0,
            agent_id: 3,
            children: [
              {
                id: 21,
                uuid: "u-1",
                pipeline_id: 501,
                pid: 2,
                ppid: 1,
                name: "clone",
                state: "success",
                exit_code: 0,
                started: 1_700_000_011,
                finished: 1_700_000_012,
                type: "clone",
              },
              {
                id: 22,
                uuid: "u-2",
                pipeline_id: 501,
                pid: 3,
                ppid: 1,
                name: "test",
                state: "failure",
                exit_code: 2,
                error: "exit status 2",
                started: 0,
                finished: 0,
                type: "commands",
              },
            ],
          },
        ],
      }),
    ]);
    const detail = await provider.getPipelineDetail("2", 7);
    expect(calls[0]?.url).toBe(`${BASE}/api/repos/2/pipelines/7`);
    // The branch is not filtered here; the service checks it.
    expect(detail).toMatchObject({ number: 7, branch: "feature/x" });
    expect(detail?.workflows).toHaveLength(1);
    const [workflow] = detail?.workflows ?? [];
    expect(workflow).toMatchObject({ id: 11, name: "build", state: "failure" });
    expect(workflow?.steps[0]).toMatchObject({
      id: 21,
      pid: 2,
      name: "clone",
      state: "success",
      exitCode: 0,
      error: null,
      startedAt: new Date(1_700_000_011_000),
    });
    expect(workflow?.steps[1]).toMatchObject({
      id: 22,
      exitCode: 2,
      error: "exit status 2",
      startedAt: null,
      finishedAt: null,
    });
  });

  it("returns null on 404", async () => {
    const { provider } = mockFetch([json({}, 404)]);
    await expect(provider.getPipelineDetail("2", 99)).resolves.toBeNull();
  });
});

describe("woodpecker getStepLog", () => {
  const entry = (line: number, text: string | Uint8Array) => ({
    id: line,
    step_id: 22,
    time: line,
    line,
    data: b64(text),
    type: 0,
  });

  it("decodes and tails a long log", async () => {
    const entries = Array.from({ length: 6000 }, (_, i) =>
      entry(i, `line ${i}\n`)
    ).reverse();
    const { calls, provider } = mockFetch([json(entries)]);
    const log = await provider.getStepLog("2", 7, 22, 5000);
    expect(calls[0]?.url).toBe(`${BASE}/api/repos/2/logs/7/22`);
    expect(log.truncated).toBe(true);
    expect(log.lines).toHaveLength(5000);
    expect(log.lines[0]).toBe("line 1000");
    expect(log.lines.at(-1)).toBe("line 5999");
  });

  it("keeps ANSI verbatim and survives invalid UTF-8", async () => {
    const bad = new Uint8Array([0x62, 0x61, 0x64, 0xff, 0x0a]);
    const { provider } = mockFetch([
      json([entry(1, "\u001b[31mred\u001b[0m\n"), entry(2, bad)]),
    ]);
    const log = await provider.getStepLog("2", 7, 22, 100);
    expect(log.truncated).toBe(false);
    expect(log.lines[0]).toBe("\u001b[31mred\u001b[0m");
    expect(log.lines[1]).toBe("bad�");
  });

  it("answers an empty log on 404", async () => {
    const { provider } = mockFetch([json({}, 404)]);
    await expect(provider.getStepLog("2", 7, 22, 10)).resolves.toEqual({
      lines: [],
      truncated: false,
    });
  });
});

describe("woodpecker cancel and restart", () => {
  it("cancel posts to /cancel", async () => {
    const { calls, provider } = mockFetch([json({})]);
    await provider.cancelPipeline("2", 7);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(`${BASE}/api/repos/2/pipelines/7/cancel`);
  });

  it("restart returns the new number", async () => {
    const { calls, provider } = mockFetch([json(raw({ number: 8 }))]);
    await expect(provider.restartPipeline("2", 7)).resolves.toEqual({
      number: 8,
    });
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(`${BASE}/api/repos/2/pipelines/7`);
  });

  it("restart rejects an answer without a number", async () => {
    const { provider } = mockFetch([json({})]);
    await expect(provider.restartPipeline("2", 7)).rejects.toBeInstanceOf(
      CiProviderError
    );
  });
});
