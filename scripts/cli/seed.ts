// `menara seed demo`: fictional sample data for beta instances — projects
// with environments, placeholder servers, services, a month of deploy history,
// environment variables and their service templates, staff, issues with
// descriptions, comment threads, test runs and attachments, a knowledge base
// and finished Assistant chats — plus one sign-in account per role. The sample
// files go to the instance's bucket before the transaction. Everything is
// keyed by a fixed key and kept when present. Rows that hang off a parent
// (deployments, revisions) are added only with a parent created in the same
// run; the last step (seed-steps/content) fills in issues it can prove are
// demo data, and the variables of the seed's environments, deduplicating per
// row (so a deleted content-step comment comes back, a deleted fixture
// comment does not; an edited content-step comment no longer matches its
// author and text, so its original comes back next to the edit). So a second
// run adds only what is missing; it never changes or deletes what a person
// edited.
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { instanceSettings } from "@/lib/db/schema";
import { seedAssistant } from "./seed-steps/assistant";
import {
  seedEnvironments,
  seedProjects,
  seedServers,
  seedServices,
} from "./seed-steps/catalog";
import { seedDemoContent } from "./seed-steps/content";
import { type SeedStorage, uploadDemoFiles } from "./seed-steps/content-files";
import type { SeedContext } from "./seed-steps/context";
import { seedDeploys } from "./seed-steps/deploys";
import { seedIssues } from "./seed-steps/issues";
import { seedKnowledge } from "./seed-steps/knowledge";
import { seedAccounts, seedStaff } from "./seed-steps/people";

export { DEMO_ACCOUNTS } from "./seed-steps/people";

export const SEED_USAGE = `Usage: menara seed demo [--print-passwords] [--force]
  (in the image: bun dist/cli.js seed demo [--print-passwords] [--force])

Creates (or keeps, when present) fictional demo data:
- projects DEMO, DEMOPORTAL, NPMB, NPCP and BSAC, each with Dev, QA and Demo
  environments, on three placeholder servers (sandbox-N.invalid, never
  reachable), filed under fictional groups;
- the Demo Membership, Demo Portal and Demo Accounting services
  (repositories under demo-org/, a placeholder CI connection, no apps) as
  the projects' services, with a deploy target per environment and service, and 30 days of finished builds and deployments;
- variable templates for those services and each environment's variables
  (plain, secret and generated, values on example.invalid; one QA
  environment lacks a required one);
- ten staff members @example.invalid who cannot sign in, project
  memberships, issues with markdown descriptions, comment threads (with
  mentions), labels, milestones, parent issues and QA test runs, the
  notifications and activity entries they leave, and a small knowledge base;
- with object storage (S3_ENDPOINT and S3_BUCKET set), sample files in the
  bucket under issues/demo-* and knowledge/demo-*: attachments on about a
  third of the issues, and a diagram embedded in a knowledge document
  (without it they are skipped, and added by a later run that has it);
- sign-in accounts for most roles (demo-admin, demo-infra, demo-observer,
  demo-engineer, demo-qa, demo-ba, demo-staff @example.invalid) with
  email+password sign-in, and three finished Assistant chats for demo-admin
  (written as stored answers: no model is called), and two saved issue
  views per account.
A second run adds only what is missing (a description where an issue has
none, a comment unless its author already wrote it there); it never changes
or deletes what a person edited, and never resets an account. A project with
a demo key, or a collection with a demo name, that is not demo data is
skipped with nothing added under it; so is an account whose name someone
else holds.
--print-passwords  Print the generated password of each account created now.
--force            Seed even when NODE_ENV=production and the update channel
                   is stable (refused otherwise).`;

export const DEMO_EMAIL_DOMAIN = "example.invalid";

export interface SeedOptions {
  printPasswords: boolean;
  force: boolean;
  nodeEnv: string | undefined;
  hashPassword: (password: string) => Promise<string>;
  encryptSecret: (plaintext: string) => string;
  out: (line: string) => void;
  // The moment the demo history ends at (tests pin it); defaults to now.
  now?: Date;
  // The bucket the demo files go to; without one they are skipped.
  storage?: SeedStorage | null;
}

