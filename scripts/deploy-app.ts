// Registers a service (an app component row, without an app), registers a
// generated artifact service, rotates a service's CI notify secret, or creates
// a config environment (a client target holding runtime config, never deployed).
// Usage (production): docker compose exec app bun dist/deploy-app.js <create|create-artifact|set-build-spec|set-secret|rotate> <componentKey> ...
//                     docker compose exec app bun dist/deploy-app.js create-config-env --project <KEY> ...
// Local dev: bun scripts/deploy-app.ts <command> ...
// First: create-artifact loads lib/authz, whose auth module (better-auth's
// passkey plugin) pulls in tsyringe, which needs the polyfill before anything.
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { db } from "@/lib/db";
import { appComponents, ciConnections } from "@/lib/db/schema";
import { bundleImageSchema, componentKeySchema } from "@/lib/deploy/validation";
import { legacy } from "@/lib/legacy";
import { isUniqueViolation } from "@/lib/people/names";
import { encryptSecret } from "@/lib/secrets";
import { describeDbError } from "@/lib/secrets-migration";
import { insertServices } from "@/lib/service-catalog";

const USAGE = `Usage:
  bun dist/deploy-app.js create <componentKey> <bundleImage> --repo <owner/name> [--ci <connection name>]
  bun dist/deploy-app.js create-artifact <componentKey> --repo <owner/name> --spec <path.json> [--ci <connection name>]
  bun dist/deploy-app.js set-build-spec <componentKey> --spec <path.json>
  bun dist/deploy-app.js set-secret <componentKey> <secretName>   (value on stdin)
  bun dist/deploy-app.js rotate <componentKey>
  bun dist/deploy-app.js create-config-env --project <KEY> --name <name> --kind <release|prod> [--url <url>] --component <key> [--component <key>...]
--app <appKey> is still accepted by create and create-artifact, but ignored (deprecated).`;

const rawArgs = process.argv.slice(2);

if (rawArgs.includes("--help")) {
  console.log(
    `${USAGE}\nRegisters a service (no app), registers a generated artifact service in Woodpecker (its notify secret goes straight there), replaces a generated service's build spec, rotates a service's CI notify secret, or creates a config environment: a client target with no deploy target that holds the runtime config of the named static components.`
  );
  process.exit(0);
}

function usage(): never {
  console.error(USAGE);
  process.exit(1);
}

const { values, positionals } = (() => {
  try {
    return parseArgs({
      args: rawArgs,
      allowPositionals: true,
      options: {
        app: { type: "string" },
        repo: { type: "string" },
        ci: { type: "string" },
        spec: { type: "string" },
        project: { type: "string" },
        name: { type: "string" },
        kind: { type: "string" },
        url: { type: "string" },
        component: { type: "string", multiple: true },
      },
    });
  } catch {
    return usage();
  }
})();
const [command, componentKey, bundleImage] = positionals;

if (command === "create-config-env") {
  const { project, name, kind, url, component } = values;
  if (
    positionals.length !== 1 ||
    !project ||
    !name ||
    !(kind === "release" || kind === "prod") ||
    !component?.length
  ) {
    usage();
  }
  const { ConfigEnvironmentError, createConfigEnvironment } = await import(
    "@/lib/environments/config-environment"
  );
  try {
    const created = await createConfigEnvironment({
      projectKey: project,
      name,
      kind,
      url: url ?? null,
      componentKeys: component,
    });
    console.log(
      `Created config environment ${project}/${created.slug} (${created.environmentId}) for ${[...new Set(component)].sort().join(", ")}`
    );
    process.exit(0);
  } catch (error) {
    if (error instanceof ConfigEnvironmentError) {
      console.error(error.message);
      process.exit(1);
    }
    if (isUniqueViolation(error)) {
      console.error(
        `Project ${project} already has an environment with that name or URL name; choose another name`
      );
      process.exit(1);
    }
    console.error(
      `Creating the environment failed (${describeDbError(error)})`
    );
    process.exit(1);
  }
}

if (
  !(
    command === "create" ||
    command === "create-artifact" ||
    command === "set-build-spec" ||
    command === "set-secret" ||
    command === "rotate"
  ) ||
  !componentKey
) {
  usage();
}
if (command === "create" && (!bundleImage || !values.repo)) {
  usage();
}
if (
  command === "create-artifact" &&
  (bundleImage || !values.repo || !values.spec)
) {
  usage();
}
if (command === "set-build-spec" && (bundleImage || !values.spec)) {
  usage();
}
// Services are registered without an app (Stage 8); the flag stays accepted
// so existing runbooks keep working.
if (values.app !== undefined) {
  console.error(
    "--app is deprecated and ignored: services are registered without an app"
  );
}

// The same rules the hook (component key) and the deploy script (bundle
// image) apply, so a component registered here can actually be notified and
// deployed.
function check(schema: z.ZodType<string>, value: string) {
  const result = schema.safeParse(value);
  if (!result.success) {
    console.error(result.error.issues[0]?.message ?? "Invalid value");
    process.exit(1);
  }
}
check(componentKeySchema, componentKey);
if (command === "create" || command === "create-artifact") {
  if (command === "create") check(bundleImageSchema, bundleImage as string);
  if (!/^[\w.-]+\/[\w.-]+$/.test(values.repo as string)) {
    console.error("Repo must be <owner>/<name>");
    process.exit(1);
  }
}

// Drizzle errors embed the query params (the encrypted notify secret), so a
// failure prints only a safe error code, never the error itself.
function failDb(error: unknown): never {
  console.error(`Database error (${describeDbError(error)})`);
  process.exit(1);
}

