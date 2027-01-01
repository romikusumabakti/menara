import { getComponent } from "@/lib/apps";
import { postDeployResult } from "@/lib/chat/deploy-messages";
import { runtimeConfigFile } from "@/lib/ci/build-spec";
import type { DeployTarget } from "@/lib/db/schema";
import {
  artifactStagingDir,
  buildArtifactDeployScript,
  buildArtifactExtractCommand,
} from "@/lib/deploy/artifact-script";
import {
  claimDeployment,
  deployDirSharedWithOtherEnvironment,
  failStaleRunningDeployments,
  finishDeployment,
  getDeployment,
  getRunActor,
  getTarget,
  heartbeatDeployment,
  markScriptStarted,
} from "@/lib/deploy/repository";
import { preDeployBackupDescription } from "@/lib/deploy/run-actor";
import {
  buildDeployScript,
  stagedEnvFileName,
  stagedOverlayFileName,
} from "@/lib/deploy/script";
import { deployTagSchema, envVarNameSchema } from "@/lib/deploy/validation";
import { DiskFullError, isDiskFullOutput } from "@/lib/disk/errors";
import { DEPLOY_NEEDED_BYTES, dockerRootDir } from "@/lib/disk/estimates";
import { recordMeasuredDisk } from "@/lib/disk/monitor";
import { ensureFreeSpace, type FreeSpaceCheck } from "@/lib/disk/preflight";
import { pruneUnusedImages } from "@/lib/disk/prune";
import { loadServerCredentials } from "@/lib/environments";
import { updateEnvironmentHealth } from "@/lib/health/repository";
import { clearStopped } from "@/lib/health/status";
import {
  diskFullFrom,
  failRunFrom,
  runFailureFrom,
  serverLabel,
} from "@/lib/jobs/fail-run";
import { handleCreateDatabaseBackup } from "@/lib/jobs/processor";
import { legacy } from "@/lib/legacy";
import { enqueue, type JobMap } from "@/lib/queue";
import { openArtifactLayer } from "@/lib/registry/artifact";
import { RemoteCommandError } from "@/lib/remote-command-error";
import {
  appendRunOutput,
  completeRun,
  createRun,
  failRun,
} from "@/lib/run-progress";
import { renderRuntimeConfig } from "@/lib/runtime-config/render";
import {
  RuntimeConfigError,
  resolveRuntimeConfig,
} from "@/lib/runtime-config/resolve";
import { shq } from "@/lib/sh";
import {
  executeRemoteCommand,
  pipeToRemoteCommand,
  type SshTarget,
  uploadRemoteContent,
} from "@/lib/ssh";
import {
  COMPOSE_OVERLAY_FILE,
  renderComposeOverlay,
} from "@/lib/variables/compose-overlay";
import {
  loadManagedEnvFileVariables,
  type ManagedEnvFileInputs,
  managedEnvFileInputs,
  renderManagedEnvFile,
} from "@/lib/variables/managed-env";

// How long a deploy waits before re-trying the claim while another deploy runs
// in the same environment.
const BUSY_RETRY_DELAY_MS = 15_000;

// Wall-clock bound on the whole deploy script: image pulls, the pre-start hook
// and the health wait (itself bounded by the target's healthTimeoutSeconds).
const DEPLOY_COMMAND_TIMEOUT_MS = 20 * 60_000;

/**
 * While a deploy runs, its worker bumps the deployment's heartbeat this often.
 * A running deployment whose heartbeat is older than STALE_RUNNING_DEPLOY_MS has
 * no live worker behind it, however long its backup or script legitimately take.
 */
export const HEARTBEAT_INTERVAL_MS = 60_000;
export const STALE_RUNNING_DEPLOY_MS = 5 * 60_000;

// Bound on streaming an artifact layer from the registry into the server's
// staging dir.
const ARTIFACT_EXTRACT_TIMEOUT_MS = 10 * 60_000;

// Bound on reading the other components' tag lines from the server's .env.
const READ_TAGS_TIMEOUT_MS = 30_000;

// Bound on removing a staged .env the script never installed.
const REMOVE_STAGED_TIMEOUT_MS = 30_000;

const INTERRUPTED_MESSAGE =
  "Worker restarted during deploy — server state unknown";

export type DeployJobResult = {
  status:
    | "success"
    | "failed"
    | "superseded"
    | "held"
    | "canceled"
    | "requeued"
    | "already-finished";
};

