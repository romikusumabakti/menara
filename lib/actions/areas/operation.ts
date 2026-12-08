import type { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionArea,
  ActionContext,
  ActionDefinition,
  ActionPermission,
  ActionRisk,
  AgentOutputFilter,
} from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import type { ToolSpec } from "@/lib/mcp/tool-kit";
import {
  type OperationEnvironment,
  resolveOperationEnvironment,
} from "@/lib/mcp/tools/operations";
import {
  definedParams,
  environmentKindOf,
  refusingCoded,
  viewerRef,
  writeViaOf,
} from "./shared";
import { WRITE_PERMISSIONS, type WriteToolName } from "./write-permissions";

// One environment write tool as an action: the agent environment rule
// (lib/actions/environment-rule, applied by the runner on the environment
// `environmentOf` resolves) replaces the MCP-only rule the tool registers
// with, so dev/qa/sandbox run without an approval and demo (or an admin's
// release/prod call) waits for one. The core is the MCP tool's, after the
// same name resolution.

export type OperationActionDef<I extends z.ZodType> = {
  id: `${string}.${string}`;
  area: ActionArea;
  spec: ToolSpec<I> & { name: WriteToolName };
  /** The environment the input names, by project key and slug. */
  resolve(scope: AccessScope, input: z.infer<I>): Promise<OperationEnvironment>;
  core(
    scope: AccessScope,
    env: OperationEnvironment,
    input: z.infer<I>,
    via: WriteVia | undefined
  ): Promise<Record<string, unknown>>;
  /** The approval page's display params (the environment is added). */
  params(input: z.infer<I>): Record<string, string | number | undefined>;
  /** Where the input names the environment (shown on the approval page). */
  where(input: z.infer<I>): { project: string; environment: string };
  interrupts?: (input: z.infer<I>) => boolean;
};

export function operationAction<I extends z.ZodType>(
  def: OperationActionDef<I>
): AnyActionDefinition {
  return defineAction({
    id: def.id,
    area: def.area,
    titleKey: `actions.${def.id}`,
    description: def.spec.description,
    input: def.spec.input,
    permission: WRITE_PERMISSIONS[def.spec.name],
    strong: false,
    environment: "agentRule",
    risk: "write",
    ...(def.interrupts && { interrupts: def.interrupts }),
    mcpName: def.spec.name,
    ...(def.spec.idempotent && { idempotent: true }),
    ...(def.spec.destructiveHint && { destructiveHint: true }),
    mcpTitle: def.spec.title,
    environmentOf: async (input: z.infer<I>, scope: AccessScope) => {
      const env = await refusingCoded(() => def.resolve(scope, input));
      return { id: env.id, kind: await environmentKindOf(env.id) };
    },
    summary: (input: z.infer<I>) => {
      const where = def.where(input);
      return {
        titleKey: `actions.${def.id}`,
        params: definedParams({ ...where, ...def.params(input) }),
        target: `${where.project}/${where.environment}`,
        environment: where.environment,
      };
    },
    run: (scope: AccessScope, input: z.infer<I>, ctx: ActionContext) =>
      refusingCoded(async () =>
        def.core(
          scope,
          await environmentFor(def, scope, input, ctx),
          input,
          writeViaOf(ctx)
        )
      ),
  });
}

/**
 * The environment the call acts on: the one the agent runner checked its
 * rules on (Ruling 11), named for links as the input names it (an old slug
 * still resolves there); else, for a caller without the runner, the one the
 * input names, resolved now.
 */
async function environmentFor<I extends z.ZodType>(
  def: OperationActionDef<I>,
  scope: AccessScope,
  input: z.infer<I>,
  ctx: ActionContext
): Promise<OperationEnvironment> {
  if (!ctx.environment) return def.resolve(scope, input);
  const where = def.where(input);
  return {
    id: ctx.environment.id,
    project: where.project.trim().toUpperCase(),
    slug: where.environment.trim().toLowerCase(),
  };
}

/** The environment an operation tool's input names (project + slug). */
export const byProjectAndSlug = (
  scope: AccessScope,
  input: { project: string; environment: string }
): Promise<OperationEnvironment> =>
  resolveOperationEnvironment(viewerRef(scope), input);

/**
 * The environment a call acts on, named by project key and slug: the one
 * the agent runner checked its rules on (Ruling 11), else the input's,
 * resolved now (its refusal coded).
 */
export async function environmentOfCall(
  scope: AccessScope,
  where: { project: string; environment: string },
  ctx: ActionContext
): Promise<OperationEnvironment> {
  if (!ctx.environment) {
    return refusingCoded(() => byProjectAndSlug(scope, where));
  }
  return {
    id: ctx.environment.id,
    project: where.project.trim().toUpperCase(),
    slug: where.environment.trim().toLowerCase(),
  };
}

// An action on one environment named by project key and slug (an agent's
// run, clock or similar call), under the agent environment rule: the runner
// resolves and rule-checks the environment, the action acts on that one.

type Where = { project: string; environment: string };

export type EnvironmentActionSpec<I extends z.ZodType<Where>, O> = {
  id: `${string}.${string}`;
  area: ActionArea;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: ActionPermission;
  /** Per input when the input decides (a save that deletes when it empties). */
  risk: ActionRisk | ((input: z.infer<I>) => ActionRisk);
  /** The UI requires a strong sign-in (per input); absent = never. */
  strong?: ActionDefinition<I>["strong"];
  /** Top-level input fields that set a secret (ActionDefinition). */
  writeOnlyInputs?: readonly string[];
  idempotent?: boolean;
  outputFilter?: AgentOutputFilter;
  /**
   * false: the call changes records about the environment, not the
   * environment (a run acknowledgement): no agent environment rule, checked
   * on the environment's project (like Ruling 27's project-level actions).
   */
  environmentRule?: false;
  /** Display params besides project and environment. */
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(
    scope: AccessScope,
    env: OperationEnvironment,
    input: z.infer<I>,
    via: WriteVia | undefined
  ): Promise<O>;
};

/** An action on one environment, under the agent environment rule (by default). */
export function environmentAction<I extends z.ZodType<Where>, O>(
  spec: EnvironmentActionSpec<I, O>
): AnyActionDefinition {
  type In = z.infer<I>;
  return defineAction({
    id: spec.id,
    area: spec.area,
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: spec.permission,
    strong: spec.strong ?? false,
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    ...(spec.writeOnlyInputs && { writeOnlyInputs: spec.writeOnlyInputs }),
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    ...(spec.environmentRule === false
      ? {
          environment: "none" as const,
          projectOf: async (input: In, scope: AccessScope) => ({
            environmentId: (
              await refusingCoded(() => byProjectAndSlug(scope, input))
            ).id,
          }),
        }
      : {
          environment: "agentRule" as const,
          environmentOf: async (input: In, scope: AccessScope) => {
            const env = await refusingCoded(() =>
              byProjectAndSlug(scope, input)
            );
            return { id: env.id, kind: await environmentKindOf(env.id) };
          },
        }),
    summary: (input: In) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams({
        project: input.project,
        environment: input.environment,
        ...spec.params?.(input),
      }),
      target: `${input.project}/${input.environment}`,
      environment: input.environment,
    }),
    run: (scope: AccessScope, input: In, ctx: ActionContext) =>
      refusingCoded(async () =>
        spec.run(
          scope,
          await environmentOfCall(scope, input, ctx),
          input,
          writeViaOf(ctx)
        )
      ),
  });
}
