import { z } from "zod";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import { assertServerTargetReachableIn } from "@/lib/restricted-targets";
import { uuidSchema } from "@/lib/validation";
import {
  commandForDisplay,
  runServerCommandFor,
  SERVER_COMMAND_DEFAULT_TIMEOUT_SECONDS,
  SERVER_COMMAND_MAX_LENGTH,
  SERVER_COMMAND_MAX_TIMEOUT_SECONDS,
  serverForDisplay,
} from "@/server/services/server-commands";
import { definedParams, writeViaOf } from "./shared";

// A command on a server, for agents (batch 12b): the non-interactive
// counterpart of the terminal (server/services/server-commands), with its
// rights (org server:terminal, an infra-only server the org role's own).
// Every call waits for its own strong approval (reasons `strong` and
// `command`), which names the server and shows the whole command with only
// its secret values masked; the Assistant's saved calls hold it the same way.

/** The refusals of the core, by code (each is an `actionErrors` key). */
export const REFUSALS = [
  "invalidInput",
  "invalidPath",
  "serverNotFound",
  "hostKeyMismatch",
  "unreachable",
  "commandOutcomeUnknown",
] as const;

const run = defineAction({
  id: "commands.run",
  area: "commands",
  titleKey: "actions.commands.run",
  description: `Run a shell command on a server over SSH, as the server's SSH user, without a terminal: it gets no input, and stops after timeoutSeconds (default ${SERVER_COMMAND_DEFAULT_TIMEOUT_SECONDS}, at most ${SERVER_COMMAND_MAX_TIMEOUT_SECONDS}; then timedOut). Answers the exit code (a failure is an answer, not an error) and stdout and stderr together, at most 64 KiB (truncated says more was cut), with lines holding a credential replaced. cwd is a folder under the server's file root. Waits for a strong approval every time; needs server:terminal.`,
  input: z.object({
    serverId: uuidSchema.describe("The server's id, from list_servers"),
    command: z
      .string()
      .min(1)
      .max(SERVER_COMMAND_MAX_LENGTH)
      .describe("The command, run by sh -c"),
    cwd: z
      .string()
      .max(4096)
      .optional()
      .describe(
        "The working directory, under the server's file root (absent = the SSH user's home)"
      ),
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(SERVER_COMMAND_MAX_TIMEOUT_SECONDS)
      .optional()
      .describe(
        `Seconds before the command is stopped (default ${SERVER_COMMAND_DEFAULT_TIMEOUT_SECONDS})`
      ),
  }),
  permission: { org: { server: ["terminal"] } },
  // An infra-only server takes the org role's own right: refused before
  // the approval is asked for.
  targetCheck: (input, scope) =>
    assertServerTargetReachableIn(
      scope,
      { server: ["terminal"] },
      input.serverId
    ),
  strong: true,
  environment: "none",
  risk: "write",
  // It can change anything on the server.
  destructiveHint: true,
  mcpName: "run_command",
  mcpTitle: "Run a command on a server",
  inputDisplay: { command: commandForDisplay },
  // The approver reads the command verbatim (no masking can be trusted to
  // hide nothing that runs): sealed, shown on its owner's approval page only.
  summary: (input) => ({
    titleKey: "actions.commands.run",
    params: definedParams({
      serverId: input.serverId,
      cwd: input.cwd,
      timeoutSeconds:
        input.timeoutSeconds ?? SERVER_COMMAND_DEFAULT_TIMEOUT_SECONDS,
    }),
  }),
  summaryTarget: (input) => serverForDisplay(input.serverId),
  summarySealed: (input) => ({ command: input.command }),
  run: (scope, input, ctx) =>
    runServerCommandFor(scope, input, writeViaOf(ctx)),
});

export const COMMAND_ACTIONS: readonly AnyActionDefinition[] = [run];
