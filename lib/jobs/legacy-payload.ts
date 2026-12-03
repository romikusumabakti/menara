import type { JobName } from "@/lib/queue";

/**
 * Rewrite a pre-rename payload into the current key names. Runs BEFORE schema
 * validation, so an in-flight legacy job is migrated rather than rejected.
 *
 * Jira jobs legitimately carry a `projectId` that means the LOGICAL project, so
 * they skip the shim — otherwise the sweep would lose its only argument. Deploy
 * and release jobs postdate the rename and carry no environment id at all. Provision jobs
 * postdate it too and carry `environmentId` from the start, so the shim has
 * nothing to migrate in them. Instance and server-key jobs belong to no
 * environment. Only a payload that carries the old `projectId` is rewritten:
 * the scheduled prunes send `{}` to strict schemas, where an added
 * `environmentId: undefined` key would fail every run.
 */
export function migrateLegacyPayload(name: JobName, data: unknown): unknown {
  if (
    name.startsWith("jira/") ||
    name.startsWith("deploy/") ||
    name.startsWith("release/") ||
    name.startsWith("provision/") ||
    name.startsWith("instance/") ||
    name.startsWith("server-key-")
  )
    return data;
  if (
    data &&
    typeof data === "object" &&
    "projectId" in data &&
    !("environmentId" in data)
  ) {
    const { projectId, sourceProjectId, ...rest } = data as Record<
      string,
      unknown
    >;
    return {
      ...rest,
      environmentId: projectId,
      ...(sourceProjectId ? { sourceEnvironmentId: sourceProjectId } : {}),
    };
  }
  return data;
}
