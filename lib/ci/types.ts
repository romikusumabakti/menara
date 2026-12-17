export type CiRepo = {
  ciRepoId: string;
  fullName: string;
  forgeRemoteId: string;
  active: boolean;
  /** The forge's main branch (Bitbucket `mainbranch`), when the CI knows it. */
  defaultBranch?: string | null;
};

export type RepoSettings = {
  timeoutMinutes: number;
  cancelPreviousOnPush: boolean;
  // Menara does not use Woodpecker's configuration extension; null clears
  // any endpoint left on the repo.
  configExtensionEndpoint: string | null;
};

export type SecretEvent = "push" | "manual";

/**
 * The last attempt to commit the generated pipeline file to one branch: the
 * commit sha (kept from the last success when a later attempt fails), the
 * failure reason, and when it was tried (ISO string).
 */
export type PipelineFileCommit = { sha?: string; error?: string; at: string };

/** Branch → its PipelineFileCommit (`app_components.pipeline_file_commits`). */
export type PipelineFileCommits = Record<string, PipelineFileCommit>;

/**
 * Who and what started a pipeline: the forge login that pushed (or merged),
 * the head commit's author email, and the commit message. Null when unknown.
 */
export type PipelineActors = {
  sender: string | null;
  authorEmail: string | null;
  message: string | null;
};

export type CiPipelineStatus =
  | "pending"
  | "running"
  | "success"
  | "failure"
  | "killed"
  | "canceled"
  | "error"
  | "blocked"
  | "declined"
  | "skipped"
  | "created";

export type CiPipeline = {
  number: number;
  status: CiPipelineStatus;
  event: "push" | "manual";
  branch: string;
  commitSha: string;
  message: string | null;
  author: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  errors: string[];
};

export type CiPipelineStep = {
  id: number;
  pid: number;
  name: string;
  state: CiPipelineStatus;
  exitCode: number;
  error: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
};

export type CiPipelineWorkflow = {
  id: number;
  name: string;
  state: CiPipelineStatus;
  steps: CiPipelineStep[];
};

export type CiPipelineDetail = CiPipeline & { workflows: CiPipelineWorkflow[] };

export type CiStepLog = { lines: string[]; truncated: boolean };

export interface CiProvider {
  listRepos(): Promise<CiRepo[]>;
  /** Activates the repo; an already active repo is returned as is. */
  activateRepo(forgeRemoteId: string): Promise<CiRepo>;
  updateRepoSettings(ciRepoId: string, settings: RepoSettings): Promise<void>;
  upsertRepoSecret(
    ciRepoId: string,
    name: string,
    value: string,
    events: SecretEvent[]
  ): Promise<void>;
  /** The names of the repo's secrets (never their values). */
  listRepoSecrets(ciRepoId: string): Promise<string[]>;
  /** Removes a repo secret; one that does not exist is not an error. */
  deleteRepoSecret(ciRepoId: string, name: string): Promise<void>;
  /**
   * The repo's custom pipeline path (Woodpecker `config_file`: a file, or a
   * folder ending in `/`); "" when it uses the default lookup.
   */
  getRepoConfigFile(ciRepoId: string): Promise<string>;
  /** All null when the pipeline does not exist (404). */
  getPipeline(ciRepoId: string, number: number): Promise<PipelineActors>;
  /**
   * Starts a pipeline of the branch; resolves with its number. Rejects with
   * CiPipelineFilteredError when the CI server starts none because its
   * pipeline config filters the branch out.
   */
  triggerPipeline(
    ciRepoId: string,
    branch: string
  ): Promise<{ number: number }>;
  /**
   * The branch's latest push and manual pipelines (newest first, at most
   * `limit`); other events, other branches and unknown statuses are dropped.
   */
  listPipelines(
    ciRepoId: string,
    branch: string,
    limit: number
  ): Promise<CiPipeline[]>;
  /** One pipeline with its workflows and steps; null on 404. */
  getPipelineDetail(
    ciRepoId: string,
    number: number
  ): Promise<CiPipelineDetail | null>;
  /** The last `maxLines` lines of a step's log. */
  getStepLog(
    ciRepoId: string,
    number: number,
    stepId: number,
    maxLines: number
  ): Promise<CiStepLog>;
  cancelPipeline(ciRepoId: string, number: number): Promise<void>;
  /** Restarts a pipeline; resolves with the new pipeline's number. */
  restartPipeline(
    ciRepoId: string,
    number: number
  ): Promise<{ number: number }>;
}

/** A failed CI provider call. The message never contains credentials. */
export class CiProviderError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "CiProviderError";
    this.status = status;
  }
}

/**
 * The CI server started no pipeline: its pipeline config filters the branch
 * out (a Woodpecker `when` filter). The call itself succeeded, so this is not
 * a CiProviderError.
 */
export class CiPipelineFilteredError extends Error {
  readonly branch: string;

  constructor(branch: string) {
    super(`The CI server started no pipeline for ${branch}: filtered out`);
    this.name = "CiPipelineFilteredError";
    this.branch = branch;
  }
}
