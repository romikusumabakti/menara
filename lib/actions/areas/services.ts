import type { AnyActionDefinition } from "@/lib/actions/registry";
import {
  controlServiceCore,
  controlServiceSpec,
} from "@/lib/mcp/tools/operations";
import { byProjectAndSlug, operationAction } from "./operation";

// Service control as an action. A stop takes the service down until someone
// starts it again, so it interrupts (spec Goal 1 b) and waits for the
// person's approval; restart and start run without one on dev/qa/sandbox.

export const SERVICE_ACTIONS: AnyActionDefinition[] = [
  operationAction({
    id: "service.control",
    area: "services",
    spec: controlServiceSpec,
    resolve: byProjectAndSlug,
    core: controlServiceCore,
    interrupts: (input) => input.action === "stop",
    where: (input) => ({
      project: input.project,
      environment: input.environment,
    }),
    params: (input) => ({ service: input.service, action: input.action }),
  }),
];
