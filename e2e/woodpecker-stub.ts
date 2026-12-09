import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A tiny local stand-in for the Woodpecker API, so the services specs
 * register services without a real CI: it lists `repos`, activates one,
 * takes its settings and secrets, and answers pipeline calls with an empty
 * list or pipeline #1. Nothing is stored beyond what the answers need.
 */
export type WoodpeckerStub = {
  baseUrl: string;
  /** Every request as `METHOD /path`, for assertions. */
  calls: string[];
  /** Replaces the repo's stored pipelines (answered by list, detail, cancel, restart). */
  setPipelines: (repoId: number, pipelines: StubPipeline[]) => void;
  close: () => Promise<void>;
};

export type StubRepo = { id: number; fullName: string; forgeRemoteId: string };

/** A pipeline in Woodpecker's wire shape (the keys the provider reads). */
export type StubPipeline = {
  number: number;
  status: string;
  event?: string;
  branch?: string;
  commit?: string;
  message?: string;
  author?: string;
  created?: number;
  started?: number;
  finished?: number;
  workflows?: {
    id: number;
    name: string;
    state: string;
    children: {
      id: number;
      pid: number;
      name: string;
      state: string;
      exit_code: number;
      error?: string;
      started?: number;
      finished?: number;
    }[];
  }[];
  /** Log lines per step id, served base64 encoded. */
  logs?: Record<number, string[]>;
};

export async function startWoodpeckerStub(
  repos: readonly StubRepo[]
): Promise<WoodpeckerStub> {
  const calls: string[] = [];
  const active = new Set<number>();
  const pipelines = new Map<number, StubPipeline[]>();
  const wire = (p: StubPipeline) => ({
    event: "push",
    branch: "main",
    commit: "0123456789abcdef0123456789abcdef01234567",
    created: 1_700_000_000,
    started: 0,
    finished: 0,
    errors: null,
    ...p,
    logs: undefined,
  });
  const asJson = (repo: StubRepo) => ({
    id: repo.id,
    full_name: repo.fullName,
    forge_remote_id: repo.forgeRemoteId,
    active: active.has(repo.id),
    default_branch: "main",
  });

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    calls.push(`${req.method} ${url.pathname}`);
    const send = (status: number, body: unknown = {}) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    // Drain the body; no route needs it.
    req.resume();
    req.on("end", () => {
      const path = url.pathname;
      if (req.method === "GET" && path === "/api/user") return send(200, {});
      if (req.method === "GET" && path === "/api/user/repos") {
        return send(200, repos.map(asJson));
      }
      if (req.method === "POST" && path === "/api/repos") {
        const repo = repos.find(
          (r) => r.forgeRemoteId === url.searchParams.get("forge_remote_id")
        );
        if (!repo) return send(404);
        if (active.has(repo.id)) return send(409);
        active.add(repo.id);
        return send(200, asJson(repo));
      }
      const lookup = /^\/api\/repos\/lookup\/(.+)$/.exec(path);
      if (req.method === "GET" && lookup) {
        const repo = repos.find((r) => r.fullName === lookup[1]);
        return repo ? send(200, asJson(repo)) : send(404);
      }
      if (/^\/api\/repos\/\d+$/.test(path) && req.method === "PATCH") {
        return send(200, {});
      }
      if (/^\/api\/repos\/\d+\/secrets\/[^/]+$/.test(path)) {
        return req.method === "GET" ? send(404) : send(200, {});
      }
      if (/^\/api\/repos\/\d+\/secrets$/.test(path)) return send(200, {});
      const route =
        /^\/api\/repos\/(\d+)\/(?:pipelines(?:\/(\d+)(\/cancel)?)?|logs\/(\d+)\/(\d+))$/.exec(
          path
        );
      if (route) {
        const stored = pipelines.get(Number(route[1]));
        if (stored) {
          const number = Number(route[2] ?? route[4]);
          const found = stored.find((p) => p.number === number);
          if (route[4]) {
            const lines = found?.logs?.[Number(route[5])];
            if (!lines) return send(404);
            return send(
              200,
              lines.map((line, i) => ({
                id: i + 1,
                step_id: Number(route[5]),
                time: i,
                line: i,
                data: Buffer.from(`${line}\n`).toString("base64"),
                type: 0,
              }))
            );
          }
          if (!route[2]) {
            if (req.method === "GET") {
              const branch = url.searchParams.get("branch");
              return send(
                200,
                stored
                  .filter((p) => !branch || (p.branch ?? "main") === branch)
                  .sort((a, b) => b.number - a.number)
                  .map(wire)
              );
            }
          } else if (route[3] && req.method === "POST") {
            if (!found) return send(404);
            found.status = "killed";
            return send(200, wire(found));
          } else if (req.method === "GET") {
            return found ? send(200, wire(found)) : send(404);
          } else if (req.method === "POST") {
            if (!found) return send(404);
            const next: StubPipeline = {
              ...found,
              number: Math.max(...stored.map((p) => p.number)) + 1,
              status: "running",
              workflows: undefined,
              logs: undefined,
            };
            stored.push(next);
            return send(200, wire(next));
          }
        }
        // Repos without stored pipelines keep the plain answers.
        if (!route[2] && !route[4]) {
          return req.method === "POST"
            ? send(200, { number: 1 })
            : send(200, []);
        }
        if (route[2] && !route[3]) return send(200, {});
      }
      send(404);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    setPipelines: (repoId, list) => {
      pipelines.set(
        repoId,
        list.map((p) => ({ ...p }))
      );
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
