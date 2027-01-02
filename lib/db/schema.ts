import {
  getColumns,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { AccentColor } from "@/lib/accents";
import type {
  ShareContent,
  ShareRequirements,
} from "@/lib/assistant/share-types";
import type { AssistantSource } from "@/lib/assistant/sources";
import type { StoredSubject } from "@/lib/assistant/subject";
import type { PendingTurn } from "@/lib/assistant/turn-approvals";
import type { AssistantPart } from "@/lib/assistant/turn-parts";
import type { ChatConversationKind } from "@/lib/chat/types";
import type { BuildSpec } from "@/lib/ci/build-spec";
import type { PipelineFileCommits } from "@/lib/ci/types";
import type { ServerDisk } from "@/lib/disk/types";
import type { EnvironmentHealth, HealthCheck } from "@/lib/health/types";
import type { MotifPreference } from "@/lib/motifs";
import type { ServerPreflight } from "@/lib/provisioning/preflight";
import type { WorkingHours } from "@/lib/user-display";

// Constraint names are spelled out wherever they differ from drizzle-kit's
// defaults: they are the names the legacy migrations (squashed into the baseline) gave
// the live databases, which drizzle/00000000000000_baseline reproduces.

export const serviceTypeEnum = pgEnum("service_type", [
  "docker",
  "systemd",
  "kubernetes",
]);
// `mysql` covers MariaDB too: the two share a wire protocol and mysqldump
// output, so one value keeps cross-environment restores between them legal and
// avoids duplicating every dbType branch. The remote command builders probe for
// the MariaDB-renamed binaries (mariadb/mariadb-dump) before the mysql* names.
export const databaseTypeEnum = pgEnum("database_type", [
  "postgres",
  "mssql",
  "mysql",
]);
// Role a service plays within its environment. `db`/`backend`/`frontend` match
// lib/services.ts ServiceRole; `worker`/`cache`/`gateway` are seeded so adding
// them needs no enum migration. An environment owns 1..N services, one per
// deployable unit — this replaces the old hardcoded db+backend+frontend triple.
export const serviceRoleEnum = pgEnum("service_role", [
  "db",
  "backend",
  "frontend",
  "worker",
  "cache",
  "gateway",
]);
export const issueStatusEnum = pgEnum("issue_status", [
  "open",
  "in_progress",
  "resolved",
  "closed",
]);
// Kind of work an issue represents. `epic`/`story` pair with `parentId` to nest
// epic → story → subtask; `bug`/`task` are the leaf everyday kinds.
export const issueTypeEnum = pgEnum("issue_type", [
  "bug",
  "task",
  "story",
  "epic",
]);
export const issuePriorityEnum = pgEnum("issue_priority", [
  "low",
  "medium",
  "high",
  "urgent",
]);
// Which Jira deployment a connection points at. Only the auth scheme and a few
// endpoint paths differ, so one client covers both: `cloud` authenticates with
// HTTP Basic (email + API token), `datacenter` with a Bearer PAT.
export const jiraFlavorEnum = pgEnum("jira_flavor", ["cloud", "datacenter"]);
// Outcome of the last sync sweep for a linked project. `partial` = some issues
// applied and at least one failed; the sweep cursor only advances past issues
// that actually applied, so the next sweep retries the rest.
export const jiraSyncStatusEnum = pgEnum("jira_sync_status", [
  "ok",
  "partial",
  "failed",
]);
// Why an environment exists — lets the grid/switcher label the 1..N deployments
// of a project by purpose (a dev copy, a release candidate, production)
// instead of an opaque host suffix. `dev` covers every disposable copy (the
// former qa and sandbox kinds).
export const environmentKindEnum = pgEnum("environment_kind", [
  "dev",
  "release",
  "prod",
  // A client-facing demo copy. Agents may read it; every agent change to it
  // (a deploy included) waits for the person's approval
  // (lib/actions/environment-rule).
  "demo",
]);

// All IDs use UUIDv7 (RFC 9562, May 2024) — time-ordered random UUIDs that
// preserve B-tree index locality unlike v4. Default value uses Postgres 18's
// built-in `uuidv7()` function for tables we own; better-auth tables generate
// IDs in JS via `uuid` package (configured in lib/auth.ts).

// Who may place an environment on a server: "restricted" needs project
// environment:create plus org server:manage (today's rule); "open" also admits
// project QA and above.
export const serverPlacementEnum = pgEnum("server_placement", [
  "restricted",
  "open",
]);

// Where a db service's database lives: "shared" is a database host's
// container, "container" a Postgres container of its own, "external" a server
// Menara does not manage.
export const databaseKindEnum = pgEnum("database_kind", [
  "shared",
  "container",
  "external",
]);

export const provisioningStepKindEnum = pgEnum("provisioning_step_kind", [
  "prepare_deploy_dir",
  "create_database",
  "deploy",
  "tunnel_route",
  "access_app",
  "dns_record",
]);

// How an environment's public hostname reaches it: through a remotely-managed
// tunnel Menara edits, or outside Menara's reach ("external"). No
// environment_domains row means no domain.
export const domainKindEnum = pgEnum("domain_kind", ["tunnel", "external"]);

export const provisioningStepStatusEnum = pgEnum("provisioning_step_status", [
  "pending",
  "running",
  "done",
  "failed",
]);

// How Menara signs in to a server: with the stored password, or with the
// instance's SSH key.
export const serverAuthEnum = pgEnum("server_auth", ["password", "key"]);

// "current" signs in and is installed on servers; "previous" is still
// accepted while servers move to a newer key; "retired" is kept for history.
export const sshKeyStatusEnum = pgEnum("ssh_key_status", [
  "current",
  "previous",
  "retired",
]);

// The instance's own ed25519 key pair. The private key is encrypted with
// lib/secrets.ts and never leaves the server.
export const sshKeys = pgTable(
  "ssh_keys",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    // OpenSSH format: "ssh-ed25519 AAAA...".
    publicKey: text("public_key").notNull(),
    privateKey: text("private_key").notNull(),
    // "SHA256:..." of the public key.
    fingerprint: text("fingerprint").notNull(),
    status: sshKeyStatusEnum("status").notNull().default("current"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ssh_keys_one_current_idx")
      .on(t.status)
      .where(sql`status = 'current'`),
  ]
);

// One entry per Proxmox node or cluster Menara reads guests from. The token
// secret is encrypted with lib/secrets.ts; the TLS certificate is pinned by
// SHA-256 fingerprint.
export const proxmoxConnections = pgTable(
  "proxmox_connections",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    name: text("name").notNull().unique(),
    apiUrl: text("api_url").notNull(),
    tokenId: text("token_id").notNull(),
    tokenSecret: text("token_secret").notNull(),
    fingerprint: text("fingerprint").notNull(),
    lastSyncAt: timestamp("last_sync_at"),
    lastErrorCode: text("last_error_code"),
    lastErrorParams:
      jsonb("last_error_params").$type<Record<string, string | number>>(),
    createdBy: uuid("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // FK index: `on delete set null` scans by creator when a user is deleted.
    index("proxmox_connections_created_by_idx").on(t.createdBy),
  ]
);

// A VM or container seen on a connection. Guests that disappear are kept with
// `missingSince`; `hiddenAt` removes one from the discovered list.
export const proxmoxGuests = pgTable(
  "proxmox_guests",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => proxmoxConnections.id, { onDelete: "cascade" }),
    node: text("node").notNull(),
    vmid: integer("vmid").notNull(),
    type: text("type").$type<"qemu" | "lxc">().notNull(),
    name: text("name").notNull(),
    status: text("status").notNull(),
    template: boolean("template").notNull().default(false),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    maxcpu: integer("maxcpu").notNull().default(0),
    // Usage as a 0-1 fraction of maxcpu.
    cpu: real("cpu").notNull().default(0),
    maxmem: bigint("maxmem", { mode: "number" }).notNull().default(0),
    mem: bigint("mem", { mode: "number" }).notNull().default(0),
    maxdisk: bigint("maxdisk", { mode: "number" }).notNull().default(0),
    uptime: integer("uptime").notNull().default(0),
    // Address candidates from the guest config and the name; see
    // lib/proxmox/addresses.
    addresses: jsonb("addresses")
      .$type<Array<{ address: string; source: "config" | "name" }>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    configReadAt: timestamp("config_read_at"),
    lastSeenAt: timestamp("last_seen_at").notNull(),
    missingSince: timestamp("missing_since"),
    hiddenAt: timestamp("hidden_at"),
    hiddenBy: uuid("hidden_by").references(() => users.id, {
      onDelete: "set null",
    }),
  },
  (t) => [
    uniqueIndex("proxmox_guests_connection_node_vmid_idx").on(
      t.connectionId,
      t.node,
      t.vmid
    ),
    // FK index: `on delete set null` scans by hider when a user is deleted.
    index("proxmox_guests_hidden_by_idx").on(t.hiddenBy),
  ]
);

export const servers = pgTable("servers", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  name: text("name").notNull(),
  host: text("host").notNull(),
  username: text("username").notNull(),
  auth: serverAuthEnum("auth").notNull().default("password"),
  // Null once the server signs in with the instance key.
  password: text("password"),
  // Pinned host key (trust on first use): algorithm, base64 blob and its
  // SHA256 fingerprint. Null until first pinned.
  hostKeyType: text("host_key_type"),
  hostKey: text("host_key"),
  hostKeyFingerprint: text("host_key_fingerprint"),
  hostKeyPinnedAt: timestamp("host_key_pinned_at"),
  // The key the server offered when it did not match the pinned one: type,
  // base64 blob and fingerprint. Trusting it copies exactly this key into the
  // pin.
  hostKeyOfferedType: text("host_key_offered_type"),
  hostKeyOffered: text("host_key_offered"),
  hostKeyOfferedFingerprint: text("host_key_offered_fingerprint"),
  sshKeyId: uuid("ssh_key_id").references(() => sshKeys.id, {
    onDelete: "set null",
  }),
  // Address the installed key is restricted to (authorized_keys from=).
  sshFrom: text("ssh_from"),
  // Stable code of the last key install or login failure.
  keyError: text("key_error"),
  // Root the SFTP file explorer is confined to (see lib/explorer/confineSftpPath).
  // Defaults to "/" (whole host as the SSH user). Narrow it per server — e.g.
  // "/home/deploy" or "/var/www" — to limit the blast radius of the explorer.
  sftpRoot: text("sftp_root").notNull().default("/"),
  placement: serverPlacementEnum("placement").notNull().default("restricted"),
  // Infra only: the terminal and the file explorer stay with org admin/infra;
  // the engineer grant (lib/permissions#canOrgAccessTarget) does not reach it.
  // Set on hosts whose shell reaches Menara's own secrets (its own host).
  infraOnly: boolean("infra_only").notNull().default(false),
  // Last preflight scan (non-secret facts) and when it ran; null until the
  // server has been scanned.
  preflight: jsonb("preflight").$type<ServerPreflight>(),
  preflightAt: timestamp("preflight_at"),
  // Last disk check (status and per-mount free space); null until checked.
  disk: jsonb("disk").$type<ServerDisk>(),
  // The Proxmox guest this server runs as; one server per guest.
  proxmoxGuestId: uuid("proxmox_guest_id")
    .unique()
    .references(() => proxmoxGuests.id, { onDelete: "set null" }),
  // The IPv4 addresses a DNS-name host resolved to at the last successful
  // lookup of the Proxmox sync (the link rules compare them; requests never
  // resolve). Null for an IP host or a name never resolved; a failed lookup
  // keeps the last value. Cleared when the host changes.
  resolvedAddresses: text("resolved_addresses").array(),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// A Postgres container on a server that environments can share; Menara
// creates a database and role inside it.
export const databaseHosts = pgTable(
  "database_hosts",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    // restrict: a server backing a database host can't be deleted.
    serverId: uuid("server_id")
      .notNull()
      .references(() => servers.id, {
        name: "database_hosts_server_id_fkey",
        onDelete: "restrict",
      }),
    containerName: text("container_name").notNull(),
    // Where backups are written, as a path inside the container.
    backupPath: text("backup_path").notNull(),
    label: text("label").notNull(),
    // The Docker network the container is reachable on from other containers
    // on the server; null when unknown. Format enforced by a check constraint
    // (see the setup_wizard migration).
    network: text("network"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("database_hosts_server_container_idx").on(
      t.serverId,
      t.containerName
    ),
    // FK index: the onDelete:restrict check scans by server.
    index("database_hosts_server_idx").on(t.serverId),
    check(
      "database_hosts_network_format",
      sql`${t.network} is null or ${t.network} ~ '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$'`
    ),
  ]
);

// An organizational group for projects (a client, a team). Managed by admins;
// grants no permissions. Names are unique ignoring case and surrounding spaces
// (the lower(trim(name)) unique index). The 80-character limit is enforced by
// the service, not a CHECK: legacy `client` values are backfilled untruncated.
export const projectGroups = pgTable(
  "project_groups",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    name: text("name").notNull(),
    // Fractional-index rank, C-collated (see migration) like knowledge_collections.
    rank: text("rank").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("project_groups_name_unique_idx").using(
      "btree",
      sql`lower(trim(${t.name}))`
    ),
  ]
);

// The real, logical project — one application (e.g. "Common Membership",
// "OSPREY Portal"), independent of how many times it is deployed. An issue
// tracker, knowledge, and members hang off THIS, not off a deployment. Each
// project owns one or more `environments` (the concrete server/db/backend/
// frontend triples that used to each be a top-level "project" row).
export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    name: text("name").notNull(),
    // Short stable identifier used as the issue-key prefix (e.g. "CMEM" -> CMEM-42)
    // and in URLs. Uppercase, unique across all projects.
    key: text("key").notNull().unique("projects_key_unique"),
    // Legacy free-text client label, superseded by `groupId`. No longer written;
    // kept for the rolling update and dropped in a later contract migration.
    client: text("client"),
    // Organizational group; null = ungrouped. Ungrouped when the group is deleted.
    groupId: uuid("group_id").references(() => projectGroups.id, {
      name: "projects_group_id_fkey",
      onDelete: "set null",
    }),
    description: text("description"),
    // The server new environments of this project deploy to by default. Cleared
    // when the server is deleted.
    defaultServerId: uuid("default_server_id").references(() => servers.id, {
      name: "projects_default_server_id_fkey",
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("projects_group_idx").on(t.groupId)]
);

// A concrete deployment of a project — the server/db/backend/frontend triple a
// QA, a frontend dev, or devops runs. This is what used to be a top-level
// "project" row; runs (backups/restores/mock-time) act on ONE environment.
export const environments = pgTable(
  "environments",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, {
        name: "environments_project_id_projects_id_fk",
        onDelete: "cascade",
      }),
    name: text("name").notNull(),
    // URL-friendly identifier, unique within a project. Lowercase. Kept stable
    // across renames so a shared link doesn't rot. Routed as /[key]/[slug]/….
    slug: text("slug").notNull(),
    // The slug the environment was created with. Names materialized from the
    // slug (the `{envSlug}` template placeholder) use it, so they never follow
    // a rename. Null only for rows inserted outside insertEnvironmentIn
    // (seed, tests): readers fall back to `slug`.
    createdSlug: text("created_slug"),

    // --- Purpose / ownership (both optional) ---
    // What this deployment is for; drives the kind badge in the grid/switcher.
    kind: environmentKindEnum("kind"),
    // The user who owns this deployment: someone eligible to be an issue
    // assignee in its project (see lib/assignees#assignableUsersWhere). A
    // display relation, not an access grant. An offboarded (banned) owner
    // stays linked; deleting the user clears it.
    ownerId: uuid("owner_id").references(() => users.id, {
      name: "environments_owner_id_users_id_fk",
      onDelete: "set null",
    }),
    // Where the deployed app opens in a browser (absolute http/https URL).
    url: text("url"),
    // Last confirmed health (status, checks, notification state); null until
    // the environment is first checked or when there is nothing to check.
    health: jsonb("health").$type<EnvironmentHealth>(),
    // The app this environment deploys. Null until one is assigned (e.g. an
    // environment with no deploy targets yet). restrict: an app in use by an
    // environment can't be deleted.
    appId: uuid("app_id").references(() => apps.id, {
      name: "environments_app_id_apps_id_fk",
      onDelete: "restrict",
    }),
    // Whether Menara renders this environment's .env on every deploy. False
    // keeps the server-side file hand-managed (only the tag line changes).
    envFileManaged: boolean("env_file_managed").notNull().default(false),
    // Host port the environment's entry point listens on. Null until chosen.
    entryPort: integer("entry_port"),
  },
  (t) => [
    check(
      "environments_entry_port_range",
      sql`${t.entryPort} between 1 and 65535`
    ),
    // Every project page lists its environments; index the parent FK.
    index("environments_project_idx").on(t.projectId),
    // FK index: environments of an app, and the onDelete:restrict check.
    index("environments_app_idx").on(t.appId),
    // FK index: `on delete set null` scans by owner when a user is deleted.
    index("environments_owner_idx").on(t.ownerId),
    // Environment names are unique within a project (so "Dev"/"Release"/"QA-Budi"
    // can't collide under one project, while different projects may reuse them).
    uniqueIndex("environments_project_name_idx").on(t.projectId, t.name),
    // The (key, slug) pair must resolve to exactly one environment for the
    // readable URL — unique within a project.
    uniqueIndex("environments_project_slug_idx").on(t.projectId, t.slug),
  ]
);

// The slugs an environment had before a rename, so a link to an old
// `/[key]/[slug]` keeps opening it (lib/environment-slug resolves them). One
// row per (project, slug): no other environment of the project may take the
// slug as its own or as an alias (server/services/environments checks that).
// Never expires; renaming back to one removes the row; deleting the
// environment drops its aliases. `project_id` is the project the slug was
// used in, which stays the alias's namespace if the environment moves.
export const environmentSlugAliases = pgTable(
  "environment_slug_aliases",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, {
        name: "environment_slug_aliases_project_id_fkey",
        onDelete: "cascade",
      }),
    slug: text("slug").notNull(),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "environment_slug_aliases_environment_id_fkey",
        onDelete: "cascade",
      }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "environment_slug_aliases_pkey",
      columns: [t.projectId, t.slug],
    }),
    // FK index: the cascade on environment delete, and an environment's aliases.
    index("environment_slug_aliases_environment_idx").on(t.environmentId),
  ]
);

