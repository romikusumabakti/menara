import { ciFetch } from "@/lib/ci/http";
import {
  type CiPipeline,
  type CiPipelineDetail,
  CiPipelineFilteredError,
  type CiPipelineStatus,
  type CiPipelineStep,
  type CiPipelineWorkflow,
  type CiProvider,
  CiProviderError,
  type CiRepo,
  type CiStepLog,
  type PipelineActors,
  type RepoSettings,
} from "@/lib/ci/types";

type WoodpeckerRepo = {
  id?: number | null;
  full_name: string;
  forge_remote_id: string;
  active?: boolean;
  default_branch?: string | null;
};

function toCiRepo(repo: WoodpeckerRepo): CiRepo {
  return {
    ciRepoId: repo.id ? String(repo.id) : "",
    fullName: repo.full_name,
    forgeRemoteId: repo.forge_remote_id,
    active: repo.active === true,
    ...(repo.default_branch ? { defaultBranch: repo.default_branch } : {}),
  };
}

type WoodpeckerPipeline = {
  sender?: unknown;
  author_email?: unknown;
  message?: unknown;
};

const PIPELINE_STATUSES: ReadonlySet<string> = new Set<CiPipelineStatus>([
  "pending",
  "running",
  "success",
  "failure",
  "killed",
  "canceled",
  "error",
  "blocked",
  "declined",
  "skipped",
  "created",
]);

const isStatus = (value: unknown): value is CiPipelineStatus =>
  typeof value === "string" && PIPELINE_STATUSES.has(value);

/** Unix seconds; 0, missing or invalid means not set. */
function toDate(seconds: unknown): Date | null {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? new Date(seconds * 1000)
    : null;
}

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A push or manual pipeline of any branch; null for another event, an
 * unknown status or a malformed entry.
 */
function parsePipeline(raw: unknown): CiPipeline | null {
  if (!isRecord(raw)) return null;
  const { number, status, event, branch, commit } = raw;
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    !isStatus(status) ||
    (event !== "push" && event !== "manual") ||
    typeof branch !== "string"
  ) {
    return null;
  }
  const errors = Array.isArray(raw.errors)
    ? raw.errors.flatMap((e) =>
        isRecord(e) && typeof e.message === "string" ? [e.message] : []
      )
    : [];
  return {
    number,
    status,
    event,
    branch,
    commitSha: typeof commit === "string" ? commit : "",
    message: orNull(raw.message),
    author: orNull(raw.author),
    createdAt: toDate(raw.created) ?? new Date(0),
    startedAt: toDate(raw.started),
    finishedAt: toDate(raw.finished),
    errors,
  };
}

function parseStep(raw: unknown): CiPipelineStep | null {
  if (
    !isRecord(raw) ||
    !Number.isSafeInteger(raw.id) ||
    !Number.isSafeInteger(raw.pid) ||
    typeof raw.name !== "string" ||
    !isStatus(raw.state)
  ) {
    return null;
  }
  return {
    id: raw.id as number,
    pid: raw.pid as number,
    name: raw.name,
    state: raw.state,
    exitCode: typeof raw.exit_code === "number" ? raw.exit_code : 0,
    error: orNull(raw.error),
    startedAt: toDate(raw.started),
    finishedAt: toDate(raw.finished),
  };
}