// An expected failure; its message is the whole story for the run log.
class DeployAborted extends Error {}

/**
 * Runs one deployment. At most one deployment runs per environment (enforced by
 * claimDeployment's partial unique index); a busy environment re-enqueues the
 * job instead of waiting in a worker slot. A failure leaves the deployment and
 * its run failed — there is never an automatic rollback.
 *
 * Returns rather than throws on a failed deploy: the outcome lives in the
 * deployment row and the run, and the job runs with attempts: 1, so a throw
 * would only add a duplicate failed-job record in Redis.
 */
export async function handleDeploy(
  data: JobMap["deploy/run.requested"]
): Promise<DeployJobResult> {
  const { deploymentId, runId } = data;

  const claim = await claimDeployment(deploymentId, runId);
  switch (claim) {
    // The environment was locked after this deployment was queued; the claim
    // already wrote the outcome: held (its run deleted — it deploys with a
    // new run on release) or canceled (it and its run failed). Done, without
    // touching the run.
    case "held":
    case "canceled":
      return { status: claim };
    case "superseded":
      await appendRunOutput(runId, "Superseded by a newer build");
      // Nothing was deployed: closed without a "deploy succeeded".
      await completeRun(runId, { notify: false });
      return { status: "superseded" };
    case "busy":
      // A deploy whose worker died would hold the environment forever; clear
      // those before waiting on it. Best-effort: a sweep error must not skip
      // the re-enqueue, or this deployment would stay queued for good.
      await bestEffort("sweep stale deployments", failStaleDeployments);
      await appendRunOutput(
        runId,
        "Waiting for the running deploy in this environment"
      );
      await enqueue("deploy/run.requested", data, {
        delayMs: BUSY_RETRY_DELAY_MS,
      });
      return { status: "requeued" };
    case "interrupted":
      // Redelivered by BullMQ after the worker died mid-deploy. Re-running the
      // script blind is not safe; fail it and let a person decide.
      await failClaimedDeployment(deploymentId, runId, INTERRUPTED_MESSAGE);
      return { status: "failed" };
    case "finished":
      // Duplicate delivery of a deployment that already has its outcome.
      return { status: "already-finished" };
    case "claimed":
      break;
  }

  // Claimed: keep the heartbeat going until the job is done, so the stale
  // sweep only ever fails deployments whose worker died.
  const heartbeat = setInterval(() => {
    void bestEffort("record the heartbeat", () =>
      heartbeatDeployment(deploymentId)
    );
  }, HEARTBEAT_INTERVAL_MS);
  try {
    return await recordClaimedDeployment(deploymentId, runId);
  } finally {
    clearInterval(heartbeat);
  }
}