// One deployable unit of an environment (its database, backend, frontend, and
// later worker/cache/gateway). Replaces the old wide triple on `environments`:
// each service carries its own server + service type + name, plus the
// role-specific config only that role uses. An environment owns 1..N of these.
export const environmentServices = pgTable(
  "environment_services",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "environment_services_environment_id_fkey",
        onDelete: "cascade",
      }),
    role: serviceRoleEnum("role").notNull(),
    // The server this service runs on. restrict: a server backing any service
    // can't be deleted out from under it.
    serverId: uuid("server_id")
      .notNull()
      .references(() => servers.id, {
        name: "environment_services_server_id_fkey",
        onDelete: "restrict",
      }),
    serviceType: serviceTypeEnum("service_type").notNull(),
    serviceName: text("service_name").notNull(),

    // --- db-role config (null on non-db services) ---
    dbType: databaseTypeEnum("db_type"),
    dbName: text("db_name"),
    // Admin login for the engines Menara authenticates to over TCP
    // (mssql, mysql). Null falls back to the engine's conventional account —
    // see lib/services#dbAdminUser. Not a secret, so it survives the sanitized
    // client projection. Unused for postgres, which uses trusted local auth.
    dbUser: text("db_user"),
    // Required for mssql and mysql (sqlcmd / the mysql client authenticate with
    // it); unused for postgres which relies on trusted local auth
    // (`-U postgres`) inside the container.
    dbPassword: text("db_password"),
    // Where backup files live. Interpretation depends on serviceType:
    // docker/kubernetes — path inside the container/pod; systemd — path on the
    // host filesystem, writable by the DB's OS user (postgres/mssql/mysql).
    dbBackupPath: text("db_backup_path"),
    // Where the database lives; null on services that predate provisioning.
    dbKind: databaseKindEnum("db_kind"),
    // Set when dbKind is "shared". restrict: a host in use can't be deleted.
    databaseHostId: uuid("database_host_id").references(
      () => databaseHosts.id,
      {
        name: "environment_services_database_host_id_fkey",
        onDelete: "restrict",
      }
    ),
    // The role the app connects as. Not a secret.
    dbRole: text("db_role"),
    // Name of the environment variable that holds the role's password; the
    // value itself is never stored here.
    dbPasswordVariable: text("db_password_variable"),

    // --- backend-role config (null on non-backend services) ---
    // URL of the environment's clock resource (e.g. `https://api.example.com/v1/clock`).
    // When set, the time-mocking feature talks to this REST API per
    // docs/time-mocking-api.md; unset falls back to the legacy `date -s` path.
    mockTimeApiUrl: text("mock_time_api_url"),
    // Optional API key sent as the `X-Api-Key` header on mock-time requests.
    mockTimeApiKey: text("mock_time_api_key"),

    // --- db-role: the Assistant's read-only access (opt-in, off by default) ---
    // An admin or infra user let the Assistant query this database through a
    // dedicated least-privilege login (Stage 9 spec F).
    assistantDbEnabled: boolean("assistant_db_enabled")
      .notNull()
      .default(false),
    // The dedicated read-only login/role; null while not enabled.
    assistantDbLogin: text("assistant_db_login"),
    // The login's generated password (mssql, mysql), encrypted with
    // lib/secrets.ts like db_password; null for postgres (trusted local auth).
    assistantDbPassword: text("assistant_db_password"),
    assistantDbEnabledAt: timestamp("assistant_db_enabled_at"),
    assistantDbEnabledBy: uuid("assistant_db_enabled_by").references(
      () => users.id,
      {
        name: "environment_services_assistant_db_enabled_by_fkey",
        onDelete: "set null",
      }
    ),

    // --- db-role: the DB client's full-access login (opt-in, off by default) ---
    // An admin or infra user let the project's engineers and QA browse,
    // query and edit this database through a dedicated login with full
    // rights per database (never a superuser, never an owner-role member);
    // see lib/db-client/provision. Read-only sessions use the Assistant's
    // read-only login above. Shared bindings provision nothing: full
    // sessions use the binding's own role.
    dbClientEnabled: boolean("db_client_enabled").notNull().default(false),
    // The full-access login/role; null while not enabled (or shared).
    dbClientLogin: text("db_client_login"),
    // The login's generated password, encrypted with lib/secrets.ts like
    // db_password. Never leaves the server.
    dbClientPassword: text("db_client_password"),
    // The data login (DML only, for qa/ba/pm), made and dropped with the
    // full login by the same toggle; null while not enabled (or shared).
    dbClientDataLogin: text("db_client_data_login"),
    // Its generated password, encrypted like db_client_password.
    dbClientDataPassword: text("db_client_data_password"),
    dbClientEnabledAt: timestamp("db_client_enabled_at"),
    dbClientEnabledBy: uuid("db_client_enabled_by").references(() => users.id, {
      name: "environment_services_db_client_enabled_by_fkey",
      onDelete: "set null",
    }),
    // SQL Server: accept the server's self-signed TLS certificate.
    dbClientTrustServerCertificate: boolean(
      "db_client_trust_server_certificate"
    )
      .notNull()
      .default(true),
  },
  (t) => [
    // Exactly one service per role today (getServiceConfig resolves by role).
    // Also serves environment_id-only lookups via the leading column. When
    // multi-instance-per-role is needed, drop this and add a per-service slug.
    uniqueIndex("environment_services_env_role_idx").on(
      t.environmentId,
      t.role
    ),
    // Server-usage lookups + the onDelete:restrict check scan by server_id.
    index("environment_services_server_idx").on(t.serverId),
    // FK index: the onDelete:restrict check scans by database host.
    index("environment_services_database_host_idx").on(t.databaseHostId),
    // A database name is unique within its host.
    uniqueIndex("environment_services_host_db_name_idx")
      .on(t.databaseHostId, t.dbName)
      .where(sql`${t.databaseHostId} is not null`),
  ]
);

// Mailpit connection for one environment: 1:1, row present = integration on.
// A separate table rather than columns on `environments` because whole
// environment rows reach the client in several places (listEnvironments,
// project catalog relations, create/update results); a secret column there
// would leak into RSC payloads.
export const environmentMailpit = pgTable("environment_mailpit", {
  environmentId: uuid("environment_id")
    .primaryKey()
    .references(() => environments.id, {
      name: "environment_mailpit_environment_id_environments_id_fk",
      onDelete: "cascade",
    }),
  // Base URL of the Mailpit UI/API, including any webroot
  // (e.g. `https://mail-qa.example.com/` or `http://10.0.0.5:8025`).
  url: text("url").notNull(),
  // Basic Auth for Mailpit's --ui-auth-file. Null username = no auth.
  username: text("username"),
  // Encrypted at rest via lib/secrets.ts; decrypted only in
  // lib/mailpit/config#loadMailpitConfig.
  password: text("password"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// The one S3-compatible bucket of an environment: 1:1, row present = storage
// configured. Same reasoning as environment_mailpit for being a separate table:
// whole environment rows reach the client, and `secretKey` must not.
export const environmentStorage = pgTable(
  "environment_storage",
  {
    environmentId: uuid("environment_id")
      .primaryKey()
      .references(() => environments.id, {
        name: "environment_storage_environment_id_environments_id_fk",
        onDelete: "cascade",
      }),
    endpoint: text("endpoint").notNull(),
    region: text("region").notNull().default("us-east-1"),
    bucket: text("bucket").notNull(),
    // The part of the bucket this storage is confined to: no leading "/",
    // ends in "/" (e.g. "team-a/"); null = the whole bucket.
    keyPrefix: text("key_prefix"),
    accessKeyId: text("access_key_id").notNull(),
    // An `enc:v1:` envelope (encryptSecret; rows copied from legacy
    // s3_connections may still hold plaintext, which decryptSecret passes
    // through). Never crosses the server/client boundary (SafeEnvironmentStorage).
    secretKey: text("secret_key").notNull(),
    // Path-style addressing; required by Garage and most self-hosted S3.
    forcePathStyle: boolean("force_path_style").notNull().default(true),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "environment_storage_key_prefix_check",
      sql`${t.keyPrefix} IS NULL OR (${t.keyPrefix} <> '' AND left(${t.keyPrefix}, 1) <> '/' AND right(${t.keyPrefix}, 1) = '/')`
    ),
  ]
);

export const runStatusEnum = pgEnum("run_status", [
  "started",
  "success",
  "failed",
]);
// What a run did. Null on legacy rows (kind wasn't recorded before); new runs
// set it. `test` runs are QA results recorded against an environment and are the
// only kind currently linked to an issue via `issueId`.
export const runKindEnum = pgEnum("run_kind", [
  "backup",
  "restore",
  "mock_time",
  "test",
  "deploy",
  // Added by the provisioning migration (outside its transaction).
  "provision",
  // Added by the environment teardown migration.
  "teardown",
  // Added by the releases migration.
  "release",
]);

export const runs = pgTable(
  "runs",
  {
    id: uuid("id").notNull().default(sql`uuidv7()`),
    // A run acts on ONE deployment (environment).
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "tasks_project_id_projects_id_fkey",
        onDelete: "cascade",
      }),
    // Nullable + set null on user delete: preserve audit history even after the
    // initiating user is removed. UI shows "Unknown" when null.
    userId: uuid("user_id").references(() => users.id, {
      name: "tasks_user_id_users_id_fkey",
      onDelete: "set null",
    }),
    description: text("description").notNull(),
    // Display text for a run without a Menara user: the forge login that pushed
    // the build behind an auto-deploy (max 200 characters), else its head
    // commit's author email, lower-cased (max 320 characters; Bitbucket sends
    // no login), shown as the Menara user with that email when there is one.
    // Never used for authorization; a run with userId shows that user instead.
    triggeredBy: text("triggered_by"),
    status: runStatusEnum("status").notNull().default("started"),
    kind: runKindEnum("kind"),
    // Set on `test` runs to tie a QA result to the issue it verifies. set null:
    // the run's audit record outlives the issue. Null for ops runs.
    issueId: uuid("issue_id").references((): AnyPgColumn => issues.id, {
      name: "runs_issue_id_issues_id_fk",
      onDelete: "set null",
    }),
    // Streaming log appended by worker job steps via appendRunOutput. Lines are
    // separated by `\n`; the SSE endpoint emits the full snapshot on each tick.
    output: text("output").notNull().default(""),
    errorMessage: text("error_message"),
    // Stable failure code and its parameters; the UI prefers them over
    // errorMessage, which keeps an English sentence for logs and old readers.
    errorCode: text("error_code"),
    errorParams: jsonb("error_params").$type<Record<string, unknown>>(),
    runAt: timestamp("run_at").notNull(),
    // Null while still running. Set once status transitions to success/failed.
    completedAt: timestamp("completed_at"),
    // Set when someone acknowledges a failed run on Home: it leaves "Needs
    // attention" for everyone. set null on user delete keeps the timestamp
    // (the run stays acknowledged) without pinning the user row.
    acknowledgedAt: timestamp("acknowledged_at"),
    acknowledgedById: uuid("acknowledged_by_id").references(() => users.id, {
      name: "runs_acknowledged_by_id_users_id_fk",
      onDelete: "set null",
    }),
  },
  (t) => [
    // Named explicitly: the table was created as "tasks" and keeps that name.
    primaryKey({ name: "tasks_pkey", columns: [t.id] }),
    // Every run query filters by environmentId and orders by runAt desc
    // (getEnvironmentRuns, getEnvironmentKpis, findLatestByKind, DISTINCT ON).
    index("runs_environment_run_id_idx").on(
      t.environmentId,
      t.runAt.desc().nullsFirst(),
      t.id.desc().nullsFirst()
    ),
    // getActiveRuns filters status='started'.
    index("runs_status_idx").on(t.status),
    // "Test runs for this issue" on the issue detail.
    index("runs_issue_idx").on(t.issueId),
    // Home's "Needs attention" scans unacknowledged failures in a recent
    // window across every environment, newest first.
    index("runs_attention_idx")
      .on(t.runAt.desc())
      .where(sql`${t.status} = 'failed' and ${t.acknowledgedAt} is null`),
    // The live-runs poll (getActiveRuns' recentlyFinishedIn) reads the runs
    // closed in the last few seconds, newest first, every 2 s per open tab.
    index("runs_recently_finished_idx")
      .on(t.completedAt.desc())
      .where(sql`${t.status} <> 'started'`),
  ]
);

export const deployTriggerEnum = pgEnum("deploy_trigger", [
  "auto",
  "manual",
  "rollback",
]);
export const deploymentStatusEnum = pgEnum("deployment_status", [
  "queued",
  "running",
  "success",
  "failed",
  "superseded",
  "held",
]);

export const ciProviderEnum = pgEnum("ci_provider", ["woodpecker"]);
export const forgeKindEnum = pgEnum("forge_kind", [
  "bitbucket",
  "github",
  "gitlab",
  "gitea",
  "forgejo",
]);

// Where a component's pipeline comes from: the repo's own file ("custom") or
// one Menara generates from the component's build spec ("generated").
export const pipelineModeEnum = pgEnum("pipeline_mode", [
  "custom",
  "generated",
]);

// A CI server and the forge it builds from. Several connections may exist at
// once so components can move between forges one at a time.
export const ciConnections = pgTable("ci_connections", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  name: text("name").notNull().unique("ci_connections_name_unique"),
  provider: ciProviderEnum("provider").notNull(),
  forge: forgeKindEnum("forge").notNull(),
  // CI root, no trailing slash (e.g. https://ci.example.net).
  baseUrl: text("base_url").notNull(),
  // Woodpecker API token. Encrypted at rest via lib/secrets.ts; write-only,
  // never sent to the client.
  apiToken: text("api_token"),
  // Forge account used to commit the generated pipeline file.
  forgeUsername: text("forge_username"),
  // Forge access token. Encrypted at rest via lib/secrets.ts; write-only.
  forgeToken: text("forge_token"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// A product Menara deploys, e.g. the customer portal. Groups the
// components (backend, frontend, ...) that ship together to an environment.
export const apps = pgTable("apps", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  // Stable slug, e.g. "acme-portal".
  appKey: text("app_key").notNull().unique("apps_app_key_unique"),
  name: text("name").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// One deployable unit of an app: one repository built by CI into one Docker
// Compose bundle image.
export const appComponents = pgTable(
  "app_components",
  {
    // Stable slug, e.g. "acme-portal-backend". Build-notify webhooks
    // and bundle tags address the component by this key.
    componentKey: text("component_key").primaryKey(),
    // Legacy grouping, no longer read or written (Stage 8: a component is a
    // Service on its own). Null for services registered without an app; kept
    // until the contract release drops it.
    appId: uuid("app_id").references(() => apps.id, {
      name: "app_components_app_id_apps_id_fk",
      onDelete: "restrict",
    }),
    ciConnectionId: uuid("ci_connection_id")
      .notNull()
      .references(() => ciConnections.id, {
        name: "app_components_ci_connection_id_ci_connections_id_fk",
        onDelete: "restrict",
      }),
    // Repository on the connection's forge, e.g. "acme/hris".
    repoFullName: text("repo_full_name").notNull(),
    // The CI server's id for the repository; null until it is activated there.
    ciRepoId: text("ci_repo_id"),
    // Image holding the compose bundle, e.g. "acme-accounting-deploy".
    bundleImage: text("bundle_image").notNull(),
    // Shared secret for the CI build-notify webhook. Encrypted at rest via
    // lib/secrets.ts; never sent to the client.
    notifySecret: text("notify_secret").notNull(),
    // Name of the CI secret that carries the notify secret into the pipeline.
    notifySecretName: text("notify_secret_name")
      .notNull()
      .default("menara_notify"),
    pipelineMode: pipelineModeEnum("pipeline_mode").notNull().default("custom"),
    // Inputs for the generated pipeline; null while the mode is "custom".
    buildSpec: jsonb("build_spec").$type<BuildSpec>(),
    // Per built branch, the last commit of the generated .woodpecker.yaml
    // (sha, or the reason it failed); null until the first attempt.
    pipelineFileCommits: jsonb(
      "pipeline_file_commits"
    ).$type<PipelineFileCommits>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    // FK index: components of an app, and the onDelete:restrict check.
    index("app_components_app_idx").on(t.appId),
    // Several components may share a CI repository (one per artifact).
    index("app_components_ci_repo_lookup_idx").on(t.ciConnectionId, t.ciRepoId),
  ]
);

export const variableKindEnum = pgEnum("variable_kind", [
  "plain",
  "secret",
  "generated",
]);

// A variable an app expects in every environment's .env.
export const appVariableTemplates = pgTable(
  "app_variable_templates",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    appId: uuid("app_id")
      .notNull()
      .references(() => apps.id, {
        name: "app_variable_templates_app_id_fkey",
        onDelete: "cascade",
      }),
    name: text("name").notNull(),
    kind: variableKindEnum("kind").notNull(),
    required: boolean("required").notNull().default(false),
    // Plain only. May contain the placeholders {url} and {envSlug}.
    defaultValue: text("default_value"),
    // Generated only: length of the random value, 16-128 (the service
    // defaults it to 32).
    generatedLength: integer("generated_length"),
    // Escrowed variables can never be regenerated or deleted via the UI/API.
    escrow: boolean("escrow").notNull().default(false),
    description: text("description"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("app_variable_templates_app_name_idx").on(t.appId, t.name),
    check(
      "app_variable_templates_generated_length_check",
      sql`${t.generatedLength} >= 16 AND ${t.generatedLength} <= 128`
    ),
  ]
);

// A variable a service expects in every environment that deploys it.
// Replaces app_variable_templates (kept, no longer read); same columns, keyed
// by the service's component key.
export const serviceVariableTemplates = pgTable(
  "service_variable_templates",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    componentKey: text("component_key")
      .notNull()
      .references(() => appComponents.componentKey, {
        name: "service_variable_templates_component_key_fkey",
        onDelete: "cascade",
      }),
    name: text("name").notNull(),
    kind: variableKindEnum("kind").notNull(),
    required: boolean("required").notNull().default(false),
    // Plain only. May contain the placeholders {url} and {envSlug}.
    defaultValue: text("default_value"),
    // Generated only: length of the random value, 16-128.
    generatedLength: integer("generated_length"),
    // Escrowed variables can never be regenerated or deleted via the UI/API.
    escrow: boolean("escrow").notNull().default(false),
    description: text("description"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // Also the FK index for the cascade from app_components.
    uniqueIndex("service_variable_templates_component_name_idx").on(
      t.componentKey,
      t.name
    ),
    check(
      "service_variable_templates_generated_length_check",
      sql`${t.generatedLength} >= 16 AND ${t.generatedLength} <= 128`
    ),
  ]
);

// The value of one variable in one environment.
export const environmentVariables = pgTable(
  "environment_variables",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "environment_variables_environment_id_fkey",
        onDelete: "cascade",
      }),
    name: text("name").notNull(),
    kind: variableKindEnum("kind").notNull(),
    // Encrypted at rest via lib/secrets.ts unless the kind is "plain".
    value: text("value").notNull(),
    escrow: boolean("escrow").notNull().default(false),
    updatedBy: uuid("updated_by").references(() => users.id, {
      name: "environment_variables_updated_by_fkey",
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("environment_variables_environment_name_idx").on(
      t.environmentId,
      t.name
    ),
    // FK index: `on delete set null` scans by updater when a user is deleted.
    index("environment_variables_updated_by_idx").on(t.updatedBy),
  ]
);

// At most one deploy lock per environment; see lib/deploy/lock.ts.
export const environmentDeployLocks = pgTable(
  "environment_deploy_locks",
  {
    environmentId: uuid("environment_id")
      .primaryKey()
      .references(() => environments.id, {
        name: "environment_deploy_locks_environment_id_fkey",
        onDelete: "cascade",
      }),
    lockedBy: uuid("locked_by").references(() => users.id, {
      name: "environment_deploy_locks_locked_by_fkey",
      onDelete: "set null",
    }),
    // Null: locked without a reason.
    reason: text("reason"),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("environment_deploy_locks_locked_by_idx").on(t.lockedBy),
    index("environment_deploy_locks_expires_at_idx").on(t.expiresAt),
  ]
);

// Ordered steps of an environment's provisioning; see lib/provisioning.
export const provisioningSteps = pgTable(
  "provisioning_steps",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "provisioning_steps_environment_id_fkey",
        onDelete: "cascade",
      }),
    position: integer("position").notNull(),
    kind: provisioningStepKindEnum("kind").notNull(),
    // Non-secret parameters only; secrets come from the environment's
    // variables at run time.
    params: jsonb("params").$type<Record<string, unknown>>().notNull(),
    status: provisioningStepStatusEnum("status").notNull().default("pending"),
    lastError: text("last_error"),
    // set null: the step outlives the run that last executed it.
    lastRunId: uuid("last_run_id").references(() => runs.id, {
      name: "provisioning_steps_last_run_id_fkey",
      onDelete: "set null",
    }),
    completedAt: timestamp("completed_at"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("provisioning_steps_environment_position_idx").on(
      t.environmentId,
      t.position
    ),
    // FK index: "on delete set null" scans by run when a run is deleted.
    index("provisioning_steps_last_run_idx").on(t.lastRunId),
  ]
);

export const teardownStepKindEnum = pgEnum("teardown_step_kind", [
  "check_stack",
  "archive_database",
  "stop_stack",
  "archive_deploy_dir",
  "archive_volumes",
  "stack_down",
  "drop_database",
  // Drops the Assistant's read-only database login (lib/assistant-db).
  "drop_assistant_db_login",
  // Drops the DB client's full-access login (lib/db-client/provision).
  "drop_db_client_login",
  "remove_tunnel_route",
  "remove_access_app",
  "remove_dns_record",
  "remove_deploy_dir",
  "delete_environment",
]);

export const teardownStepStatusEnum = pgEnum("teardown_step_status", [
  "pending",
  "running",
  "done",
  "failed",
]);

// Ordered steps of an environment's teardown; see lib/teardown. Deleted with
// the environment (the last step deletes the environment row itself).
export const teardownSteps = pgTable(
  "teardown_steps",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "teardown_steps_environment_id_fkey",
        onDelete: "cascade",
      }),
    position: integer("position").notNull(),
    kind: teardownStepKindEnum("kind").notNull(),
    // Non-secret parameters only.
    params: jsonb("params").$type<Record<string, unknown>>().notNull(),
    status: teardownStepStatusEnum("status").notNull().default("pending"),
    // Stable error code of the last failure; null otherwise.
    lastError: text("last_error"),
    // set null: the step outlives the run that last executed it.
    lastRunId: uuid("last_run_id").references(() => runs.id, {
      name: "teardown_steps_last_run_id_fkey",
      onDelete: "set null",
    }),
    completedAt: timestamp("completed_at"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("teardown_steps_environment_position_idx").on(
      t.environmentId,
      t.position
    ),
    // FK index: "on delete set null" scans by run when a run is deleted.
    index("teardown_steps_last_run_idx").on(t.lastRunId),
  ]
);