function parseWorkflow(raw: unknown): CiPipelineWorkflow | null {
  if (
    !isRecord(raw) ||
    !Number.isSafeInteger(raw.id) ||
    typeof raw.name !== "string" ||
    !isStatus(raw.state)
  ) {
    return null;
  }
  const children = Array.isArray(raw.children) ? raw.children : [];
  return {
    id: raw.id as number,
    name: raw.name,
    state: raw.state,
    steps: children.flatMap((c) => parseStep(c) ?? []),
  };
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

function decodeLog(entries: unknown, maxLines: number): CiStepLog {
  if (!Array.isArray(entries)) return { lines: [], truncated: false };
  const sorted = (entries as unknown[])
    .filter(isRecord)
    .sort((a, b) => Number(a.line ?? 0) - Number(b.line ?? 0));
  const lines: string[] = [];
  for (const entry of sorted) {
    if (typeof entry.data !== "string") continue;
    const text = utf8.decode(Buffer.from(entry.data, "base64"));
    const parts = text.split("\n");
    if (parts.at(-1) === "") parts.pop();
    for (const part of parts) lines.push(part.replace(/\r$/, ""));
  }
  const limit = Math.max(0, maxLines);
  return lines.length > limit
    ? { lines: lines.slice(lines.length - limit), truncated: true }
    : { lines, truncated: false };
}

// Woodpecker caps a page at 50; a repo holds a handful of secrets.
const SECRET_PAGE = 50;
const SECRET_PAGES = 20;

const PIPELINE_PATH =
  /^\/repos\/([1-9][0-9]{0,15})\/pipeline\/([1-9][0-9]{0,15})$/;

/**
 * The pipeline number in a Woodpecker pipeline URL (CI_PIPELINE_URL, e.g.
 * `https://ci.example/repos/2/pipeline/7`), only when it belongs to the repo
 * `ciRepoId`; null for anything else. The URL comes from the notification, so
 * it must not choose which repo's pipeline is read. The host is not compared:
 * the connection's base URL is often an internal address.
 */
export function parsePipelineNumber(
  url: string | null | undefined,
  ciRepoId: string | null | undefined
): number | null {
  if (!url || !ciRepoId) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.search || parsed.hash) return null;
  const match = PIPELINE_PATH.exec(parsed.pathname);
  if (!match || match[1] !== ciRepoId) return null;
  const number = Number(match[2]);
  return Number.isSafeInteger(number) ? number : null;
}

/**
 * Checks that the API token works: Woodpecker's current-user call. Throws
 * CiProviderError (status 0 when unreachable) like every provider call.
 */
export async function verifyWoodpeckerToken(
  baseUrl: string,
  apiToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const res = await ciFetch(
    "Woodpecker GET /api/user",
    `${baseUrl.replace(/\/+$/, "")}/api/user`,
    { method: "GET", headers: { Authorization: `Bearer ${apiToken}` } },
    fetchImpl
  );
  if (!res.ok) {
    throw new CiProviderError(
      `Woodpecker GET /api/user failed with ${res.status}`,
      res.status
    );
  }
}

const orNull = (value: unknown) =>
  typeof value === "string" && value !== "" ? value : null;

