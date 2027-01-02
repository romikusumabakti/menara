import { ChevronRight } from "lucide-react";
import { useFormatter, useTranslations } from "use-intl";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import type { AssistantSource } from "@/lib/assistant/sources";
import { DATE_TIME } from "@/lib/format-date";
import type { ConversationMessage } from "@/web/api/assistant";

type ToolCall = ConversationMessage["toolCalls"][number];

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];

/**
 * The data tools listed under "Menara data". The Menara issue tools are left
 * out: their keys are listed under Issues.
 */
export const DATA_READ_TOOLS: ReadonlySet<string> = new Set([
  "list_environments",
  "list_favorite_environments",
  "get_environment_status",
  "list_deploys",
  "get_deploy",
  "get_service_logs",
  "list_builds",
  "list_people",
  "list_servers",
  "get_server",
  "recent_activity",
  "list_tables",
  "query_database",
  // Reads found with find_actions (the action registry).
  "list_saved_views",
  "list_labels",
  "get_jira_link",
  "list_issue_attachments",
  "list_issue_test_runs",
  "read_issue_attachment",
  "list_deploy_targets",
  "list_config_components",
  "get_deploy_lock",
  "list_releases",
  "get_release_download",
  "list_release_config_environments",
  "list_importable_repositories",
  "list_databases",
  "list_backups",
  "list_previous_copies",
  "get_db_client_access",
  "read_table",
  "fetch_more_rows",
  "get_teardown",
  "get_environment_domain",
  "list_domain_access_policies",
  "get_environment_storage",
  "get_mock_time",
  "list_environment_runs",
  "list_knowledge_collections",
  "get_knowledge_tree",
  "list_recent_knowledge",
  "list_knowledge_backlinks",
  "list_document_revisions",
  "list_variables",
  "list_variable_templates",
  "list_notifications",
  "get_unread_notification_count",
  "get_notification_preferences",
  "get_my_profile",
  "is_mail_configured",
  "list_mail",
  "list_chat_channels",
  "read_chat_channel",
  "read_chat_thread",
  "search_chat",
  "get_mail",
  "get_mail_source",
  "get_mailpit_settings",
  "list_db_client_history",
  "list_saved_queries",
  "list_users",
  "get_access_matrix",
  "list_invitations",
  "list_project_groups",
  "list_project_members",
  "list_member_candidates",
  "list_project_sources",
  "get_server_usage",
  "get_server_authorized_line",
  "suggest_server_entry_port",
  "get_server_preflight",
  "list_database_hosts",
  "list_proxmox_connections",
  "preview_proxmox_connection",
  "test_proxmox_connection",
  "list_discovered_proxmox_guests",
  "suggest_proxmox_links",
  "get_proxmox_adopt_defaults",
  "list_tunnels",
  "get_tunnel",
  "get_tunnel_routes",
  "list_tunnel_origin_candidates",
  "list_cloudflare_zones",
  "get_s3_connection_location",
  "list_remote_tunnels",
  "get_cloudflare_account",
  "verify_cloudflare_account",
  "list_cloudflare_account_tunnels",
  "list_cloudflare_access_policies",
  "list_cloudflare_identity_providers",
  "test_cloudflare_zone",
  "list_server_files",
  "get_server_folder_stats",
  "read_server_file",
  "get_provisioning",
  "detect_setup_repository",
  "search_setup_repositories",
  "get_setup_options",
  "list_setup_access_policies",
  "get_setup_copy_source",
  "preview_environment_setup",
  "preview_new_environment",
  "list_service_catalog",
  "get_service_catalog_overview",
  "get_catalog_service",
  "preview_service_pipeline",
  "get_active_service_build",
  "list_build_pipelines",
  "get_build_pipeline",
  "get_build_step_log",
  "get_instance_backup_attention",
  "get_instance_backups",
  "get_backup_destination",
  "get_instance_updates",
  "check_instance_updates",
  "get_instance_ssh_key",
  "get_instance_ssh_key_authorized_line",
  "get_branding",
  "get_mcp_settings",
  "list_environment_archives",
  "get_assistant_settings",
  "get_assistant_usage",
  "list_assistant_ratings",
  "test_assistant_connection",
  "list_ci_connections",
  "list_ci_connection_options",
  "list_ci_repositories",
  "list_ci_repo_branches",
  "verify_ci_connection",
  "list_jira_connections",
  "get_jira_connection",
  "test_jira_connection",
]);