export const environmentArchiveLocationEnum = pgEnum(
  "environment_archive_location",
  ["local", "s3"]
);

export type EnvironmentArchiveFile = { name: string; size: number };

// What a teardown kept of a deleted environment (database dump, deploy dir
// tarball). Names are snapshots and environmentId has no foreign key, so the
// row survives the environment's delete. completedAt stays null until the
// environment row is gone; the open row is how a retry finds its archive.
export const environmentArchives = pgTable(
  "environment_archives",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    environmentId: uuid("environment_id"),
    projectName: text("project_name").notNull(),
    environmentName: text("environment_name").notNull(),
    environmentSlug: text("environment_slug").notNull(),
    deletedById: uuid("deleted_by").references(() => users.id, {
      name: "environment_archives_deleted_by_fkey",
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    expiresAt: timestamp("expires_at").notNull(),
    location: environmentArchiveLocationEnum("location").notNull(),
    // The S3 connection an `s3` archive was written to (null for `local`),
    // so download and prune read the bucket it is in, not today's backup
    // destination. set null: an `s3` archive without one is unreachable,
    // and the prune keeps its row.
    // Archives written before the backup destination got its own
    // credentials; new ones set inBackupDestination instead.
    s3ConnectionId: uuid("s3_connection_id").references(
      () => s3Connections.id,
      {
        name: "environment_archives_s3_connection_id_fkey",
        onDelete: "set null",
      }
    ),
    // An `s3` archive written to the backup destination (instance_settings
    // backupS3*) rather than to an S3 connection row. s3Endpoint/s3Bucket
    // record where that destination pointed, so download and prune can tell
    // when the setting has since moved to another bucket (the archive is then
    // unreachable and the prune keeps its row).
    inBackupDestination: boolean("in_backup_destination")
      .notNull()
      .default(false),
    s3Endpoint: text("s3_endpoint"),
    s3Bucket: text("s3_bucket"),
    keyPrefix: text("key_prefix").notNull(),
    files: jsonb("files")
      .$type<EnvironmentArchiveFile[]>()
      .notNull()
      .default([]),
    completedAt: timestamp("completed_at"),
  },
  (t) => [
    index("environment_archives_environment_idx").on(t.environmentId),
    // At most one open archive per environment: the teardown's.
    uniqueIndex("environment_archives_open_idx")
      .on(t.environmentId)
      .where(sql`${t.completedAt} IS NULL`),
    index("environment_archives_expires_at_idx").on(t.expiresAt),
    index("environment_archives_deleted_by_idx").on(t.deletedById),
    // FK index: "on delete set null" scans by connection.
    index("environment_archives_s3_connection_idx").on(t.s3ConnectionId),
    check(
      "environment_archives_backup_destination_check",
      sql`NOT ${t.inBackupDestination} OR (${t.location} = 's3' AND ${t.s3ConnectionId} IS NULL AND ${t.s3Endpoint} IS NOT NULL AND ${t.s3Bucket} IS NOT NULL)`
    ),
  ]
);

export const deployTargetKindEnum = pgEnum("deploy_target_kind", [
  "compose",
  "jar",
  "static",
]);

// Where a component deploys to: one target per (environment, component).
export const deployTargets = pgTable(
  "deploy_targets",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "deploy_targets_environment_id_environments_id_fk",
        onDelete: "cascade",
      }),
    componentKey: text("component_key")
      .notNull()
      .references(() => appComponents.componentKey, {
        name: "deploy_targets_component_key_app_components_component_key_fk",
        onDelete: "restrict",
      }),
    serverId: uuid("server_id")
      .notNull()
      .references(() => servers.id, {
        name: "deploy_targets_server_id_servers_id_fk",
        onDelete: "restrict",
      }),
    sourceBranch: text("source_branch").notNull(),
    autoDeploy: boolean("auto_deploy").notNull().default(false),
    kind: deployTargetKindEnum("kind").notNull().default("compose"),
    // Jar kind only: file name the jar gets on deploy, and the systemd unit
    // restarted afterwards.
    jarName: text("jar_name"),
    systemdUnit: text("systemd_unit"),
    deployDir: text("deploy_dir").notNull(),
    services: text("services").array().notNull(),
    tagVariable: text("tag_variable").notNull().default("IMAGE_TAG"),
    preStartCommand: text("pre_start_command"),
    healthUrl: text("health_url"),
    healthTimeoutSeconds: integer("health_timeout_seconds")
      .notNull()
      .default(180),
    backupBeforeDeploy: boolean("backup_before_deploy")
      .notNull()
      .default(false),
    // Set when the target's branch had no build at provisioning time: the
    // next build of that branch is deployed once, then the flag is cleared.
    deployNextBuild: boolean("deploy_next_build").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("deploy_targets_environment_component_idx").on(
      t.environmentId,
      t.componentKey
    ),
    index("deploy_targets_component_idx").on(t.componentKey),
    check(
      "deploy_targets_kind_fields_check",
      sql`(${t.kind} = 'jar' and ${t.jarName} is not null and ${t.systemdUnit} is not null) or (${t.kind} <> 'jar' and ${t.jarName} is null and ${t.systemdUnit} is null)`
    ),
  ]
);

// A component an environment holds runtime config for without deploying it:
// a client target Menara never deploys to (a "config environment"). Its
// services are these keys plus any deploy target's (listEnvironmentServiceKeys).
export const environmentConfigComponents = pgTable(
  "environment_config_components",
  {
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "environment_config_components_environment_id_environments_id_fk",
        onDelete: "cascade",
      }),
    componentKey: text("component_key")
      .notNull()
      .references(() => appComponents.componentKey, {
        name: "environment_config_components_component_key_app_components_component_key_fk",
        onDelete: "restrict",
      }),
  },
  (t) => [
    primaryKey({
      name: "environment_config_components_pkey",
      columns: [t.environmentId, t.componentKey],
    }),
    // FK index: the onDelete:restrict check on a component delete.
    index("environment_config_components_component_idx").on(t.componentKey),
  ]
);

// A CI-built image tag reported by the build-notify webhook.
export const builds = pgTable(
  "builds",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    componentKey: text("component_key")
      .notNull()
      .references(() => appComponents.componentKey, {
        name: "builds_component_key_app_components_component_key_fk",
        onDelete: "cascade",
      }),
    branch: text("branch").notNull(),
    tag: text("tag").notNull(),
    commitSha: text("commit_sha").notNull(),
    pipelineUrl: text("pipeline_url"),
    // Best-effort from the CI provider at notify time (null when unavailable):
    // the forge login that pushed (or merged), the head commit's author email
    // and its message (max 500 characters). Display only.
    pushedBy: text("pushed_by"),
    commitAuthorEmail: text("commit_author_email"),
    commitMessage: text("commit_message"),
    receivedAt: timestamp("received_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("builds_component_tag_idx").on(t.componentKey, t.tag),
    index("builds_component_branch_received_idx").on(
      t.componentKey,
      t.branch,
      t.receivedAt.desc().nullsFirst()
    ),
  ]
);

// One attempt to roll a tag out to a target; backed by a `deploy` run for logs.
export const deployments = pgTable(
  "deployments",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    targetId: uuid("target_id")
      .notNull()
      .references(() => deployTargets.id, {
        name: "deployments_target_id_deploy_targets_id_fk",
        onDelete: "cascade",
      }),
    // Denormalized from the target so the partial unique index below can
    // enforce one running deploy per environment.
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "deployments_environment_id_environments_id_fk",
        onDelete: "cascade",
      }),
    // Null while `held`: the run is created when the deployment is queued
    // (at request time, or when the deploy lock is released).
    runId: uuid("run_id").references(() => runs.id, {
      name: "deployments_run_id_runs_id_fk",
      onDelete: "cascade",
    }),
    tag: text("tag").notNull(),
    trigger: deployTriggerEnum("trigger").notNull(),
    status: deploymentStatusEnum("status").notNull().default("queued"),
    buildId: uuid("build_id").references(() => builds.id, {
      name: "deployments_build_id_builds_id_fk",
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    startedAt: timestamp("started_at"),
    // Bumped by the worker every minute while the deploy runs; the stale sweep
    // fails running deployments whose heartbeat stopped (dead worker).
    heartbeatAt: timestamp("heartbeat_at"),
    // Set just before the deploy script is sent to the server. From then on
    // the server may run this tag, even when the deployment later fails.
    scriptStartedAt: timestamp("script_started_at"),
    finishedAt: timestamp("finished_at"),
    // Set once team chat is done with the result: its message is stored, in
    // the same transaction, or there is none to post (lib/chat/deploy-messages).
    chatPostedAt: timestamp("chat_posted_at"),
  },
  (t) => [
    index("deployments_target_created_idx").on(
      t.targetId,
      t.createdAt.desc().nullsFirst()
    ),
    // A run's deploy (its page, toast and the run stream's every poll) and the
    // cascade on run prune.
    index("deployments_run_id_idx").on(t.runId),
    // DB-level guarantee of at most one running deploy per environment.
    uniqueIndex("deployments_one_running_per_env_idx")
      .on(t.environmentId)
      .where(sql`${t.status} = 'running'`),
    // The results of the last hour that chat may have missed, every minute.
    index("deployments_chat_unposted_idx")
      .on(t.finishedAt)
      .where(sql`${t.chatPostedAt} is null`),
  ]
);

// Per-user, per-environment recency. Drives the header switcher's order:
// most-recently-opened first (MRU). One row per (user, environment); upserted on
// each open by recordEnvironmentAccess. The thing opened is a deployment
// (`environments`), so the FK is named accordingly.
export const environmentAccess = pgTable(
  "environment_access",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "project_access_user_id_users_id_fkey",
        onDelete: "cascade",
      }),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "project_access_project_id_projects_id_fkey",
        onDelete: "cascade",
      }),
    lastAccessedAt: timestamp("last_accessed_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "project_access_pkey",
      columns: [t.userId, t.environmentId],
    }),
    // listEnvironments orders one user's rows by lastAccessedAt desc; a covering
    // index on (userId, lastAccessedAt) serves that without a sort.
    index("environment_access_user_recency_idx").on(
      t.userId,
      t.lastAccessedAt.desc()
    ),
  ]
);

// Per-user starred environments. Separate from environmentAccess, which is a
// recency log: a favorite is an explicit choice and keeps its own order (time
// favorited, oldest first). Rows go with the user or the environment.
export const environmentFavorites = pgTable(
  "environment_favorites",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "environment_favorites_pkey",
      columns: [t.userId, t.environmentId],
    }),
    index("environment_favorites_user_created_idx").on(t.userId, t.createdAt),
  ]
);

// =========================
// Per-project membership (RBAC)
// =========================

// Legacy: the type of project_members.role below, dropped with it in the next
// release.
export const projectRoleEnum = pgEnum("project_role", [
  "viewer",
  "qa",
  "engineer",
]);

// A row lists a person on a project, and makes the project visible to an
// engineer, QA, BA or PM (admin, infra and observer see every project anyway;
// staff sees none, even with a row). What they may do there comes from their
// global role (users.role).
export const projectMembers = pgTable(
  "project_members",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, {
        name: "project_members_project_id_projects_id_fk",
        onDelete: "cascade",
      }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "project_members_user_id_users_id_fk",
        onDelete: "cascade",
      }),
    // Legacy: the previous release still reads and writes it (update.sh can
    // roll back to it on this schema); this code never reads or writes it, so
    // inserts take the default, 'viewer', so that after a rollback a membership
    // added by this release can only lower rights, never raise them. Dropped in
    // the next release.
    role: projectRoleEnum("role").notNull().default("viewer"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "project_members_project_id_user_id_pk",
      columns: [t.projectId, t.userId],
    }),
    // "Which projects can this user reach" — the membership lookup on every
    // capability check that carries a project/environment scope.
    index("project_members_user_idx").on(t.userId),
  ]
);

// A row says the project builds and deploys this app: one of its Sources.
// Expand-only: the previous release never reads it, so environments created
// during a rollback window have no row here, and reads take the union with
// the apps of the project's environments.
export const projectApps = pgTable(
  "project_apps",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, {
        name: "project_apps_project_id_projects_id_fk",
        onDelete: "cascade",
      }),
    appId: uuid("app_id")
      .notNull()
      .references(() => apps.id, {
        name: "project_apps_app_id_apps_id_fk",
        onDelete: "restrict",
      }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "project_apps_project_id_app_id_pk",
      columns: [t.projectId, t.appId],
    }),
    // FK index: `on delete restrict` scans by app when an app is deleted.
    index("project_apps_app_idx").on(t.appId),
  ]
);

// A row is the project's default branch for one component: the branch a new
// environment's target of that component starts on. Expand-only: the previous
// release never reads it. The service, not a composite FK, checks that the
// component's app is one of the project's sources (app_components has no
// (app_id, component_key) key to reference).
export const projectComponentBranches = pgTable(
  "project_component_branches",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, {
        name: "project_component_branches_project_id_projects_id_fk",
        onDelete: "cascade",
      }),
    // Named by hand: drizzle's default FK name would pass the 63-byte limit.
    componentKey: text("component_key")
      .notNull()
      .references(() => appComponents.componentKey, {
        name: "project_component_branches_component_key_fk",
        onDelete: "restrict",
      }),
    branch: text("branch").notNull(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    updatedBy: uuid("updated_by").references(() => users.id, {
      name: "project_component_branches_updated_by_users_id_fk",
      onDelete: "set null",
    }),
  },
  (t) => [
    primaryKey({
      name: "project_component_branches_project_id_component_key_pk",
      columns: [t.projectId, t.componentKey],
    }),
    // FK index: `on delete restrict` scans by component when one is deleted.
    index("project_component_branches_component_idx").on(t.componentKey),
    // FK index: `on delete set null` scans by updater when a user is deleted.
    index("project_component_branches_updated_by_idx").on(t.updatedBy),
  ]
);

// A row says the project builds and deploys this service (an app_components
// row): one of its Sources. Replaces project_apps (kept, no longer read).
// Expand-only: the previous release never reads it.
export const projectServices = pgTable(
  "project_services",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, {
        name: "project_services_project_id_projects_id_fk",
        onDelete: "cascade",
      }),
    componentKey: text("component_key")
      .notNull()
      .references(() => appComponents.componentKey, {
        name: "project_services_component_key_fk",
        onDelete: "restrict",
      }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "project_services_project_id_component_key_pk",
      columns: [t.projectId, t.componentKey],
    }),
    // FK index: `on delete restrict` scans by component when one is deleted.
    index("project_services_component_idx").on(t.componentKey),
  ]
);

// =========================
// Issue tracker (per project)
// =========================

// A planning bucket issues are grouped into (a release, a sprint goal, a
// deliverable). Belongs to the LOGICAL project; `dueAt`/`closedAt` are optional
// so a milestone can be open-ended or archived. Distinct from an environment's
// `kind=release` — that's a deployment purpose, this is a work target.
export const milestones = pgTable(
  "milestones",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, {
        name: "milestones_project_id_projects_id_fk",
        onDelete: "cascade",
      }),
    name: text("name").notNull(),
    description: text("description"),
    dueAt: timestamp("due_at"),
    // Null = open. Set when the milestone is completed/archived.
    closedAt: timestamp("closed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("milestones_project_idx").on(t.projectId)]
);

// Issues belong to the LOGICAL project, not a deployment, so a bug tracked as
// CMEM-42 is stable no matter which environment it was seen in. `number` is a
// per-project sequential counter (assigned as max(number)+1 within a
// transaction in the create action) that pairs with projects.key to form the
// human key. `environmentId` optionally pins which deployment it was found in.
export const issues = pgTable(
  "issues",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, {
        name: "issues_project_id_projects_id_fk",
        onDelete: "cascade",
      }),
    // Per-project sequential number -> `${project.key}-${number}` (e.g. CMEM-42).
    number: integer("number").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    status: issueStatusEnum("status").notNull().default("open"),
    type: issueTypeEnum("type").notNull().default("task"),
    priority: issuePriorityEnum("priority").notNull().default("medium"),
    // Story points / rough size. Null = unestimated. Free integer, not a scale
    // enum — teams pick their own convention (points, hours, t-shirt→number).
    estimate: integer("estimate"),
    // Parent issue for epic → story → subtask nesting. Self-FK; set null so
    // deleting a parent re-parents children to top level instead of cascading.
    parentId: uuid("parent_id").references((): AnyPgColumn => issues.id, {
      name: "issues_parent_id_issues_id_fk",
      onDelete: "set null",
    }),
    // Planning bucket. set null: the issue outlives a milestone that's deleted.
    milestoneId: uuid("milestone_id").references(() => milestones.id, {
      name: "issues_milestone_id_milestones_id_fk",
      onDelete: "set null",
    }),
    // Which deployment the issue was observed in. set null: the issue outlives
    // any single environment. Null = not tied to a specific one.
    environmentId: uuid("environment_id").references(() => environments.id, {
      name: "issues_environment_id_environments_id_fk",
      onDelete: "set null",
    }),
    createdById: uuid("created_by_id").references(() => users.id, {
      name: "issues_created_by_id_users_id_fk",
      onDelete: "set null",
    }),
    assigneeId: uuid("assignee_id").references(() => users.id, {
      name: "issues_assignee_id_users_id_fk",
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),

    // --- Jira mirror (null on issues that were never linked) ---
    // Jira's own numeric issue id. THIS is the join key, not `jiraKey`: a key
    // changes when an issue is moved between Jira projects, the id never does.
    jiraIssueId: text("jira_issue_id"),
    // Display key ("CMEM-42" in Jira's numbering, which is unrelated to ours).
    jiraKey: text("jira_key"),
    // The remote status as Jira reports it: id is the stable identity (names
    // are editable), name and category are display snapshots.
    jiraStatusId: text("jira_status_id"),
    jiraStatusName: text("jira_status_name"),
    jiraStatusCategory: text("jira_status_category"),
    // The remote `fields.updated` of the last revision we applied. Guards
    // replay (webhook re-delivery, sweep overlap) and recognizes the echo of
    // our own push, both as `remote.updated <= jiraUpdatedAt -> skip`.
    // While a revision is only partly applied it is 1 ms before it.
    jiraUpdatedAt: timestamp("jira_updated_at"),
    jiraSyncedAt: timestamp("jira_synced_at"),
  },
  (t) => [
    // The human issue key CMEM-42 must resolve to exactly one row.
    uniqueIndex("issues_project_number_idx").on(t.projectId, t.number),
    // One Menara issue per remote issue. Partial so the (many) unlinked rows
    // don't collide on NULL and don't sit in the index.
    uniqueIndex("issues_jira_issue_id_idx")
      .on(t.jiraIssueId)
      .where(sql`${t.jiraIssueId} is not null`),
    // A shown Jira key names one issue. Partial for the same reason.
    uniqueIndex("issues_jira_key_unique")
      .on(t.jiraKey)
      .where(sql`${t.jiraKey} is not null`),
    // Board/list view filters by project then status.
    index("issues_project_status_idx").on(t.projectId, t.status),
    // Default order of the cross-project list (newest activity first), keyset
    // paged on (updated_at, id): paging without it sorts the table every page.
    index("issues_updated_at_id_idx").on(
      t.updatedAt.desc().nullsFirst(),
      t.id.desc().nullsFirst()
    ),
    // The same list sorted by creation date (the assistant's date filters).
    index("issues_created_at_id_idx").on(
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst()
    ),
    // Cross-project filters: "assigned to me" and the status dropdown.
    index("issues_assignee_idx").on(t.assigneeId),
    index("issues_status_idx").on(t.status),
    // Children-of-parent lookup for the subtask tree.
    index("issues_parent_idx").on(t.parentId),
    // Milestone board / "issues in this milestone".
    index("issues_milestone_idx").on(t.milestoneId),
  ]
);

