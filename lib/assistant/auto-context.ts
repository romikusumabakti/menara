import { resolveProjectSources as defaultResolveProjectSources } from "./project-sources";
import {
  branchHead as defaultBranchHead,
  ensureSnapshot as defaultEnsureSnapshot,
} from "./snapshot";
import {
  type AssistantSource,
  loadProjectEnvironments,
  resolveEnvironmentSources,
} from "./sources";
import type { ListedProject, ToolContext } from "./tool-defs";
import { createDataTurn } from "./tools/data";
import { projectRef } from "./tools/links";
import { createSpreadsheetCalls } from "./tools/spreadsheets";
import { createUploadReading } from "./upload-reader";
import {
  memoised,
  type ProjectVersions,
  projectVersions,
  sourceLog,
  type VersionDeps,
} from "./versions";
import {
  type AssistantViewer,
  loadProjectEntries,
  type ProjectEntry,
  visibleProjects,
} from "./viewer";

/** What the automatic context needs to open a project's snapshots. */
export type AutoSourceDeps = VersionDeps & {
  loadProjects: () => Promise<ProjectEntry[]>;
};

/** Projects whose sources list_projects resolves at once. */
const LIST_PROJECTS_CONCURRENCY = 4;

/** `fn` over `items` with at most `limit` running at once; order kept. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return results;
}

/**
 * The automatic context's project access for one turn. A key resolves only
 * against the viewer's visible projects (`projects`, already filtered); each
 * project's sources are resolved, and the snapshots of each of its versions
 * fetched, once per turn however many calls name them. The sources of every
 * version used are written to the answer as they are read, tagged with their
 * project, so the answer lists what was read even if the turn fails later; a
 * read waits for that write. `onUsed` receives the whole list (the Assistant
 * saves it on the answer); the MCP server passes none. `stored` is the list
 * of the answer a continuation carries on: kept, and counted.
 */
export function projectAccess(
  projects: ProjectEntry[],
  deps: AutoSourceDeps,
  onUsed?: (used: AssistantSource[]) => Promise<void>,
  stored: AssistantSource[] = []
): Pick<
  Extract<ToolContext, { mode: "auto" }>,
  "snapshotsFor" | "sourcesFor" | "versionsFor" | "listProjects"
> {
  const byKey = new Map(projects.map((p) => [p.key, p]));
  const sourcesOf = new Map<string, Promise<AssistantSource[]>>();
  const versionsOf = new Map<string, ProjectVersions>();
  const log = sourceLog(stored, onUsed);

  const sources = (project: ProjectEntry) =>
    memoised(sourcesOf, project.id, () =>
      deps.resolveProjectSources(project.id)
    );

  const versions = (project: ProjectEntry): ProjectVersions => {
    const known = versionsOf.get(project.id);
    if (known) return known;
    const made = projectVersions(
      project,
      () => sources(project),
      deps,
      (used) =>
        log(
          used.map((source) => ({
            ...source,
            projectKey: project.key,
            projectName: project.name,
          }))
        ),
      {
        ownKind: "branches",
        stored: stored.filter((s) => s.projectKey === project.key),
      }
    );
    versionsOf.set(project.id, made);
    return made;
  };

  return {
    snapshotsFor: async (projectKey) => {
      const project = byKey.get(projectKey);
      if (!project) return { error: "unknown_project" };
      const own = await versions(project).snapshots({});
      return own.ok
        ? own.value
        : { error: "version_limit", message: own.error };
    },
    versionsFor: (projectKey) => {
      const project = byKey.get(projectKey);
      return project ? versions(project) : { error: "unknown_project" };
    },
    // The commit tools read Bitbucket directly: no snapshot is opened.
    sourcesFor: (projectKey) => {
      const project = byKey.get(projectKey);
      if (!project) return Promise.resolve({ error: "unknown_project" });
      return sources(project);
    },
    listProjects: () =>
      mapLimit(
        projects,
        LIST_PROJECTS_CONCURRENCY,
        async (project): Promise<ListedProject> => ({
          ...projectRef(project),
          group: project.group,
          description: project.description,
          hasSources: project.hasSources,
          components: (await sources(project)).map((s) => s.componentKey),
        })
      ),
  };
}

/**
 * The automatic context for a viewer outside a chat turn (the MCP server):
 * the projects they can see, no ticked attachments or uploads, and no files
 * read natively. Sources opened by a read are not recorded anywhere.
 */
export async function createAutoToolContext(
  viewer: AssistantViewer,
  opts: { timeZone: string }
): Promise<Extract<ToolContext, { mode: "auto" }>> {
  const deps: AutoSourceDeps = {
    loadEnvironments: loadProjectEnvironments,
    resolveSources: resolveEnvironmentSources,
    resolveProjectSources: defaultResolveProjectSources,
    branchHead: (source) => defaultBranchHead(source),
    ensureSnapshot: (source) => defaultEnsureSnapshot(source),
    loadProjects: loadProjectEntries,
  };
  const projects = visibleProjects(viewer, await deps.loadProjects());
  return {
    mode: "auto",
    viewer,
    attachments: [],
    uploads: [],
    nativeFiles: false,
    reading: createUploadReading(),
    made: new Set(),
    making: createSpreadsheetCalls(),
    data: createDataTurn(viewer, {
      projects: async () => projects,
      timeZone: opts.timeZone,
    }),
    ...projectAccess(projects, deps),
  };
}
