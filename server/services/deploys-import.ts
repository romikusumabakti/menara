import { eq } from "drizzle-orm";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { getComponent, linkedCiRepos } from "@/lib/apps";
import type { BuildSpec } from "@/lib/ci/build-spec";
import { db } from "@/lib/db";
import { projects } from "@/lib/db/schema";
import { componentKeySchema } from "@/lib/deploy/validation";
import { canProject, canRegisterApp } from "@/lib/permissions";
import { insertProjectService } from "@/lib/project-sources";
import { listServices } from "@/lib/service-catalog";
import { suggestedBuildSpec } from "@/lib/setup/detect";
import { newServiceKey } from "@/lib/setup/new-environment";
import { uuidSchema } from "@/lib/validation";
import { CodedHTTPException, forbidden } from "@/server/errors";
import {
  listRegistrableRepos,
  listRegistrationConnections,
  type PipelineFileFailure,
  type RegistrableRepo,
  type Registrant,
} from "@/server/services/apps";
import {
  type DatabaseActor as Actor,
  scopeActor,
  sessionActor,
} from "@/server/services/database-actor";
import {
  detectSetupRepo,
  type RegistrationAudit,
  registerNewServices,
  repoDefaultBranch,
} from "@/server/services/new-environment";

/**
 * Import repository (the deploy target dialog): an engineer picks a CI
 * repository and gets a service to target without an admin. A registered
 * repository gives its service (the caller picks one when it builds several);
 * another is registered with the New environment page's defaults
 * (registerNewServices: key from the repository name, detection's pipeline,
 * the server-derived build spec, the repository's default branch). Either
 * way the service becomes one of the project's sources. The target itself is
 * created by the dialog's usual endpoint.
 *
 * Who: deploy:configure on the environment's project plus canRegisterApp
 * (registration's role gate). Only server-derived build specs are committed,
 * as on the New environment page, so integration:manage is not needed; a
 * repository with its own pipeline file is refused (pipelineFileExists): an
 * admin registers it under Admin → Services.
 *
 * A registration is never rolled back: when adding the source fails after
 * it, the refusal says so (importSourceFailed) and a retry finds the
 * repository registered and only adds the source.
 */

export const importRepositorySchema = z
  .object({
    environmentId: uuidSchema,
    ciConnectionId: uuidSchema,
    forgeRemoteId: z.string().trim().min(1).max(255),
    // Which service of an already registered repository building several;
    // ignored otherwise (a new registration's key is always derived).
    componentKey: componentKeySchema.optional(),
  })
  .strict();

export type ImportRepositoryInput = Omit<
  z.infer<typeof importRepositorySchema>,
  "environmentId"
>;

/**
 * The import as an agent names it: the CI connection by id or name
 * (optional when only one is offered) and the repository by its forge id or
 * full name (any case).
 */
export type ImportRepositoryRequest = {
  connection?: string;
  repository: string;
  componentKey?: string;
};

export type ImportedRepository = {
  componentKey: string;
  buildSpec: BuildSpec | null;
  /** The repository's default branch (else `main`): the target's branch. */
  defaultBranch: string;
  /** The target kind the build spec deploys as. */
  kindHint: "compose" | "jar" | "static";
  /** True when this import registered the service. */
  registered: boolean;
  /** Branches the generated pipeline file was not committed to (a warning). */
  pipelineFileFailures: PipelineFileFailure[];
};

export type ImportOptions = {
  canImport: boolean;
  /** The CI connections the caller may import from (empty without canImport). */
  connections: { id: string; name: string }[];
};

/**
 * Who imports: their id, project and agent, and their job role, which the
 * registration steps check again (requireRegistrant) for them rather than
 * for a session an agent does not have.
 */
type Importer = {
  userId: string;
  projectId: string;
  registrant: Registrant;
  via?: WriteVia;
};

/** deploy:configure on the environment's project, and canRegisterApp. */
async function requireImporter(
  actor: Actor,
  environmentId: string
): Promise<Importer> {
  const { userId, orgRole, projectId } = await actor.require(
    { environmentId },
    { deploy: ["configure"] }
  );
  if (!canRegisterApp(orgRole)) forbidden();
  return {
    userId,
    projectId,
    registrant: { orgRole },
    via: actor.via,
  };
}

/**
 * The registration connections whose repository files Menara can read
 * (detection needs them, as the New environment page's repo search).
 */
async function importConnections(
  registrant: Registrant
): Promise<ImportOptions["connections"]> {
  return (await listRegistrationConnections(registrant))
    .filter((c) => c.forge === "bitbucket" && c.hasForgeToken)
    .map(({ id, name }) => ({ id, name }));
}