// Threaded discussion on an issue. Author is set null on user delete so the
// comment survives (shown as "Unknown"); the row is deleted with its issue.
export const issueComments = pgTable(
  "issue_comments",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, {
        onDelete: "cascade",
      }),
    authorId: uuid("author_id").references(() => users.id, {
      onDelete: "set null",
    }),
    body: text("body").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    // Remote comment id, when this comment mirrors (or was pushed to) Jira.
    jiraCommentId: text("jira_comment_id"),
    // The comment this one replies to. Jira has one reply level, so a reply
    // points at a root; the parent's deletion keeps the reply as a root.
    parentId: uuid("parent_id").references(
      (): AnyPgColumn => issueComments.id,
      {
        onDelete: "set null",
      }
    ),
    // Where the comment was written: Menara, or Jira (mirrored by sync).
    origin: text("origin").notNull().default("menara"),
    // Set when the body was edited after posting.
    editedAt: timestamp("edited_at"),
    // Soft delete: a deleted comment with replies stays as a tombstone.
    deletedAt: timestamp("deleted_at"),
    // Jira push outcome for a Menara-origin comment on a linked issue:
    // null once pushed (or never needed), pending while queued, failed after
    // an error (see pushError).
    pushState: text("push_state"),
    pushError: text("push_error"),
    // When push_state last changed (null with it, and on rows from before
    // the column): Retry takes a `pending` comment older than 5 minutes, and
    // the push sweep fails one older than 15 with no live job.
    pushStateAt: timestamp("push_state_at"),
  },
  (t) => [
    // The detail page lists a thread oldest-first.
    index("issue_comments_issue_idx").on(t.issueId, t.createdAt),
    // Comment sync is an upsert keyed on the remote id. Partial for the same
    // reason as issues_jira_issue_id_idx.
    uniqueIndex("issue_comments_jira_id_idx")
      .on(t.jiraCommentId)
      .where(sql`${t.jiraCommentId} is not null`),
    // Replies of a comment.
    index("issue_comments_parent_idx").on(t.parentId),
    check(
      "issue_comments_origin_check",
      sql`${t.origin} in ('menara', 'jira')`
    ),
    check(
      "issue_comments_push_state_check",
      sql`${t.pushState} in ('pending', 'failed')`
    ),
  ]
);

// Emoji reactions on a comment. A reaction is by a Menara user, or by a Jira
// account with no Menara user (mirrored from Jira; display name kept for
// rendering). Uniqueness is per reactor and emoji, split by reactor kind.
export const issueCommentReactions = pgTable(
  "issue_comment_reactions",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    commentId: uuid("comment_id")
      .notNull()
      .references(() => issueComments.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    jiraAccountId: text("jira_account_id"),
    displayName: text("display_name"),
    emoji: text("emoji").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "issue_comment_reactions_reactor_check",
      sql`${t.userId} is not null or ${t.jiraAccountId} is not null`
    ),
    uniqueIndex("issue_comment_reactions_user_idx")
      .on(t.commentId, t.userId, t.emoji)
      .where(sql`${t.userId} is not null`),
    uniqueIndex("issue_comment_reactions_external_idx")
      .on(t.commentId, t.jiraAccountId, t.emoji)
      .where(sql`${t.userId} is null`),
    // FK index: user deletion cascades by user.
    index("issue_comment_reactions_user_fk_idx").on(t.userId),
  ]
);

// Field-level change history of an issue, from Menara edits and mirrored from
// Jira changelogs. Values are display strings captured at write time. The
// actor is a Menara user, or a Jira account with no Menara user.
export const issueEvents = pgTable(
  "issue_events",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id").references(() => users.id, {
      onDelete: "set null",
    }),
    jiraAccountId: text("jira_account_id"),
    actorName: text("actor_name"),
    // An IssueEventField (lib/issue-events.ts).
    field: text("field").notNull(),
    fromValue: text("from_value"),
    toValue: text("to_value"),
    at: timestamp("at").notNull(),
    source: text("source").notNull(),
    // Jira changelog history id, for idempotent sync.
    jiraChangelogId: text("jira_changelog_id"),
  },
  (t) => [
    index("issue_events_issue_at_idx").on(t.issueId, t.at),
    // Changelog ids are per Jira site and several sites may be connected, so
    // the key is scoped to the issue.
    uniqueIndex("issue_events_issue_changelog_field_idx")
      .on(t.issueId, t.jiraChangelogId, t.field)
      .where(sql`${t.jiraChangelogId} is not null`),
    // FK index: user deletion sets null by actor.
    index("issue_events_actor_idx").on(t.actorId),
    check("issue_events_source_check", sql`${t.source} in ('menara', 'jira')`),
  ]
);

// File/image attachments on an issue. Bytes live in object storage (same bucket
// as KB assets); this row is metadata + the stable id the download route serves.
// Unlike KB attachments (whose markdown body is the source of truth), an issue
// has no link-graph, so a direct `issueId` FK owns the attachment and cascades
// on issue delete. `filename` preserves the uploader's original name for display.
export const issueAttachments = pgTable(
  "issue_attachments",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, {
        name: "issue_attachments_issue_id_issues_id_fk",
        onDelete: "cascade",
      }),
    storageKey: text("storage_key").notNull(),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    uploadedById: uuid("uploaded_by_id").references(() => users.id, {
      name: "issue_attachments_uploaded_by_id_users_id_fk",
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    // The comment this file was attached to; null for issue-level files.
    commentId: uuid("comment_id").references(() => issueComments.id, {
      name: "issue_attachments_comment_id_issue_comments_id_fk",
      onDelete: "cascade",
    }),
    // Remote attachment id once the file has been pushed to Jira.
    jiraAttachmentId: text("jira_attachment_id"),
    // "draft" is uploaded but not yet posted with a comment; stale drafts are
    // swept by age.
    state: text("state").notNull().default("attached"),
  },
  (t) => [
    index("issue_attachments_issue_idx").on(t.issueId),
    index("issue_attachments_comment_idx").on(t.commentId),
    // Draft sweep: oldest drafts first.
    index("issue_attachments_state_created_idx").on(t.state, t.createdAt),
    check(
      "issue_attachments_state_check",
      sql`${t.state} in ('draft', 'attached')`
    ),
  ]
);

// Metadata of the attachments on a mirrored Jira issue. Keyed by the Jira
// attachment id, which is what inline image URLs carry. `storage_key` names
// Menara's own copy of the bytes in object storage (lib/jira/attachment-copy.ts);
// null while the file has not been copied and is only in Jira.
export const issueJiraAttachments = pgTable(
  "issue_jira_attachments",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, {
        name: "issue_jira_attachments_issue_id_issues_id_fk",
        onDelete: "cascade",
      }),
    jiraAttachmentId: text("jira_attachment_id").notNull(),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    storageKey: text("storage_key"),
    jiraCreatedAt: timestamp("jira_created_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("issue_jira_attachments_issue_jira_id_idx").on(
      t.issueId,
      t.jiraAttachmentId
    ),
    index("issue_jira_attachments_jira_id_idx").on(t.jiraAttachmentId),
  ]
);

// Workspace-wide issue labels (shared across all projects so the global issue
// view can filter by one taxonomy). `color` is a hex string rendered as a chip.
export const labels = pgTable("labels", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  name: text("name").notNull().unique(),
  color: text("color").notNull().default("#64748b"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Many-to-many join between issues and labels.
export const issueLabels = pgTable(
  "issue_labels",
  {
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, {
        onDelete: "cascade",
      }),
    labelId: uuid("label_id")
      .notNull()
      .references(() => labels.id, {
        onDelete: "cascade",
      }),
  },
  (t) => [
    primaryKey({
      columns: [t.issueId, t.labelId],
    }),
    // "Which issues have label X" for the label filter.
    index("issue_labels_label_idx").on(t.labelId),
  ]
);

// Per-user saved filter presets for the global issues view. `params` is the
// filter query (status/project/label/mine/view) as a flat string map so it maps
// straight onto the URL query — views are just named URL states.
export const savedViews = pgTable(
  "saved_views",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        onDelete: "cascade",
      }),
    name: text("name").notNull(),
    params: jsonb("params").$type<Record<string, string>>().notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("saved_views_user_idx").on(t.userId, t.createdAt)]
);

// =========================
// Activity / audit stream
// =========================

// One append-only org-wide event feed. `action` is a dotted verb key
// (e.g. "issue.created") the reader renders via an i18n template; `data` holds
// that template's params, denormalized at write time so the feed reads without
// joins even after the referenced row changes or is deleted. Add event types,
// not new subsystems — this stream feeds the Activity page (and, later,
// compliance export). `actorId` set null keeps history after a user is removed.
export const activityLog = pgTable(
  "activity_log",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    actorId: uuid("actor_id").references(() => users.id, {
      name: "activity_log_actor_id_users_id_fk",
      onDelete: "set null",
    }),
    action: text("action").notNull(),
    // Coarse tag for filtering ("issue" | "member" | "milestone" | "test"…).
    entityType: text("entity_type"),
    entityId: uuid("entity_id"),
    data: jsonb("data").$type<Record<string, string | number>>().notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("activity_created_id_idx").on(
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst()
    ),
  ]
);

// =========================
// Notifications
// =========================

export const NOTIFICATION_TYPES = [
  "issue_assigned",
  "run_failed",
  "issue_mention",
  "jira_push_failed",
  "run_succeeded",
  "issue_commented",
  "issue_status_changed",
  "server_disk_low",
  "server_disk_recovered",
  "approval_requested",
  "environment_down",
  "environment_recovered",
  "chat_shared",
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const notificationTypeEnum = pgEnum(
  "notification_type",
  NOTIFICATION_TYPES
);

/**
 * What the bell shows of team chat. Never a row in `notifications`, so not in
 * the database enum: those rows are in `chat_notices`.
 */
export const CHAT_NOTICE_TYPES = [
  "chat_direct",
  "chat_mention",
  "chat_reply",
] as const;
export type ChatNoticeType = (typeof CHAT_NOTICE_TYPES)[number];

/** The kinds a person chooses push for. */
export const NOTIFICATION_KINDS = [
  ...NOTIFICATION_TYPES,
  ...CHAT_NOTICE_TYPES,
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

// Per-kind delivery preferences stored on `users.notification_prefs`.
export type NotificationPrefs = Partial<
  Record<NotificationKind, { push: boolean }>
>;

// Per-user inbox items. Text is NOT stored — only a `type` + structured `data`
// so the message renders in the recipient's own locale at read time (their
// locale isn't known when the event fires). `href` is the jump target.
export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        onDelete: "cascade",
      }),
    type: notificationTypeEnum("type").notNull(),
    // Params for the i18n template keyed by `type` (e.g. { key, number, title }).
    data: jsonb("data")
      .$type<Record<string, string | number | HealthCheck[]>>()
      .notNull(),
    href: text("href"),
    // Null = unread. Set when the user opens/acknowledges it.
    readAt: timestamp("read_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    // The bell lists one user's notifications newest-first and counts unread.
    index("notifications_user_created_idx").on(t.userId, t.createdAt.desc()),
  ]
);

// One row per browser/device a user enabled Web Push on. The endpoint is
// globally unique: the same browser re-subscribing replaces its row.
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The sign-in session that registered this browser: signing out or
    // revoking it deletes the row, so pushes never outlive the session, and
    // delivery skips one whose session has expired.
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    lastSuccessAt: timestamp("last_success_at"),
    lastFailureAt: timestamp("last_failure_at"),
    failureCount: integer("failure_count").notNull().default(0),
  },
  (t) => [
    index("push_subscriptions_user_idx").on(t.userId),
    index("push_subscriptions_session_idx").on(t.sessionId),
  ]
);

// =========================
// Auth (better-auth) tables
// =========================

// `role`, `banned`, `banReason`, `banExpires` are managed by the better-auth
// admin plugin (lib/auth.ts). `role` is the global job role (lib/permissions
// ORG_ROLES); it defaults to "staff", and the bootstrap user created in
// `createInitialUser` is promoted to "admin".
export type AvatarSource = "upload" | "microsoft" | "removed";

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    role: text("role").notNull().default("staff"),
    banned: boolean("banned").notNull().default(false),
    banReason: text("ban_reason"),
    banExpires: timestamp("ban_expires"),
    // Set by the two-factor plugin once the user has verified a TOTP secret.
    twoFactorEnabled: boolean("two_factor_enabled").notNull().default(false),
    // Atlassian account id, so a Jira assignee resolves to a Menara user. Seeded
    // by email match on first sync; an admin can correct it. Not unique — a stale
    // duplicate must not be able to block a user row from saving.
    jiraAccountId: text("jira_account_id"),
    // When the Jira account lookup last ran for this user (found or not), so a
    // user with no Jira account is not looked up on every sync.
    jiraAccountCheckedAt: timestamp("jira_account_checked_at"),
    // --- Profile (self-managed; see actions/profile.ts) ---
    title: text("title"),
    bio: text("bio"),
    // What the greeting and the assistant call the user; null = the full
    // name (lib/user-display callName).
    preferredName: text("preferred_name"),
    // IANA zone; null = APP_TIMEZONE (lib/timezone effectiveTimeZone).
    timezone: text("timezone"),
    workingHours: jsonb("working_hours").$type<WorkingHours>(),
    // Status expiry is enforced on read (lib/user-display activeStatus).
    statusEmoji: text("status_emoji"),
    statusText: text("status_text"),
    statusExpiresAt: timestamp("status_expires_at"),
    // Where `image` came from. 'removed' blocks the Microsoft re-import.
    avatarSource: text("avatar_source").$type<AvatarSource>(),
    // lib/accents.ts ACCENTS; null = the instance accent (effectiveAccent).
    accentColor: text("accent_color").$type<AccentColor>(),
    // lib/motifs.ts: 'none' or a motif slug; null = daily rotation
    // (effectiveMotifPreference).
    motif: text("motif").$type<Exclude<MotifPreference, "daily">>(),
    // UI language (one of the app locales) used to render pushes; null = the
    // instance default.
    locale: text("locale"),
    // Per-kind push choices; a kind with no entry (or null for all) keeps its
    // default (lib/notifications/prefs PUSH_DEFAULTS: some kinds start off).
    notificationPrefs: jsonb("notification_prefs").$type<NotificationPrefs>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // Mentions resolve by exact @name, so active names must not collide.
    uniqueIndex("users_active_name_lower_idx")
      .on(sql`lower(${t.name})`)
      .where(sql`${t.banned} = false`),
  ]
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: timestamp("expires_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    // Set by the admin plugin during impersonation; null on normal sessions.
    // Deleting the administrator clears it: lib/session-guard tells what is
    // left from a normal session by sign_in_method "impersonation".
    impersonatedBy: uuid("impersonated_by").references(() => users.id, {
      onDelete: "set null",
    }),
    // How the session was established (lib/sign-in-method). Null = weak; set by
    // the session hook in lib/auth.
    signInMethod: text("sign_in_method"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // better-auth resolves the session by userId on every authenticated request.
    index("sessions_user_idx").on(t.userId),
  ]
);

// TOTP secret and backup codes for the two-factor plugin. Both columns hold
// ciphertext (encrypted with BETTER_AUTH_SECRET by the plugin).
export const twoFactors = pgTable(
  "two_factors",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    verified: boolean("verified").notNull().default(true),
    failedVerificationCount: integer("failed_verification_count")
      .notNull()
      .default(0),
    lockedUntil: timestamp("locked_until"),
  },
  (t) => [index("two_factors_user_idx").on(t.userId)]
);

export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // accountId/providerId are external identifiers (provider's user id, OAuth
    // provider name) — keep as text since they're not always UUID-shaped.
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    idToken: text("id_token"),
    password: text("password"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // better-auth looks up the credential account by userId on sign-in / linking.
    index("accounts_user_idx").on(t.userId),
  ]
);

