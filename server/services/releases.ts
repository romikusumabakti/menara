import type { Readable } from "node:stream";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { getComponent } from "@/lib/apps";
import { instanceOrigin } from "@/lib/assistant/tools/links";
import { requireOrgPermission, requireProjectPermission } from "@/lib/authz";
import { runtimeConfigFile } from "@/lib/ci/build-spec";
import type { Release } from "@/lib/db/schema";
import { garageSource } from "@/lib/instance-backup/destination";
import { isUniqueViolation } from "@/lib/people/names";
import type { OrgPermissions } from "@/lib/permissions";
import { enqueue } from "@/lib/queue";
import {
  deleteReleaseRow,
  getConfigEnvironment,
  getRelease,
  getReleaseSource,
  insertReleaseWithRun,
  listProjectEnvironments,
  listProjectReleases,
  markReleaseFailed,
  type ReleaseRow,
  type ReleaseSource,
  type ReleaseWithProject,
  setReleaseNotes,
} from "@/lib/releases/repository";
import { failRun } from "@/lib/run-progress";
import {
  RuntimeConfigError,
  resolveRuntimeConfig,
} from "@/lib/runtime-config/resolve";
import { uuidSchema } from "@/lib/validation";
import { listEnvironmentServiceKeys } from "@/lib/variables/repository";
import { CodedHTTPException } from "@/server/errors";
import {
  type DatabaseActor as Actor,
  requireApprovedOrgPermissionIn,
  scopeActor,
  sessionActor,
} from "@/server/services/database-actor";

// The refusals of the release API, by stable code (server/errors).
export const RELEASE_ERRORS = {
  releaseNotFound: [404, "Release not found"],
  // The message is the schema's (see invalidInput).
  releaseInputInvalid: [400, "Invalid release input"],
  // 400 for a compose target (never a release), else 409.
  releaseSourceInvalid: [
    409,
    "Only a successful deployment of a jar or static target in this environment can become a release",
  ],
  releaseVersionTaken: [
    409,
    "This version is already used by a release of this component",
  ],
  releaseNotReady: [409, "The release is not ready to download"],
  releaseFileMissing: [404, "The release file is missing from storage"],
  releaseStorageMissing: [503, "Release storage is not configured"],
  // A config environment sent for a jar, or a static component that
  // declares no runtime config file.
  releaseConfigUnsupported: [400, "This component has no runtime config"],
  // Another project's environment, or one holding no config for the
  // component.
  releaseConfigEnvironmentInvalid: [
    409,
    "The config environment is not in this project or holds no config for this component",
  ],
  // params.names: the missing required variables, comma-separated.
  releaseConfigIncomplete: [
    409,
    "The config environment is missing required variables",
  ],
} as const satisfies Record<string, readonly [400 | 404 | 409 | 503, string]>;

function failRelease(
  code: keyof typeof RELEASE_ERRORS,
  status: 400 | 404 | 409 | 503 = RELEASE_ERRORS[code][0],
  params?: Record<string, string>
): never {
  throw new CodedHTTPException(status, code, RELEASE_ERRORS[code][1], params);
}

/**
 * Parses service input against its schema even when the route already did:
 * a 400 `releaseInputInvalid` naming the first problem.
 */
function parseInput<T extends z.ZodType>(
  schema: T,
  input: unknown
): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new CodedHTTPException(
      400,
      "releaseInputInvalid",
      parsed.error.issues[0]?.message ?? RELEASE_ERRORS.releaseInputInvalid[1]
    );
  }
  return parsed.data;
}

const QUEUE_FAILED_MESSAGE = "Preparing the release could not be queued";

export const releaseVersionSchema = z
  .string()
  .trim()
  .min(1, "Version is required")
  .max(100, "Version must be at most 100 characters")
  .regex(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
    /^[^\u0000-\u001f\u007f-\u009f]+$/,
    "Version must not contain control characters"
  );

// Blank notes are stored as none.
export const releaseNotesSchema = z
  .string()
  .trim()
  .max(2000, "Notes must be at most 2000 characters")
  .nullable()
  .transform((notes) => notes || null);

export const createReleaseSchema = z
  .object({
    deploymentId: uuidSchema,
    version: releaseVersionSchema,
    notes: releaseNotesSchema.optional(),
    // The environment whose runtime config the release carries; defaults to
    // the deployment's own (components with a config file only).
    configEnvironmentId: uuidSchema.optional(),
  })
  .strict();

export const updateReleaseNotesSchema = z
  .object({ notes: releaseNotesSchema })
  .strict();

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

function auditData(release: {
  projectName: string;
  componentKey: string;
  version: string;
}) {
  return {
    project: release.projectName,
    component: release.componentKey,
    version: release.version,
  };
}