/** The named CI connection, or the only one when `--ci` is omitted. */
async function resolveCiConnectionId(name: string | undefined) {
  let rows: { id: string; name: string }[];
  try {
    rows = await db
      .select({ id: ciConnections.id, name: ciConnections.name })
      .from(ciConnections);
  } catch (error) {
    return failDb(error);
  }
  const names = rows.map((r) => r.name).join(", ") || "(none)";
  if (name === undefined) {
    if (rows.length === 1 && rows[0]) return rows[0].id;
    console.error(`Pass --ci <connection name>. Connections: ${names}`);
    process.exit(2);
  }
  const match = rows.find((r) => r.name === name);
  if (!match) {
    console.error(`Unknown CI connection "${name}". Connections: ${names}`);
    process.exit(2);
  }
  return match.id;
}

if (command === "set-secret") {
  // The second positional is the secret name for this command.
  const secretName = bundleImage;
  if (!secretName) usage();
  // The value comes on stdin so it never sits in argv, the shell history or
  // the output; one trailing newline (from echo or a file) is dropped.
  const value = (await Bun.stdin.text()).replace(/\r?\n$/, "");
  const { ArtifactRegistrationError, setComponentSecret } = await import(
    "@/lib/ci/register-artifact-component"
  );
  try {
    await setComponentSecret(componentKey, secretName as string, value);
    console.log(`Stored Woodpecker secret ${secretName} for ${componentKey}`);
    process.exit(0);
  } catch (error) {
    if (error instanceof ArtifactRegistrationError) {
      console.error(error.message);
      process.exit(1);
    }
    console.error(`Storing the secret failed (${describeDbError(error)})`);
    process.exit(1);
  }
}

if (command === "set-build-spec") {
  let spec: unknown;
  try {
    spec = JSON.parse(readFileSync(values.spec as string, "utf8"));
  } catch {
    console.error(`Cannot read a JSON build spec from ${values.spec}`);
    process.exit(1);
  }
  const { BuildSpecUpdateError, updateBuildSpec } = await import(
    "@/lib/ci/update-build-spec"
  );
  try {
    await updateBuildSpec(componentKey, spec);
    console.log(
      `Updated ${componentKey}. Recommit the pipeline file from the service page if the checks changed.`
    );
    process.exit(0);
  } catch (error) {
    if (error instanceof BuildSpecUpdateError) {
      console.error(error.message);
      process.exit(1);
    }
    console.error(`Update failed (${describeDbError(error)})`);
    process.exit(1);
  }
}

if (command === "create-artifact") {
  let spec: unknown;
  try {
    spec = JSON.parse(readFileSync(values.spec as string, "utf8"));
  } catch {
    console.error(`Cannot read a JSON build spec from ${values.spec}`);
    process.exit(1);
  }
  const { ArtifactRegistrationError, registerArtifactComponent } = await import(
    "@/lib/ci/register-artifact-component"
  );
  try {
    // The notify secret goes straight to Woodpecker; it is never printed.
    const registered = await registerArtifactComponent({
      componentKey,
      repoFullName: values.repo as string,
      ciConnectionName: values.ci,
      spec: spec as Parameters<typeof registerArtifactComponent>[0]["spec"],
    });
    console.log(
      `Registered ${registered.componentKey}: Woodpecker repo ${registered.ciRepoId}, notify secret ${registered.notifySecretName}`
    );
    process.exit(0);
  } catch (error) {
    if (error instanceof ArtifactRegistrationError) {
      console.error(error.message);
      process.exit(1);
    }
    // Database errors embed query params; print only a safe code.
    console.error(`Registration failed (${describeDbError(error)})`);
    process.exit(1);
  }
}

const secret = randomBytes(32).toString("hex");
const notifySecret = encryptSecret(secret);

if (command === "create") {
  const ciConnectionId = await resolveCiConnectionId(values.ci);
  const repoFullName = values.repo as string;
  const { linkedCiRepos } = await import("@/lib/apps");
  const { notifySecretHint, notifySecretNameFor } = await import(
    "@/lib/ci/register-artifact-component"
  );
  // A repository that already builds a service keeps its menara_notify:
  // this one gets a secret of its own, like create-artifact's.
  let notifySecretName: string;
  try {
    const repoHasOtherService = (await linkedCiRepos(ciConnectionId)).some(
      (l) => l.repoFullName === repoFullName
    );
    notifySecretName = notifySecretNameFor(componentKey, repoHasOtherService);
    await insertServices([
      {
        componentKey,
        ciConnectionId,
        repoFullName,
        bundleImage: bundleImage as string,
        notifySecret,
        notifySecretName,
      },
    ]);
  } catch (error) {
    if (!isUniqueViolation(error)) failDb(error);
    console.error(`Component ${componentKey} already exists — use rotate`);
    process.exit(1);
  }
  console.log(secret);
  console.error(notifySecretHint(notifySecretName, legacy()));
} else {
  let rows: { notifySecretName: string }[] = [];
  try {
    rows = await db
      .update(appComponents)
      .set({ notifySecret })
      .where(eq(appComponents.componentKey, componentKey))
      .returning({ notifySecretName: appComponents.notifySecretName });
  } catch (error) {
    failDb(error);
  }
  const [row] = rows;
  if (!row) {
    console.error(`Unknown component: ${componentKey}`);
    process.exit(1);
  }
  const { notifySecretHint } = await import(
    "@/lib/ci/register-artifact-component"
  );
  console.log(secret);
  console.error(notifySecretHint(row.notifySecretName, legacy()));
}
process.exit(0);
