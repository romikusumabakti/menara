import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeConfigFile } from "@/lib/ci/build-spec";
import {
  garageSource,
  type ObjectStore,
} from "@/lib/instance-backup/destination";
import type { JobMap } from "@/lib/queue";
import { ArtifactImageError, openArtifactLayer } from "@/lib/registry/artifact";
import {
  packageArtifactLayer,
  type ReleaseExtraFile,
  ReleasePackageError,
  releaseFileName,
} from "@/lib/releases/package";
import {
  getRelease,
  getReleaseJobSubject,
  markReleaseFailed,
  markReleaseReady,
  type ReleaseJobSubject,
} from "@/lib/releases/repository";
import { appendRunOutput, completeRun, failRun } from "@/lib/run-progress";
import { renderRuntimeConfig } from "@/lib/runtime-config/render";
import {
  RuntimeConfigError,
  resolveRuntimeConfig,
} from "@/lib/runtime-config/resolve";

export type PrepareReleaseResult = {
  status: "ready" | "failed" | "already-finished" | "missing";
};

// An expected failure; its message is what the release row and run show.
class ReleaseAborted extends Error {}

const UNEXPECTED_MESSAGE = "Preparing the release failed";

/** The sentence stored on the release for a failure. */
function failureMessage(error: unknown): string {
  if (
    error instanceof ReleaseAborted ||
    error instanceof ArtifactImageError ||
    error instanceof ReleasePackageError
  ) {
    return error.message;
  }
  if (
    error instanceof Error &&
    error.message.includes("not found in the registry")
  ) {
    return "The build's artifact is no longer in the registry";
  }
  return UNEXPECTED_MESSAGE;
}

/**
 * The rendered runtime config the release carries, or undefined for a release
 * made without one. Rendered here, once: the stored file never changes.
 */
async function releaseConfigFile(
  release: ReleaseJobSubject,
  runId: string
): Promise<ReleaseExtraFile | undefined> {
  if (release.configEnvironmentId === null) {
    // A stored name without its id: the environment was deleted.
    if (release.configEnvironmentName !== null) {
      throw new ReleaseAborted("The config environment no longer exists");
    }
    return undefined;
  }
  const path = runtimeConfigFile(release.buildSpec);
  if (!path) {
    throw new ReleaseAborted(
      "The component no longer declares a runtime config file"
    );
  }
  let resolved: Awaited<ReturnType<typeof resolveRuntimeConfig>>;
  try {
    resolved = await resolveRuntimeConfig(
      release.configEnvironmentId,
      release.componentKey
    );
  } catch (error) {
    if (error instanceof RuntimeConfigError) {
      throw new ReleaseAborted("The config environment no longer exists");
    }
    throw error;
  }
  if (resolved.missing.length > 0) {
    throw new ReleaseAborted(
      `Runtime config is missing required variables: ${resolved.missing.join(", ")}`
    );
  }
  // Names and counts only: the values may be secret.
  await appendRunOutput(
    runId,
    `Runtime config ${path} from ${release.configEnvironmentName ?? "the config environment"} (${Object.keys(resolved.values).length} values)`
  );
  return { path, content: renderRuntimeConfig(resolved.values) };
}

/**
 * Prepares one release: the artifact layer of its build is read from the
 * registry, packaged (the jar, or the static tree as a zip) into a temp dir,
 * uploaded to Menara's Garage under a key that never changes, and the row
 * becomes `ready`. Any failure makes it `failed`, which frees its version.
 *
 * Returns rather than throws: the outcome lives in the release row and the
 * run, and the job runs with attempts: 1.
 */