async function requireRelease(id: string): Promise<ReleaseWithProject> {
  if (!uuidSchema.safeParse(id).success) failRelease("releaseNotFound");
  return (await getRelease(id)) ?? failRelease("releaseNotFound");
}

/**
 * The source deployment of a release in this environment, or a 409
 * `releaseSourceInvalid`.
 */
async function requireSourceIn(
  environmentId: string,
  deploymentId: string
): Promise<ReleaseSource> {
  const source = await getReleaseSource(deploymentId);
  if (!source || source.environmentId !== environmentId) {
    failRelease("releaseSourceInvalid");
  }
  return source;
}

/** The runtime config file of the source's component, or null. */
async function sourceConfigFile(source: ReleaseSource): Promise<string | null> {
  if (source.targetKind !== "static") return null;
  const component = await getComponent(source.componentKey);
  return runtimeConfigFile(component?.buildSpec);
}

/**
 * The environment a release takes its runtime config from: the deployment's
 * own, or another environment of the project holding config for the
 * component. Every required variable must resolve there.
 */
async function requireConfigEnvironment(
  source: ReleaseSource,
  configEnvironmentId: string
): Promise<{ id: string; name: string }> {
  let name = source.environmentName;
  if (configEnvironmentId !== source.environmentId) {
    const env = await getConfigEnvironment(configEnvironmentId);
    if (
      !env ||
      env.projectId !== source.projectId ||
      !(await listEnvironmentServiceKeys(env.id)).includes(source.componentKey)
    ) {
      failRelease("releaseConfigEnvironmentInvalid");
    }
    name = env.name;
  }
  const { missing } = await resolveRuntimeConfig(
    configEnvironmentId,
    source.componentKey
  );
  if (missing.length > 0) {
    failRelease("releaseConfigIncomplete", 409, { names: missing.join(", ") });
  }
  return { id: configEnvironmentId, name };
}

/**
 * Marks a successful jar/static deployment of the environment as a release.
 * The row starts `preparing`; the release/prepare job copies the artifact
 * into Garage and makes it `ready` (lib/jobs/release).
 */
type CreateReleaseInput = {
  deploymentId: string;
  version: string;
  notes?: string | null;
  configEnvironmentId?: string;
};

export async function createRelease(
  environmentId: string,
  rawInput: CreateReleaseInput
): Promise<{ releaseId: string; runId: string }> {
  return markRelease(sessionActor, environmentId, rawInput);
}

/** createRelease for a scope (an agent's); the activity row names it. */
export async function createReleaseFor(
  scope: AccessScope,
  environmentId: string,
  rawInput: CreateReleaseInput,
  via?: WriteVia
): Promise<{ releaseId: string; runId: string }> {
  return markRelease(scopeActor(scope, via), environmentId, rawInput);
}

async function markRelease(
  actor: Actor,
  environmentId: string,
  rawInput: CreateReleaseInput
): Promise<{ releaseId: string; runId: string }> {
  const input = parseInput(createReleaseSchema, rawInput);
  const { userId, projectId } = await actor.require(
    { environmentId },
    { release: ["create"] }
  );
  const source = await requireSourceIn(environmentId, input.deploymentId);
  if (source.targetKind !== "jar" && source.targetKind !== "static") {
    failRelease("releaseSourceInvalid", 400);
  }
  // No build row: the source commit is unknown, so the release could not
  // say what it contains.
  if (source.status !== "success" || !source.branch || !source.commitSha) {
    failRelease("releaseSourceInvalid");
  }

  const configFile = await sourceConfigFile(source);
  if (!configFile && input.configEnvironmentId) {
    failRelease("releaseConfigUnsupported");
  }
  const config = configFile
    ? await requireConfigEnvironment(
        source,
        input.configEnvironmentId ?? environmentId
      )
    : null;

  let created: { releaseId: string; runId: string };
  try {
    created = await insertReleaseWithRun(
      {
        projectId,
        componentKey: source.componentKey,
        environmentId,
        environmentName: source.environmentName,
        deploymentId: source.deploymentId,
        branch: source.branch,
        tag: source.tag,
        commitSha: source.commitSha,
        version: input.version,
        notes: input.notes ?? null,
        createdBy: userId,
        configEnvironmentId: config?.id ?? null,
        configEnvironmentName: config?.name ?? null,
      },
      {
        environmentId,
        userId,
        description: `Release ${source.componentKey} ${input.version}`,
        kind: "release",
      }
    );
  } catch (error) {
    if (isUniqueViolation(error)) failRelease("releaseVersionTaken");
    throw error;
  }

  try {
    await enqueue("release/prepare.requested", created);
  } catch (error) {
    // Otherwise the release would stay `preparing` and hold its version.
    await bestEffort("fail the release", () =>
      markReleaseFailed(created.releaseId, QUEUE_FAILED_MESSAGE)
    );
    await bestEffort("fail the run", () =>
      failRun(created.runId, QUEUE_FAILED_MESSAGE)
    );
    throw error;
  }

  await recordActivity({
    actorId: userId,
    action: "release.created",
    entityType: "project",
    entityId: projectId,
    data: {
      ...auditData({
        projectName: source.projectName,
        componentKey: source.componentKey,
        version: input.version,
      }),
      ...viaActivityData(actor.via),
    },
  });
  return created;
}

