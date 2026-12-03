import { asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { runtimeConfigFile } from "@/lib/ci/build-spec";
import { db } from "@/lib/db";
import {
  appComponents,
  environmentConfigComponents,
  environments,
  projects,
} from "@/lib/db/schema";
import { uniqueEnvSlug } from "@/server/services/environments";

/**
 * Config environments: a client target Menara never deploys to (a client's
 * UAT or production servers), modelled as an environment with no deploy
 * target, linked to the static components it holds runtime config for. Its
 * variables and templates then work like any environment's.
 */

/** A refused config environment; the message is safe to print. */
export class ConfigEnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigEnvironmentError";
  }
}

export type ConfigEnvironmentInput = {
  projectKey: string;
  name: string;
  kind: "release" | "prod";
  url: string | null;
  componentKeys: string[];
};

const nameSchema = z.string().trim().min(1).max(200);
// Absolute http(s) only, like the environment form: the link never carries a
// `javascript:` or other scheme.
const urlSchema = z.url({ protocol: /^https?$/ }).max(2048);

/**
 * Creates a config environment and its component links in one transaction.
 * Every component must exist and declare a runtime config file. There is no
 * signed-in user on this path (the operator CLI), so the owner stays null.
 */
export async function createConfigEnvironment(
  input: ConfigEnvironmentInput
): Promise<{ environmentId: string; slug: string }> {
  const name = nameSchema.safeParse(input.name);
  if (!name.success) {
    throw new ConfigEnvironmentError("Name must be 1-200 characters");
  }
  if (input.url !== null && !urlSchema.safeParse(input.url).success) {
    throw new ConfigEnvironmentError("URL must be an absolute http(s) URL");
  }
  const componentKeys = [...new Set(input.componentKeys)].sort();
  if (componentKeys.length === 0) {
    throw new ConfigEnvironmentError("Name at least one component");
  }

  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.key, input.projectKey))
    .limit(1);
  if (!project) {
    throw new ConfigEnvironmentError(`Unknown project: ${input.projectKey}`);
  }

  const components = await db
    .select({
      componentKey: appComponents.componentKey,
      buildSpec: appComponents.buildSpec,
    })
    .from(appComponents)
    .where(inArray(appComponents.componentKey, componentKeys));
  const byKey = new Map(components.map((c) => [c.componentKey, c]));
  for (const key of componentKeys) {
    const component = byKey.get(key);
    if (!component) {
      throw new ConfigEnvironmentError(`Unknown component: ${key}`);
    }
    if (runtimeConfigFile(component.buildSpec) === null) {
      throw new ConfigEnvironmentError(
        `Component ${key} has no runtime config file (artifact.configFile)`
      );
    }
  }

  const slug = await uniqueEnvSlug(project.id, name.data);
  const environmentId = await db.transaction(async (tx) => {
    const [env] = await tx
      .insert(environments)
      .values({
        projectId: project.id,
        name: name.data,
        slug,
        createdSlug: slug,
        kind: input.kind,
        ownerId: null,
        url: input.url,
        envFileManaged: false,
      })
      .returning({ id: environments.id });
    if (!env) throw new Error("environment insert returned no row");
    await tx.insert(environmentConfigComponents).values(
      componentKeys.map((componentKey) => ({
        environmentId: env.id,
        componentKey,
      }))
    );
    return env.id;
  });
  return { environmentId, slug };
}

/** The components a config environment holds runtime config for, sorted. */
export async function listConfigComponentKeys(
  environmentId: string
): Promise<string[]> {
  const rows = await db
    .select({ componentKey: environmentConfigComponents.componentKey })
    .from(environmentConfigComponents)
    .where(eq(environmentConfigComponents.environmentId, environmentId))
    .orderBy(asc(environmentConfigComponents.componentKey));
  return rows.map((row) => row.componentKey);
}