export const verifications = pgTable("verifications", {
  id: uuid("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// WebAuthn credentials, owned by the better-auth passkey plugin. One row per
// registered authenticator, so a user normally has several (laptop biometrics,
// phone, a hardware key). Field names must match the plugin's model exactly —
// the drizzle adapter maps `model: "passkey"` to this table by key, not by
// column name, so `credentialID` cannot be renamed to `credentialId`.
export const passkeys = pgTable(
  "passkeys",
  {
    id: uuid("id").primaryKey(),
    // User-facing label. The client sends one on registration; when it doesn't,
    // the plugin falls back to the authenticator model resolved from `aaguid`.
    name: text("name"),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "passkeys_user_id_fkey",
        onDelete: "cascade",
      }),
    // Base64url values from the authenticator, not UUID-shaped.
    credentialID: text("credential_id").notNull(),
    publicKey: text("public_key").notNull(),
    // Signature counter for clone detection; bumped on every authentication.
    counter: integer("counter").notNull().default(0),
    // "singleDevice" | "multiDevice" — whether the credential syncs.
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull().default(false),
    // Comma-joined WebAuthn transport hints, e.g. "internal,hybrid".
    transports: text("transports"),
    // Authenticator model id, used only to label the passkey in the UI. Apple
    // and other privacy-preserving platforms report an all-zero value.
    aaguid: text("aaguid"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    // Listing a user's passkeys, and building `excludeCredentials` on register.
    index("passkeys_user_idx").on(t.userId),
    // Sign-in resolves the credential the browser returned, before any user is
    // known. Unique because a credential id identifies exactly one credential.
    uniqueIndex("passkeys_credential_id_idx").on(t.credentialID),
  ]
);

// =========================
// OAuth 2.1 authorization server (better-auth jwt + mcp + cimd plugins)
// =========================
//
// Hand-ported from `auth generate` for better-auth 1.7.27 with these plugins.
// Field names, required-ness and uniqueness must match the plugins' models:
// the drizzle adapter maps a model to its table by export key (lib/auth
// authSchema) and each field by property name. Ids are UUIDv7 from
// advanced.database.generateId, except where noted. `clientId` is text: a
// CIMD client's id is its metadata URL.

// Signing keys of the jwt plugin; access tokens for the MCP resource are
// JWTs signed with the current one. `privateKey` is encrypted by the plugin
// unless disablePrivateKeyEncryption is set.
export const jwks = pgTable("jwks", {
  id: uuid("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  alg: text("alg"),
  crv: text("crv"),
});

// Registered OAuth clients. Agents register through CIMD only, so a row is
// the client's fetched metadata document, keyed by its URL.
export const oauthClients = pgTable(
  "oauth_clients",
  {
    id: uuid("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    // Which discovery extension created the row ("cimd"); null = registered.
    clientDiscoveryId: text("client_discovery_id"),
    disabled: boolean("disabled").default(false),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    scopes: text("scopes").array(),
    clientCredentialsScopes: text("client_credentials_scopes")
      .array()
      .default(sql`'{}'`),
    userId: uuid("user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts").array(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").array().notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean(
      "backchannel_logout_session_required"
    ),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types").array(),
    responseTypes: text("response_types").array(),
    requirePKCE: boolean("require_pkce"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    metadata: jsonb("metadata"),
  },
  (t) => [index("oauth_clients_user_idx").on(t.userId)]
);

// Protected resources tokens can be issued for; mcp() seeds the MCP one.
export const oauthResources = pgTable("oauth_resources", {
  id: uuid("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean(
    "dpop_bound_access_tokens_required"
  ).default(false),
  disabled: boolean("disabled").default(false),
  createdAt: timestamp("created_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
  policyVersion: integer("policy_version").default(1),
  metadata: jsonb("metadata"),
});

// Which resources a client may request tokens for.
export const oauthClientResources = pgTable(
  "oauth_client_resources",
  {
    id: uuid("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, {
        name: "oauth_client_resources_client_id_fkey",
        onDelete: "cascade",
      }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => oauthResources.identifier, {
        name: "oauth_client_resources_resource_id_fkey",
        onDelete: "cascade",
      }),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("oauth_client_resources_client_resource_idx").on(
      t.clientId,
      t.resourceId
    ),
    index("oauth_client_resources_resource_idx").on(t.resourceId),
  ]
);

// Refresh tokens, in the plugin's storeTokens form. They rotate on every use; a
// replayed rotated token revokes the user's tokens for that client.
export const oauthRefreshTokens = pgTable(
  "oauth_refresh_tokens",
  {
    id: uuid("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, {
        name: "oauth_refresh_tokens_client_id_fkey",
        onDelete: "cascade",
      }),
    sessionId: uuid("session_id").references(() => sessions.id, {
      name: "oauth_refresh_tokens_session_id_fkey",
      onDelete: "set null",
    }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "oauth_refresh_tokens_user_id_fkey",
        onDelete: "cascade",
      }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    // When the token was revoked; null = live.
    revoked: timestamp("revoked", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: timestamp("rotation_replay_expires_at", {
      withTimezone: true,
    }),
    authTime: timestamp("auth_time", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (t) => [
    index("oauth_refresh_tokens_client_idx").on(t.clientId),
    index("oauth_refresh_tokens_session_idx").on(t.sessionId),
    index("oauth_refresh_tokens_user_idx").on(t.userId),
    index("oauth_refresh_tokens_authorization_code_idx").on(
      t.authorizationCodeId
    ),
  ]
);

// Opaque access tokens, in the plugin's storeTokens form.
export const oauthAccessTokens = pgTable(
  "oauth_access_tokens",
  {
    id: uuid("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, {
        name: "oauth_access_tokens_client_id_fkey",
        onDelete: "cascade",
      }),
    sessionId: uuid("session_id").references(() => sessions.id, {
      name: "oauth_access_tokens_session_id_fkey",
      onDelete: "set null",
    }),
    userId: uuid("user_id").references(() => users.id, {
      name: "oauth_access_tokens_user_id_fkey",
      onDelete: "cascade",
    }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    refreshId: uuid("refresh_id").references(() => oauthRefreshTokens.id, {
      name: "oauth_access_tokens_refresh_id_fkey",
      onDelete: "cascade",
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (t) => [
    index("oauth_access_tokens_client_idx").on(t.clientId),
    index("oauth_access_tokens_session_idx").on(t.sessionId),
    index("oauth_access_tokens_user_idx").on(t.userId),
    index("oauth_access_tokens_authorization_code_idx").on(
      t.authorizationCodeId
    ),
    index("oauth_access_tokens_refresh_idx").on(t.refreshId),
  ]
);

// A user's consent to a client's scopes; the grants list on the account
// page. Deleting one makes the next authorize ask again but does not revoke
// tokens already issued (lib/mcp revokes those itself).
export const oauthConsents = pgTable(
  "oauth_consents",
  {
    id: uuid("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, {
        name: "oauth_consents_client_id_fkey",
        onDelete: "cascade",
      }),
    userId: uuid("user_id").references(() => users.id, {
      name: "oauth_consents_user_id_fkey",
      onDelete: "cascade",
    }),
    referenceId: text("reference_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("oauth_consents_client_idx").on(t.clientId),
    index("oauth_consents_user_idx").on(t.userId),
  ]
);

// Seen private_key_jwt client assertions, for replay protection. The id is
// text, not uuid: the plugin derives it from the assertion's jti (base64url
// of a SHA-256 digest, since generateId is a custom function).
export const oauthClientAssertions = pgTable("oauth_client_assertions", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

// When a user's grant to an agent was last used, for the grants list. One
// row per user + client, bumped on MCP calls.
export const mcpGrantUsage = pgTable(
  "mcp_grant_usage",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.clientId] })]
);

// =========================
// Custom: invitations
// =========================

export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    email: text("email").notNull(),
    name: text("name").notNull(),
    // The global job role the user gets upon accepting the invitation, one of
    // lib/permissions ORG_ROLES (validated in server/services/users.ts).
    role: text("role").notNull().default("staff"),
    // token is a separate random secret used in the invite URL — keep as text.
    token: text("token").notNull().unique(),
    invitedById: uuid("invited_by_id").references(() => users.id, {
      onDelete: "set null",
    }),
    expiresAt: timestamp("expires_at").notNull(),
    acceptedAt: timestamp("accepted_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    // inviteUser looks up existing invites by email before issuing a new one.
    index("invitations_email_idx").on(t.email),
  ]
);

// =========================
// Custom: S3 storage connections
// =========================

// User-configured S3-compatible endpoints browsed by the storage explorer.
// Distinct from the single env-configured bucket in lib/storage.ts (KB
// attachments): those creds are ops-owned infra config, these are arbitrary
// targets an admin points the explorer at (Garage, real S3, SeaweedFS, Ceph…).
// Each one belongs to an environment (its application bucket); one without
// an environment is "unassigned" and admin-only. `secretKey` never crosses
// the server/client boundary.
export const s3Connections = pgTable(
  "s3_connections",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    name: text("name").notNull(),
    // The owning environment; set null when it is deleted, which leaves the
    // connection unassigned (admin-only) rather than deleting a bucket's
    // credentials with it.
    environmentId: uuid("environment_id").references(() => environments.id, {
      name: "s3_connections_environment_id_fkey",
      onDelete: "set null",
    }),
    endpoint: text("endpoint").notNull(),
    region: text("region").notNull().default("us-east-1"),
    bucket: text("bucket").notNull(),
    // The part of the bucket this connection is confined to: no leading "/",
    // ends in "/" (e.g. "team-a/"); null = the whole bucket.
    keyPrefix: text("key_prefix"),
    accessKeyId: text("access_key_id").notNull(),
    // Secret credential: an `enc:v1:` envelope (encryptSecret; legacy rows may
    // still hold plaintext, which decryptSecret passes through), stripped
    // before reaching the client.
    secretKey: text("secret_key").notNull(),
    // Path-style addressing (bucket in the URL path, not a virtual-host DNS
    // prefix). Required by Garage and most self-hosted S3; real AWS S3
    // tolerates it too, so it defaults on.
    forcePathStyle: boolean("force_path_style").notNull().default(true),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // FK index: lists an environment's connections; "on delete set null"
    // scans by environment.
    index("s3_connections_environment_idx").on(t.environmentId),
    check(
      "s3_connections_key_prefix_check",
      sql`${t.keyPrefix} IS NULL OR (${t.keyPrefix} <> '' AND left(${t.keyPrefix}, 1) <> '/' AND right(${t.keyPrefix}, 1) = '/')`
    ),
  ]
);

// =========================
// Jira integration
// =========================

// A Jira site Menara can talk to, managed by admins like `servers` and
// `s3Connections`. Workspace-level rather than per-project because one site
// hosts many Jira projects — a project points at a connection, it doesn't own
// credentials.
export const jiraConnections = pgTable("jira_connections", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  name: text("name").notNull(),
  // Site root, no trailing slash (e.g. https://acme.atlassian.net).
  baseUrl: text("base_url").notNull(),
  flavor: jiraFlavorEnum("flavor").notNull().default("cloud"),
  // Cloud: the account the API token belongs to (Basic auth username).
  // Data Center: null — a PAT is a Bearer token with no paired username.
  email: text("email"),
  // Encrypted at rest via lib/secrets.ts, stripped before any row reaches the
  // client (see SafeJiraConnection).
  apiToken: text("api_token").notNull(),
  // Random token embedded in the webhook URL path. Jira Cloud's system webhooks
  // cannot sign a request body, so an unguessable path compared in constant
  // time is the available guard — and the receiver re-fetches the issue from
  // the API rather than trusting the delivered payload.
  webhookSecret: text("webhook_secret").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Binds one Menara project to one Jira project. Primary-keyed on `projectId`:
// a project mirrors at most one Jira project, which keeps "where does this
// issue come from" a single lookup with no ambiguity.
export const jiraProjectLinks = pgTable(
  "jira_project_links",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projects.id, {
        name: "jira_project_links_project_id_fkey",
        onDelete: "cascade",
      }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => jiraConnections.id, {
        name: "jira_project_links_connection_id_fkey",
        onDelete: "cascade",
      }),
    // Remote project key ("CMEM"). Unrelated to projects.key — a project may
    // mirror a Jira project with a different prefix.
    jiraProjectKey: text("jira_project_key").notNull(),
    // Extra JQL AND-ed onto every sweep (e.g. `labels = menara`), so a team can
    // mirror a slice of a large Jira project instead of all of it.
    jqlFilter: text("jql_filter"),
    enabled: boolean("enabled").notNull().default(true),
    // Off by default: pull-only. On = the small allowlist of fields in
    // lib/jira/push.ts is written back when a Menara user edits an issue.
    pushEnabled: boolean("push_enabled").notNull().default(false),
    // Per-link overrides layered on the defaults in lib/jira/mapping.ts. Jira
    // workflows differ per project, but not enough to justify a mapping table
    // and an editor — a jsonb patch keeps it one column.
    mappingOverrides: jsonb("mapping_overrides").$type<JiraMappingOverrides>(),
    // Per-link remote status -> Menara status, keyed by Jira status id.
    // null = no map configured, fall back to mappingOverrides/defaults.
    statusMap: jsonb("status_map").$type<JiraStatusMapEntry[]>(),
    // High-water mark: the greatest remote `updated` we have applied. The next
    // sweep queries `updated >= lastSyncAt - overlap` (see lib/jira/sync.ts).
    lastSyncAt: timestamp("last_sync_at"),
    lastSyncStatus: jiraSyncStatusEnum("last_sync_status"),
    lastSyncError: text("last_sync_error"),
    // The changelog backfill (lib/jira/changelog-backfill.ts) walks the
    // project's mirrored issues by id: the last issue it finished, so a run
    // that failed resumes after it. null = start from the first issue.
    changelogBackfillCursor: uuid("changelog_backfill_cursor"),
    // When the backfill last finished; null = never, which is what starts it
    // after the next sweep.
    changelogBackfilledAt: timestamp("changelog_backfilled_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // Two Menara projects mirroring the same Jira project would fight over the
    // same remote issues (which are globally unique by `jiraIssueId`).
    uniqueIndex("jira_links_connection_key_idx").on(
      t.connectionId,
      t.jiraProjectKey
    ),
    // The sweep scheduler walks every enabled link.
    index("jira_links_connection_idx").on(t.connectionId),
  ]
);

// =========================
// Cloudflare Tunnel subdomains
// =========================

// A Cloudflare DNS zone Menara may publish hostnames in, managed by admins
// like `servers`, `s3Connections`, and `jiraConnections`.
//
// The credential is held per zone rather than per tunnel because that is the
// shape of the authority it grants: a `Zone:DNS:Edit` token covers every record
// in one zone, whichever tunnel a hostname ends up on. Copying it onto each
// tunnel row would duplicate one secret and make rotation an N-row edit.
export const cloudflareZones = pgTable("cloudflare_zones", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  // The apex domain, e.g. "example.net". Hostnames are formed as
  // `<label>.<name>`, and Menara refuses anything that isn't under a zone
  // registered here.
  name: text("name").notNull().unique("cloudflare_zones_name_unique"),
  // Cloudflare's own zone identifier, taken from the dashboard overview.
  zoneId: text("zone_id").notNull(),
  // API token, encrypted at rest via lib/secrets.ts and stripped before any row
  // reaches the client (see SafeCloudflareZone).
  //
  // Scope it to `Zone:DNS:Edit` on THIS ZONE ONLY. That is everything Menara
  // does with it, and it deliberately excludes creating or deleting tunnels —
  // which is why tunnel creation is not a feature here and stays a manual,
  // audited step performed with the account-wide origin certificate.
  apiToken: text("api_token"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// A locally-managed `cloudflared` tunnel Menara can edit the ingress of.
//
// Note what is NOT here: the routes. The tunnel's `config.yml` on the server is
// the source of truth for its ingress table, and this row only records where to
// find it. Mirroring routes into Postgres would create a second source of truth
// for the same fact — and a stale route table is how orphaned hostnames and
// silent 1016s happen. Routes are read by parsing the file (lib/tunnels/remote).
export const tunnels = pgTable(
  "tunnels",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    // restrict: a zone still publishing hostnames can't be deleted out from
    // under the tunnels that depend on its credential.
    zoneId: uuid("zone_id")
      .notNull()
      .references(() => cloudflareZones.id, {
        name: "tunnels_zone_id_cloudflare_zones_id_fk",
        onDelete: "restrict",
      }),
    // The host the tunnel's stack and container live on. Menara reaches it
    // with this server's existing SSH credentials.
    serverId: uuid("server_id")
      .notNull()
      .references(() => servers.id, {
        name: "tunnels_server_id_servers_id_fk",
        onDelete: "restrict",
      }),
    // Human label, matching what `cloudflared tunnel list` shows (e.g.
    // "apps-tunnel"). Display only — never used to address the tunnel, because
    // resolving a name needs the origin certificate that isn't kept on the host.
    name: text("name").notNull(),
    // The tunnel's UUID. This is what a hostname's CNAME points at, as
    // `<tunnelId>.cfargotunnel.com`, and it is the `tunnel:` key of config.yml.
    tunnelId: text("tunnel_id").notNull(),
    // Directory holding the stack's compose file; also the working directory
    // the apply step runs `docker compose up -d` in.
    stackDir: text("stack_dir").notNull(),
    // Config location relative to `stackDir`. Kept configurable rather than
    // assumed: it is a bind-mount source the stack author chose.
    configPath: text("config_path").notNull().default("cloudflared/config.yml"),
    // The running container, used for the post-apply health check and for
    // reading which Docker networks the tunnel can currently reach.
    containerName: text("container_name").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // One row per tunnel per host. Two rows for the same tunnel would let two
    // stack directories claim the same ingress table.
    uniqueIndex("tunnels_server_tunnel_idx").on(t.serverId, t.tunnelId),
    // The zone page lists its tunnels; the delete-guard scans by zone.
    index("tunnels_zone_idx").on(t.zoneId),
    index("tunnels_server_idx").on(t.serverId),
  ]
);

// The Cloudflare account Menara manages remotely-managed tunnels, Access
// apps and DNS records in. One token covers all of it (Tunnel: Edit, Access
// Apps and Policies: Edit, Access IdPs: Read, DNS: Edit on the zone), so it is
// held once per account. Encrypted at rest and never sent to the client.
export const cloudflareAccounts = pgTable("cloudflare_accounts", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  accountId: text("account_id").notNull().unique(),
  name: text("name").notNull(),
  apiToken: text("api_token").notNull(),
  // The identity provider the Access apps Menara creates allow.
  accessIdpId: text("access_idp_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// A remotely-managed tunnel running on a server; its ingress is edited through
// the Cloudflare API. One per server.
export const remoteTunnels = pgTable(
  "remote_tunnels",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    accountId: uuid("account_id")
      .notNull()
      .references(() => cloudflareAccounts.id, {
        name: "remote_tunnels_account_id_fkey",
        onDelete: "restrict",
      }),
    serverId: uuid("server_id")
      .notNull()
      .references(() => servers.id, {
        name: "remote_tunnels_server_id_fkey",
        onDelete: "restrict",
      }),
    tunnelId: text("tunnel_id").notNull(),
    name: text("name").notNull(),
    // Where cloudflared reaches the environment's entry port from.
    originHost: text("origin_host").notNull().default("localhost"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("remote_tunnels_account_tunnel_idx").on(
      t.accountId,
      t.tunnelId
    ),
    // One remote tunnel per server; also serves the server FK restrict check.
    uniqueIndex("remote_tunnels_server_idx").on(t.serverId),
  ]
);

// The public domain of an environment (at most one, hence the environment as
// key). access_app_id and dns_record_id are written by the provisioning steps.
export const environmentDomains = pgTable(
  "environment_domains",
  {
    environmentId: uuid("environment_id")
      .primaryKey()
      .references(() => environments.id, {
        name: "environment_domains_environment_id_fkey",
        onDelete: "cascade",
      }),
    kind: domainKindEnum("kind").notNull(),
    hostname: text("hostname").notNull().unique(),
    // Tunnel domains only (see the check below).
    zoneId: uuid("zone_id").references(() => cloudflareZones.id, {
      name: "environment_domains_zone_id_fkey",
      onDelete: "restrict",
    }),
    remoteTunnelId: uuid("remote_tunnel_id").references(
      () => remoteTunnels.id,
      {
        name: "environment_domains_remote_tunnel_id_fkey",
        onDelete: "restrict",
      }
    ),
    accessPolicyId: text("access_policy_id"),
    accessAppId: text("access_app_id"),
    dnsRecordId: text("dns_record_id"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "environment_domains_tunnel_refs",
      sql`${t.kind} <> 'tunnel' OR (${t.zoneId} IS NOT NULL AND ${t.remoteTunnelId} IS NOT NULL)`
    ),
    index("environment_domains_zone_idx").on(t.zoneId),
    index("environment_domains_remote_tunnel_idx").on(t.remoteTunnelId),
  ]
);

// =========================
// Team Knowledge Base
// =========================

// Postgres `tsvector` has no first-class Drizzle column type. This custom type
// maps it so the generated FTS column and its GIN index live in the schema and
// migrations rather than hand-written SQL drift.
const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

// What a document is, so BA specs/requirements read distinctly from plain notes
// and runbooks. `doc` is the neutral default; `spec`/`requirement` carry the BA
// artifacts (acceptance criteria live as a markdown checklist in the body).
export const knowledgeDocTypeEnum = pgEnum("knowledge_doc_type", [
  "doc",
  "runbook",
  "spec",
  "requirement",
]);

// Top-level grouping for documents (e.g. "Runbooks", "Onboarding"). Managing
// collections is admin-only; documents inside are member-editable. A collection
// may be visible to selected org roles only (visible_to_roles).
export const knowledgeCollections = pgTable("knowledge_collections", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  name: text("name").notNull(),
  // lucide-react icon name, rendered in the tree. Null falls back to a default.
  icon: text("icon"),
  description: text("description"),
  // Sibling ordering among collections via a fractional-index rank string —
  // inserting between two ranks never renumbers neighbors. The column is
  // C-collated (see migration) so byte order matches the rank alphabet.
  rank: text("rank").notNull(),
  // Org roles (ORG_ROLES) that may read this collection and its documents.
  // Empty = every role with knowledge:read; knowledge:manage always sees it.
  // Unknown stored values grant nothing (lib/knowledge#visibleCollections).
  visibleToRoles: text("visible_to_roles").array().notNull().default(sql`'{}'`),
  createdById: uuid("created_by_id").references(() => users.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const knowledgeDocuments = pgTable(
  "knowledge_documents",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    collectionId: uuid("collection_id")
      .notNull()
      .references(() => knowledgeCollections.id, { onDelete: "cascade" }),
    // Self-reference builds the nesting tree. set null (not cascade) so deleting
    // a parent re-parents children to the collection root instead of nuking the
    // whole subtree — the actions layer decides reparent vs cascade explicitly.
    parentId: uuid("parent_id").references(
      (): AnyPgColumn => knowledgeDocuments.id,
      {
        onDelete: "set null",
      }
    ),
    title: text("title").notNull(),
    docType: knowledgeDocTypeEnum("doc_type").notNull().default("doc"),
    // URL-friendly identifier, unique within a collection. Routed as
    // /knowledge/<slug>.
    slug: text("slug").notNull(),
    // Markdown source of truth — portable, diffable, vendor-neutral. TipTap is
    // only the editing surface; persistence is plain markdown.
    content: text("content").notNull().default(""),
    // Plain-text projection of `content`, computed in the actions layer. Feeds
    // the generated search vector; keeps markdown punctuation out of the index.
    contentText: text("content_text").notNull().default(""),
    // Generated full-text vector: title weighted 'A', body 'B'. STORED so the
    // GIN index covers it without a trigger. Recomputed by Postgres on write.
    searchVector: tsvector("search_vector").generatedAlwaysAs(
      (): SQL =>
        sql`setweight(to_tsvector('simple', coalesce(${knowledgeDocuments.title}, '')), 'A') || setweight(to_tsvector('simple', coalesce(${knowledgeDocuments.contentText}, '')), 'B')`
    ),
    // Sibling ordering within the same parent via a fractional-index rank
    // string (C-collated, see migration) — insert-between never renumbers.
    rank: text("rank").notNull(),
    // Optimistic-concurrency token. Bumped on every title/content write; the
    // update action guards on the version the editor loaded so two concurrent
    // edits can't silently overwrite each other (the loser is told to reload).
    version: integer("version").notNull().default(0),
    // Null = draft (author/admin-only visibility); set on publish.
    publishedAt: timestamp("published_at"),
    // Optional link to a project so a runbook can surface in project context.
    // set null: the doc outlives the project (standalone KB is primary).
    projectId: uuid("project_id").references(() => projects.id, {
      name: "knowledge_documents_project_id_projects_id_fk",
      onDelete: "set null",
    }),
    createdById: uuid("created_by_id").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedById: uuid("updated_by_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // Tree render reads a collection's docs ordered by (parent, rank).
    index("knowledge_documents_tree_idx").on(
      t.collectionId,
      t.parentId,
      t.rank
    ),
    // Routing resolves a doc by slug; globally unique so a `/knowledge/<slug>`
    // link in a body resolves to exactly one document (no cross-collection
    // ambiguity in the backlink graph).
    uniqueIndex("knowledge_documents_slug_idx").on(t.slug),
    // FTS ranking scans the generated vector.
    index("knowledge_documents_search_idx").using("gin", t.searchVector),
    // Inbound-link / project-context lookups.
    index("knowledge_documents_project_idx").on(t.projectId),
  ]
);

// Append-only history. Every update snapshots the PRIOR markdown before the
// write (in a transaction) so any revision can be restored.
export const knowledgeRevisions = pgTable(
  "knowledge_revisions",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    documentId: uuid("document_id")
      .notNull()
      .references(() => knowledgeDocuments.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    content: text("content").notNull(),
    editedById: uuid("edited_by_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    // History page lists a document's revisions newest-first.
    index("knowledge_revisions_document_idx").on(
      t.documentId,
      t.createdAt.desc()
    ),
  ]
);

// Backlink graph: an edge per internal /knowledge link found in a doc's body.
// Rebuilt on every save. PK is the pair so re-saving is an idempotent upsert.
export const knowledgeLinks = pgTable(
  "knowledge_links",
  {
    fromDocumentId: uuid("from_document_id")
      .notNull()
      .references(() => knowledgeDocuments.id, { onDelete: "cascade" }),
    toDocumentId: uuid("to_document_id")
      .notNull()
      .references(() => knowledgeDocuments.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.fromDocumentId, t.toDocumentId] }),
    // "Referenced by" panel queries inbound edges.
    index("knowledge_links_to_idx").on(t.toDocumentId),
  ]
);

// Image/file attachments uploaded from the editor. Bytes live in object storage
// (Garage); this row is the metadata + the stable id the markdown body links to
// via /api/knowledge/asset/<id>. The markdown body is the single source of truth
// for which asset a document references (same as backlinks), so there is no
// document_id FK to keep in sync. No automatic GC yet: unreferenced uploads
// accumulate slowly — when it matters, prune out-of-band by extracting the asset
// ids from every document body (mirror extractLinkedSlugs) and deleting rows no
// body references, rather than maintaining a mutable FK.
export const knowledgeAttachments = pgTable("knowledge_attachments", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  // Object key in the bucket, e.g. "kb/<uuid>.webp". Server-generated; never
  // user input, so no path-traversal surface.
  storageKey: text("storage_key").notNull(),
  mime: text("mime").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  uploadedById: uuid("uploaded_by_id").references(() => users.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type KnowledgeCollection = InferSelectModel<typeof knowledgeCollections>;
/**
 * A collection as the sidebar receives it: everyone gets `restricted` (shown
 * as a lock), only viewers with knowledge:manage also get the role list.
 */
export type KnowledgeCollectionView = Omit<
  KnowledgeCollection,
  "visibleToRoles"
> & { restricted: boolean; visibleToRoles?: string[] };
export type NewKnowledgeCollection = InferInsertModel<
  typeof knowledgeCollections
>;

export type KnowledgeDocument = InferSelectModel<typeof knowledgeDocuments>;
export type NewKnowledgeDocument = InferInsertModel<typeof knowledgeDocuments>;

export type KnowledgeRevision = InferSelectModel<typeof knowledgeRevisions>;
export type NewKnowledgeRevision = InferInsertModel<typeof knowledgeRevisions>;

export type KnowledgeAttachment = InferSelectModel<typeof knowledgeAttachments>;
export type NewKnowledgeAttachment = InferInsertModel<
  typeof knowledgeAttachments
>;

// A document plus its author display names and resolved relations, as shown in
// the reader. Credential-free already — KB has no secrets.
export type KnowledgeDocumentWithMeta = KnowledgeDocument & {
  collection: Pick<KnowledgeCollection, "id" | "name" | "icon">;
  createdBy: Pick<User, "id" | "name"> | null;
  updatedBy: Pick<User, "id" | "name" | "image"> | null;
};

// Lightweight node for the navigation tree — no body, no FTS columns.
export type KnowledgeTreeNode = Pick<
  KnowledgeDocument,
  "id" | "collectionId" | "parentId" | "title" | "slug" | "rank" | "docType"
> & { publishedAt: Date | null };

export type Server = InferSelectModel<typeof servers>;
export type ProxmoxConnection = InferSelectModel<typeof proxmoxConnections>;
export type ProxmoxGuest = InferSelectModel<typeof proxmoxGuests>;
export type NewServer = InferInsertModel<typeof servers>;

// The logical project (parent). Deployment-level data lives on `Environment`.
export type Project = InferSelectModel<typeof projects>;
export type ProjectGroup = InferSelectModel<typeof projectGroups>;
export type NewProject = InferInsertModel<typeof projects>;

export type ProjectMember = InferSelectModel<typeof projectMembers>;
export type NewProjectMember = InferInsertModel<typeof projectMembers>;
export type ProjectApp = InferSelectModel<typeof projectApps>;
export type ProjectComponentBranch = InferSelectModel<
  typeof projectComponentBranches
>;

export type Issue = InferSelectModel<typeof issues>;
export type NewIssue = InferInsertModel<typeof issues>;

export type Milestone = InferSelectModel<typeof milestones>;
export type NewMilestone = InferInsertModel<typeof milestones>;

export type IssueAttachment = InferSelectModel<typeof issueAttachments>;
export type NewIssueAttachment = InferInsertModel<typeof issueAttachments>;

export type Notification = InferSelectModel<typeof notifications>;
export type NewNotification = InferInsertModel<typeof notifications>;

export type ActivityEvent = InferSelectModel<typeof activityLog>;
export type NewActivityEvent = InferInsertModel<typeof activityLog>;

export type IssueComment = InferSelectModel<typeof issueComments>;
export type NewIssueComment = InferInsertModel<typeof issueComments>;

export type Label = InferSelectModel<typeof labels>;
export type NewLabel = InferInsertModel<typeof labels>;

export type SavedView = InferSelectModel<typeof savedViews>;
export type NewSavedView = InferInsertModel<typeof savedViews>;
// The lightweight label shape attached to issues in list/detail payloads.
export type LabelLite = Pick<Label, "id" | "name" | "color">;

// A concrete deployment. Was historically called "Project" — now `Environment`.
export type Environment = InferSelectModel<typeof environments>;
export type NewEnvironment = InferInsertModel<typeof environments>;

export type EnvironmentService = InferSelectModel<typeof environmentServices>;
export type NewEnvironmentService = InferInsertModel<
  typeof environmentServices
>;

export type EnvironmentMailpit = InferSelectModel<typeof environmentMailpit>;

// A service row with its server record resolved. Consumers pick a service by
// role via lib/services#getServiceConfig.
export type ServiceWithServer = EnvironmentService & { server: Server };

// An environment's owner as views show it: `banned` drives the "Deactivated"
// marker for an offboarded owner, who stays linked.
export type EnvironmentOwner = Pick<User, "id" | "name" | "image" | "banned">;

export type EnvironmentWithServers = Environment & {
  services: ServiceWithServer[];
  owner: EnvironmentOwner | null;
};

// List-level projection: an environment plus the two db-service fields list
// views actually render (the engine badge and the database name). Joined from
// the `db` service in the list query so grids/switchers never need a per-row
// service fetch. Credential-free — safe for client components.
export type EnvironmentSummary = Environment &
  Pick<EnvironmentService, "dbType" | "dbName">;

// A summary plus its resolved owner, for the project grids that show it.
export type EnvironmentSummaryWithOwner = EnvironmentSummary & {
  owner: EnvironmentOwner | null;
};

// An environment summary plus its owning project's issue key, for readable-URL
// link builders (/[key]/[slug]/…), whether a Mailpit is connected (drives the
// sidebar's Mail entry), and when the current user last opened it (null when
// never; picks the landing environment when switching project). Credential-free.
export type EnvironmentListItem = EnvironmentSummary & {
  key: string;
  hasMailpit: boolean;
  // An environment_storage row exists (drives the sidebar's Storage entry).
  hasStorage: boolean;
  // Roles of the services the environment has (backend always; db and
  // frontend optional). Drives which sidebar sections are shown.
  serviceRoles: ("db" | "backend" | "frontend")[];
  // The project has legacy jar/static components or releases (drives the
  // sidebar's Releases entry).
  projectReleasable: boolean;
  lastAccessedAt: Date | null;
};

// Credential-free projections handed to the client. SSH passwords, the DB admin
// password, and the mock-time API key must never cross the server/client
// boundary (RSC payloads are visible in the browser). Server code loads the
// full `EnvironmentWithServers` via lib/projects#loadEnvironmentWithServers;
// anything passed to a client component must be sanitized to these shapes first.
// A server seen through another object (lib/server-view#toSafeServer): no
// password, nothing about how Menara signs in, and not the Proxmox sync's DNS
// lookup of its host.
export type SafeServer = Omit<
  Server,
  | "password"
  | "hostKeyType"
  | "hostKey"
  | "hostKeyFingerprint"
  | "hostKeyPinnedAt"
  | "hostKeyOfferedType"
  | "hostKeyOffered"
  | "hostKeyOfferedFingerprint"
  | "sshKeyId"
  | "sshFrom"
  | "keyError"
  | "resolvedAddresses"
  | "resolvedAt"
>;

// A service stripped of its secrets, with presence flags so edit forms can show
// a "leave blank to keep" affordance and validate per-engine password
// requirements without ever receiving the secret.
export type SafeServiceWithServer = Omit<
  EnvironmentService,
  | "dbPassword"
  | "mockTimeApiKey"
  | "assistantDbPassword"
  | "dbClientPassword"
  | "dbClientDataPassword"
> & {
  server: SafeServer;
  hasDbPassword: boolean;
  hasMockTimeApiKey: boolean;
};

export type SafeEnvironmentWithServers = Environment & {
  services: SafeServiceWithServer[];
  owner: EnvironmentOwner | null;
};

export type Run = InferSelectModel<typeof runs>;

export type CiConnection = InferSelectModel<typeof ciConnections>;
export type App = InferSelectModel<typeof apps>;
export type AppComponent = InferSelectModel<typeof appComponents>;
export type DeployTarget = InferSelectModel<typeof deployTargets>;
export type AppVariableTemplate = InferSelectModel<typeof appVariableTemplates>;
export type ServiceVariableTemplate = InferSelectModel<
  typeof serviceVariableTemplates
>;
export type ProjectService = InferSelectModel<typeof projectServices>;
export type EnvironmentVariable = InferSelectModel<typeof environmentVariables>;
export type DeployTargetKind = (typeof deployTargetKindEnum.enumValues)[number];
export type VariableKind = (typeof variableKindEnum.enumValues)[number];
export type NewDeployTarget = InferInsertModel<typeof deployTargets>;
export type Build = InferSelectModel<typeof builds>;
export type DatabaseHost = InferSelectModel<typeof databaseHosts>;
export type NewDatabaseHost = InferInsertModel<typeof databaseHosts>;
export type ProvisioningStep = InferSelectModel<typeof provisioningSteps>;
export type NewProvisioningStep = InferInsertModel<typeof provisioningSteps>;
export type EnvironmentDeployLock = InferSelectModel<
  typeof environmentDeployLocks
>;
export type Deployment = InferSelectModel<typeof deployments>;
export type NewRun = InferInsertModel<typeof runs>;

export type User = InferSelectModel<typeof users>;
export type NewUser = InferInsertModel<typeof users>;

export type Passkey = InferSelectModel<typeof passkeys>;

export type Invitation = InferSelectModel<typeof invitations>;
export type NewInvitation = InferInsertModel<typeof invitations>;

export type S3Connection = InferSelectModel<typeof s3Connections>;
export type NewS3Connection = InferInsertModel<typeof s3Connections>;

export type EnvironmentStorage = InferSelectModel<typeof environmentStorage>;
export type NewEnvironmentStorage = InferInsertModel<typeof environmentStorage>;
// Credential-free projection handed to the client: `secretKey` never crosses
// the server/client boundary; `hasSecret` lets the form show a "leave blank
// to keep" affordance without receiving it. `isBackupDestination` marks a
// storage reaching into the instance backup destination, a restricted target
// (lib/restricted-targets).
export type SafeEnvironmentStorage = Omit<EnvironmentStorage, "secretKey"> & {
  hasSecret: boolean;
  isBackupDestination: boolean;
};

export type IssueStatus = (typeof issueStatusEnum.enumValues)[number];
export type IssueType = (typeof issueTypeEnum.enumValues)[number];
export type IssuePriority = (typeof issuePriorityEnum.enumValues)[number];

export type JiraConnection = InferSelectModel<typeof jiraConnections>;
export type NewJiraConnection = InferInsertModel<typeof jiraConnections>;

export type JiraProjectLink = InferSelectModel<typeof jiraProjectLinks>;
export type NewJiraProjectLink = InferInsertModel<typeof jiraProjectLinks>;

/**
 * One row of a link's status map: a remote Jira status (identified by its
 * stable id; name/category are display snapshots) and the Menara status it
 * maps to. `isDefault` marks the row that is the push target for its Menara status
 * (the Jira status a transition aims at when only a Menara status is chosen).
 */
export type JiraStatusMapEntry = {
  id: string;
  name: string;
  category: string;
  status: IssueStatus;
  isDefault: boolean;
};

/**
 * Per-link overrides layered on the defaults in lib/jira/mapping.ts.
 *
 * `status` is keyed by the remote status NAME (lowercased) rather than its
 * category, because the whole reason to override is a workflow whose names
 * carry meaning the three Jira categories flatten away — "Ready for QA" and
 * "In Progress" are both `indeterminate`, but only one of them is `resolved`
 * here. `type`/`priority` are keyed by remote name for the same reason.
 */
export type JiraMappingOverrides = {
  status?: Record<string, IssueStatus>;
  type?: Record<string, IssueType>;
  priority?: Record<string, IssuePriority>;
};

// Credential-free projection handed to the client. Neither `apiToken` (a live
// Jira credential) nor `webhookSecret` (which authenticates inbound deliveries)
// may cross the server/client boundary — RSC payloads are readable in the
// browser. `hasToken` lets the edit form offer "leave blank to keep".
export type SafeJiraConnection = Omit<
  JiraConnection,
  "apiToken" | "webhookSecret"
> & { hasToken: boolean };

// A project's link plus the connection fields the settings card renders.
export type JiraLinkWithConnection = JiraProjectLink & {
  connection: Pick<JiraConnection, "id" | "name" | "baseUrl">;
};

export type CloudflareAccount = InferSelectModel<typeof cloudflareAccounts>;
export type CloudflareZone = InferSelectModel<typeof cloudflareZones>;
export type RemoteTunnel = InferSelectModel<typeof remoteTunnels>;
export type EnvironmentDomain = InferSelectModel<typeof environmentDomains>;
export type NewCloudflareZone = InferInsertModel<typeof cloudflareZones>;

// Credential-free projection handed to the client, mirroring SafeJiraConnection.
// `hasToken` lets the edit form offer "leave blank to keep the current token".
export type SafeCloudflareZone = Omit<CloudflareZone, "apiToken"> & {
  hasToken: boolean;
};

export type Tunnel = InferSelectModel<typeof tunnels>;
export type NewTunnel = InferInsertModel<typeof tunnels>;

// A tunnel plus the parent rows every tunnel view needs to render: which host
// it runs on and which zone its hostnames live in.
export type TunnelWithContext = Tunnel & {
  server: SafeServer;
  zone: Pick<CloudflareZone, "id" | "name" | "zoneId">;
};

// =========================
// Instance settings and backup history
// =========================

// The instance's own settings: a single row, id = 1 (seeded by the migration).
export const instanceSettings = pgTable(
  "instance_settings",
  {
    id: integer("id").primaryKey().default(1),
    // Where instance backups went before the backup destination got its own
    // credentials (backupS3*); the migration copied the chosen connection
    // into them. Superseded; kept until a later release drops it.
    backupDestinationId: uuid("backup_destination_id").references(
      () => s3Connections.id,
      { onDelete: "set null" }
    ),
    // The backup destination: the S3 bucket instance backups and archives of
    // deleted environments go to. All null = none, backups stay local; the
    // required fields are set together (complete check). Not an environment's
    // connection, so it is never browsable from an environment.
    backupS3Endpoint: text("backup_s3_endpoint"),
    backupS3Region: text("backup_s3_region"),
    backupS3Bucket: text("backup_s3_bucket"),
    backupS3AccessKeyId: text("backup_s3_access_key_id"),
    // Ciphertext (encryptSecret), as s3_connections.secret_key; the backfill
    // copied that column verbatim, so decryptSecret reads it either way.
    backupS3SecretKey: text("backup_s3_secret_key"),
    backupS3ForcePathStyle: boolean("backup_s3_force_path_style")
      .notNull()
      .default(true),
    // Normalized like s3_connections.key_prefix; null = the bucket root.
    backupS3KeyPrefix: text("backup_s3_key_prefix"),
    // HH:MM in the instance time zone.
    backupTime: text("backup_time").notNull().default("02:30"),
    backupKeepDaily: integer("backup_keep_daily").notNull().default(14),
    backupKeepWeekly: integer("backup_keep_weekly").notNull().default(8),
    // sha256(SECRETS_KEY) truncated to 16 hex chars; never the key itself.
    secretsKeyFingerprint: text("secrets_key_fingerprint"),
    updateChannel: text("update_channel", { enum: ["stable", "beta"] })
      .notNull()
      .default("stable"),
    autoUpdate: boolean("auto_update").notNull().default(false),
    // HH:MM in the instance time zone.
    autoUpdateWindow: text("auto_update_window").notNull().default("03:00"),
    // Code assistant. The API keys are stored as ciphertext (encryptSecret).
    assistantEnabled: boolean("assistant_enabled").notNull().default(false),
    // Superseded by assistantApiKey (copied by the migration); kept unused
    // until a later release drops it.
    legacyApiKey: text("anthropic_api_key"),
    // null = not configured yet.
    assistantProvider: text("assistant_provider", {
      enum: ["anthropic", "openai", "google", "openai-compatible"],
    }),
    assistantApiKey: text("assistant_api_key"),
    // Required for openai-compatible; overrides the endpoint for the others.
    assistantBaseUrl: text("assistant_base_url"),
    assistantModel: text("assistant_model"),
    // USD per million tokens, for the configured model.
    assistantPriceInput: numeric("assistant_price_input", {
      precision: 12,
      scale: 6,
    }),
    assistantPriceOutput: numeric("assistant_price_output", {
      precision: 12,
      scale: 6,
    }),
    assistantPriceCacheRead: numeric("assistant_price_cache_read", {
      precision: 12,
      scale: 6,
    }),
    assistantPriceCacheWrite: numeric("assistant_price_cache_write", {
      precision: 12,
      scale: 6,
    }),
    assistantEffort: text("assistant_effort").notNull().default("medium"),
    // Per-user daily spend cap in USD (quota day in APP_TIMEZONE).
    assistantDailyCapUsd: numeric("assistant_daily_cap_usd", {
      precision: 8,
      scale: 2,
    })
      .notNull()
      .default("1.50"),
    // What the assistant is told about the organization (at most 4000
    // characters); null = a generic description.
    assistantOrgContext: text("assistant_org_context"),
    // Instance branding (lib/instance-branding.ts). All null = the defaults;
    // seeded once from APP_NAME / COMPANY_NAME / BRAND at first boot.
    brandName: text("brand_name"),
    brandCompany: text("brand_company"),
    // Read through isAccent; no database check, like users.accent_color.
    brandAccent: text("brand_accent").$type<AccentColor>(),
    // Last branding write; null = never written (and so seedable).
    brandUpdatedAt: timestamp("brand_updated_at", { withTimezone: true }),
    // The MCP server (/api/mcp) for AI agents. Off until an admin turns it
    // on; off also stops calls made with tokens issued before.
    mcpEnabled: boolean("mcp_enabled").notNull().default(false),
    // The instance's VAPID key pair for Web Push (lib/push/vapid.ts),
    // generated on first use; both null = not generated yet. base64url; the
    // private key is ciphertext (encryptSecret).
    vapidPublicKey: text("vapid_public_key"),
    vapidPrivateKey: text("vapid_private_key"),
  },
  (t) => [
    check("instance_settings_singleton", sql`${t.id} = 1`),
    check(
      "instance_settings_vapid_complete_check",
      sql`num_nonnulls(${t.vapidPublicKey}, ${t.vapidPrivateKey}) in (0, 2)`
    ),
    check(
      "instance_settings_backup_s3_complete_check",
      sql`num_nonnulls(${t.backupS3Endpoint}, ${t.backupS3Region}, ${t.backupS3Bucket}, ${t.backupS3AccessKeyId}, ${t.backupS3SecretKey}) in (0, 5)`
    ),
    check(
      "instance_settings_backup_s3_key_prefix_check",
      sql`${t.backupS3KeyPrefix} IS NULL OR (${t.backupS3KeyPrefix} <> '' AND left(${t.backupS3KeyPrefix}, 1) <> '/' AND right(${t.backupS3KeyPrefix}, 1) = '/')`
    ),
    check(
      "instance_settings_update_channel_check",
      sql`${t.updateChannel} in ('stable', 'beta')`
    ),
    check(
      "instance_settings_assistant_provider_check",
      sql`${t.assistantProvider} in ('anthropic', 'openai', 'google', 'openai-compatible')`
    ),
  ]
);

export const instanceBackupStatusEnum = pgEnum("instance_backup_status", [
  "running",
  "succeeded",
  "failed",
]);

export const instanceBackupTriggerEnum = pgEnum("instance_backup_trigger", [
  "schedule",
  "manual",
  "update",
  "restore",
]);

export const instanceBackups = pgTable(
  "instance_backups",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    startedAt: timestamp("started_at").notNull().defaultNow(),
    finishedAt: timestamp("finished_at"),
    status: instanceBackupStatusEnum("status").notNull().default("running"),
    trigger: instanceBackupTriggerEnum("trigger").notNull(),
    // MENARA_VERSION the backup was taken from.
    version: text("version").notNull(),
    location: text("location", { enum: ["s3", "local"] }).notNull(),
    objectKey: text("object_key"),
    // Where an `s3` run was written (the destination as it was then):
    // objectKey is relative to s3KeyPrefix (null = the bucket root). Null on
    // `local` runs, and on `s3` rows whose destination was never recorded.
    s3Endpoint: text("s3_endpoint"),
    s3Bucket: text("s3_bucket"),
    s3KeyPrefix: text("s3_key_prefix"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    // Stable code of the failure, never display prose.
    errorCode: text("error_code"),
    // When an admin dismissed the failure notice.
    acknowledgedAt: timestamp("acknowledged_at"),
  },
  (t) => [
    check(
      "instance_backups_location_check",
      sql`${t.location} in ('s3', 'local')`
    ),
    index("instance_backups_started_at_idx").on(t.startedAt),
  ]
);

/** One server's outcome in an SSH key job; `code` is a stable error code. */
export type SshKeyJobResult = {
  serverId: string;
  name: string;
  ok: boolean;
  code: string | null;
};

// "Move all servers to the key" and "Rotate the key" runs, newest last. At
// most one is open (not finished) at a time, across both kinds: a move-all
// during a rotation could install the old key.
export const sshKeyJobs = pgTable(
  "ssh_key_jobs",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    kind: text("kind", { enum: ["moveAll", "rotate"] }).notNull(),
    // The admin who asked for it: the actor of its activity entries.
    actorId: uuid("actor_id").references(() => users.id, {
      onDelete: "set null",
    }),
    requestedAt: timestamp("requested_at").notNull().defaultNow(),
    startedAt: timestamp("started_at"),
    finishedAt: timestamp("finished_at"),
    // Filled in server by server, so the page can show progress.
    results: jsonb("results").$type<SshKeyJobResult[]>().notNull().default([]),
    // Why the job itself stopped early (stable code); null when it ran out.
    errorCode: text("error_code"),
  },
  (t) => [
    check("ssh_key_jobs_kind_check", sql`${t.kind} in ('moveAll', 'rotate')`),
    uniqueIndex("ssh_key_jobs_one_open_idx")
      .on(sql`(true)`)
      .where(sql`finished_at is null`),
    index("ssh_key_jobs_requested_at_idx").on(t.requestedAt),
  ]
);

export const releaseStatusEnum = pgEnum("release_status", [
  "preparing",
  "ready",
  "failed",
]);

// A client release: the artifact of one successful jar/static deployment,
// copied into Menara's Garage and kept until an admin deletes it.
export const releases = pgTable(
  "releases",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    projectId: uuid("project_id")
      .notNull()
      // Restrict: a project delete must not orphan the release files in
      // Garage, so its releases are deleted first (removeProject refuses).
      .references(() => projects.id, {
        name: "releases_project_id_projects_id_fk",
        onDelete: "restrict",
      }),
    componentKey: text("component_key")
      .notNull()
      .references(() => appComponents.componentKey, {
        name: "releases_component_key_app_components_component_key_fk",
        onDelete: "restrict",
      }),
    environmentId: uuid("environment_id").references(() => environments.id, {
      name: "releases_environment_id_environments_id_fk",
      onDelete: "set null",
    }),
    // Snapshot: the environment may be torn down later.
    environmentName: text("environment_name").notNull(),
    deploymentId: uuid("deployment_id").references(() => deployments.id, {
      name: "releases_deployment_id_deployments_id_fk",
      onDelete: "set null",
    }),
    branch: text("branch").notNull(),
    tag: text("tag").notNull(),
    commitSha: text("commit_sha").notNull(),
    version: text("version").notNull(),
    notes: text("notes"),
    status: releaseStatusEnum("status").notNull().default("preparing"),
    error: text("error"),
    objectKey: text("object_key"),
    fileName: text("file_name"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    sha256: text("sha256"),
    // The environment whose runtime config.js the release carries (static
    // components with a config file only), and its name as a snapshot: the
    // environment may be deleted later, which keeps the release.
    configEnvironmentId: uuid("config_environment_id").references(
      () => environments.id,
      {
        name: "releases_config_environment_id_environments_id_fk",
        onDelete: "set null",
      }
    ),
    configEnvironmentName: text("config_environment_name"),
    createdBy: uuid("created_by").references(() => users.id, {
      name: "releases_created_by_users_id_fk",
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    readyAt: timestamp("ready_at"),
  },
  (t) => [
    uniqueIndex("releases_version_idx")
      .on(t.projectId, t.componentKey, t.version)
      .where(sql`status <> 'failed'`),
    index("releases_project_idx").on(t.projectId, t.createdAt),
  ]
);

export type Release = InferSelectModel<typeof releases>;
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

// The instance logo, one row per theme.
export const instanceBrandLogos = pgTable(
  "instance_brand_logos",
  {
    theme: text("theme").primaryKey(),
    bytes: bytea("bytes").notNull(),
    contentType: text("content_type").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "instance_brand_logos_theme_check",
      sql`${t.theme} in ('light', 'dark')`
    ),
    check(
      "instance_brand_logos_content_type_check",
      sql`${t.contentType} in ('image/svg+xml', 'image/png', 'image/webp')`
    ),
  ]
);

export type InstanceSettings = InferSelectModel<typeof instanceSettings>;
export type SshKeyJob = InferSelectModel<typeof sshKeyJobs>;
export type TeardownStep = InferSelectModel<typeof teardownSteps>;
export type EnvironmentArchive = InferSelectModel<typeof environmentArchives>;
export type InstanceBackup = InferSelectModel<typeof instanceBackups>;
export type NewInstanceBackup = InferInsertModel<typeof instanceBackups>;

// =========================
// Code assistant
// =========================

export const assistantMessageRoleEnum = pgEnum("assistant_message_role", [
  "user",
  "assistant",
]);

// awaiting_approval: the turn stopped at a tool call that needs the
// person's approval (lib/assistant/approval-turns.ts); a continuation turn
// (a new answer row) picks it up once every approval is decided.
export const assistantMessageStatusEnum = pgEnum("assistant_message_status", [
  "queued",
  "streaming",
  "done",
  "failed",
  "awaiting_approval",
]);

export const assistantRatingEnum = pgEnum("assistant_rating", ["up", "down"]);

export const assistantDraftKindEnum = pgEnum("assistant_draft_kind", [
  "brd",
  "jira",
]);

// One chat of a user. Each question carries its own context (on the user
// message); `projectId` is set only on Stage 2 conversations, which were
// bound to one project (set null when it is deleted: the conversation stays),
// and the environment fields are Stage 1 leftovers.
export const assistantConversations = pgTable(
  "assistant_conversations",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "assistant_conversations_user_id_users_id_fk",
        onDelete: "cascade",
      }),
    projectId: uuid("project_id").references(() => projects.id, {
      name: "assistant_conversations_project_id_projects_id_fk",
      onDelete: "set null",
    }),
    environmentId: uuid("environment_id").references(() => environments.id, {
      name: "assistant_conversations_environment_id_environments_id_fk",
      onDelete: "set null",
    }),
    // null for a project-level conversation.
    environmentName: text("environment_name"),
    title: text("title").notNull().default(""),
    // Where the title came from: the first question (default), the auto
    // title (lib/assistant/title.ts) or the user's rename, which the auto
    // title never overwrites.
    titleSource: text("title_source").notNull().default("first_message"),
    // Set while pinned; the Pinned section is ordered by it, newest first.
    pinnedAt: timestamp("pinned_at"),
    // A temporary chat: never listed, searched, pinned or auto-titled, and
    // deleted 24 h after its last activity (updated_at).
    temporary: boolean("temporary").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("assistant_conversations_user_updated_idx").on(
      t.userId,
      t.updatedAt.desc()
    ),
    // The hourly prune finds temporary chats by their last activity.
    index("assistant_conversations_temporary_updated_idx")
      .on(t.updatedAt)
      .where(sql`${t.temporary}`),
    check(
      "assistant_conversations_title_source_check",
      sql`${t.titleSource} in ('first_message', 'generated', 'user')`
    ),
  ]
);

export const assistantMessages = pgTable(
  "assistant_messages",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => assistantConversations.id, {
        name: "assistant_messages_conversation_id_conversations_fk",
        onDelete: "cascade",
      }),
    role: assistantMessageRoleEnum("role").notNull(),
    content: text("content").notNull().default(""),
    status: assistantMessageStatusEnum("status").notNull(),
    errorCode: text("error_code"),
    sources: jsonb("sources").$type<AssistantSource[]>(),
    // Assistant messages: the answer as ordered AI SDK UIMessage parts (step
    // text, tool calls with an input summary and result metadata only); null
    // on user messages and on answers written before parts existed, which
    // render from content.
    parts: jsonb("parts").$type<AssistantPart[]>(),
    // An answer awaiting approval: the model messages it produced after the
    // question (tool inputs and results included) and its approvals, for
    // the continuation. Server-only, never sent to the browser; cleared
    // once the continuation is queued.
    pendingTurn: jsonb("pending_turn").$type<PendingTurn>(),
    // A continuation answer: what it continues from (the pending turn with
    // every approval decided). Server-only; cleared when the turn ends.
    continuation: jsonb("continuation").$type<PendingTurn>(),
    // The resumable UI stream of an answer being written (its message id),
    // cleared when the turn ends.
    activeStreamId: text("active_stream_id"),
    // Jira attachment ids the user ticked for this question.
    attachmentIds: text("attachment_ids").array().notNull().default(sql`'{}'`),
    // The context of a user message (lib/assistant/context.ts): the pinned
    // project, and the pinned environment of that project, if any; all null
    // for an automatic question. The names are snapshots that survive the
    // project or environment being deleted (its id then nulls).
    projectId: uuid("project_id").references(() => projects.id, {
      name: "assistant_messages_project_id_projects_id_fk",
      onDelete: "set null",
    }),
    projectName: text("project_name"),
    environmentId: uuid("environment_id").references(() => environments.id, {
      name: "assistant_messages_environment_id_environments_id_fk",
      onDelete: "set null",
    }),
    environmentName: text("environment_name"),
    // What was on screen when a user message was sent
    // (lib/assistant/subject.ts): identifiers and a label snapshot, checked
    // against the reader's access on every use. Null when nothing was.
    subject: jsonb("subject").$type<StoredSubject>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    finishedAt: timestamp("finished_at"),
  },
  (t) => [
    index("assistant_messages_conversation_idx").on(
      t.conversationId,
      t.createdAt
    ),
  ]
);

// A person's rating of an answer (lib/assistant/rating-store.ts). It outlives
// the message (a retry or an edit nulls `messageId`), so when it was answered
// and how it ended are copied here; `comment` is private text.
export const assistantMessageRatings = pgTable(
  "assistant_message_ratings",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => assistantConversations.id, {
        name: "assistant_message_ratings_conversation_id_fk",
        onDelete: "cascade",
      }),
    messageId: uuid("message_id").references(() => assistantMessages.id, {
      name: "assistant_message_ratings_message_id_fk",
      onDelete: "set null",
    }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "assistant_message_ratings_user_id_fk",
        onDelete: "cascade",
      }),
    rating: assistantRatingEnum("rating").notNull(),
    comment: text("comment"),
    answeredAt: timestamp("answered_at").notNull(),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("assistant_message_ratings_message_user_idx").on(
      t.messageId,
      t.userId
    ),
    index("assistant_message_ratings_created_idx").on(t.createdAt),
    // Deleting a chat cascades by it.
    index("assistant_message_ratings_conversation_idx").on(t.conversationId),
  ]
);

export const assistantToolCalls = pgTable(
  "assistant_tool_calls",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    messageId: uuid("message_id")
      .notNull()
      .references(() => assistantMessages.id, {
        name: "assistant_tool_calls_message_id_assistant_messages_id_fk",
        onDelete: "cascade",
      }),
    tool: text("tool").notNull(),
    input: jsonb("input").$type<Record<string, unknown>>().notNull(),
    // What came back, without the content: paths, ranges, issue keys, doc
    // slugs and the count of withheld files.
    resultMeta: jsonb("result_meta").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("assistant_tool_calls_message_idx").on(t.messageId)]
);

export const assistantUsage = pgTable(
  "assistant_usage",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    messageId: uuid("message_id").references(() => assistantMessages.id, {
      name: "assistant_usage_message_id_assistant_messages_id_fk",
      onDelete: "set null",
    }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "assistant_usage_user_id_users_id_fk",
        onDelete: "cascade",
      }),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: numeric("cost_usd", { precision: 10, scale: 6 }).notNull(),
    // The provider reported no usage, so the tokens were estimated.
    estimated: boolean("estimated").notNull().default(false),
    // The quota day, in APP_TIMEZONE.
    day: date("day").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("assistant_usage_user_day_idx").on(t.userId, t.day)]
);

