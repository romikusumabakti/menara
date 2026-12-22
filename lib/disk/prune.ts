import { executeRemoteCommand, type SshTarget } from "@/lib/ssh";

const PRUNE_TIMEOUT_MS = 2 * 60_000;

/**
 * Every deploy pulls a uniquely tagged image; keeping every tagged image piled
 * up hundreds per host (42 GB on one server). Images no container uses and
 * built more than a week ago go; images of running or stopped containers stay.
 * A rollback to an older tag pulls it again from the registry.
 */
const PRUNE_COMMAND = 'docker image prune -a -f --filter "until=168h"';

/**
 * Removes unused Docker images on a compose server after a successful deploy.
 * Best effort: the output or the failure goes to the run log, never a throw.
 */
export async function pruneUnusedImages(
  target: SshTarget,
  log: (line: string) => void | Promise<void>
): Promise<void> {
  try {
    await log("Removing unused Docker images older than a week");
    const output = await executeRemoteCommand(
      target,
      PRUNE_COMMAND,
      PRUNE_TIMEOUT_MS
    );
    const trimmed = output.trim();
    if (trimmed) await log(trimmed);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await log(`⚠ Could not remove unused Docker images: ${message}`);
    } catch (logErr) {
      console.error("Deploy: could not log the image prune failure:", logErr);
    }
  }
}
