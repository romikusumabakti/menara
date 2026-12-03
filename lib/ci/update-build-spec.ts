import { getComponent, setBuildSpec } from "@/lib/apps";
import { type BuildSpec, buildSpecSchema } from "@/lib/ci/build-spec";

/**
 * Replaces a generated component's build spec from the command line
 * (scripts/deploy-app.ts `set-build-spec`), the only edit path after
 * registration. The spec is stored whole; branches already committed stay
 * only if the new spec lists them.
 */

/** A refused update; the message is safe to print. */
export class BuildSpecUpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuildSpecUpdateError";
  }
}

export async function updateBuildSpec(
  componentKey: string,
  rawSpec: unknown
): Promise<BuildSpec> {
  const component = await getComponent(componentKey);
  if (!component) {
    throw new BuildSpecUpdateError(`Component ${componentKey} does not exist`);
  }
  if (component.pipelineMode !== "generated") {
    throw new BuildSpecUpdateError(
      `Component ${componentKey} has a custom pipeline: it has no build spec`
    );
  }
  const parsed = buildSpecSchema.safeParse(rawSpec);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BuildSpecUpdateError(
      `Invalid build spec${issue?.path.length ? ` at ${issue.path.join(".")}` : ""}: ${issue?.message ?? "invalid"}`
    );
  }
  if (!(await setBuildSpec(componentKey, parsed.data))) {
    throw new BuildSpecUpdateError(
      `Component ${componentKey} changed meanwhile: nothing was updated`
    );
  }
  return parsed.data;
}