// From here on every exit must finish the deployment, or it would stay
// `running` and block the environment until the stale sweep.
async function recordClaimedDeployment(
  deploymentId: string,
  runId: string
): Promise<DeployJobResult> {
  // The compose server whose unused images are pruned once the deploy is
  // final; null for artifact targets.
  let pruneOn: SshTarget | null;
  try {
    pruneOn = await runClaimedDeployment(deploymentId, runId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // An unexpected error (a script exit, summarized by scriptFailure, or a
    // connection error) is marked as such; an abort is a plain sentence.
    const line = err instanceof DeployAborted ? message : `✗ ${message}`;
    await failClaimedDeployment(deploymentId, runId, message, line, err);
    return { status: "failed" };
  }

  let finished: boolean;
  try {
    finished = await finishDeployment(deploymentId, "success");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await failClaimedDeployment(deploymentId, runId, message, `✗ ${message}`);
    return { status: "failed" };
  }
  if (!finished) {
    // The stale sweep failed it (and its run) while the script was running.
    await bestEffort("append to the run", () =>
      appendRunOutput(
        runId,
        "Deploy script finished after the deployment was marked failed"
      )
    );
    return { status: "failed" };
  }
  tellChat(deploymentId);
  // The deployment is final and the environment free again. Unused images
  // older than a week go (lib/disk/prune.ts). Best effort:
  // its output or failure only reaches the run log.
  if (pruneOn) {
    const target = pruneOn;
    await pruneUnusedImages(target, (line) => appendRunOutput(runId, line));
  }
  // The deployment succeeded; a run-row hiccup must not turn that into a
  // failed run.
  await bestEffort("complete the run", () => completeRun(runId));
  // A deploy brings the services back up: the health monitor judges them again.
  await bestEffort("clear the stopped marker", async () => {
    const deployment = await getDeployment(deploymentId);
    const target = deployment && (await getTarget(deployment.targetId));
    if (target) {
      await updateEnvironmentHealth(target.environmentId, (stored) =>
        clearStopped(stored, new Date())
      );
    }
  });
  return { status: "success" };
}

/**
 * Fails a claimed deployment and its run. The deployment row goes first: it is
 * what blocks the environment. Each step is best-effort so one failing write
 * does not skip the next.
 */
async function failClaimedDeployment(
  deploymentId: string,
  runId: string,
  message: string,
  line: string = message,
  cause?: unknown
): Promise<void> {
  await bestEffort("fail the deployment", async () => {
    if (await finishDeployment(deploymentId, "failed")) tellChat(deploymentId);
  });
  await bestEffort("append to the run", () => appendRunOutput(runId, line));
  // A full disk is stored with its code; any other error as its message.
  await bestEffort("fail the run", async () =>
    failRun(runId, cause ? await runFailureFrom(cause) : message)
  );
}

/**
 * Posts a result this worker has just stored in the project's chat. Nothing
 * of a deploy waits for it or learns how it went.
 */
function tellChat(deploymentId: string): void {
  void bestEffort("post the result in chat", () =>
    postDeployResult(deploymentId)
  );
}

/**
 * Fails deployments left `running` by a dead worker, and their runs. Called on
 * worker start and whenever a deploy finds its environment busy.
 */
export async function failStaleDeployments(): Promise<void> {
  const failed = await failStaleRunningDeployments(STALE_RUNNING_DEPLOY_MS);
  for (const { id } of failed) tellChat(id);
  const minutes = Math.round(STALE_RUNNING_DEPLOY_MS / 60_000);
  const message = `Marked failed: no progress for over ${minutes} minutes (worker restart?)`;
  for (const { runId } of failed) {
    // A running deployment always has its run; only held ones have none.
    if (!runId) continue;
    await bestEffort("append to the run", () =>
      appendRunOutput(runId, message)
    );
    await bestEffort("fail the run", () => failRun(runId, message));
  }
}

// The deploy scripts' own failure markers, printed on stdout (lib/deploy/*:
// ENV INSTALL FAILED, DEPLOY LOCKED, HEALTH TIMEOUT, SWAP FAILED, UNIT NOT
// FOUND, ARTIFACT INVALID, NGINX CONFIG INVALID, …); compose noise is stderr.
const SCRIPT_MARKER = /^[A-Z][A-Z ]*(FAILED|TIMEOUT|LOCKED|INVALID|NOT FOUND)$/;

function lastLine(text: string, match?: RegExp): string | null {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && (!match || match.test(l)));
  return lines.at(-1) ?? null;
}

/**
 * A failed deploy script's output goes to the run log in full, so the run's
 * error is one line: the script's marker if it printed one, else the last
 * line on stderr, else on stdout. Anything else (connection error, timeout)
 * is returned as is.
 */
async function scriptFailure(
  runId: string,
  err: unknown,
  target: SshTarget
): Promise<unknown> {
  if (!(err instanceof RemoteCommandError)) return err;
  const output = [err.stdout, err.stderr]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n");
  if (output) {
    await bestEffort("append to the run", () => appendRunOutput(runId, output));
  }
  // Accepted trade-off: a non-fatal disk warning anywhere in the output also
  // labels the failure diskFull.
  // Checked on the full output: the one-line summary below can drop the
  // line that says the disk is full.
  if (isDiskFullOutput(output)) {
    return new DiskFullError({
      server: await serverLabel(target),
      host: target.host,
    });
  }
  const reason =
    lastLine(err.stdout, SCRIPT_MARKER) ??
    lastLine(err.stderr) ??
    lastLine(err.stdout);
  const code = err.code ?? "none";
  return new Error(
    reason
      ? `Deploy script exited with code ${code}: ${reason}`
      : `Deploy script exited with code ${code}`
  );
}

async function bestEffort(
  label: string,
  fn: () => Promise<unknown>
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    console.error(`Deploy: could not ${label}:`, error);
  }
}