// A BRD or Jira issue the assistant drafted. `issueId` is set once the draft
// was filed as a Menara issue.
export const assistantDrafts = pgTable(
  "assistant_drafts",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => assistantConversations.id, {
        name: "assistant_drafts_conversation_id_assistant_conversations_id_fk",
        onDelete: "cascade",
      }),
    // The project the draft is about (its Jira link files the issue).
    projectId: uuid("project_id").references(() => projects.id, {
      name: "assistant_drafts_project_id_projects_id_fk",
      onDelete: "set null",
    }),
    kind: assistantDraftKindEnum("kind").notNull(),
    content: jsonb("content").$type<Record<string, unknown>>().notNull(),
    issueId: uuid("issue_id").references(() => issues.id, {
      name: "assistant_drafts_issue_id_issues_id_fk",
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("assistant_drafts_conversation_idx").on(t.conversationId)]
);

// A file the user uploaded to the assistant. Its bytes live in storage under
// `storageKey`; the chat and message are null until the question is sent.
export const assistantFiles = pgTable(
  "assistant_files",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "assistant_files_user_id_users_id_fk",
        onDelete: "cascade",
      }),
    conversationId: uuid("conversation_id").references(
      () => assistantConversations.id,
      {
        name: "assistant_files_conversation_id_assistant_conversations_id_fk",
        onDelete: "cascade",
      }
    ),
    messageId: uuid("message_id").references(() => assistantMessages.id, {
      name: "assistant_files_message_id_assistant_messages_id_fk",
      onDelete: "cascade",
    }),
    storageKey: text("storage_key").notNull(),
    filename: text("filename").notNull(),
    mediaType: text("media_type").notNull(),
    size: integer("size").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("assistant_files_user_created_idx").on(t.userId, t.createdAt),
    // Back the ON DELETE CASCADE from chats and messages.
    index("assistant_files_conversation_idx").on(t.conversationId),
    index("assistant_files_message_idx").on(t.messageId),
  ]
);

