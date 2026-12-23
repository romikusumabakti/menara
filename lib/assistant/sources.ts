import { asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { environments } from "@/lib/db/schema";
import {
  type RunningSource,
  resolveRunningSources,
} from "@/lib/running-sources";

/**
 * One code source the assistant may read for an environment: a running source
 * (lib/running-sources) without its deployed tag, so the stored conversation
 * sources and the system prompt keep their shape. An automatic question reads
 * several projects, so each source it opened also names its project (absent
 * on pinned questions: their project is the question's).
 * A source of another version than the question's own (lib/assistant/versions)
 * names it. `opened`: its snapshot was read during the answer (not set on a
 * pinned question's own sources, which are always read up front).
 */
export type AssistantSource = Omit<RunningSource, "tag"> & {
  projectKey?: string;
  projectName?: string;
  version?:
    | { kind: "environment"; slug: string; name: string }
    | { kind: "branch"; name: string };
  opened?: true;
};

export type ProjectEnvironment = { id: string; slug: string; name: string };

/** The environments of one project. */
export async function loadProjectEnvironments(
  projectId: string
): Promise<ProjectEnvironment[]> {
  return db
    .select({
      id: environments.id,
      slug: environments.slug,
      name: environments.name,
    })
    .from(environments)
    .where(eq(environments.projectId, projectId))
    .orderBy(asc(environments.slug));
}

/** Every deploy target of the environment with the commit it runs. */
export async function resolveEnvironmentSources(
  environmentId: string
): Promise<AssistantSource[]> {
  return (await resolveRunningSources(environmentId)).map(
    ({ tag: _tag, ...source }) => source
  );
}
