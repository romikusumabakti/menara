// The menara CLI. In the image: `menara <command>` (a wrapper for
// `bun dist/cli.js <command>`). Local dev: bun scripts/cli.ts <command>.
// First: better-auth's passkey plugin (loaded by `seed`) pulls in tsyringe,
// which needs the polyfill before anything else, as in server/index.ts.
import "reflect-metadata";
import { applyLegacyEnvAndWarn } from "@/lib/legacy";
import { runBackup } from "./cli/backup";
import { runKnowledge } from "./cli/knowledge";
import { runMigrate } from "./cli/migrate";
import { runRemarkCommand } from "./cli/remark";
import { runRestoreCommand } from "./cli/restore";
import { runSeed } from "./cli/seed";
import { runSweepCommand } from "./cli/sweep";

const USAGE = `Usage: bun dist/cli.js <command> [options]   (in the image: menara <command>)

Commands:
  migrate [--adopt]   Apply pending database migrations
  backup run [--trigger schedule|manual|update|restore]
                      Back up the instance to its S3 destination (or local)
  backup fetch <objectKey>
                      Copy an S3 backup into the local backups dir
  restore <objectKey> Restore an instance backup (the host updater runs it)
  seed demo [--print-passwords] [--force]
                      Fictional demo data and one test account per role (beta)
  knowledge import <folder> --as <email> [--dry-run] [--update-visibility]
                      Import a folder of Markdown files into the knowledge base
  remark [--apply] [--step <step>]... | remark --finish [--apply]
                      Convert traces of the previous product name, or delete
                      legacy CI secrets no branch uses (dry run by default;
                      needs MENARA_LEGACY_NAME)
  sweep [--json]      Read-only: list every trace of the previous name still
                      left on connected systems and in the database
                      (exit 1 when any; needs MENARA_LEGACY_NAME)

Run a command with --help for its options.`;

const commands: Record<string, (args: string[]) => Promise<number>> = {
  migrate: runMigrate,
  backup: runBackup,
  restore: runRestoreCommand,
  seed: runSeed,
  knowledge: runKnowledge,
  remark: runRemarkCommand,
  sweep: runSweepCommand,
};

applyLegacyEnvAndWarn(process.env);

const [command, ...args] = process.argv.slice(2);

if (command === undefined || command === "--help" || command === "help") {
  console.log(USAGE);
  process.exit(command === undefined ? 1 : 0);
}

const run = commands[command];
if (!run) {
  console.error(`Unknown command: ${command}\n\n${USAGE}`);
  process.exit(1);
}

process.exit(await run(args));
