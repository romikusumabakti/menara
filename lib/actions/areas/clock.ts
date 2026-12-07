import type { AnyActionDefinition } from "@/lib/actions/registry";
import { setMockTimeCore, setMockTimeSpec } from "@/lib/mcp/tools/operations";
import { byProjectAndSlug, operationAction } from "./operation";

// The mock clock as an action: moving an environment's clock is reversible
// (reset returns it to real time), so it runs without an approval on
// dev/qa/sandbox.

export const CLOCK_ACTIONS: AnyActionDefinition[] = [
  operationAction({
    id: "mockTime.set",
    area: "clock",
    spec: setMockTimeSpec,
    resolve: byProjectAndSlug,
    core: setMockTimeCore,
    where: (input) => ({
      project: input.project,
      environment: input.environment,
    }),
    params: (input) => ({ action: input.action, to: input.to, by: input.by }),
  }),
];
