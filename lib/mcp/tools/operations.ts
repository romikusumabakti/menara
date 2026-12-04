import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { WriteVia } from "@/lib/activity";
import { runUrl } from "@/lib/assistant/tools/links";
import {
  backupFilenameSchema,
  backupNoteSchema,
  databaseNameSchema,
  serviceActionSchema,
  serviceRoleSchema,
} from "@/lib/validation";
import {
  createDatabaseBackupFor,
  setBackupNoteFor,
} from "@/server/services/backups";
import { createDatabaseFor } from "@/server/services/databases";
import {
  lockEnvironmentFor,
  unlockEnvironmentFor,
} from "@/server/services/deploy-locks";
import { setMockTimeFor } from "@/server/services/mock-time";
import { controlServiceFor } from "@/server/services/services";
import { assertAgentWritableEnvironment } from "../environment-rule";
import type { McpCaller } from "../gate";
import {
  describeWithScope,
  scopeChallengeFor,
  type WriteToolName,
} from "../tool-access";
import {
  resolveEnvironment,
  resolveProject,
  type runnerFor,
  ToolRefusal,
  toolOk,
} from "../tool-kit";

// Operations tools: deploy locks, backups, databases, services and the mock
// clock of an environment. Each names the environment as project key + slug,
// resolves it inside the viewer's scope, passes the agent environment rule
// BEFORE the core (the cores do not check it; nothing is queued or written
// when it refuses), then calls the UI's core with the caller's scope and
// `via`. Permission checks, confinement of shared databases and the activity
// row are the cores'.

const target = {
  project: z.string().trim().min(1).max(40).describe("Project key, e.g. ACME"),
  environment: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe("Environment slug within the project, e.g. qa"),
};

const lockInput = z.object({
  ...target,
  reason: z
    .string()
    .trim()
    .max(500)
    .optional()
    .describe("Why deploys are locked; shown to everyone who tries to deploy"),
  expiresAt: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe(
      "ISO-8601 date-time the lock ends, at most 7 days ahead; default 17:00 Asia/Jakarta"
    ),
});
const unlockInput = z.object(target);
const backupInput = z.object({
  ...target,
  database: databaseNameSchema
    .optional()
    .describe("Database to back up; default the environment's own"),
  compress: z.boolean().optional().describe("Gzip the dump; default true"),
  note: backupNoteSchema.optional().describe("A note kept with the backup"),
});
const backupNoteInput = z.object({
  ...target,
  backup: backupFilenameSchema.describe(
    "Backup file name, as the Databases page lists it"
  ),
  note: backupNoteSchema.describe("The note; an empty string clears it"),
});
const createDatabaseInput = z.object({
  ...target,
  database: databaseNameSchema.describe("New database name"),
});
const controlServiceInput = z.object({
  ...target,
  service: serviceRoleSchema.describe("Which service: backend, frontend or db"),
  action: serviceActionSchema,
});
const mockTimeInput = z.object({
  ...target,
  action: z.enum(["travel", "freeze", "advance", "reset"]),
  to: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe("travel: the ISO-8601 date-time to set the clock to"),
  by: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe("advance: an ISO-8601 duration, e.g. PT90M or P3D"),
});

