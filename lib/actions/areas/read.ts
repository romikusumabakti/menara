import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionArea,
  ActionDefinition,
  AgentOutputFilter,
} from "@/lib/actions/types";
import {
  agentReadToolCatalog,
  type CatalogEntry,
  runTool,
} from "@/lib/assistant/tool-defs";
import { dataToolPermission } from "@/lib/assistant/tools/data";
import { getRunCore, getRunSpec } from "@/lib/mcp/tools/runs";
import {
  plainSummary,
  refusingCoded,
  toolContextFor,
  toolRefused,
  viewerRef,
} from "./shared";

// The read tools agents already have (the Assistant's automatic-context
// catalog, which MCP lists too, and MCP's get_run) as read actions: the same
// names, descriptions, inputs and cores. Reads never ask for an approval and
// pass no environment rule. Each names its target loosely, so `projectOf`
// answers null: the runner then only checks the permission is held in some
// visible project, and the core checks the project or environment the input
// names, answering an invisible one with its own guidance ("Unknown project
// X. Call list_projects."). The output filter repeats, on the same fields,
// the secret and PII filters each core already applies (idempotent).
//
// list_tables and query_database keep the Assistant database path here;
// they become DB client actions in Task 8 (Ruling 3).

type ReadPermission = ActionDefinition["permission"];

export const PROJECT_READ: ReadPermission = {
  project: { project: ["read"] },
};
const DEPLOY_VIEW: ReadPermission = { project: { deploy: ["view"] } };

type ReadSpec = {
  id: `${string}.${string}`;
  area: ActionArea;
  permission: ReadPermission;
  outputFilter?: AgentOutputFilter;
};

/** The org permission of a gated data tool (its page's), kept in one place. */
function gated(name: "list_servers" | "get_server" | "recent_activity") {
  const org = dataToolPermission(name);
  if (!org) throw new Error(`${name} is not a gated data tool`);
  return { org } satisfies ReadPermission;
}

export const COMMIT_TEXT: AgentOutputFilter = {
  secretLines: ["message", "patch"],
  pii: ["message", "patch", "author"],
};

/** Every read tool of the catalog, by its tool name. */
const READ_TOOLS: Record<string, ReadSpec> = {
  list_projects: {
    id: "projects.list",
    area: "projects",
    permission: PROJECT_READ,
  },
  list_files: { id: "files.list", area: "read", permission: PROJECT_READ },
  search_code: { id: "code.search", area: "read", permission: PROJECT_READ },
  read_file: { id: "file.read", area: "read", permission: PROJECT_READ },
  get_issue: {
    id: "issue.get",
    area: "issues",
    permission: PROJECT_READ,
    outputFilter: { secretLines: ["title", "description", "body"] },
  },
  search_knowledge: {
    id: "knowledge.search",
    area: "knowledge",
    permission: { org: { knowledge: ["read"] } },
    outputFilter: { secretLines: ["snippet"] },
  },
  read_knowledge: {
    id: "knowledge.read",
    area: "knowledge",
    permission: { org: { knowledge: ["read"] } },
    outputFilter: { secretLines: ["markdown"] },
  },
  list_commits: {
    id: "commits.list",
    area: "read",
    permission: PROJECT_READ,
    outputFilter: COMMIT_TEXT,
  },
  get_commit: {
    id: "commit.get",
    area: "read",
    permission: PROJECT_READ,
    outputFilter: COMMIT_TEXT,
  },
  list_environments: {
    id: "environments.list",
    area: "environments",
    permission: PROJECT_READ,
    outputFilter: { secretLines: ["reason"] },
  },
  get_environment_status: {
    id: "environmentStatus.get",
    area: "environments",
    permission: PROJECT_READ,
    outputFilter: { secretLines: ["reason", "error"] },
  },
  get_service_logs: {
    id: "serviceLogs.get",
    area: "services",
    permission: { project: { service: ["logs"] } },
    outputFilter: { secretLines: ["log"], pii: ["log"] },
  },
  list_deploys: {
    id: "deploys.list",
    area: "deploys",
    permission: DEPLOY_VIEW,
  },
  get_deploy: {
    id: "deploy.get",
    area: "deploys",
    permission: DEPLOY_VIEW,
    outputFilter: { secretLines: ["log", "error"] },
  },
  list_builds: {
    id: "builds.list",
    area: "deploys",
    permission: DEPLOY_VIEW,
    outputFilter: { secretLines: ["message"] },
  },
  list_issues: {
    id: "issues.list",
    area: "issues",
    permission: PROJECT_READ,
    outputFilter: { secretLines: ["title"] },
  },
  list_people: { id: "people.list", area: "people", permission: PROJECT_READ },
  get_overview: { id: "overview.get", area: "read", permission: PROJECT_READ },
  list_servers: {
    id: "servers.list",
    area: "servers",
    permission: gated("list_servers"),
  },
  get_server: {
    id: "server.get",
    area: "servers",
    permission: gated("get_server"),
  },
  recent_activity: {
    id: "activity.recent",
    area: "read",
    permission: gated("recent_activity"),
    outputFilter: { secretLines: ["details"] },
  },
  // The engineer role on the environment's project, which the core checks.
  list_tables: {
    id: "tables.list",
    area: "dbClient",
    permission: { project: { database: ["queryFull"] } },
  },
  query_database: {
    id: "database.query",
    area: "dbClient",
    permission: { project: { database: ["queryFull"] } },
    outputFilter: { secretLines: ["rows"] },
  },
};