/**
 * The environments a release of the deployment may take its runtime config
 * from: those of the project holding config for the component (a deploy
 * target or a config-only link), each with the required variables it still
 * misses. Empty, with no config file, for a component without runtime config.
 */
type ConfigEnvironments = {
  configFile: string | null;
  environments: { id: string; name: string; slug: string; missing: string[] }[];
};

export async function listReleaseConfigEnvironments(
  environmentId: string,
  deploymentId: string
): Promise<ConfigEnvironments> {
  return configEnvironments(sessionActor, environmentId, deploymentId);
}

/** listReleaseConfigEnvironments for a scope (an agent's). */
export async function listReleaseConfigEnvironmentsFor(
  scope: AccessScope,
  environmentId: string,
  deploymentId: string
): Promise<ConfigEnvironments> {
  return configEnvironments(scopeActor(scope), environmentId, deploymentId);
}

async function configEnvironments(
  actor: Actor,
  environmentId: string,
  deploymentId: string
): Promise<ConfigEnvironments> {
  const { projectId } = await actor.require(
    { environmentId },
    { release: ["create"] }
  );
  if (!uuidSchema.safeParse(deploymentId).success) {
    failRelease("releaseSourceInvalid");
  }
  const source = await requireSourceIn(environmentId, deploymentId);
  const configFile = await sourceConfigFile(source);
  if (!configFile) return { configFile: null, environments: [] };

  const candidates = await listProjectEnvironments(projectId);
  const environments = await Promise.all(
    candidates.map(async (env) => {
      const keys = await listEnvironmentServiceKeys(env.id);
      if (!keys.includes(source.componentKey)) return null;
      try {
        const { missing } = await resolveRuntimeConfig(
          env.id,
          source.componentKey
        );
        return { id: env.id, name: env.name, slug: env.slug, missing };
      } catch (error) {
        // Gone since it was listed (deleted in between): not offered, and the
        // other environments still are.
        if (error instanceof RuntimeConfigError) return null;
        throw error;
      }
    })
  );
  return {
    configFile,
    environments: environments.filter((env) => env !== null),
  };
}

/** The project's releases, newest first, and the bytes they store. */
export async function listReleases(
  projectId: string
): Promise<{ releases: ReleaseRow[]; totalBytes: number }> {
  return projectReleases(sessionActor, projectId);
}

/** listReleases for a scope (an agent's). */
export async function listReleasesFor(
  scope: AccessScope,
  projectId: string
): Promise<{ releases: ReleaseRow[]; totalBytes: number }> {
  return projectReleases(scopeActor(scope), projectId);
}

async function projectReleases(
  actor: Actor,
  projectId: string
): Promise<{ releases: ReleaseRow[]; totalBytes: number }> {
  await actor.require({ projectId }, { deploy: ["view"] });
  const releases = await listProjectReleases(projectId);
  const totalBytes = releases.reduce((sum, r) => sum + (r.sizeBytes ?? 0), 0);
  return { releases, totalBytes };
}

/** Notes are the only field of a release that may change. */
export async function updateReleaseNotes(
  id: string,
  rawNotes: string | null
): Promise<Release> {
  return changeNotes(sessionActor, id, rawNotes);
}

/** updateReleaseNotes for a scope (an agent's); the activity row names it. */
export async function updateReleaseNotesFor(
  scope: AccessScope,
  id: string,
  rawNotes: string | null,
  via?: WriteVia
): Promise<Release> {
  return changeNotes(scopeActor(scope, via), id, rawNotes);
}

async function changeNotes(
  actor: Actor,
  id: string,
  rawNotes: string | null
): Promise<Release> {
  const { notes } = parseInput(updateReleaseNotesSchema, { notes: rawNotes });
  const release = await requireRelease(id);
  const { userId } = await actor.require(
    { projectId: release.projectId },
    { release: ["create"] }
  );
  const updated =
    (await setReleaseNotes(id, notes)) ?? failRelease("releaseNotFound");
  await recordActivity({
    actorId: userId,
    action: "release.notesUpdated",
    entityType: "project",
    entityId: release.projectId,
    data: { ...auditData(release), ...viaActivityData(actor.via) },
  });
  return updated;
}