/** Registers the operations tools the caller's role could use. */
export function registerOperationTools(
  server: McpServer,
  caller: McpCaller,
  run: ReturnType<typeof runnerFor>,
  allowed: (name: WriteToolName) => boolean
): void {
  const scope = caller.viewer.scope;
  const via: WriteVia = {
    client: caller.clientName,
    clientId: caller.clientId,
  };

  /** The environment of the call, after the agent environment rule. */
  const writable = async (input: { project: string; environment: string }) => {
    const project = await resolveProject(caller, input.project);
    const environment = await resolveEnvironment(project, input.environment);
    await assertAgentWritableEnvironment(environment.id);
    return {
      id: environment.id,
      project: project.key,
      slug: environment.slug,
    };
  };
  const queued = (env: { project: string; slug: string }, runId: string) =>
    toolOk({ runId, runUrl: runUrl(env.project, env.slug) });

  if (allowed("lock_deploys")) {
    server.registerTool(
      "lock_deploys",
      {
        title: "Lock deploys",
        description: describeWithScope(
          "lock_deploys",
          "Hold deploys of a dev, qa or sandbox environment until a time: builds that arrive meanwhile wait and deploy on unlock. Locking an environment you already locked changes its reason and expiry. Other environments are refused (mcpEnvironmentReadOnly)."
        ),
        inputSchema: lockInput,
        scopeChallenge: scopeChallengeFor(caller, "lock_deploys"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      run("lock_deploys", async (input: z.infer<typeof lockInput>) => {
        const env = await writable(input);
        const state = await lockEnvironmentFor(
          scope,
          env.id,
          {
            ...(input.reason !== undefined && { reason: input.reason }),
            ...(input.expiresAt !== undefined && {
              expiresAt: input.expiresAt,
            }),
          },
          via
        );
        return toolOk({
          locked: state.lock !== null,
          reason: state.lock?.reason ?? null,
          expiresAt: state.lock?.expiresAt.toISOString() ?? null,
          heldDeploys: state.heldCount,
        });
      })
    );
  }

  if (allowed("unlock_deploys")) {
    server.registerTool(
      "unlock_deploys",
      {
        title: "Unlock deploys",
        description: describeWithScope(
          "unlock_deploys",
          "Release the deploy lock of a dev, qa or sandbox environment; the newest held build of each target is queued. Only whoever set the lock, or the environment's owner, may. No lock: nothing happens. Other environments are refused (mcpEnvironmentReadOnly)."
        ),
        inputSchema: unlockInput,
        scopeChallenge: scopeChallengeFor(caller, "unlock_deploys"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      run("unlock_deploys", async (input: z.infer<typeof unlockInput>) => {
        const env = await writable(input);
        const result = await unlockEnvironmentFor(scope, env.id, via);
        return toolOk({ unlocked: true, queuedDeploys: result.queued.length });
      })
    );
  }

  if (allowed("create_backup")) {
    server.registerTool(
      "create_backup",
      {
        title: "Back up database",
        description: describeWithScope(
          "create_backup",
          "Queue a database backup on a dev, qa or sandbox environment. Returns the run to follow with get_run. Other environments are refused (mcpEnvironmentReadOnly)."
        ),
        inputSchema: backupInput,
        scopeChallenge: scopeChallengeFor(caller, "create_backup"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
        },
      },
      run("create_backup", async (input: z.infer<typeof backupInput>) => {
        const env = await writable(input);
        const { runId } = await createDatabaseBackupFor(
          scope,
          env.id,
          {
            ...(input.database !== undefined && { database: input.database }),
            ...(input.compress !== undefined && { compress: input.compress }),
            ...(input.note !== undefined && { note: input.note }),
          },
          via
        );
        return queued(env, runId);
      })
    );
  }

  if (allowed("set_backup_note")) {
    server.registerTool(
      "set_backup_note",
      {
        title: "Set backup note",
        description: describeWithScope(
          "set_backup_note",
          "Set or clear (empty string) the note of an existing backup file on a dev, qa or sandbox environment. Other environments are refused (mcpEnvironmentReadOnly)."
        ),
        inputSchema: backupNoteInput,
        scopeChallenge: scopeChallengeFor(caller, "set_backup_note"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      run("set_backup_note", async (input: z.infer<typeof backupNoteInput>) => {
        const env = await writable(input);
        await setBackupNoteFor(scope, env.id, input.backup, input.note, via);
        return toolOk({ backup: input.backup, note: input.note, saved: true });
      })
    );
  }

  if (allowed("create_database")) {
    server.registerTool(
      "create_database",
      {
        title: "Create database",
        description: describeWithScope(
          "create_database",
          "Queue the creation of an empty database on a dev, qa or sandbox environment's database server. Returns the run to follow with get_run. Other environments are refused (mcpEnvironmentReadOnly)."
        ),
        inputSchema: createDatabaseInput,
        scopeChallenge: scopeChallengeFor(caller, "create_database"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
        },
      },
      run(
        "create_database",
        async (input: z.infer<typeof createDatabaseInput>) => {
          const env = await writable(input);
          const { runId } = await createDatabaseFor(
            scope,
            env.id,
            { database: input.database },
            via
          );
          return queued(env, runId);
        }
      )
    );
  }

  if (allowed("control_service")) {
    server.registerTool(
      "control_service",
      {
        title: "Control service",
        description: describeWithScope(
          "control_service",
          "Restart, start or stop the backend, frontend or db service of a dev, qa or sandbox environment. Stop takes the service down until someone starts it again. Restart is open to QA; start and stop need an engineer (a coded 403 otherwise). Returns the run to follow with get_run. Other environments are refused (mcpEnvironmentReadOnly)."
        ),
        inputSchema: controlServiceInput,
        scopeChallenge: scopeChallengeFor(caller, "control_service"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: true,
        },
      },
      run(
        "control_service",
        async (input: z.infer<typeof controlServiceInput>) => {
          const env = await writable(input);
          const { runId } = await controlServiceFor(
            scope,
            env.id,
            input.service,
            input.action,
            via
          );
          return queued(env, runId);
        }
      )
    );
  }

  if (allowed("set_mock_time")) {
    server.registerTool(
      "set_mock_time",
      {
        title: "Set mock time",
        description: describeWithScope(
          "set_mock_time",
          "Change the mock clock of a dev, qa or sandbox environment: travel (needs to, an ISO-8601 date-time), freeze, advance (needs by) or reset to real time. Durations are ISO-8601 and support only D, H, M and S units (e.g. PT90M, P3D); weeks, months and years are refused. An environment without a clock API cannot freeze. Returns the new clock state, or a run for an environment without a clock API. Other environments are refused (mcpEnvironmentReadOnly)."
        ),
        inputSchema: mockTimeInput,
        scopeChallenge: scopeChallengeFor(caller, "set_mock_time"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
        },
      },
      run("set_mock_time", async (input: z.infer<typeof mockTimeInput>) => {
        const env = await writable(input);
        const needs = (field: "to" | "by") => {
          const value = input[field];
          if (value === undefined || value === "") {
            throw new ToolRefusal(
              "mockTimeInvalidInput",
              `${input.action} needs ${field}.`,
              { field }
            );
          }
          return value;
        };
        const change =
          input.action === "travel"
            ? { action: "travel" as const, to: needs("to") }
            : input.action === "advance"
              ? { action: "advance" as const, by: needs("by") }
              : { action: input.action };
        const outcome = await setMockTimeFor(scope, env.id, change, via);
        return toolOk(
          outcome.mode === "legacy"
            ? {
                mode: "legacy",
                runId: outcome.runId,
                runUrl: runUrl(env.project, env.slug),
              }
            : { mode: "native", clock: outcome.clock }
        );
      })
    );
  }
}