/** Runs the deployment; returns the server to prune for a compose target. */
async function runClaimedDeployment(
  deploymentId: string,
  runId: string
): Promise<SshTarget | null> {
  const registry = process.env.DEPLOY_REGISTRY;
  if (!registry) {
    throw new DeployAborted("Deploy disabled: DEPLOY_REGISTRY is not set");
  }

  const deployment = await getDeployment(deploymentId);
  if (!deployment) throw new Error(`Deployment ${deploymentId} not found`);
  const target = await getTarget(deployment.targetId);
  if (!target)
    throw new Error(`Deploy target ${deployment.targetId} not found`);
  const component = await getComponent(target.componentKey);
  if (!component) {
    throw new Error(`Component ${target.componentKey} not found`);
  }
  const loaded = await loadServerCredentials(target.serverId);
  if (!loaded) throw new Error(`Server ${target.serverId} not found`);
  const credentials = { ...loaded, run: runId };

  await checkDeploySpace(runId, credentials, target);

  if (target.kind === "jar" || target.kind === "static") {
    await runArtifactDeployment(
      deploymentId,
      runId,
      deployment.tag,
      { ...target, kind: target.kind },
      component.bundleImage,
      credentials,
      target.kind === "static" ? runtimeConfigFile(component.buildSpec) : null
    );
    return null;
  }

  // A managed environment gets its whole .env rendered from Menara's
  // variables; null leaves the deploy exactly as it was before (tag line only).
  const managedVars = await loadManagedEnvFileVariables(target.environmentId);
  // The dir's tag variables, and the shared database network the services
  // join through a compose overlay installed with the .env (null: none, a
  // leftover is removed). The env-file preview reads the same inputs.
  const inputs: ManagedEnvFileInputs = managedVars
    ? await managedEnvFileInputs(
        target.environmentId,
        target.serverId,
        target.deployDir
      )
    : { tagVariables: [], databaseNetwork: null, overlayServices: [] };
  const { tagVariables, databaseNetwork, overlayServices } = inputs;
  if (managedVars) {
    // The rendered .env replaces the whole file, so it must not be shared with
    // another environment's deploys (their variables would be overwritten).
    if (
      await deployDirSharedWithOtherEnvironment(
        target.serverId,
        target.deployDir,
        target.environmentId
      )
    ) {
      throw new DeployAborted(
        `Another environment deploys into ${target.deployDir} — a managed .env needs the directory to itself`
      );
    }
    // Validate now, with the deploying tag standing in for the values still
    // to be read from the server, so bad variables abort before the backup.
    renderManagedEnvFileOrAbort(
      managedVars,
      Object.fromEntries(
        [...tagVariables, target.tagVariable].map((n) => [n, deployment.tag])
      ),
      registry,
      inputs
    );
    if (databaseNetwork) renderManagedOverlay(overlayServices, databaseNetwork);
  }

  // Built (and validated) before the backup, so a bad target fails the deploy
  // without taking a backup first.
  const script = buildDeployScript(
    {
      registry,
      bundleImage: component.bundleImage,
      tag: deployment.tag,
      deployDir: target.deployDir,
      services: target.services,
      tagVariable: target.tagVariable,
      preStartCommand: target.preStartCommand,
      healthUrl: target.healthUrl,
      healthTimeoutSeconds: target.healthTimeoutSeconds,
      ...(managedVars
        ? {
            installStagedEnvFile: {
              deploymentId,
              variableCount: managedVars.length,
              overlay: databaseNetwork !== null,
            },
          }
        : {}),
    },
    legacy()
  );

  if (target.backupBeforeDeploy) {
    // The backup is part of the deploy: it carries the deploy run's actor
    // (the Menara user, or the forge actor of an auto-deploy).
    const actor = await getRunActor(runId);
    const backupRunId = await createRun({
      environmentId: target.environmentId,
      userId: actor?.userId ?? null,
      triggeredBy: actor?.triggeredBy ?? null,
      description: preDeployBackupDescription(
        target.componentKey,
        deployment.tag
      ),
      kind: "backup",
    });
    await appendRunOutput(
      runId,
      `Backing up the database (run ${backupRunId})`
    );
    try {
      // Completes or fails its own run, except when it throws before its own
      // try (environment not found) — hence the failRun below.
      await handleCreateDatabaseBackup({
        environmentId: target.environmentId,
        runId: backupRunId,
      });
    } catch (err) {
      // The backup already failed its own run with the coded error; only a
      // run still `started` (the early throw) is failed here.
      await bestEffort("fail the backup run", () =>
        failRunFrom(backupRunId, err, undefined, { onlyIfStarted: true })
      );
      throw new DeployAborted("Backup failed — deploy aborted");
    }
  }

  // The heartbeat may have stalled during a long backup.
  await requireLiveDeployment(deploymentId);
  // Set once the rendered .env is staged on the server; a failure before the
  // script ran removes it again (best-effort).
  let stagedPaths: string[] = [];
  if (managedVars) {
    // Staging the file changes nothing the server runs: a failure here fails
    // the deploy with the server's .env and containers untouched.
    const otherTags = tagVariables.filter((n) => n !== target.tagVariable);
    const tags = {
      ...(otherTags.length > 0
        ? await readServerTags(credentials, target.deployDir, otherTags)
        : {}),
      [target.tagVariable]: deployment.tag,
    };
    const content = renderManagedEnvFileOrAbort(
      managedVars,
      tags,
      registry,
      inputs
    );
    const path = `${target.deployDir}/${stagedEnvFileName(deploymentId)}`;
    const uploads: [string, string][] = [[path, content]];
    if (databaseNetwork) {
      uploads.push([
        `${target.deployDir}/${stagedOverlayFileName(deploymentId)}`,
        renderManagedOverlay(overlayServices, databaseNetwork),
      ]);
    }
    const uploadPaths = uploads.map(([p]) => p);
    const removeLabel = databaseNetwork
      ? "remove the staged .env and overlay"
      : "remove the staged .env";
    try {
      for (const [uploadPath, body] of uploads) {
        await uploadRemoteContent(credentials, body, uploadPath, 0o600);
      }
    } catch (err) {
      // A partial or timed-out upload may have left a file behind.
      await bestEffort(removeLabel, () =>
        executeRemoteCommand(
          credentials,
          `rm -f ${uploadPaths.map(shq).join(" ")}`,
          REMOVE_STAGED_TIMEOUT_MS
        )
      );
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Uploading .env failed: ${message}`);
    }
    stagedPaths = uploadPaths;
    // The count only: variable names and values never reach the run output.
    // The script prints `Wrote .env (N variables)` once it is installed.
    await appendRunOutput(
      runId,
      databaseNetwork
        ? `Staged .env (${managedVars.length} variables) and ${COMPOSE_OVERLAY_FILE} (${databaseNetwork})`
        : `Staged .env (${managedVars.length} variables)`
    );
  }

  let output: string;
  try {
    // From here the server may run this tag, even if the deploy then fails.
    // Not best-effort: if it cannot be recorded, do not touch the server.
    await markScriptStarted(deploymentId);

    await appendRunOutput(
      runId,
      `Deploying ${target.componentKey} ${deployment.tag} to ${target.deployDir}`
    );
    output = await executeRemoteCommand(
      credentials,
      script,
      DEPLOY_COMMAND_TIMEOUT_MS
    ).catch(async (err) => {
      throw await scriptFailure(runId, err, credentials);
    });
  } catch (err) {
    // The script never ran, or failed. Either way the staged file is no longer
    // wanted: after an install it is gone already (rm -f is a no-op), and a
    // script still waiting on the lock then fails its install instead of
    // installing a file from a deploy that was given up on.
    if (stagedPaths.length > 0) {
      const remove = `rm -f ${stagedPaths.map(shq).join(" ")}`;
      await bestEffort("remove the staged files", () =>
        executeRemoteCommand(credentials, remove, REMOVE_STAGED_TIMEOUT_MS)
      );
    }
    throw err;
  }
  const trimmed = output.trim();
  if (trimmed) await appendRunOutput(runId, trimmed);
  return credentials;
}

/**
 * The deploy dir (and Docker's root dir for compose, where images land) need
 * 2 GiB free before anything is staged. A path that can't be resolved or
 * measured is skipped with a log line.
 */
async function checkDeploySpace(
  runId: string,
  credentials: SshTarget,
  target: DeployTarget
): Promise<void> {
  const log = (line: string) => appendRunOutput(runId, line);
  const checks: FreeSpaceCheck[] = [
    { path: target.deployDir, neededBytes: DEPLOY_NEEDED_BYTES },
  ];
  if (target.kind === "compose") {
    const root = await dockerRootDir(credentials);
    if (root) {
      checks.push({ path: root, neededBytes: DEPLOY_NEEDED_BYTES });
    } else {
      await log(
        "⚠ Free space not checked for Docker's root dir: docker info did not report it"
      );
    }
  }
  await ensureFreeSpace(
    credentials,
    checks,
    log,
    recordMeasuredDisk(credentials)
  );
}

/**
 * Deploys a jar or static artifact to a legacy VM: no .env, compose overlay,
 * database network or backup. The artifact image's single layer is streamed
 * from the registry into a per-deployment staging dir on the server, then the
 * deploy script installs it. A registry or upload failure fails the deployment
 * before markScriptStarted, so the target's current tag does not move.
 */
async function runArtifactDeployment(
  deploymentId: string,
  runId: string,
  tag: string,
  target: DeployTarget & { kind: "jar" | "static" },
  image: string,
  credentials: SshTarget,
  configFile: string | null = null
): Promise<void> {
  // Resolved before any SSH so a missing required variable stops the deploy
  // with nothing touched; the same result feeds the upload below.
  const runtimeConfig = configFile
    ? { file: configFile, values: await resolveStaticRuntimeConfig(target) }
    : null;

  let script: string;
  if (target.kind === "jar") {
    if (!target.jarName || !target.systemdUnit) {
      throw new DeployAborted(
        "The jar target has no jar name or systemd unit — set them in Menara"
      );
    }
    script = buildArtifactDeployScript(
      {
        kind: "jar",
        deployDir: target.deployDir,
        deploymentId,
        jarName: target.jarName,
        systemdUnit: target.systemdUnit,
        healthUrl: target.healthUrl,
        healthTimeoutSeconds: target.healthTimeoutSeconds,
      },
      legacy()
    );
  } else {
    script = buildArtifactDeployScript(
      {
        kind: "static",
        deployDir: target.deployDir,
        deploymentId,
        healthTimeoutSeconds: target.healthTimeoutSeconds,
      },
      legacy()
    );
  }
  const staging = artifactStagingDir(
    target.kind,
    target.deployDir,
    deploymentId
  );

  await requireLiveDeployment(deploymentId);
  const layer = await openArtifactLayer(image, tag);

  // From the upload on, until the script runs, a failure leaves the staging
  // dir behind; remove it (best-effort). Once the script runs, its EXIT trap
  // owns the dir (it may still be running after an SSH timeout).
  try {
    try {
      await appendRunOutput(
        runId,
        `Fetched ${image}:${tag} (${layer.size} bytes)`
      );
    } catch (err) {
      // pipeToRemoteCommand never got the stream, so cancel it here.
      await layer.stream.cancel().catch(() => {});
      throw err;
    }
    await pipeToRemoteCommand(
      credentials,
      buildArtifactExtractCommand(staging),
      layer.stream,
      { timeoutMs: ARTIFACT_EXTRACT_TIMEOUT_MS }
    ).catch(async (err) => {
      // tar on a full disk: name the server here, where the target is known.
      throw await diskFullFrom(err, credentials);
    });
    if (runtimeConfig) {
      const artifactDir = `${staging}/bundle/artifact`;
      const configPath = `${artifactDir}/${runtimeConfig.file}`;
      // The artifact is extracted with tar, which keeps symlinks: a shipped
      // symlink here (the file or the artifact dir itself) would be followed
      // by the SFTP write and land outside the staging dir. Require a plain
      // directory and remove whatever is at the path first.
      await executeRemoteCommand(
        credentials,
        `[ -d ${shq(artifactDir)} ] && [ ! -L ${shq(artifactDir)} ] && rm -f -- ${shq(configPath)}`,
        REMOVE_STAGED_TIMEOUT_MS
      ).catch((err) => {
        if (err instanceof RemoteCommandError) {
          throw new DeployAborted(
            "The artifact directory is not a plain directory"
          );
        }
        throw err;
      });
      await uploadRemoteContent(
        credentials,
        renderRuntimeConfig(runtimeConfig.values),
        configPath,
        0o644
      );
      // Key count only: values may be secrets.
      await appendRunOutput(
        runId,
        `Wrote runtime config ${runtimeConfig.file} (${Object.keys(runtimeConfig.values).length} keys)`
      );
    }
    // The upload can take minutes; check again before touching what runs.
    await requireLiveDeployment(deploymentId);
    // Not best-effort: if it cannot be recorded, do not touch the server.
    await markScriptStarted(deploymentId);
    await appendRunOutput(
      runId,
      `Deploying ${target.componentKey} ${tag} to ${target.deployDir}`
    );
  } catch (err) {
    await bestEffort("remove the staged artifact", () =>
      executeRemoteCommand(
        credentials,
        `rm -rf ${shq(staging)}`,
        REMOVE_STAGED_TIMEOUT_MS
      )
    );
    throw err;
  }

  // A non-zero exit (a marker line or a plain `set -e` failure) throws.
  const output = await executeRemoteCommand(
    credentials,
    script,
    DEPLOY_COMMAND_TIMEOUT_MS
  ).catch(async (err) => {
    throw await scriptFailure(runId, err, credentials);
  });
  const trimmed = output.trim();
  if (trimmed) await appendRunOutput(runId, trimmed);
}

/** The environment's runtime config values; a missing required one aborts. */
async function resolveStaticRuntimeConfig(
  target: DeployTarget
): Promise<Record<string, string>> {
  try {
    const { values, missing } = await resolveRuntimeConfig(
      target.environmentId,
      target.componentKey
    );
    if (missing.length > 0) {
      throw new DeployAborted(
        `Runtime config is missing required variables: ${missing.join(", ")}`
      );
    }
    return values;
  } catch (err) {
    if (err instanceof RuntimeConfigError) throw new DeployAborted(err.message);
    throw err;
  }
}

/**
 * The last check before touching the server: if the stale sweep failed this
 * deployment, another deploy may already own the environment.
 */
async function requireLiveDeployment(deploymentId: string): Promise<void> {
  if (!(await heartbeatDeployment(deploymentId))) {
    throw new DeployAborted(
      "Deployment was marked failed while waiting (stale) — not deploying"
    );
  }
}

/** Renders the compose overlay; its inputs were validated when saved. */
function renderManagedOverlay(services: string[], network: string): string {
  try {
    return renderComposeOverlay(services, network);
  } catch {
    throw new DeployAborted(
      "The shared database network cannot be written to the compose overlay — check the database host in Menara"
    );
  }
}

/**
 * Renders a managed .env. Stored variables were validated when saved, so a
 * failure here is unexpected; its detail could quote a variable, so the run
 * only gets a generic sentence.
 */
function renderManagedEnvFileOrAbort(
  vars: { name: string; value: string }[],
  tags: Record<string, string>,
  registry: string,
  inputs: ManagedEnvFileInputs
): string {
  try {
    return renderManagedEnvFile(vars, tags, registry, inputs);
  } catch {
    throw new DeployAborted(
      "The environment's variables cannot be written to .env — check them in Menara"
    );
  }
}

/**
 * The current values of `names` in the server's `<deployDir>/.env`, for the
 * tag variables of the other components sharing that file, so deploying one
 * component keeps the others' tags. The command carries only the variable
 * names (grep patterns), and only those lines come back — never other values.
 * A name missing from the file (or no file) is left out. Like Compose, the
 * last line wins; one pair of surrounding quotes is dropped.
 */
async function readServerTags(
  credentials: SshTarget,
  deployDir: string,
  names: string[]
): Promise<Record<string, string>> {
  const patterns = names
    .map((n) => `-e ${shq(`^${envVarNameSchema.parse(n)}=`)}`)
    .join(" ");
  // grep exits 1 when nothing matches (fine) and 2 on an error (not fine).
  const command = [
    `cd ${shq(deployDir)} || exit 1`,
    "[ -f .env ] || exit 0",
    `grep ${patterns} .env`,
    `[ "$?" -le 1 ]`,
  ].join("\n");
  const output = await executeRemoteCommand(
    credentials,
    command,
    READ_TAGS_TIMEOUT_MS
  );

  const found: Record<string, string> = {};
  for (const line of output.split("\n")) {
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const name = line.slice(0, eq);
    if (!names.includes(name)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if (
      value.length >= 2 &&
      (quote === '"' || quote === "'") &&
      value.endsWith(quote)
    ) {
      value = value.slice(1, -1);
    }
    found[name] = value;
  }
  for (const [name, value] of Object.entries(found)) {
    if (!deployTagSchema.safeParse(value).success) {
      throw new DeployAborted(
        `${name} in ${deployDir}/.env on the server is not a valid deploy tag — fix it there before deploying`
      );
    }
  }
  return found;
}