/** Who may delete a release (a strong-only org statement). */
const RELEASE_DELETE: OrgPermissions = { server: ["manage"] };

/**
 * Deletes a release and its stored file (admins only). The file read with the
 * row goes first: if it cannot be deleted the row stays. A release that became
 * ready after the read returns its key from the row delete, and that file is
 * deleted too, so the job's upload is never left without a row.
 */
export async function deleteRelease(id: string): Promise<void> {
  const session = await requireOrgPermission(RELEASE_DELETE);
  return removeRelease(session.user.id, id, undefined);
}

/**
 * deleteRelease for a scope (an agent's): the strong sign-in the UI asks for
 * is the strong approval the call consumed (requireApprovedOrgPermissionIn).
 */
export async function deleteReleaseFor(
  scope: AccessScope,
  id: string,
  via: WriteVia | undefined
): Promise<void> {
  await requireApprovedOrgPermissionIn(scope, RELEASE_DELETE, via);
  return removeRelease(scope.userId, id, via);
}

async function removeRelease(
  userId: string,
  id: string,
  via: WriteVia | undefined
): Promise<void> {
  const release = await requireRelease(id);
  if (release.objectKey) {
    const store = garageSource() ?? failRelease("releaseStorageMissing");
    await store.delete([release.objectKey]);
  }
  const deleted = await deleteReleaseRow(id);
  if (deleted.objectKey && deleted.objectKey !== release.objectKey) {
    const key = deleted.objectKey;
    await bestEffort("delete the release file", async () => {
      const store = garageSource();
      if (!store) throw new Error("release storage is not configured");
      await store.delete([key]);
    });
  }
  await recordActivity({
    actorId: userId,
    action: "release.deleted",
    entityType: "project",
    entityId: release.projectId,
    data: { ...auditData(release), ...viaActivityData(via) },
  });
}

/** The project a release belongs to, or null (an unknown id). */
export async function releaseProjectId(id: string): Promise<string | null> {
  if (!uuidSchema.safeParse(id).success) return null;
  return (await getRelease(id))?.projectId ?? null;
}

/** What a download of a release needs, never its bytes. */
export type ReleaseDownload = {
  id: string;
  version: string;
  component: string;
  status: Release["status"];
  /** True when the file is stored and can be downloaded. */
  ready: boolean;
  fileName: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  /** The download, for the person in a signed-in browser. */
  downloadUrl: string;
};

/**
 * A release's download metadata for a scope (an agent's), with the same
 * permission as the download (`release: download`). The file itself is
 * never read: the person downloads it in the browser (which records it).
 */
export async function releaseDownloadFor(
  scope: AccessScope,
  id: string
): Promise<ReleaseDownload> {
  const release = await requireRelease(id);
  await scopeActor(scope).require(
    { projectId: release.projectId },
    { release: ["download"] }
  );
  return {
    id: release.id,
    version: release.version,
    component: release.componentKey,
    status: release.status,
    ready: release.status === "ready" && !!release.objectKey,
    fileName: release.fileName,
    sizeBytes: release.sizeBytes,
    sha256: release.sha256,
    downloadUrl: `${instanceOrigin()}/api/releases/${encodeURIComponent(release.id)}/download`,
  };
}

/** An S3 GetObject refusal for a key that does not exist. */
function isObjectMissing(error: unknown): boolean {
  const e = error as
    | { name?: unknown; $metadata?: { httpStatusCode?: number } }
    | null
    | undefined;
  return e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

/** The stored file of a `ready` release, as a stream (engineers only). */
export async function openReleaseDownload(
  id: string
): Promise<{ stream: Readable; fileName: string; sizeBytes: number }> {
  const release = await requireRelease(id);
  const { session } = await requireProjectPermission(
    { projectId: release.projectId },
    { release: ["download"] }
  );
  const { objectKey, fileName, sizeBytes } = release;
  if (
    release.status !== "ready" ||
    !objectKey ||
    !fileName ||
    sizeBytes === null
  ) {
    failRelease("releaseNotReady");
  }
  const store = garageSource() ?? failRelease("releaseStorageMissing");
  let stream: Readable;
  try {
    stream = await store.read(objectKey);
  } catch (error) {
    if (isObjectMissing(error)) failRelease("releaseFileMissing");
    throw error;
  }
  await recordActivity({
    actorId: session.user.id,
    action: "release.downloaded",
    entityType: "project",
    entityId: release.projectId,
    data: auditData(release),
  });
  return { stream, fileName, sizeBytes };
}
