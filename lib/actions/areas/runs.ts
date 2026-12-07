import { z } from "zod";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type { ActionPermission } from "@/lib/actions/types";
import { runStatusEnum } from "@/lib/db/schema";
import { environmentTarget } from "@/lib/mcp/tools/operations";
import {
  acknowledgeAttentionGroupFor,
  unacknowledgeRunsFor,
} from "@/server/services/home";
import { listEnvironmentRunsPageFor } from "@/server/services/runs";
import { environmentAction } from "./operation";
import { toolRefused } from "./shared";

// An environment's runs for agents, on the cores the run history and Home's
// "Needs attention" call (the `…For(scope)` variants). Acknowledging a
// failed run (or undoing one's own acknowledgement) changes what Home shows
// everyone: a write, but triage on run records, not a change to the
// environment (Ruling 32), so no agent environment rule applies; it is
// checked on the environment's project. Its MCP scope is `issues:write`
// (triage, lib/mcp/tool-access). The run list is a read.

const RUN_ACKNOWLEDGE: ActionPermission = { project: { run: ["acknowledge"] } };
const PROJECT_READ: ActionPermission = { project: { project: ["read"] } };

const where = z.object(environmentTarget);

const MAX_RUNS = 50;

export const RUN_ACTIONS: AnyActionDefinition[] = [
  environmentAction({
    id: "runs.listForEnvironment",
    area: "runs",
    mcpName: "list_environment_runs",
    mcpTitle: "List environment runs",
    description: `An environment's run history, newest first (backups, restores, database and service operations, mock time, deploy steps): kind, description, status, start and finish, who ran it, whether a failure was acknowledged. At most ${MAX_RUNS} per page; pass nextCursor for more. Read one run's log with get_run.`,
    input: where.extend({
      status: z
        .array(z.enum(runStatusEnum.enumValues))
        .max(10)
        .optional()
        .describe("Only runs with these statuses"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_RUNS)
        .optional()
        .describe(`Runs per page (default 20, at most ${MAX_RUNS})`),
      cursor: z
        .string()
        .max(500)
        .optional()
        .describe("nextCursor of the previous page"),
    }),
    permission: PROJECT_READ,
    risk: "read",
    outputFilter: { secretLines: ["description"] },
    run: async (scope, env, input) => {
      const page = await listEnvironmentRunsPageFor(scope, env.id, {
        statuses: input.status,
        limit: input.limit ?? 20,
        cursor: input.cursor,
      });
      return {
        runs: page.rows.map((run) => ({
          runId: run.id,
          kind: run.kind,
          description: run.description,
          status: run.status,
          startedAt: run.runAt?.toISOString() ?? null,
          finishedAt: run.completedAt?.toISOString() ?? null,
          by: run.user?.name ?? run.autoUser?.name ?? null,
          acknowledged: run.acknowledgedAt !== null,
        })),
        nextCursor: page.nextCursor,
      };
    },
  }),
  environmentAction({
    id: "runs.acknowledge",
    area: "runs",
    mcpName: "acknowledge_failed_runs",
    mcpTitle: "Acknowledge failed runs",
    description:
      "Acknowledge an environment's unacknowledged failed runs of one kind (key: the run kind, e.g. backup, or for older runs their description), as Home's \"Needs attention\" does: they leave Home for everyone until a later failure. Undo with unacknowledge_runs.",
    input: where.extend({
      key: z
        .string()
        .trim()
        .min(1)
        .max(1000)
        .describe(
          "The failures' run kind (e.g. backup), or an older run's description"
        ),
    }),
    permission: RUN_ACKNOWLEDGE,
    risk: "write",
    environmentRule: false,
    idempotent: true,
    params: (input) => ({ key: input.key }),
    run: async (scope, env, input, via) => {
      const result = await acknowledgeAttentionGroupFor(
        scope,
        env.id,
        input.key,
        via
      );
      if (!result.success) {
        throw toolRefused("acknowledge_failed_runs", result.message);
      }
      return {
        acknowledged: result.data.runIds.length,
        runIds: result.data.runIds,
      };
    },
  }),
  environmentAction({
    id: "runs.unacknowledge",
    area: "runs",
    mcpName: "unacknowledge_runs",
    mcpTitle: "Undo run acknowledgement",
    description:
      "Undo the person's own acknowledgement of failed runs (the runIds acknowledge_failed_runs returned): they show on Home again.",
    input: where.extend({
      runIds: z
        .array(z.uuid())
        .min(1)
        .max(500)
        .describe("The run ids acknowledge_failed_runs returned"),
    }),
    permission: RUN_ACKNOWLEDGE,
    risk: "write",
    environmentRule: false,
    idempotent: true,
    params: (input) => ({ count: input.runIds.length }),
    run: async (scope, env, input, via) => {
      const result = await unacknowledgeRunsFor(
        scope,
        env.id,
        input.runIds,
        via
      );
      if (!result.success) {
        throw toolRefused("unacknowledge_runs", result.message);
      }
      return { unacknowledged: input.runIds.length };
    },
  }),
];
