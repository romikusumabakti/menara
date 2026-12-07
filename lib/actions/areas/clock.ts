import { z } from "zod";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import {
  environmentTarget,
  setMockTimeCore,
  setMockTimeSpec,
} from "@/lib/mcp/tools/operations";
import { getMockTimeFor } from "@/server/services/mock-time";
import {
  byProjectAndSlug,
  environmentAction,
  operationAction,
} from "./operation";

// The mock clock as an action: moving an environment's clock is reversible
// (reset returns it to real time), so it runs without an approval on
// dev/qa/sandbox. Reading the clock is a read.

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
  environmentAction({
    id: "clock.get",
    area: "clock",
    mcpName: "get_mock_time",
    mcpTitle: "Get mock time",
    description:
      "An environment's mock clock, as the mock-time page shows it: its current time, whether it is moved from real time (mocked) and whether it is frozen. mode is native (the backend's clock API) or legacy (the backend server's own clock, which cannot be frozen). Change it with set_mock_time.",
    input: z.object(environmentTarget),
    permission: { project: { project: ["read"] } },
    risk: "read",
    run: (scope, env) => getMockTimeFor(scope, env.id),
  }),
];