/** A catalog read tool as an action: the catalog's core, run for the scope. */
export function catalogReadAction(
  entry: CatalogEntry,
  spec: ReadSpec & { channels?: ["assistant"]; channelReason?: string }
): AnyActionDefinition {
  const { name } = entry;
  return defineAction({
    id: spec.id,
    area: spec.area,
    titleKey: `actions.${spec.id}`,
    description: entry.description,
    input: entry.input,
    permission: spec.permission,
    strong: false,
    environment: "none",
    risk: "read",
    mcpName: name,
    ...(spec.channels && {
      channels: spec.channels,
      channelReason: spec.channelReason,
    }),
    ...("project" in spec.permission && { projectOf: async () => null }),
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    // What the Assistant's model has always been sent (Ruling 13).
    assistant: {
      description: entry.description,
      input: entry.modelInput,
      ...(entry.modes && { modes: entry.modes }),
    },
    summary: plainSummary(spec.id),
    async run(scope, input, ctx) {
      const result = await runTool(
        name,
        input,
        await toolContextFor(scope, ctx)
      );
      // The Assistant's audit trail and source chips, refusal or not.
      ctx.reportMeta?.(result.meta as Record<string, unknown>);
      if (!result.ok) throw toolRefused(name, result.error);
      return result.data;
    },
  });
}

const getRun = defineAction({
  id: "run.get",
  area: "runs",
  titleKey: "actions.run.get",
  description: getRunSpec.description,
  input: getRunSpec.input,
  permission: PROJECT_READ,
  strong: false,
  environment: "none",
  risk: "read",
  mcpName: getRunSpec.name,
  mcpTitle: getRunSpec.title,
  projectOf: async () => null,
  outputFilter: { secretLines: ["log", "message"] },
  summary: plainSummary("run.get"),
  run: (scope, input) =>
    refusingCoded(() => getRunCore(viewerRef(scope), input)),
});

/** The read tools in catalog order, then get_run. */
export const READ_ACTIONS: AnyActionDefinition[] = [
  ...agentReadToolCatalog().map((entry) => {
    const spec = READ_TOOLS[entry.name];
    if (!spec) throw new Error(`Read tool ${entry.name} has no action spec`);
    return catalogReadAction(entry, spec);
  }),
  getRun,
];