/** The message key of a tool's label (`assistant.toolLabels.<tool>`). */
export const toolLabelKey = (tool: string): string => `toolLabels.${tool}`;

/**
 * What an answer read, from its tool calls' result metadata: files (a read
 * range where there is one, else the path a search hit), Jira issues,
 * knowledge documents, the data tools (each tool once per environment or
 * project it read) and how many files the secret filter withheld. A read of
 * an automatic answer names its project (`KEY path`): paths are relative to
 * the project, so two projects may share one. A read of another version names
 * it (`KEY release/a: path`; an environment by its slug).
 */
export function summarizeReads(toolCalls: ToolCall[]) {
  const ranges = new Set<string>();
  const paths = new Set<string>();
  const issueKeys = new Set<string>();
  const docSlugs = new Set<string>();
  const data = new Map<string, { tool: string; subject: string | null }>();
  let withheld = 0;
  for (const { tool, meta } of toolCalls) {
    if (DATA_READ_TOOLS.has(tool)) {
      const subject =
        typeof meta.environment === "string"
          ? meta.environment
          : typeof meta.project === "string"
            ? meta.project
            : null;
      data.set(`${tool} ${subject ?? ""}`, { tool, subject });
      if (typeof meta.withheld === "number") withheld += meta.withheld;
      continue;
    }
    const prefix =
      (typeof meta.project === "string" ? `${meta.project} ` : "") +
      (typeof meta.version === "string" ? `${meta.version}: ` : "");
    for (const r of strings(meta.ranges)) ranges.add(prefix + r);
    for (const p of strings(meta.paths)) paths.add(prefix + p);
    for (const k of strings(meta.issueKeys)) issueKeys.add(k);
    for (const s of strings(meta.docSlugs)) docSlugs.add(s);
    if (typeof meta.withheld === "number") withheld += meta.withheld;
  }
  const rangePaths = new Set(
    [...ranges].map((r) => r.slice(0, r.lastIndexOf(":")))
  );
  const files = [
    ...ranges,
    ...[...paths].filter((p) => !rangePaths.has(p)),
  ].sort();
  return {
    files,
    issueKeys: [...issueKeys].sort(),
    docSlugs: [...docSlugs].sort(),
    data: [...data.values()],
    withheld,
  };
}

/**
 * A React key per source: its project, version, component and commit. One
 * version can have several entries of a component (a branch that moved while
 * the answer was paused, deploy targets on different commits); entries that
 * are equal in all of these (targets on one commit) are numbered.
 */
function sourceKeys(sources: AssistantSource[]): string[] {
  const seen = new Map<string, number>();
  return sources.map((source) => {
    const { version } = source;
    const key = JSON.stringify([
      source.projectKey,
      version?.kind,
      version?.kind === "environment" ? version.slug : version?.name,
      source.componentKey,
      source.repoFullName,
      source.commitSha,
    ]);
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    return `${key}${count}`;
  });
}

/** The state of a source of another version than the question's own. */
function useVersionState() {
  const t = useTranslations("assistant");
  const deployedAt = useDeployedAt();
  return (source: AssistantSource): { neutral: boolean; state: string } => {
    // A named version stores its commit unless reading it failed.
    if (source.commitSha === null) {
      return { neutral: false, state: t("sourceUnread") };
    }
    if (source.version?.kind === "branch") {
      return { neutral: true, state: t("sourceVersionBranchHead") };
    }
    if (!source.deployed) {
      return {
        neutral: false,
        state: t("sourceNotDeployed", { ref: source.ref }),
      };
    }
    // A running commit is its own ref; else the head of the source branch
    // was read (lib/running-sources).
    return source.ref === source.commitSha
      ? { neutral: true, state: deployedAt(source) }
      : {
          neutral: false,
          state: t("sourceUnknownCommit", { ref: source.ref }),
        };
  };
}

function useDeployedAt() {
  const t = useTranslations("assistant");
  const format = useFormatter();
  return (source: AssistantSource) =>
    t("sourceDeployedAt", {
      at: source.deployedAt
        ? format.dateTime(new Date(source.deployedAt), DATE_TIME)
        : "—",
    });
}

/** An environment as the answer's sources name it. */
export type NamedEnvironment = { name: string; slug: string | null };

/**
 * The version of a source, by name. An environment's slug follows when the
 * name does not give it away: "Files read" names environments by slug, and a
 * renamed environment keeps its old one, which may read like another's name.
 * Slugs are lowercase and unique in a project, so capitals do not count.
 */