export async function handlePrepareRelease(
  data: JobMap["release/prepare.requested"]
): Promise<PrepareReleaseResult> {
  const { releaseId, runId } = data;
  const release = await getReleaseJobSubject(releaseId);
  if (!release) {
    // Deleted before the job ran.
    await bestEffort("fail the run", () =>
      failRun(runId, "The release no longer exists")
    );
    return { status: "missing" };
  }
  // A duplicate delivery of a release that already has its outcome.
  if (release.status !== "preparing") return { status: "already-finished" };

  let tempDir: string | undefined;
  // Set once the file is in Garage, until the row holds its key.
  let uploaded: { store: ObjectStore; key: string } | undefined;
  try {
    const kind = release.targetKind;
    if (kind !== "jar" && kind !== "static") {
      throw new ReleaseAborted("The release's deployment no longer exists");
    }
    const store = garageSource();
    if (!store) throw new ReleaseAborted("Release storage is not configured");
    const extraFile = await releaseConfigFile(release, runId);

    const fileName = releaseFileName(
      release.componentKey,
      release.version,
      kind
    );
    const objectKey = `releases/${release.projectId}/${release.componentKey}/${release.id}/${fileName}`;
    tempDir = await mkdtemp(join(tmpdir(), "menara-release-"));

    await appendRunOutput(
      runId,
      `Fetching ${release.bundleImage}:${release.tag}`
    );
    const layer = await openArtifactLayer(release.bundleImage, release.tag);
    const packaged = await packageArtifactLayer(
      layer.stream,
      kind,
      tempDir,
      fileName,
      extraFile
    );
    await appendRunOutput(
      runId,
      `Packaged ${fileName} (${packaged.sizeBytes} bytes, sha256 ${packaged.sha256})`
    );
    await store.upload(objectKey, packaged.filePath);
    uploaded = { store, key: objectKey };

    const marked = await markReleaseReady(release.id, {
      objectKey,
      fileName,
      sizeBytes: packaged.sizeBytes,
      sha256: packaged.sha256,
    });
    if (!marked) {
      // Deleted while it was prepared: its row is gone, so the file would be
      // left without one. A row still there was finished by another delivery
      // of this job and owns the same key.
      if (!(await getRelease(release.id))) {
        await bestEffort("remove the orphaned file", () =>
          store.delete([objectKey])
        );
      }
      await bestEffort("append to the run", () =>
        appendRunOutput(runId, "The release changed while it was prepared")
      );
      // Nothing was prepared for the user: no "succeeded" notification.
      await bestEffort("complete the run", () =>
        completeRun(runId, { notify: false })
      );
      return { status: "already-finished" };
    }
    uploaded = undefined;
    await bestEffort("append to the run", () =>
      appendRunOutput(runId, `Stored ${fileName}`)
    );
    await bestEffort("complete the run", () => completeRun(runId));
    return { status: "ready" };
  } catch (error) {
    if (uploaded) {
      const { store, key } = uploaded;
      await bestEffort("remove the uploaded file", () =>
        removeUnlessRecorded(store, release.id, key)
      );
    }
    const message = failureMessage(error);
    const detail = error instanceof Error ? error.message : String(error);
    if (message === UNEXPECTED_MESSAGE) {
      console.error("Release: preparing failed:", detail);
    }
    // The row first: a `preparing` release holds its version.
    await bestEffort("fail the release", () =>
      markReleaseFailed(release.id, message)
    );
    await bestEffort("append to the run", () =>
      appendRunOutput(
        runId,
        message === UNEXPECTED_MESSAGE ? `✗ ${detail}` : message
      )
    );
    await bestEffort("fail the run", () => failRun(runId, message));
    return { status: "failed" };
  } finally {
    if (tempDir) {
      const dir = tempDir;
      await bestEffort("remove the temp dir", () =>
        rm(dir, { recursive: true, force: true })
      );
    }
  }
}

/**
 * Deletes an uploaded file after marking the row ready threw, unless the
 * write did commit (the row is ready with this key). A failed read keeps the
 * file: an orphan is better than a ready release without one.
 */
async function removeUnlessRecorded(
  store: ObjectStore,
  releaseId: string,
  key: string
): Promise<void> {
  const row = await getRelease(releaseId);
  if (row?.status === "ready" && row.objectKey === key) return;
  await store.delete([key]);
}

async function bestEffort(
  label: string,
  fn: () => Promise<unknown>
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    console.error(`Release: could not ${label}:`, error);
  }
}
