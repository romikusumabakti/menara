import { executeRemoteCommand, type SshTarget } from "@/lib/ssh";

const PRUNE_TIMEOUT_MS = 2 * 60_000;

/**
 * Removes dangling Docker images (untagged layers left by earlier pulls) on a
 * compose server after a successful deploy. Tagged images stay for rollback.
 * Best effort: the output or the failure goes to the run log, never a throw.
 */
export async function pruneDanglingImages(
  target: SshTarget,
  log: (line: string) => void | Promise<void>
): Promise<void> {
  try {
    await log("Removing dangling Docker images");
    const output = await executeRemoteCommand(
      target,
      "docker image prune -f",
      PRUNE_TIMEOUT_MS
    );
    const trimmed = output.trim();
    if (trimmed) await log(trimmed);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await log(`⚠ Could not remove dangling Docker images: ${message}`);
    } catch (logErr) {
      console.error("Deploy: could not log the image prune failure:", logErr);
    }
  }
}