function VersionName({ name, slug }: NamedEnvironment) {
  if (!slug || slug === name.toLowerCase()) return <bdi>{name}</bdi>;
  return (
    <bdi>
      {name} (<bdi>{slug}</bdi>)
    </bdi>
  );
}

function SourceLine({
  source,
  projectBranches,
  ownEnvironment,
}: {
  source: AssistantSource;
  projectBranches: boolean;
  /** Names the question's own environment, where it needs a name. */
  ownEnvironment: NamedEnvironment | null;
}) {
  const t = useTranslations("assistant");
  const deployedAt = useDeployedAt();
  const versionState = useVersionState();
  const at = source.commitSha
    ? source.commitSha.slice(0, 7)
    : source.ref || source.componentKey;
  // A project-branch answer reads each branch head: nothing was deployed, so
  // there is nothing to warn about.
  const own = {
    neutral: projectBranches || (source.deployed && !!source.commitSha),
    state: projectBranches
      ? t("sourceBranchHead", { ref: source.ref })
      : !source.deployed
        ? t("sourceNotDeployed", { ref: source.ref })
        : source.commitSha
          ? deployedAt(source)
          : t("sourceUnknownCommit", { ref: source.ref }),
  };
  const { neutral, state } = source.version ? versionState(source) : own;
  const { version } = source;
  const named = version
    ? {
        name: version.name,
        slug: version.kind === "environment" ? version.slug : null,
      }
    : ownEnvironment;
  return (
    <li className="flex flex-col">
      <span className="font-mono text-xs">
        <bdi>
          {source.projectKey ? `${source.projectKey} · ` : ""}
          {source.repoFullName} @ {at}
        </bdi>
      </span>
      <span
        className={
          neutral
            ? "text-muted-foreground"
            : "text-amber-600 dark:text-amber-500"
        }
      >
        {named && (
          <>
            <VersionName {...named} />
            {" · "}
          </>
        )}
        {state}
      </span>
    </li>
  );
}

function ReadList({ label, items }: { label: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className="font-medium">{label}</span>
      <ul className="flex flex-col gap-0.5">
        {items.map((item) => (
          <li key={item} className="font-mono text-xs break-all">
            <bdi>{item}</bdi>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The collapsible "Sources" of one assistant answer. `projectBranches`: its
 * question asked about the project branches, not an environment.
 * `ownEnvironment`: the environment it asked about, named only when the
 * answer also read another version.
 */
export function MessageSources({
  sources,
  toolCalls,
  projectBranches = false,
  ownEnvironment = null,
}: {
  sources: AssistantSource[] | null;
  toolCalls: ToolCall[];
  projectBranches?: boolean;
  ownEnvironment?: NamedEnvironment | null;
}) {
  const t = useTranslations("assistant");
  const reads = summarizeReads(toolCalls);
  const components = sources ?? [];
  const keys = sourceKeys(components);
  const ownName = components.some((s) => s.version) ? ownEnvironment : null;
  if (
    components.length === 0 &&
    reads.files.length === 0 &&
    reads.issueKeys.length === 0 &&
    reads.docSlugs.length === 0 &&
    reads.data.length === 0 &&
    reads.withheld === 0
  ) {
    return null;
  }
  return (
    <Collapsible className="text-sm">
      <CollapsibleTrigger className="group flex w-fit items-center gap-1 rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
        <ChevronRight className="size-4 transition-transform group-data-[panel-open]:rotate-90" />
        {t("sources")}
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-col gap-3 rounded-lg border p-3">
        {components.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="font-medium">{t("sourceCode")}</span>
            <ul className="flex flex-col gap-1.5">
              {components.map((source, index) => (
                <SourceLine
                  key={keys[index]}
                  source={source}
                  projectBranches={projectBranches}
                  ownEnvironment={ownName}
                />
              ))}
            </ul>
          </div>
        )}
        <ReadList label={t("filesRead")} items={reads.files} />
        <ReadList label={t("issuesRead")} items={reads.issueKeys} />
        <ReadList label={t("docsRead")} items={reads.docSlugs} />
        <ReadList
          label={t("appData")}
          items={reads.data.map(({ tool, subject }) =>
            subject
              ? `${t(toolLabelKey(tool))} · ${subject}`
              : t(toolLabelKey(tool))
          )}
        />
        {reads.withheld > 0 && (
          <p className="text-muted-foreground">
            {t("withheld", { count: reads.withheld })}
          </p>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