export class SeedRefusedError extends Error {}

const newPassword = () => randomBytes(18).toString("base64url");

/** Rows inserted per area by one run; all zero on a re-run. */
export type SeedCounts = Record<string, number>;

export async function seedDemo(
  db: PostgresJsDatabase,
  opts: SeedOptions
): Promise<SeedCounts> {
  const [settings] = await db
    .select({ channel: instanceSettings.updateChannel })
    .from(instanceSettings)
    .where(eq(instanceSettings.id, 1));
  const channel = settings?.channel ?? "stable";
  if (opts.nodeEnv === "production" && channel === "stable" && !opts.force) {
    throw new SeedRefusedError(
      "Refusing to seed demo data into a production instance on the stable channel (use --force to override)."
    );
  }

  // Printed once the transaction commits: a password for an account that a
  // rollback never created would be worthless, and misleading.
  const lines: string[] = [];
  // Stored before the transaction, so no row waits on the bucket; a file
  // whose upload failed gets no row (seed-steps/content-files).
  const files = await uploadDemoFiles(opts.storage ?? null, (line) =>
    lines.push(line)
  );
  const inserted: SeedCounts = {};
  await db.transaction(async (tx) => {
    const ctx: SeedContext = {
      tx,
      now: opts.now ?? new Date(),
      encryptSecret: opts.encryptSecret,
      newPassword,
      emailDomain: DEMO_EMAIL_DOMAIN,
      servers: new Map(),
      projects: new Map(),
      environments: new Map(),
      people: new Map(),
      inserted,
      lines,
    };
    await seedServers(ctx);
    await seedProjects(ctx);
    await seedServices(ctx);
    await seedEnvironments(ctx);
    await seedAccounts(ctx, opts);
    await seedStaff(ctx);
    await seedDeploys(ctx);
    await seedIssues(ctx);
    await seedKnowledge(ctx);
    await seedAssistant(ctx);
    await seedDemoContent(ctx, files);
  });
  for (const line of lines) opts.out(line);
  const summary = Object.entries(inserted)
    .filter(([, n]) => n > 0)
    .map(([area, n]) => `${area} ${n}`)
    .join(", ");
  opts.out(`demo data added: ${summary || "nothing (already present)"}`);
  return inserted;
}

export async function runSeed(args: string[]): Promise<number> {
  if (args.includes("--help")) {
    console.log(SEED_USAGE);
    return 0;
  }
  const [sub, ...flags] = args;
  const known = ["--print-passwords", "--force"];
  if (sub !== "demo" || flags.some((f) => !known.includes(f))) {
    console.error(SEED_USAGE);
    return 1;
  }
  // Loaded here so `--help` needs neither a database nor SECRETS_KEY.
  const [{ db, pgClient }, { auth }, { encryptSecret }] = await Promise.all([
    import("@/lib/db"),
    import("@/lib/auth"),
    import("@/lib/secrets"),
  ]);
  try {
    const context = await auth.$context;
    await seedDemo(db as unknown as PostgresJsDatabase, {
      storage: await bucketStorage(),
      printPasswords: flags.includes("--print-passwords"),
      force: flags.includes("--force"),
      nodeEnv: process.env.NODE_ENV,
      hashPassword: context.password.hash,
      encryptSecret,
      out: console.log,
    });
    return 0;
  } catch (error) {
    if (error instanceof SeedRefusedError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  } finally {
    await pgClient().end();
  }
}

/**
 * The instance's bucket (lib/storage), when S3_ENDPOINT and S3_BUCKET are
 * set; null otherwise. Missing credentials surface as a failed upload, which
 * skips the files.
 */
async function bucketStorage(): Promise<SeedStorage | null> {
  if (!process.env.S3_ENDPOINT || !process.env.S3_BUCKET) return null;
  const { putObject } = await import("@/lib/storage");
  return {
    put: (key, body, mime) =>
      putObject(
        key,
        Buffer.from(body.buffer, body.byteOffset, body.byteLength),
        mime
      ),
  };
}