export function createWoodpeckerProvider(
  baseUrl: string,
  apiToken: string,
  fetchImpl: typeof fetch = fetch
): CiProvider {
  const root = baseUrl.replace(/\/+$/, "");

  async function request(
    method: string,
    path: string,
    body?: unknown
  ): Promise<Response> {
    const res = await ciFetch(
      `Woodpecker ${method} ${path}`,
      `${root}${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${apiToken}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      fetchImpl
    );
    if (!res.ok) {
      throw new CiProviderError(
        `Woodpecker ${method} ${path} failed with ${res.status}`,
        res.status
      );
    }
    return res;
  }

  async function listRepos(): Promise<CiRepo[]> {
    const res = await request("GET", "/api/user/repos?all=true");
    return ((await res.json()) as WoodpeckerRepo[]).map(toCiRepo);
  }

  async function activateRepo(forgeRemoteId: string): Promise<CiRepo> {
    try {
      const res = await request(
        "POST",
        `/api/repos?forge_remote_id=${encodeURIComponent(forgeRemoteId)}`
      );
      return toCiRepo((await res.json()) as WoodpeckerRepo);
    } catch (error) {
      // Already active: Woodpecker answers 409, so reuse the existing repo.
      // Any other failure is real and reported as is.
      if (!(error instanceof CiProviderError) || error.status !== 409) {
        throw error;
      }
      const existing = (await listRepos()).find(
        (r) => r.forgeRemoteId === forgeRemoteId && r.active
      );
      if (!existing) throw error;
      const res = await request(
        "GET",
        `/api/repos/lookup/${existing.fullName}`
      );
      return toCiRepo((await res.json()) as WoodpeckerRepo);
    }
  }

  async function updateRepoSettings(
    ciRepoId: string,
    settings: RepoSettings
  ): Promise<void> {
    await request("PATCH", `/api/repos/${encodeURIComponent(ciRepoId)}`, {
      timeout: settings.timeoutMinutes,
      cancel_previous_pipeline_events: settings.cancelPreviousOnPush
        ? ["push"]
        : [],
      config_extension_endpoint: settings.configExtensionEndpoint ?? "",
      config_extension_exclusive: false,
      config_extension_netrc: false,
    });
  }

  async function upsertRepoSecret(
    ciRepoId: string,
    name: string,
    value: string,
    events: ("push" | "manual")[]
  ): Promise<void> {
    const base = `/api/repos/${encodeURIComponent(ciRepoId)}/secrets`;
    const secret = `${base}/${encodeURIComponent(name)}`;
    let exists = true;
    try {
      await request("GET", secret);
    } catch (error) {
      if (!(error instanceof CiProviderError) || error.status !== 404) {
        throw error;
      }
      exists = false;
    }
    if (exists) await request("PATCH", secret, { value, events });
    else await request("POST", base, { name, value, events });
  }

  async function listRepoSecrets(ciRepoId: string): Promise<string[]> {
    const base = `/api/repos/${encodeURIComponent(ciRepoId)}/secrets`;
    const names: string[] = [];
    for (let page = 1; page <= SECRET_PAGES; page++) {
      const query = new URLSearchParams({
        page: String(page),
        perPage: String(SECRET_PAGE),
      });
      const res = await request("GET", `${base}?${query}`);
      const secrets = (await res.json()) as unknown;
      if (!Array.isArray(secrets)) return names;
      for (const secret of secrets as { name?: unknown }[]) {
        if (typeof secret?.name === "string") names.push(secret.name);
      }
      if (secrets.length < SECRET_PAGE) return names;
    }
    throw new CiProviderError(
      `Woodpecker GET ${base} has more than ${SECRET_PAGE * SECRET_PAGES} secrets`,
      0
    );
  }

  async function deleteRepoSecret(
    ciRepoId: string,
    name: string
  ): Promise<void> {
    try {
      await request(
        "DELETE",
        `/api/repos/${encodeURIComponent(ciRepoId)}/secrets/${encodeURIComponent(name)}`
      );
    } catch (error) {
      if (!(error instanceof CiProviderError) || error.status !== 404) {
        throw error;
      }
    }
  }

  async function getRepoConfigFile(ciRepoId: string): Promise<string> {
    const path = `/api/repos/${encodeURIComponent(ciRepoId)}`;
    const res = await request("GET", path);
    const repo = (await res.json()) as { config_file?: unknown } | null;
    const value = repo?.config_file;
    if (
      !repo ||
      typeof repo !== "object" ||
      (value != null && typeof value !== "string")
    ) {
      throw new CiProviderError(
        `Woodpecker GET ${path} answered without a repository`,
        502
      );
    }
    return value ?? "";
  }

  async function getPipeline(
    ciRepoId: string,
    number: number
  ): Promise<PipelineActors> {
    let res: Response;
    try {
      res = await request(
        "GET",
        `/api/repos/${encodeURIComponent(ciRepoId)}/pipelines/${number}`
      );
    } catch (error) {
      if (error instanceof CiProviderError && error.status === 404) {
        return { sender: null, authorEmail: null, message: null };
      }
      throw error;
    }
    const pipeline = (await res.json()) as WoodpeckerPipeline | null;
    return {
      sender: orNull(pipeline?.sender),
      authorEmail: orNull(pipeline?.author_email),
      message: orNull(pipeline?.message),
    };
  }

  async function triggerPipeline(
    ciRepoId: string,
    branch: string
  ): Promise<{ number: number }> {
    const res = await request(
      "POST",
      `/api/repos/${encodeURIComponent(ciRepoId)}/pipelines`,
      { branch, variables: {} }
    );
    // Woodpecker answers a branch its config filters out (`when`, a missing
    // config, `[skip ci]`) with 204, `Pipeline-Filtered: true` and no body
    // (server/api/helper.go handlePipelineErr, ErrFiltered).
    if (res.status === 204) throw new CiPipelineFilteredError(branch);
    const pipeline = (await res.json()) as { number?: unknown } | null;
    if (!Number.isSafeInteger(pipeline?.number)) {
      throw new CiProviderError(
        "Woodpecker POST /pipelines answered without a pipeline number",
        502
      );
    }
    return { number: pipeline?.number as number };
  }

  async function listPipelines(
    ciRepoId: string,
    branch: string,
    limit: number
  ): Promise<CiPipeline[]> {
    const query = new URLSearchParams({ branch, perPage: String(limit) });
    const res = await request(
      "GET",
      `/api/repos/${encodeURIComponent(ciRepoId)}/pipelines?${query}`
    );
    const pipelines = (await res.json()) as unknown;
    if (!Array.isArray(pipelines)) return [];
    // The branch filter is the server's; checked again here.
    return pipelines
      .flatMap((p) => parsePipeline(p) ?? [])
      .filter((p) => p.branch === branch)
      .sort((a, b) => b.number - a.number);
  }

  async function getPipelineDetail(
    ciRepoId: string,
    number: number
  ): Promise<CiPipelineDetail | null> {
    let res: Response;
    try {
      res = await request(
        "GET",
        `/api/repos/${encodeURIComponent(ciRepoId)}/pipelines/${number}`
      );
    } catch (error) {
      if (error instanceof CiProviderError && error.status === 404) return null;
      throw error;
    }
    const raw = (await res.json()) as unknown;
    const pipeline = parsePipeline(raw);
    if (!pipeline || !isRecord(raw)) return null;
    const workflows = Array.isArray(raw.workflows) ? raw.workflows : [];
    return {
      ...pipeline,
      workflows: workflows.flatMap((w) => parseWorkflow(w) ?? []),
    };
  }

  async function getStepLog(
    ciRepoId: string,
    number: number,
    stepId: number,
    maxLines: number
  ): Promise<CiStepLog> {
    let res: Response;
    try {
      res = await request(
        "GET",
        `/api/repos/${encodeURIComponent(ciRepoId)}/logs/${number}/${stepId}`
      );
    } catch (error) {
      // A step that has not started has no log yet.
      if (error instanceof CiProviderError && error.status === 404) {
        return { lines: [], truncated: false };
      }
      throw error;
    }
    return decodeLog((await res.json()) as unknown, maxLines);
  }

  async function cancelPipeline(
    ciRepoId: string,
    number: number
  ): Promise<void> {
    await request(
      "POST",
      `/api/repos/${encodeURIComponent(ciRepoId)}/pipelines/${number}/cancel`
    );
  }

  async function restartPipeline(
    ciRepoId: string,
    number: number
  ): Promise<{ number: number }> {
    const res = await request(
      "POST",
      `/api/repos/${encodeURIComponent(ciRepoId)}/pipelines/${number}`
    );
    const pipeline = (await res.json()) as { number?: unknown } | null;
    if (!Number.isSafeInteger(pipeline?.number)) {
      throw new CiProviderError(
        "Woodpecker POST /pipelines/{number} answered without a pipeline number",
        502
      );
    }
    return { number: pipeline?.number as number };
  }

  return {
    listRepos,
    activateRepo,
    updateRepoSettings,
    upsertRepoSecret,
    listRepoSecrets,
    deleteRepoSecret,
    getRepoConfigFile,
    getPipeline,
    triggerPipeline,
    listPipelines,
    getPipelineDetail,
    getStepLog,
    cancelPipeline,
    restartPipeline,
  };
}