/** What the target dialog needs to offer Import repository. */
export async function getImportOptions(
  environmentId: string
): Promise<ImportOptions> {
  return importOptions(sessionActor, environmentId);
}

/** getImportOptions for a scope (an agent's). */
export async function getImportOptionsFor(
  scope: AccessScope,
  environmentId: string
): Promise<ImportOptions> {
  return importOptions(scopeActor(scope), environmentId);
}

async function importOptions(
  actor: Actor,
  environmentId: string
): Promise<ImportOptions> {
  const { role, orgRole } = await actor.require(
    { environmentId },
    { deploy: ["view"] }
  );
  const canImport =
    canProject(role, { deploy: ["configure"] }) && canRegisterApp(orgRole);
  if (!canImport) return { canImport: false, connections: [] };
  return {
    canImport: true,
    connections: await importConnections({ orgRole }),
  };
}

/** At most this many repositories per connection in an agent's listing. */
export const IMPORTABLE_REPOS_LIMIT = 200;

/** The repositories a connection offers for an import, as an agent sees them. */
export type ImportableRepos = {
  connection: string;
  repositories: {
    fullName: string;
    defaultBranch: string | null;
    /** The service that already builds it (an import then adds that one). */
    service: string | null;
  }[];
  /** Repositories left out past IMPORTABLE_REPOS_LIMIT. */
  more: number;
};

/**
 * The repositories an import may name, per connection (or the one named):
 * the import dialog's repository list, for a scope (an agent's). Same gate
 * as the import (deploy:configure and canRegisterApp).
 */
export async function listImportableReposFor(
  scope: AccessScope,
  environmentId: string,
  connection?: string
): Promise<ImportableRepos[]> {
  const importer = await requireImporter(scopeActor(scope), environmentId);
  const connections = await importConnections(importer.registrant);
  const picked =
    connection === undefined
      ? connections
      : [pickConnection(connections, connection)];
  const listed: ImportableRepos[] = [];
  for (const c of picked) {
    const repos = (await listRegistrableRepos(c.id, importer.registrant)).sort(
      (a, b) => a.fullName.localeCompare(b.fullName)
    );
    listed.push({
      connection: c.name,
      repositories: repos.slice(0, IMPORTABLE_REPOS_LIMIT).map((r) => ({
        fullName: r.fullName,
        defaultBranch: r.defaultBranch ?? null,
        service: r.linkedComponentKey,
      })),
      more: Math.max(0, repos.length - IMPORTABLE_REPOS_LIMIT),
    });
  }
  return listed;
}

function kindHint(buildSpec: BuildSpec | null): ImportedRepository["kindHint"] {
  return buildSpec?.artifact?.kind ?? "compose";
}

/** Every service the repository already builds, by key. */
async function servicesOfRepo(
  ciConnectionId: string,
  repo: RegistrableRepo
): Promise<string[]> {
  const linked = await linkedCiRepos(ciConnectionId);
  const keys = linked
    .filter(
      (l) =>
        (repo.ciRepoId !== "" && l.ciRepoId === repo.ciRepoId) ||
        l.repoFullName === repo.fullName
    )
    .map((l) => l.componentKey);
  return [...new Set(keys)].sort();
}

/** The service picked among the repository's, or 400 componentChoiceRequired. */
function chooseService(keys: string[], choice: string | undefined): string {
  const only = keys.length === 1 ? keys[0] : undefined;
  const chosen = choice === undefined ? only : keys.find((k) => k === choice);
  if (chosen) return chosen;
  throw new CodedHTTPException(
    400,
    "componentChoiceRequired",
    `The repository builds several services: choose one of ${keys.join(", ")}`,
    { componentKeys: keys.join(",") }
  );
}

/**
 * Registers a repository no service builds yet with the New environment
 * defaults, the environment's branch being its default branch.
 */
async function registerRepo(
  ciConnectionId: string,
  repo: RegistrableRepo,
  branch: string,
  audit: RegistrationAudit
): Promise<{
  componentKey: string;
  buildSpec: BuildSpec;
  pipelineFileFailures: PipelineFileFailure[];
}> {
  const detection = await detectSetupRepo(
    ciConnectionId,
    repo.fullName,
    branch,
    audit.registrant
  );
  if (detection.pipeline.kind === "custom") {
    throw new CodedHTTPException(
      409,
      "pipelineFileExists",
      `${repo.fullName} has its own pipeline file: an admin registers it in Admin → Services`
    );
  }
  const taken = new Set((await listServices()).map((s) => s.key));
  const componentKey = newServiceKey(repo.fullName, detection.pipeline, taken);
  const buildSpec = suggestedBuildSpec(detection, componentKey, branch);
  if (!buildSpec) {
    throw new CodedHTTPException(
      400,
      "repoNotBuildable",
      `Menara cannot build ${repo.fullName}: it needs a compose file and a Dockerfile`
    );
  }
  const pipelineFileFailures = await registerNewServices(
    [
      {
        repoFullName: repo.fullName,
        ciConnectionId,
        componentKey,
        pipelineMode: "generated",
        buildSpec,
      },
    ],
    { [componentKey]: [branch] },
    audit
  );
  return { componentKey, buildSpec, pipelineFileFailures };
}