// A frozen copy of a chat for chosen readers (lib/assistant/share-store.ts),
// one per chat. `requirements` is what a reader must hold, checked on every
// read.
export const assistantShares = pgTable(
  "assistant_shares",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    conversationId: uuid("conversation_id")
      .notNull()
      .unique("assistant_shares_conversation_id_key")
      .references(() => assistantConversations.id, {
        name: "assistant_shares_conversation_id_fk",
        onDelete: "cascade",
      }),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, {
        name: "assistant_shares_owner_id_fk",
        onDelete: "cascade",
      }),
    title: text("title").notNull(),
    content: jsonb("content").$type<ShareContent>().notNull(),
    requirements: jsonb("requirements").$type<ShareRequirements>().notNull(),
    // When the copy was last taken from the chat.
    copiedAt: timestamp("copied_at").notNull().defaultNow(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("assistant_shares_owner_idx").on(t.ownerId)]
);

export const assistantShareRecipients = pgTable(
  "assistant_share_recipients",
  {
    shareId: uuid("share_id")
      .notNull()
      .references(() => assistantShares.id, {
        name: "assistant_share_recipients_share_id_fk",
        onDelete: "cascade",
      }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "assistant_share_recipients_user_id_fk",
        onDelete: "cascade",
      }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.shareId, t.userId] }),
    index("assistant_share_recipients_user_idx").on(t.userId),
  ]
);

// The share's own copy of a file, stored under assistant-shares/<id>.
export const assistantShareFiles = pgTable(
  "assistant_share_files",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    shareId: uuid("share_id")
      .notNull()
      .references(() => assistantShares.id, {
        name: "assistant_share_files_share_id_fk",
        onDelete: "cascade",
      }),
    // The message in the copy. No foreign key: an edit or a retry deletes
    // the chat's message while the copy keeps it.
    messageId: uuid("message_id").notNull(),
    storageKey: text("storage_key").notNull(),
    filename: text("filename").notNull(),
    mediaType: text("media_type").notNull(),
    size: integer("size").notNull(),
  },
  (t) => [index("assistant_share_files_share_idx").on(t.shareId)]
);

export type AssistantConversation = InferSelectModel<
  typeof assistantConversations
>;
export type AssistantMessage = InferSelectModel<typeof assistantMessages>;
export type AssistantToolCall = InferSelectModel<typeof assistantToolCalls>;
export type AssistantUsage = InferSelectModel<typeof assistantUsage>;
export type AssistantDraft = InferSelectModel<typeof assistantDrafts>;
export type AssistantFile = InferSelectModel<typeof assistantFiles>;

// Metadata of a database backup file in an environment's backup folder. Files
// made outside Menara have no row. Keyed by (environment, file name).
export const databaseBackups = pgTable(
  "database_backups",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    fileName: text("file_name").notNull(),
    databaseName: text("database_name").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    // Free-text note, at most 2000 characters (enforced by the API).
    note: text("note"),
    createdById: uuid("created_by_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // The run that made the backup; set null keeps the row when runs are pruned.
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("database_backups_environment_file_idx").on(
      t.environmentId,
      t.fileName
    ),
    // A run's backup file (its page and toast) and the set-null on run prune.
    index("database_backups_run_id_idx").on(t.runId),
  ]
);

// The single previous copy a safe restore keeps per database location: the
// database `D__previous` (swap) or the safety dump file (dump) that holds what
// the live database was before the last restore. Keyed by where the database
// physically lives, not by environment, so two environments pointing at the
// same database see the same row. db_location is `service:<serviceName>` for a
// dedicated database and `binding:<databaseHostId>` for a shared one.
export const databasePreviousCopies = pgTable(
  "database_previous_copies",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    serverId: uuid("server_id")
      .notNull()
      .references(() => servers.id, {
        name: "database_previous_copies_server_id_fkey",
        onDelete: "cascade",
      }),
    dbLocation: text("db_location").notNull(),
    database: text("database").notNull(),
    // "swap" keeps a database, "dump" keeps a file.
    mechanism: text("mechanism", { enum: ["swap", "dump"] }).notNull(),
    // The previous database's name (swap) or the safety dump's file name (dump).
    copyName: text("copy_name").notNull(),
    // The absolute backup folder the safety dump was written to (dump); null
    // for a swap copy. Environments sharing a database can have different
    // backup folders, and a folder can be changed after the dump.
    copyFolder: text("copy_folder"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    // The backup file that was restored over the live database.
    sourceBackup: text("source_backup").notNull(),
    // set null keeps the row when runs are pruned or the user is removed.
    runId: uuid("run_id").references(() => runs.id, {
      name: "database_previous_copies_run_id_fkey",
      onDelete: "set null",
    }),
    restoredBy: uuid("restored_by").references(() => users.id, {
      name: "database_previous_copies_restored_by_fkey",
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("database_previous_copies_location_database_idx").on(
      t.serverId,
      t.dbLocation,
      t.database
    ),
    check(
      "database_previous_copies_mechanism_check",
      sql`${t.mechanism} in ('swap', 'dump')`
    ),
  ]
);

// The databases the DB client's logins hold rights on, per db service and
// login: rights are added when a database is first opened in the DB client
// (lib/db-client/provision) and the rows go when the login is dropped or the
// database is restored, renamed or dropped (the next open grants again).
export const dbClientGrants = pgTable(
  "db_client_grants",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => environmentServices.id, {
        name: "db_client_grants_service_id_fkey",
        onDelete: "cascade",
      }),
    database: text("database").notNull(),
    // "full": the DB client's full login; "data": its data (DML) login;
    // "read": the Assistant's read-only login.
    loginKind: text("login_kind", { enum: ["full", "data", "read"] }).notNull(),
    grantedAt: timestamp("granted_at").notNull().defaultNow(),
  },
  (t) => [
    // Also serves the FK's service_id lookups via the leading column.
    uniqueIndex("db_client_grants_service_database_kind_idx").on(
      t.serviceId,
      t.database,
      t.loginKind
    ),
    check(
      "db_client_grants_login_kind_check",
      sql`${t.loginKind} in ('full', 'data', 'read')`
    ),
  ]
);

