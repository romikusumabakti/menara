import { loadProjectSources } from "@/lib/project-sources";
import type { AssistantSource } from "./sources";

/**
 * "Project branches": every service in the project's Sources (in use or
 * not), at the project's branch for it, else the build spec's
 * fallback branch. Nothing is deployed from this view, so the commit is the
 * branch head, resolved by the snapshot step.
 */
export async function resolveProjectSources(
  projectId: string
): Promise<AssistantSource[]> {
  const components = await loadProjectSources(projectId);
  if (components.length === 0) return [];

  return components.map((component) => ({
    componentKey: component.componentKey,
    repoFullName: component.repoFullName,
    ciConnectionId: component.ciConnectionId,
    commitSha: null,
    ref: component.defaultBranch ?? component.fallbackBranch,
    deployed: false,
    deployedAt: null,
  }));
}