async function projectName(projectId: string): Promise<string> {
  const [project] = await db
    .select({ name: projects.name })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return project?.name ?? "?";
}

/**
 * Adds the service to the project's sources directly (insertProjectService,
 * as a target insert does), not through addProjectSource: an importer holds
 * deploy:configure, not necessarily environment:create. A row really added is
 * logged as the explicit action it is.
 */
async function ensureSource(
  { userId, projectId, via }: Importer,
  componentKey: string
): Promise<void> {
  let added: boolean;
  try {
    added = await insertProjectService(projectId, componentKey);
  } catch (error) {
    console.error(`Adding ${componentKey} to the project's sources:`, error);
    throw new CodedHTTPException(
      500,
      "importSourceFailed",
      `Service ${componentKey} is registered, but adding it to the project's sources failed: import the repository again`,
      { componentKey }
    );
  }
  if (!added) return;
  await recordActivity({
    actorId: userId,
    action: "project.sourceAdded",
    entityType: "project",
    entityId: projectId,
    data: {
      project: await projectName(projectId),
      service: componentKey,
      ...viaActivityData(via),
    },
  });
}

/** POST /api/deploys/import-repository. */
export async function importRepository(
  environmentId: string,
  input: ImportRepositoryInput
): Promise<ImportedRepository> {
  return importInto(sessionActor, environmentId, {
    connection: input.ciConnectionId,
    repository: input.forgeRemoteId,
    ...(input.componentKey !== undefined && {
      componentKey: input.componentKey,
    }),
  });
}

/** importRepository for a scope (an agent's); the activity rows name it. */
export async function importRepositoryFor(
  scope: AccessScope,
  environmentId: string,
  input: ImportRepositoryRequest,
  via?: WriteVia
): Promise<ImportedRepository> {
  return importInto(scopeActor(scope, via), environmentId, input);
}

const sameName = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** The connection by id, else by name; the only one when none is named. */
function pickConnection(
  connections: ImportOptions["connections"],
  wanted: string | undefined
): ImportOptions["connections"][number] {
  const connection =
    wanted === undefined
      ? connections.length === 1
        ? connections[0]
        : undefined
      : (connections.find((c) => c.id === wanted) ??
        connections.find((c) => sameName(c.name, wanted)));
  if (connection) return connection;
  throw new CodedHTTPException(
    400,
    "noRegistrationConnection",
    "Repositories cannot be imported from this CI connection",
    { connections: connections.map((c) => c.name).join(", ") }
  );
}

async function importInto(
  actor: Actor,
  environmentId: string,
  input: ImportRepositoryRequest
): Promise<ImportedRepository> {
  const importer = await requireImporter(actor, environmentId);
  const connection = pickConnection(
    await importConnections(importer.registrant),
    input.connection
  );
  const ciConnectionId = connection.id;
  const repos = await listRegistrableRepos(ciConnectionId, importer.registrant);
  const repo =
    repos.find((r) => r.forgeRemoteId === input.repository) ??
    repos.find((r) => sameName(r.fullName, input.repository));
  if (!repo) {
    throw new CodedHTTPException(
      404,
      "repoNotFound",
      "The CI server does not list this repository"
    );
  }
  const defaultBranch = repoDefaultBranch(repo);

  const existing = await servicesOfRepo(ciConnectionId, repo);
  if (existing.length > 0) {
    const componentKey = chooseService(existing, input.componentKey);
    await ensureSource(importer, componentKey);
    const buildSpec = (await getComponent(componentKey))?.buildSpec ?? null;
    return {
      componentKey,
      buildSpec,
      defaultBranch,
      kindHint: kindHint(buildSpec),
      registered: false,
      pipelineFileFailures: [],
    };
  }

  // Logged by registerNewServices, before the source step, which may still
  // fail (importSourceFailed).
  const registered = await registerRepo(ciConnectionId, repo, defaultBranch, {
    actorId: importer.userId,
    project: await projectName(importer.projectId),
    connectionNames: new Map([[connection.id, connection.name]]),
    registrant: importer.registrant,
    ...(importer.via && { via: importer.via }),
  });
  await ensureSource(importer, registered.componentKey);
  return {
    ...registered,
    defaultBranch,
    kindHint: kindHint(registered.buildSpec),
    registered: true,
  };
}