// The DB client's run history (spec Goal 5): one row per executed run of a
// user on an environment database, private to its author. The statement
// text is the user's own, unredacted (the audit keeps only the redacted
// form); results are never stored. Pruned on write to 90 days and to the
// newest 500 runs per user per database (server/services/db-client-queries).
export const dbClientHistory = pgTable(
  "db_client_history",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "db_client_history_user_id_fkey",
        onDelete: "cascade",
      }),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id, {
        name: "db_client_history_environment_id_fkey",
        onDelete: "cascade",
      }),
    database: text("database").notNull(),
    text: text("text").notNull(),
    // The script was longer than what is kept (its start is).
    textTruncated: boolean("text_truncated").notNull().default(false),
    // The kinds of the statements that ran (read, write, destructive).
    kinds: text("kinds").array().notNull(),
    durationMs: integer("duration_ms").notNull(),
    // Expand step: "cancelled" is the legacy spelling. Rows are rewritten to
    // "canceled" and new code writes only that, but the check still accepts the
    // old value so an older build keeps working after a rollback. A future
    // release may contract: drop "cancelled" here and in the check below.
    outcome: text("outcome", {
      enum: ["ok", "error", "canceled", "cancelled"],
    }).notNull(),
    errorCode: text("error_code"),
    rowsAffected: bigint("rows_affected", { mode: "number" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("db_client_history_user_database_idx").on(
      t.userId,
      t.environmentId,
      t.database,
      t.id
    ),
    index("db_client_history_created_at_idx").on(t.createdAt),
    // The environment's cascade on delete.
    index("db_client_history_environment_idx").on(t.environmentId),
    check(
      "db_client_history_outcome_check",
      sql`${t.outcome} in ('ok', 'error', 'canceled', 'cancelled')`
    ),
  ]
);

// Saved SQL of the DB client (spec Goal 5): its author's, and visible to
// the project's members holding database:query when `shared`. Only the
// author changes one; an org admin may delete a shared one. The environment
// it was saved from is kept as a hint (set null when it goes, the query
// stays the project's); `database` null = whichever database is open.
export const dbClientSavedQueries = pgTable(
  "db_client_saved_queries",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "db_client_saved_queries_user_id_fkey",
        onDelete: "cascade",
      }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, {
        name: "db_client_saved_queries_project_id_fkey",
        onDelete: "cascade",
      }),
    environmentId: uuid("environment_id").references(() => environments.id, {
      name: "db_client_saved_queries_environment_id_fkey",
      onDelete: "set null",
    }),
    database: text("database"),
    name: text("name").notNull(),
    text: text("text").notNull(),
    shared: boolean("shared").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("db_client_saved_queries_project_user_idx").on(t.projectId, t.userId),
    index("db_client_saved_queries_project_shared_idx")
      .on(t.projectId)
      .where(sql`${t.shared}`),
    index("db_client_saved_queries_environment_idx").on(t.environmentId),
    // The user's cascade on delete.
    index("db_client_saved_queries_user_idx").on(t.userId),
  ]
);

export type DbClientHistoryEntry = typeof dbClientHistory.$inferSelect;
export type DbClientSavedQuery = typeof dbClientSavedQueries.$inferSelect;

export type DatabasePreviousCopy = typeof databasePreviousCopies.$inferSelect;

// An agent's call waiting for, or carrying, its person's approval (spec
// Goal 3). Bound to the person, the channel and its MCP client or Assistant
// conversation (`coalesce(client_id, conversation_id)`, the binding key), the
// action and the hash of its canonical input. pending → approved | denied |
// expired; approved → consumed (exactly once) | expired. At most one open
// (pending or approved) row per binding. `summary` is what the approval page
// shows (redacted by the action); `decided_by` is the owner who decided.
//
// `kind` = `strongReads` is a strong-read grant (batch 12b): one per binding
// (action_id `grant.strongReads`, input_hash `grant`), never consumed; once
// approved it lets the binding's reads that need a strong sign-in run until
// `expires_at` (the decision plus 30 minutes), unless its owner revokes it
// first (approved → revoked, `revoked_at`).
export const AGENT_APPROVAL_STATUSES = [
  "pending",
  "approved",
  "denied",
  "expired",
  "consumed",
  "revoked",
] as const;

export const AGENT_APPROVAL_KINDS = ["call", "strongReads"] as const;

export const agentApprovals = pgTable(
  "agent_approvals",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "agent_approvals_user_id_fkey",
        onDelete: "cascade",
      }),
    channel: text("channel", { enum: ["mcp", "assistant"] }).notNull(),
    clientId: text("client_id"),
    clientName: text("client_name"),
    conversationId: uuid("conversation_id"),
    actionId: text("action_id").notNull(),
    inputHash: text("input_hash").notNull(),
    summary: jsonb("summary")
      .$type<{
        titleKey: string;
        params: Record<string, string | number>;
        target?: string;
        environment?: string;
      }>()
      .notNull(),
    reasons: text("reasons").array().notNull(),
    strong: boolean("strong").notNull(),
    environmentId: uuid("environment_id").references(() => environments.id, {
      name: "agent_approvals_environment_id_fkey",
      onDelete: "set null",
    }),
    status: text("status", { enum: AGENT_APPROVAL_STATUSES })
      .notNull()
      .default("pending"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    expiresAt: timestamp("expires_at").notNull(),
    decidedAt: timestamp("decided_at"),
    decidedBy: uuid("decided_by").references(() => users.id, {
      name: "agent_approvals_decided_by_fkey",
      onDelete: "set null",
    }),
    consumedAt: timestamp("consumed_at"),
    kind: text("kind", { enum: AGENT_APPROVAL_KINDS })
      .notNull()
      .default("call"),
    revokedAt: timestamp("revoked_at"),
  },
  (t) => [
    index("agent_approvals_user_status_created_idx").on(
      t.userId,
      t.status,
      t.createdAt
    ),
    // One open approval per binding: a repeated call reuses it.
    uniqueIndex("agent_approvals_open_binding_idx")
      .on(
        t.userId,
        t.channel,
        sql`coalesce(${t.clientId}, ${t.conversationId}::text)`,
        t.actionId,
        t.inputHash
      )
      .where(sql`${t.status} in ('pending', 'approved')`),
    // The expiry sweep, which runs on every read.
    index("agent_approvals_open_expires_idx")
      .on(t.expiresAt)
      .where(sql`${t.status} in ('pending', 'approved')`),
    // The cascades on delete.
    index("agent_approvals_environment_idx").on(t.environmentId),
    index("agent_approvals_decided_by_idx").on(t.decidedBy),
    check(
      "agent_approvals_status_check",
      sql`${t.status} in ('pending', 'approved', 'denied', 'expired', 'consumed', 'revoked')`
    ),
    check(
      "agent_approvals_kind_check",
      sql`${t.kind} in ('call', 'strongReads')`
    ),
    check(
      "agent_approvals_channel_check",
      sql`${t.channel} in ('mcp', 'assistant')`
    ),
  ]
);

export type AgentApproval = typeof agentApprovals.$inferSelect;

/**
 * A text without case, as the search of team chat compares it. Postgres' own
 * rules answer as the database locale does, in less than half the time.
 */
export const lowered = (text: SQLWrapper) =>
  sql`lower(${text} collate "pg_c_utf8")`;

/**
 * What the search reads of a text (lib/chat/search): without case, and its
 * accents composed. ASCII has none to compose, and passing it over saves most
 * of the time.
 */
const searchable = (text: SQLWrapper) =>
  lowered(
    sql`(case when octet_length(${text}) = length(${text}) then ${text} else normalize(${text}, NFC) end)`
  );

/**
 * A mention (lib/mentions), without case: groups 1 to 5 are its name, whose
 * first two escapes are outside them. More are kept. A bare bracket ends the
 * name, so that no text takes long.
 */
const LOWERED_MENTION = sql.raw(
  String.raw`'\[(@[^][\\]*)(?:\\(.)([^][\\]*))?(?:\\(.)((?:\\.|[^][\\])*))?\]\(/people/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\)'`
);

// Team chat: one conversation for everybody (`general`), one per project, and
// direct ones between a few people. Who may open a channel is the project's
// own rule, asked on every request and never stored here.
export const chatConversations = pgTable(
  "chat_conversations",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    kind: text("kind").$type<ChatConversationKind>().notNull(),
    projectId: uuid("project_id")
      .unique("chat_conversations_project_id_key")
      .references(() => projects.id, {
        name: "chat_conversations_project_id_fk",
        onDelete: "cascade",
      }),
    // A direct conversation's members when it was started: their sorted ids,
    // joined by commas. It makes the conversation the only one of these
    // people, and it keeps the id of an account deleted since, so those who
    // remain never open this one by starting one among themselves.
    peopleKey: text("people_key").unique("chat_conversations_people_key_key"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "chat_conversations_kind_check",
      sql`${t.kind} in ('general', 'project', 'direct')`
    ),
    check(
      "chat_conversations_project_check",
      sql`(${t.kind} = 'project') = (${t.projectId} is not null)`
    ),
    check(
      "chat_conversations_people_check",
      sql`(${t.kind} = 'direct') = (${t.peopleKey} is not null)`
    ),
    uniqueIndex("chat_conversations_one_general_idx")
      .on(t.kind)
      .where(sql`${t.kind} = 'general'`),
  ]
);

// The members of a direct conversation, all added when it is started; a row
// goes only with its account. Other kinds have none.
export const chatMembers = pgTable(
  "chat_members",
  {
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => chatConversations.id, {
        name: "chat_members_conversation_id_fk",
        onDelete: "cascade",
      }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "chat_members_user_id_fk",
        onDelete: "cascade",
      }),
  },
  (t) => [
    primaryKey({ columns: [t.conversationId, t.userId] }),
    index("chat_members_user_idx").on(t.userId),
  ]
);

// A message, or a reply when `root_id` is set (one level: a root's own
// `root_id` is null). A deleted message with replies keeps its row, without
// its text. The author goes null with the account, and the message stays. One
// that Menara posts itself has no author either: `system` says what it is about
// and is worded for each reader, and `body` is what an app version shows that
// does not know it. `deployment_id` is no foreign key: the message outlives
// the deployment, and keeps its id when it is deleted.
export const chatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => chatConversations.id, {
        name: "chat_messages_conversation_id_fk",
        onDelete: "cascade",
      }),
    rootId: uuid("root_id").references((): AnyPgColumn => chatMessages.id, {
      name: "chat_messages_root_id_fk",
      onDelete: "cascade",
    }),
    authorId: uuid("author_id").references(() => users.id, {
      name: "chat_messages_author_id_fk",
      onDelete: "set null",
    }),
    body: text("body").notNull(),
    // The browser's own id for the message, so a retry never stores it twice.
    nonce: uuid("nonce").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    editedAt: timestamp("edited_at"),
    deletedAt: timestamp("deleted_at"),
    deploymentId: uuid("deployment_id"),
    // Read it with parseChatSystem (lib/chat/system).
    system: jsonb("system").$type<unknown>(),
    // The agent it was sent through; null when the person wrote it themselves.
    // Read it with parseChatVia (lib/chat/via).
    via: jsonb("via").$type<unknown>(),
    // The body as the search reads it, with the name only of whom it mentions.
    // Postgres fills it in, whatever version of the app writes the body.
    searchText: text("search_text").generatedAlwaysAs(
      (): SQL =>
        sql`regexp_replace(${searchable(chatMessages.body)}, ${LOWERED_MENTION}, '\\1\\2\\3\\4\\5', 'g')`
    ),
  },
  (t) => [
    // Also serves the author's set null on delete via the leading column.
    uniqueIndex("chat_messages_author_nonce_key").on(t.authorId, t.nonce),
    // One message per deploy. Partial: nearly every message has none.
    uniqueIndex("chat_messages_deployment_key")
      .on(t.deploymentId)
      .where(sql`${t.deploymentId} is not null`),
    // A page of a channel, and a page of a thread.
    index("chat_messages_conversation_roots_idx")
      .on(t.conversationId, t.id)
      .where(sql`${t.rootId} is null`),
    index("chat_messages_root_replies_idx")
      .on(t.rootId, t.id)
      .where(sql`${t.rootId} is not null`),
    // For the search (lib/chat/search): the newest messages of a conversation,
    // replies included, and the texts by their runs of three letters.
    index("chat_messages_conversation_idx").on(t.conversationId, t.id),
    index("chat_messages_search_idx")
      .using("gin", t.searchText.op("gin_trgm_ops"))
      .where(sql`${t.deletedAt} is null`),
  ]
);

// How far a person has read a conversation, and whether they muted it. No
// foreign key on the marker here or below: the message may be deleted since.
export const chatReadPositions = pgTable(
  "chat_read_positions",
  {
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => chatConversations.id, {
        name: "chat_read_positions_conversation_id_fk",
        onDelete: "cascade",
      }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "chat_read_positions_user_id_fk",
        onDelete: "cascade",
      }),
    lastReadId: uuid("last_read_id"),
    muted: boolean("muted").notNull().default(false),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.conversationId, t.userId] }),
    index("chat_read_positions_user_idx").on(t.userId),
  ]
);

// A row means the person follows the thread; the marker is how far they read.
export const chatThreadFollows = pgTable(
  "chat_thread_follows",
  {
    rootId: uuid("root_id")
      .notNull()
      .references(() => chatMessages.id, {
        name: "chat_thread_follows_root_id_fk",
        onDelete: "cascade",
      }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "chat_thread_follows_user_id_fk",
        onDelete: "cascade",
      }),
    lastReadId: uuid("last_read_id"),
  },
  (t) => [
    primaryKey({ columns: [t.rootId, t.userId] }),
    index("chat_thread_follows_user_idx").on(t.userId),
  ]
);

// `conversation_id` repeats the message's own, so that the unread mentions of
// each conversation are one index probe after the reader's marker.
export const chatMentions = pgTable(
  "chat_mentions",
  {
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => chatConversations.id, {
        name: "chat_mentions_conversation_id_fk",
        onDelete: "cascade",
      }),
    messageId: uuid("message_id")
      .notNull()
      .references(() => chatMessages.id, {
        name: "chat_mentions_message_id_fk",
        onDelete: "cascade",
      }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "chat_mentions_user_id_fk",
        onDelete: "cascade",
      }),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.userId] }),
    // Also serves the account's delete via the leading column.
    index("chat_mentions_user_conversation_idx").on(
      t.userId,
      t.conversationId,
      t.messageId
    ),
  ]
);

// Which issues a channel message names, for "Discussed in chat" on the issue;
// written with the message and its edits (lib/chat/store), never for a direct
// conversation. Only issues its author could see then, and a deleted message
// that stays for its replies has none.
export const chatIssueLinks = pgTable(
  "chat_issue_links",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => chatMessages.id, {
        name: "chat_issue_links_message_id_fk",
        onDelete: "cascade",
      }),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, {
        name: "chat_issue_links_issue_id_fk",
        onDelete: "cascade",
      }),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.issueId] }),
    // An issue's messages, newest first, and the cascade of its delete.
    index("chat_issue_links_issue_message_idx").on(t.issueId, t.messageId),
  ]
);

// A file of a message, stored as `chat-files/<id>` (lib/chat/files). The row is
// the only record of its object, so nothing takes it along: what deletes a
// message, conversation or project only empties its columns. A row without a
// conversation is dead, and the daily sweep removes its object, then the row.
// `uploader_id` is no foreign key: deleting a project and an account at the
// same moment would lock the same rows from two sides and deadlock. It may
// name an account that is gone. `position` is the place among the message's
// files, null until the file is sent: a file with one and no message lost its
// message.
export const chatFiles = pgTable(
  "chat_files",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    conversationId: uuid("conversation_id").references(
      () => chatConversations.id,
      { name: "chat_files_conversation_id_fk", onDelete: "set null" }
    ),
    messageId: uuid("message_id").references(() => chatMessages.id, {
      name: "chat_files_message_id_fk",
      onDelete: "set null",
    }),
    uploaderId: uuid("uploader_id").notNull(),
    name: text("name").notNull(),
    contentType: text("content_type").notNull(),
    size: integer("size").notNull(),
    // Of an image, as it is shown; null when unknown.
    width: integer("width"),
    height: integer("height"),
    position: integer("position"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    searchName: text("search_name").generatedAlwaysAs(
      (): SQL => searchable(chatFiles.name)
    ),
  },
  (t) => [
    check(
      "chat_files_sent_check",
      sql`${t.messageId} is null or ${t.position} is not null`
    ),
    // The first two also serve the set null of their reference.
    index("chat_files_conversation_idx").on(t.conversationId),
    index("chat_files_message_idx").on(t.messageId),
    index("chat_files_uploader_idx").on(t.uploaderId),
    index("chat_files_search_idx").using(
      "gin",
      t.searchName.op("gin_trgm_ops")
    ),
  ]
);

export const chatReactions = pgTable(
  "chat_reactions",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => chatMessages.id, {
        name: "chat_reactions_message_id_fk",
        onDelete: "cascade",
      }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, {
        name: "chat_reactions_user_id_fk",
        onDelete: "cascade",
      }),
    emoji: text("emoji").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.userId, t.emoji] }),
    index("chat_reactions_user_idx").on(t.userId),
  ]
);

// What waits for a person in the bell: one row per conversation (`root_id`
// null) or thread, with ids only. `message_id` is the newest message that
// concerns them, `pushed_id` how far it was pushed, `pushed_by` the message
// whose job pushed or is pushing that. What is unread is counted from the read
// markers (lib/chat/notices), so a row may be there with nothing left to show.
// `user_id` is no foreign key, like a file's uploader: deleting a project and
// an account at the same moment would delete a person's rows in the project
// from two sides and deadlock. The daily sweep removes the rows of an account
// that is gone.
export const chatNotices = pgTable(
  "chat_notices",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    userId: uuid("user_id").notNull(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => chatConversations.id, {
        name: "chat_notices_conversation_id_fk",
        onDelete: "cascade",
      }),
    rootId: uuid("root_id").references(() => chatMessages.id, {
      name: "chat_notices_root_id_fk",
      onDelete: "cascade",
    }),
    messageId: uuid("message_id").notNull(),
    pushedId: uuid("pushed_id"),
    pushedBy: uuid("pushed_by"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("chat_notices_place_key")
      .on(t.userId, t.conversationId, t.rootId)
      .nullsNotDistinct(),
    // Read backwards: the newest rows of one person.
    index("chat_notices_user_updated_idx").on(t.userId, t.updatedAt),
    // Serve the deletes of their references.
    index("chat_notices_conversation_idx").on(t.conversationId),
    index("chat_notices_root_idx")
      .on(t.rootId)
      .where(sql`${t.rootId} is not null`),
  ]
);

export type ChatConversation = InferSelectModel<typeof chatConversations>;

// What is read of a row: all but what only the search compares.
const { searchText: _text, ...messageColumns } = getColumns(chatMessages);
const { searchName: _name, ...fileColumns } = getColumns(chatFiles);

export { fileColumns as chatFileColumns, messageColumns as chatMessageColumns };
export type ChatMessageRow = Omit<
  InferSelectModel<typeof chatMessages>,
  "searchText"
>;
export type ChatFileRow = Omit<
  InferSelectModel<typeof chatFiles>,
  "searchName"
>;
