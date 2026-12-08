import { z } from "zod";
import { envVarNameSchema } from "@/lib/deploy/validation";
import { isValidTimeZone } from "@/lib/iana-time-zone";
import { RESERVED_PROJECT_KEYS } from "@/lib/reserved-paths";
import { dockerNetworkSchema } from "@/lib/setup/network";
import type { WorkingHours } from "@/lib/user-display";

export {
  RESERVED_ENV_SLUGS,
  RESERVED_PROJECT_KEYS,
} from "@/lib/reserved-paths";

// Shared input validation for server actions. Actions are POST endpoints
// callable by any authenticated client with arbitrary payloads, so every
// boundary parses its input here rather than trusting the TypeScript types.

export const uuidSchema = z.uuid();

export const serviceRoleSchema = z.enum(["db", "backend", "frontend"]);
export const serviceActionSchema = z.enum(["start", "stop", "restart"]);

// A backup's free-text note; activity keeps only a prefix of it.
export const BACKUP_NOTE_MAX = 2000;
export const BACKUP_NOTE_ACTIVITY_MAX = 200;
export const backupNoteSchema = z.string().max(BACKUP_NOTE_MAX);

// Backup filenames are echoed back into shell commands (gunzip/psql/sqlcmd
// redirects). They are shq-quoted, but still constrain them to a flat basename
// with a known backup extension so a tampered client can't point restore at an
// arbitrary path (`../../etc/...`) or a non-backup file. 255 is the usual
// filesystem limit for one name.
export const backupFilenameSchema = z
  .string()
  .max(255)
  .regex(
    /^[\w.-]+\.(sql|sql\.gz|bak)$/,
    "Filename must be a backup basename (.sql, .sql.gz, or .bak) with no path separators"
  )
  .refine((f) => !f.includes(".."), "Filename must not contain '..'");

// At most this many backups go in one delete request (one rm call).
export const BACKUP_DELETE_MAX = 200;
// The activity row of a delete names at most this many files.
export const BACKUP_DELETE_ACTIVITY_FILES = 20;

// Database names are interpolated into SQL identifiers (pg "...", mssql [...],
// mysql `...`) and into shell pipelines (shq-quoted). Both layers escape, but
// the picker also lets the client send an arbitrary `database` for backup/
// restore/create/drop, so constrain it to a conservative identifier — a
// tampered client can't then smuggle control chars, path separators, or
// shell/SQL metacharacters.
// The project's own configured dbName bypasses this (it's trusted config); only
// a *different*, client-supplied target is validated here.
export const databaseNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(
    /^[A-Za-z0-9_][A-Za-z0-9_$-]*$/,
    "Database name must start with a letter, digit, or underscore and contain only letters, digits, underscore, dollar, or hyphen"
  );

// Name of a shared database or its role (see lib/provisioning/database): a
// Postgres identifier that never needs quoting — lowercase letters, digits
// and underscore, starting with a letter, at most 63 bytes.
export const sharedDatabaseNameSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,62}$/,
    "Use lowercase letters, digits or '_', starting with a letter (at most 63)"
  );

/**
 * Whether two shared database names clash on one host: equal, or one is the
 * other plus `_...` (backups are named `<database>_<timestamp>`, so `x` and
 * `x_2` would see each other's files).
 */
export function sharedDatabaseNamesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}_`) || b.startsWith(`${a}_`);
}

// ISO 8601 duration subset the mock-time UI emits: optional `-`, P[n]D, then
// optional T[n]H[n]M[n]S, with at least one component. Mirrors the parser in
// actions/mock-time.ts.
export const isoDurationSchema = z
  .string()
  .regex(
    /^(-?)P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/,
    "Invalid ISO 8601 duration"
  )
  .refine((d) => d !== "P" && d !== "-P", "Duration must have a component");

// Absolute instant the clock should travel/freeze to.
export const isoDateTimeSchema = z.iso.datetime({ offset: true });

const serviceTypeSchema = z.enum(["docker", "systemd", "kubernetes"]);
const databaseTypeSchema = z.enum(["postgres", "mssql", "mysql"]);

const serverFields = {
  name: z.string().trim().min(1).max(200),
  host: z.string().trim().min(1).max(255),
  username: z.string().trim().min(1).max(255),
  password: z.string().min(1).max(1024),
  // Absolute path the SFTP explorer is confined to. Optional on input (the
  // column defaults to "/"); must be absolute when provided.
  sftpRoot: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .regex(/^\//, "SFTP root must be an absolute path")
    .optional(),
  // Who may place new environments on the server (lib/permissions
  // #canPlaceEnvironment). Optional on input: the column defaults to
  // "restricted".
  placement: z.enum(["restricted", "open"]).optional(),
  // Keeps the terminal and file explorer with org admin/infra
  // (lib/permissions#canOrgAccessTarget). Optional on input: the column
  // defaults to false.
  infraOnly: z.boolean().optional(),
};

// A new server signs in with the instance key installed by hand (`auth: key`
// and the `from=` address its line was written with), or with a password:
// stored, or none when it is typed once afterwards to install the key. The
// service checks the combination.
export const serverInputSchema = z.object({
  ...serverFields,
  password: serverFields.password.optional(),
  auth: z.enum(["password", "key"]).optional(),
  sshFrom: z.string().trim().min(1).max(64).optional(),
});

// The logical project (parent). `key` is the uppercase issue-prefix used to
// form human issue keys (CMEM-42) and must stay short + identifier-shaped.
export const projectKeySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    /^[A-Z][A-Z0-9]{1,9}$/,
    "Key must be 2–10 uppercase letters/digits, starting with a letter"
  )
  .refine(
    (key) => !RESERVED_PROJECT_KEYS.has(key),
    "That key is reserved by an application route"
  );

export const projectMetaInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  key: projectKeySchema,
  // The project's group (null = ungrouped): an existing group, assigned by
  // anyone who may create or edit the project (managing groups is admin-only).
  // Replaces the free-text `client`, which is no longer written.
  groupId: z.uuid().nullish(),
  description: z.string().trim().max(2000).nullish(),
});
// Editing may also set the project's default server (null clears it); only
// org server:manage may send it (editProject checks).
export const projectMetaUpdateSchema = projectMetaInputSchema.partial().extend({
  defaultServerId: z.uuid().nullable().optional(),
});
export type ProjectMetaInput = z.infer<typeof projectMetaInputSchema>;

// Project groups: names compared ignoring case and surrounding spaces (the
// lower(trim(name)) unique index), at most 80 characters once trimmed.
export const PROJECT_GROUP_NAME_MAX = 80;
export const projectGroupNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_GROUP_NAME_MAX);
export const projectGroupInputSchema = z.object({
  name: projectGroupNameSchema,
});
// Where a reordered group lands: after `after` and/or before `before` (its
// new neighbours). With one of them, the other neighbour is the adjacent group.
// At least one is required (reorderGroup checks).
export const projectGroupReorderSchema = z.object({
  before: z.uuid().optional(),
  after: z.uuid().optional(),
});
export const projectGroupMergeSchema = z.object({
  from: z.uuid(),
  into: z.uuid(),
});

// An environment (deployment) belongs to one logical project.
const environmentFields = z.object({
  // The logical project this deployment belongs to (chosen via the form's
  // project picker).
  projectId: z.uuid(),
  name: z.string().trim().min(1).max(200),

  dbServerId: z.uuid().optional(),
  dbServiceType: serviceTypeSchema.optional(),
  dbServiceName: z.string().trim().min(1).max(255).optional(),
  dbType: databaseTypeSchema.optional(),
  dbName: z.string().trim().min(1).max(255).optional(),
  // Admin login for the engines that authenticate over TCP; blank/absent falls
  // back to the engine default (see lib/services#dbAdminUser).
  dbUser: z.string().trim().max(255).nullish(),
  dbPassword: z.string().max(1024).nullish(),
  dbBackupPath: z.string().trim().min(1).max(1024).optional(),
  // Where the database lives (null = a binding from before database kinds).
  // A "shared" one sits in a registered database host: its server, container,
  // engine and backup path come from the host (server/services/environments),
  // and its database and role are named <project key>_<suffix>.
  dbKind: z.enum(["shared", "container", "external"]).nullish(),
  databaseHostId: z.uuid().nullish(),
  dbRole: z.string().trim().min(1).max(63).nullish(),
  // Name of the environment variable holding the role's password.
  dbPasswordVariable: envVarNameSchema.nullish(),

  backendServerId: z.uuid(),
  backendServiceType: serviceTypeSchema,
  backendServiceName: z.string().trim().min(1).max(255),
  backendMockTimeApiUrl: z.url().max(2048).nullish(),
  backendMockTimeApiKey: z.string().max(1024).nullish(),

  frontendServerId: z.uuid().optional(),
  frontendServiceType: serviceTypeSchema.optional(),
  frontendServiceName: z.string().trim().min(1).max(255).optional(),

  // Purpose + owner of this deployment (both optional). The owner must be
  // eligible for the project (server/services/environments checks that); the
  // schema only shapes the id.
  kind: z.enum(["qa", "dev", "release", "sandbox", "prod", "demo"]).nullish(),
  ownerId: z.uuid().nullish(),
  // Where the deployed app opens in a browser. Absolute http(s) only, so the
  // link can never carry a `javascript:` or other scheme.
  url: z
    .string()
    .trim()
    .pipe(z.union([z.literal(""), z.url({ protocol: /^https?$/ }).max(2048)]))
    .nullish()
    .transform((v) => (v ? v : null)),
});

// Which optional services an environment has. Backend is always present;
// database and frontend are off for apps without a database or whose backend
// also serves the web UI.
const SERVICE_REQUIREMENTS = [
  {
    flag: "hasDatabase",
    fields: [
      "dbServerId",
      "dbServiceType",
      "dbServiceName",
      "dbType",
      "dbName",
      "dbBackupPath",
    ],
  },
  {
    flag: "hasFrontend",
    fields: ["frontendServerId", "frontendServiceType", "frontendServiceName"],
  },
] as const;

// A shared database takes its server, container, engine and backup path from
// the database host, so it needs the host (by id, or by server + container)
// and its own names instead.
const SHARED_DB_REQUIRED = ["dbName", "dbRole", "dbPasswordVariable"] as const;

type SharedDbFields = Partial<
  Pick<
    z.infer<typeof environmentFields>,
    | "dbKind"
    | "dbName"
    | "dbRole"
    | "databaseHostId"
    | "dbServerId"
    | "dbServiceName"
  >
>;

// The shared database and role names must be plain identifiers.
function checkSharedDbNames(value: SharedDbFields, ctx: z.RefinementCtx) {
  if (value.dbKind !== "shared") return;
  for (const field of ["dbName", "dbRole"] as const) {
    const name = value[field];
    if (name != null && !sharedDatabaseNameSchema.safeParse(name).success) {
      ctx.addIssue({
        code: "custom",
        path: [field],
        message: "Invalid shared database name",
      });
    }
  }
}

export const environmentInputSchema = environmentFields
  .extend({
    hasDatabase: z.boolean().default(true),
    hasFrontend: z.boolean().default(true),
  })
  .superRefine((value, ctx) => {
    const required = (field: keyof typeof value) => {
      if (value[field] == null) {
        ctx.addIssue({ code: "custom", path: [field], message: "Required" });
      }
    };
    for (const { flag, fields } of SERVICE_REQUIREMENTS) {
      if (!value[flag]) continue;
      if (flag === "hasDatabase" && value.dbKind === "shared") {
        for (const field of SHARED_DB_REQUIRED) required(field);
        if (!(value.databaseHostId || value.dbServerId)) {
          required("databaseHostId");
        }
        if (!value.databaseHostId && value.dbServerId) {
          required("dbServiceName");
        }
        continue;
      }
      for (const field of fields) {
        if (value[field] === undefined) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: "Required",
          });
        }
      }
    }
    checkSharedDbNames(value, ctx);
  });

// A partial patch: the flags have no default here, so an absent flag leaves
// the stored services alone (see server/services/environments#updateEnvironment).
export const environmentUpdateSchema = environmentFields
  .partial()
  .extend({
    hasDatabase: z.boolean().optional(),
    hasFrontend: z.boolean().optional(),
    // A rename of the URL name. Only shaped here: the service refuses a bad
    // or taken slug with a coded error the form shows on the field
    // (lib/setup/slug#envSlugProblem, environments#requireAvailableEnvSlug).
    slug: z.string().trim().max(64).optional(),
  })
  .superRefine(checkSharedDbNames);
// An edit never switches a server's sign-in: that is the key actions' job.
export const serverUpdateSchema = z.object(serverFields).partial();

// A database host: a Postgres container on a server that environments share
// (server/services/database-hosts).
export const databaseHostInputSchema = z.object({
  serverId: uuidSchema,
  // A container name as docker accepts it; it is shell-quoted anyway.
  containerName: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/, "Invalid container name"),
  // Where backups are written, inside the container.
  backupPath: z
    .string()
    .trim()
    .min(2)
    .max(1024)
    .regex(/^\/[^\0\n]*$/, "Backup path must be absolute"),
  label: z.string().trim().min(1).max(200),
  // The Docker network other containers reach it on. Left out, it defaults to
  // the container's first user-defined network, read when it is verified.
  network: dockerNetworkSchema.optional(),
});
export const databaseHostNetworkSchema = z.object({
  network: dockerNetworkSchema.nullable(),
});
export type DatabaseHostInput = z.infer<typeof databaseHostInputSchema>;

// =========================
// Issue tracker
// =========================

export const issueStatusSchema = z.enum([
  "open",
  "in_progress",
  "resolved",
  "closed",
]);
export const issueTypeSchema = z.enum(["bug", "task", "story", "epic"]);
export const issuePrioritySchema = z.enum(["low", "medium", "high", "urgent"]);

export const issueInputSchema = z.object({
  projectId: z.uuid(),
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(20_000).default(""),
  type: issueTypeSchema.default("task"),
  priority: issuePrioritySchema.default("medium"),
  // Optional deployment where the issue was observed.
  environmentId: z.uuid().nullish(),
  assigneeId: z.uuid().nullish(),
  parentId: z.uuid().nullish(),
  // Set in the same request (the create dialog's chips): any status of the
  // workflow, and workspace labels (repeats collapse to one).
  status: issueStatusSchema.default("open"),
  labelIds: z.array(z.uuid()).max(100).default([]),
});
export type IssueInput = z.infer<typeof issueInputSchema>;

export const issueUpdateSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().trim().max(20_000).optional(),
  status: issueStatusSchema.optional(),
  // An exact Jira status of a synced issue; implies the Menara status.
  jiraStatusId: z.string().max(64).optional(),
  type: issueTypeSchema.optional(),
  priority: issuePrioritySchema.optional(),
  environmentId: z.uuid().nullish(),
  assigneeId: z.uuid().nullish(),
  parentId: z.uuid().nullish(),
  // The issue's `updatedAt` as the editor last saw it (an ISO timestamp).
  // When sent, the update only applies if the row is unchanged since, so a
  // stale title/description edit is refused (409 issueChanged) rather than
  // overwriting someone else's.
  expectedUpdatedAt: isoDateTimeSchema.optional(),
});

// A recorded QA test result against the issue's environment.
export const testRunSchema = z.object({
  issueId: z.uuid(),
  passed: z.boolean(),
  note: z.string().trim().max(20_000).optional(),
});
export type TestRunInput = z.infer<typeof testRunSchema>;

export type ServerInput = z.infer<typeof serverInputSchema>;
export type EnvironmentInput = z.infer<typeof environmentInputSchema>;

// =========================
// Storage explorer
// =========================

// An environment's one storage (environment_storage): where its bucket is,
// plus the key prefix it is confined to. The prefix is only bounded here; the
// service normalises it (normalizeKeyPrefix) and answers a bad one with a
// coded 400. A blank or omitted secret keeps the stored one, which the
// service allows only while the location is unchanged.
export const environmentStorageSchema = z.object({
  endpoint: z.url().max(2048),
  region: z.string().trim().min(1).max(100),
  bucket: z.string().trim().min(1).max(255),
  accessKeyId: z.string().trim().min(1).max(512),
  secretKey: z.string().max(1024).optional(),
  forcePathStyle: z.boolean(),
  keyPrefix: z.string().max(2048).nullish(),
});
export type EnvironmentStorageInput = z.infer<typeof environmentStorageSchema>;

// The longest key S3 accepts is 1024 bytes; a prefix must leave room for one.
const MAX_KEY_PREFIX_BYTES = 1000;

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const ENCODED_SEPARATOR_OR_DOT = /%(2e|2f|5c)/i;

/**
 * Whether one segment of an S3 key (the text between two "/") could name
 * something outside the folder it sits in, now or after a layer below decodes
 * it: a "." or ".." segment, a backslash, a control character, or a
 * percent-encoded (also double-encoded) dot, slash or backslash. Each decoded
 * form is also checked after NFKC, so fullwidth lookalikes ("．．", "／") that
 * a normalising proxy would fold into "." and "/" count too. S3 itself treats
 * keys as opaque strings; this is defence in depth for the confinement to a
 * key prefix.
 */
export function unsafeKeySegment(segment: string): boolean {
  const forms = [segment];
  let current = segment;
  for (let i = 0; i < 4; i++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      break;
    }
    if (next === current) break;
    forms.push(next);
    current = next;
  }
  return forms.some((form) =>
    [form, form.normalize("NFKC")].some(
      (f) =>
        f === "." ||
        f === ".." ||
        f.includes("/") ||
        f.includes("\\") ||
        CONTROL_CHARS.test(f) ||
        ENCODED_SEPARATOR_OR_DOT.test(f)
    )
  );
}

/**
 * Normalise a typed key prefix: trimmed, leading slashes stripped, one
 * trailing "/" added; blank (or only "/") is null, the whole bucket. Refused:
 * empty segments ("a//b"), "." and ".." segments, and every unsafeKeySegment.
 * Pure and client-safe, so a form can apply the rule the server judges by.
 */
export function normalizeKeyPrefix(
  input: string | null | undefined
): { ok: true; prefix: string | null } | { ok: false } {
  const stripped = (input ?? "").trim().replace(/^\/+/, "");
  if (stripped === "") return { ok: true, prefix: null };
  const prefix = stripped.endsWith("/") ? stripped : `${stripped}/`;
  if (new TextEncoder().encode(prefix).length > MAX_KEY_PREFIX_BYTES) {
    return { ok: false };
  }
  const segments = prefix.slice(0, -1).split("/");
  if (segments.some((s) => s === "" || unsafeKeySegment(s))) {
    return { ok: false };
  }
  return { ok: true, prefix };
}

/**
 * The stored form of an S3 endpoint: trimmed, without trailing slashes. The
 * backup destination keeps it this way, and environment archives record it,
 * so "the same place" is a plain string compare.
 */
export function normalizeS3Endpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, "");
}

/**
 * The place an S3 endpoint names, for comparing locations: every spelling of
 * one endpoint maps to the same key. Scheme, userinfo, query, fragment and
 * trailing slashes are ignored, the host is lowercased without a trailing
 * dot, and a default port (80, 443, under either scheme) is dropped; a
 * non-default port and a non-root path stay. A value that does not parse is
 * compared trimmed and lowercased.
 */
export function s3EndpointKey(endpoint: string): string {
  const trimmed = endpoint.trim();
  let url: URL;
  try {
    url = new URL(
      /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    );
  } catch {
    return normalizeS3Endpoint(trimmed).toLowerCase();
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  const port =
    url.port === "" || url.port === "80" || url.port === "443"
      ? ""
      : `:${url.port}`;
  const path = url.pathname.replace(/\/+$/, "");
  return `${host}${port}${path}`;
}

/**
 * Whether two S3 locations are the same bucket of the same endpoint, however
 * the endpoint is spelled (s3EndpointKey).
 */
export function sameS3Bucket(
  a: { endpoint: string; bucket: string },
  b: { endpoint: string; bucket: string }
): boolean {
  return (
    s3BucketKey(a.bucket) === s3BucketKey(b.bucket) &&
    s3EndpointKey(a.endpoint) === s3EndpointKey(b.endpoint)
  );
}

/** A bucket name for comparing locations: trimmed, lowercased. */
export function s3BucketKey(bucket: string): string {
  return bucket.trim().toLowerCase();
}

// The instance backup destination (Admin › Instance › Backups): an S3 bucket
// with its own credentials and an optional key prefix (normalised by the
// service, like an environment's, and answered with a coded 400 when bad).
// A blank or omitted secret keeps the stored one, only for the stored
// location.
export const backupDestinationInputSchema = z.object({
  endpoint: z.url().max(2048),
  region: z.string().trim().min(1).max(100),
  bucket: z.string().trim().min(1).max(255),
  accessKeyId: z.string().trim().min(1).max(512),
  secretKey: z.string().max(1024).optional(),
  forcePathStyle: z.boolean(),
  keyPrefix: z.string().max(2048).nullish(),
});
export type BackupDestinationInput = z.infer<
  typeof backupDestinationInputSchema
>;

// --- Jira integration ---

export const jiraFlavorSchema = z.enum(["cloud", "datacenter"]);

export const jiraConnectionInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    baseUrl: z.url().max(2048),
    flavor: jiraFlavorSchema,
    // Cloud authenticates as email:token over Basic; Data Center uses a bearer
    // PAT with no username, so the field is only required for cloud.
    email: z.email().max(320).nullish(),
    apiToken: z.string().min(1).max(2048),
  })
  .refine((v) => v.flavor !== "cloud" || !!v.email, {
    message: "Email is required for Jira Cloud",
    path: ["email"],
  });

// Update allows omitting apiToken ("leave blank to keep"). Not derived from the
// input schema with .partial(): a ZodEffects (the .refine above) can't be made
// partial, and a partial update has nothing to cross-validate anyway.
export const jiraConnectionUpdateSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  baseUrl: z.url().max(2048).optional(),
  flavor: jiraFlavorSchema.optional(),
  email: z.email().max(320).nullish(),
  apiToken: z.string().min(1).max(2048).optional(),
});

// A Jira project key: uppercase letters/digits, starting with a letter. Bounded
// because it is interpolated into the JQL the sweep builds.
export const jiraProjectKeySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    /^[A-Z][A-Z0-9_]{1,50}$/,
    "Jira project key must start with a letter and contain only letters, digits, or underscores"
  );

export const jiraProjectLinkSchema = z.object({
  projectId: z.uuid(),
  connectionId: z.uuid(),
  jiraProjectKey: jiraProjectKeySchema,
  // AND-ed into the sweep's JQL verbatim. Bounded, and NUL-free so it can't
  // truncate the query — Jira parses and rejects anything else itself, and it
  // is admin-entered config, not user input.
  jqlFilter: z
    .string()
    .trim()
    .max(1000)
    .refine((v) => !v.includes("\0"), "Filter must not contain NUL")
    .nullish(),
  enabled: z.boolean(),
  pushEnabled: z.boolean(),
  // Free-form; normalized and validated against the enums in lib/jira/mapping.
  mappingOverrides: z.unknown().nullish(),
  // The settings form's status choices, by Jira status id. The server keeps
  // only ids already in the stored map (see applyStatusMapEdits).
  statusMap: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        status: issueStatusSchema,
        isDefault: z.boolean(),
      })
    )
    .max(200)
    .optional(),
});

export type JiraConnectionInput = z.infer<typeof jiraConnectionInputSchema>;
export type JiraProjectLinkInput = z.infer<typeof jiraProjectLinkSchema>;

// A browsed location. `kind` selects the backend; the id names the
// environment (whose one object storage is browsed) or the server.
// Credentials are NEVER part of this — the action layer loads them.
export const explorerSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("s3"), environmentId: z.uuid() }),
  z.object({ kind: z.literal("sftp"), serverId: z.uuid() }),
]);

// An untrusted path/key from the client. Bounded length; the backends' own
// normalizeS3Key / confineSftpPath enforce the real traversal defence. Reject
// NUL bytes here since neither a key nor a filesystem path may contain one.
export const explorerPathSchema = z
  .string()
  .max(4096)
  .refine((p) => !p.includes("\0"), "Path must not contain NUL");

// Editing a file loads it whole into the browser and posts it back whole, so
// the size is capped. Lives here (not in lib/explorer, which is server-only) so
// the client editor can show the same limit it will be judged against.
export const MAX_EDITABLE_BYTES = 512 * 1024;

// How the file terminates its lines, remembered on read so a CRLF file doesn't
// get rewritten to LF by the editor. See lib/explorer/text.ts.
export const explorerEolSchema = z.enum(["lf", "crlf"]);

// Edited file content. UTF-8 bytes are the real limit; `length` (UTF-16 units)
// is never larger than the byte count, so it is a cheap pre-filter that avoids
// encoding a hostile multi-megabyte payload just to reject it.
export const explorerTextSchema = z
  .string()
  .max(MAX_EDITABLE_BYTES)
  .refine(
    (s) => new TextEncoder().encode(s).length <= MAX_EDITABLE_BYTES,
    "File is too large to edit"
  );

// A single path segment (folder/file name) typed for mkdir/rename or carried by
// an upload. No slashes and no traversal, so the caller can join it onto a
// validated parent. C0/C1 control characters (NUL included) are rejected too:
// they are legal in neither an S3 key nor a POSIX filename, and a NUL in
// particular truncates the path at the C layer underneath ssh2.
export const explorerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
    /^[^/\\\u0000-\u001f\u007f-\u009f]+$/,
    "Name must not contain path separators or control characters"
  )
  .refine((n) => n !== "." && n !== "..", "Reserved name");

// A path relative to the upload destination, e.g. "src/lib/util.ts" for a file
// picked as part of a folder upload. Every segment must clear the same bar as a
// typed name, so a browser-supplied webkitRelativePath can't smuggle traversal
// or separators past the destination join.
export const explorerRelativePathSchema = z
  .string()
  .max(4096)
  .transform((s) => s.replace(/\\/g, "/").split("/").filter(Boolean))
  // Depth bound: a hostile client shouldn't be able to make the server mkdir a
  // thousand nested levels before the write.
  .refine((segments) => segments.length > 0 && segments.length <= 64, {
    message: "Relative path is empty or too deep",
  })
  .refine(
    (segments) =>
      segments.every((s) => explorerNameSchema.safeParse(s).success),
    { message: "Relative path contains an invalid segment" }
  )
  .transform((segments) =>
    segments.map((s) => explorerNameSchema.parse(s)).join("/")
  );

// =========================
// Team Knowledge Base
// =========================

export const knowledgeIdSchema = z.uuid();

// Slugs are interpolated into URLs and queried with `eq`. Constrain to a
// lowercase kebab token so they stay URL-safe and collision checks are stable.
export const knowledgeSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "Slug must be lowercase letters, digits, and single hyphens"
  );

export const collectionInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  icon: z.string().trim().max(60).nullish(),
  description: z.string().trim().max(500).nullish(),
  // Org roles that see the collection; empty or absent = everyone with
  // knowledge:read. Only the shape here: the write core checks the roles
  // (lib/knowledge#parseVisibleToRoles) and refuses with a stable code, which
  // a schema failure at the route could not carry.
  visibleToRoles: z.array(z.string().max(40)).max(32).optional(),
});
export const collectionUpdateSchema = collectionInputSchema.partial();

export const collectionMoveSchema = z.object({
  collectionId: z.uuid(),
  // Fractional-index rank computed client-side from the drop neighbours.
  rank: z.string().min(1).max(100),
});

export const docTypeSchema = z.enum(["doc", "runbook", "spec", "requirement"]);

export const documentInputSchema = z.object({
  collectionId: z.uuid(),
  parentId: z.uuid().nullish(),
  title: z.string().trim().min(1).max(255),
  docType: docTypeSchema.default("doc"),
  // Markdown body. Generous ceiling — these are wiki pages, not blobs.
  content: z.string().max(500_000).default(""),
  projectId: z.uuid().nullish(),
  // null = draft, ISO date = published. Optional; absent defaults to draft.
  publishedAt: z.union([z.iso.datetime({ offset: true }), z.null()]).optional(),
});

export const documentUpdateSchema = z
  .object({
    title: z.string().trim().min(1).max(255),
    docType: docTypeSchema,
    content: z.string().max(500_000),
    parentId: z.uuid().nullish(),
    collectionId: z.uuid(),
    projectId: z.uuid().nullish(),
    // null = unpublish (back to draft), Date = publish.
    publishedAt: z.union([z.iso.datetime({ offset: true }), z.null()]),
    // Optimistic-concurrency token: the version the editor loaded. When present
    // the update is rejected if the stored version moved (concurrent edit).
    expectedVersion: z.number().int().nonnegative(),
  })
  .partial();

// Reorder/move payload for drag-and-drop in the tree. collectionId is the
// destination collection (a drop can cross collections); the action cascades it
// to the moved subtree so grouping stays consistent.
export const documentMoveSchema = z.object({
  documentId: z.uuid(),
  collectionId: z.uuid(),
  parentId: z.uuid().nullish(),
  // Fractional-index rank string computed client-side from the drop neighbours.
  rank: z.string().min(1).max(100),
});

// Search box input. websearch_to_tsquery tolerates arbitrary text, but bound
// the length so a pathological query can't pin the planner.
export const knowledgeSearchSchema = z.string().trim().min(1).max(200);

// Attachment upload ceiling. 10 MB is generous for screenshots/diagrams while
// bounding the request body the upload route buffers whole in memory. Originals
// rarely need more — imgproxy downscales on read (see the GET asset route), so
// the stored bytes are never served at full size. The route also magic-byte
// sniffs the bytes (raster only — SVG is rejected as an XSS vector).
export const KNOWLEDGE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

// Issue attachments accept any file (logs, screenshots, PDFs), served as a
// download — so no image sniffing, just a hard size ceiling.
export const ISSUE_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
export const issueIdSchema = z.uuid();

export type CollectionInput = z.infer<typeof collectionInputSchema>;
export type DocumentInput = z.infer<typeof documentInputSchema>;
export type DocumentUpdate = z.infer<typeof documentUpdateSchema>;

// --- Cloudflare Tunnel subdomains ---

export const cloudflareZoneInputSchema = z.object({
  // The apex domain hostnames are published under, e.g. "example.net".
  name: z
    .string()
    .trim()
    .toLowerCase()
    .max(253)
    .regex(
      /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/,
      "Enter a domain like example.com"
    ),
  // Cloudflare zone IDs are 32 lowercase hex characters.
  zoneId: z
    .string()
    .trim()
    .regex(
      /^[0-9a-f]{32}$/,
      "A Cloudflare zone ID is 32 hexadecimal characters"
    ),
  // Optional: a zone without its own token uses the Cloudflare account's.
  apiToken: z.string().trim().min(1).max(1024).optional(),
});

// Update allows omitting apiToken ("leave blank to keep the current token").
export const cloudflareZoneUpdateSchema = cloudflareZoneInputSchema.partial();

// Absolute POSIX path with no traversal segment. `stackDir` is interpolated
// into shell commands (shq-quoted) and joined with `configPath` to address a
// file over SFTP, so both layers get a conservative shape here rather than
// trusting a client-supplied string.
const absolutePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^\/[^\0]*$/, "Enter an absolute path starting with /")
  .refine((p) => !p.split("/").includes(".."), "Path must not contain '..'")
  .refine((p) => p === "/" || !p.endsWith("/"), "Path must not end with /");

// Docker/Compose object names. Same character class Docker itself enforces.
const containerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/,
    "Enter a container name (letters, digits, and _ . -)"
  );

export const tunnelInputSchema = z.object({
  zoneId: uuidSchema,
  serverId: uuidSchema,
  name: z.string().trim().min(1).max(200),
  // The tunnel's own UUID — the `tunnel:` key of its config.yml, and the label
  // its hostnames CNAME to as `<id>.cfargotunnel.com`.
  tunnelId: z.uuid(),
  stackDir: absolutePathSchema,
  // Relative to stackDir, because it is a bind-mount source inside the stack.
  configPath: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^/\0][^\0]*$/, "Enter a path relative to the stack directory")
    .refine((p) => !p.split("/").includes(".."), "Path must not contain '..'"),
  containerName: containerNameSchema,
});

export const tunnelUpdateSchema = tunnelInputSchema.partial();

// One flat DNS label — NOT a dotted name.
//
// This enforces the rule that shapes every hostname on these tunnels:
// Cloudflare's free Universal SSL certificate covers `*.zone` and nothing
// deeper, so `app.team.example.com` would be served a certificate that does not
// match it. A multi-level name needs paid Advanced Certificate Manager, so the
// Menara refuses one rather than publishing a hostname that fails TLS.
export const subdomainLabelSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    "Use one flat label: lowercase letters, digits and hyphens, not starting or ending with a hyphen"
  )
  .refine(
    (label) => !label.includes("."),
    "Use a single flat label — Cloudflare's free Universal SSL only covers one level under the zone"
  );

export const tunnelRouteInputSchema = z.object({
  tunnelId: uuidSchema,
  label: subdomainLabelSchema,
  // Origin container name and the port it listens on INSIDE its network — not
  // a port published on the host, which is what the tunnel exists to close.
  originHost: containerNameSchema,
  originPort: z.coerce.number().int().min(1).max(65535),
});

// Deleting a route is keyed by the fully-qualified hostname shown in the table,
// so it round-trips exactly what the operator confirmed.
export const tunnelHostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/,
    "Invalid hostname"
  );

export type CloudflareZoneInput = z.infer<typeof cloudflareZoneInputSchema>;
export type TunnelInput = z.infer<typeof tunnelInputSchema>;
export type TunnelRouteInput = z.infer<typeof tunnelRouteInputSchema>;

// Mailpit connection for one environment. Empty `url` = disconnect. An omitted
// `password` keeps the stored one ("blank = keep", like dbPassword).
export const mailpitSettingsSchema = z.object({
  url: z.union([
    z.literal(""),
    z
      .url({ protocol: /^https?$/ })
      .max(2048)
      // Credentials belong in the encrypted username/password columns, not
      // embedded in the URL (stored in clear and easy to leak into logs).
      .refine((u) => {
        // Refinements still run after a failed .url() check.
        try {
          const { username, password } = new URL(u);
          return !username && !password;
        } catch {
          return true;
        }
      }, "URL must not contain credentials"),
  ]),
  username: z.string().trim().max(255).nullish(),
  password: z.string().max(1024).optional(),
});
export type MailpitSettingsInput = z.infer<typeof mailpitSettingsSchema>;

// Mailpit message ids are short base62 tokens (older versions: UUIDs); part
// ids are dotted MIME paths ("1", "1.2"). Both end up in upstream URL paths.
export const mailpitIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const mailpitPartIdSchema = z
  .string()
  .max(32)
  .regex(/^\d+(?:\.\d+)*$/);

export const mailListInputSchema = z.object({
  query: z.string().trim().max(500).default(""),
  start: z.number().int().min(0).max(1_000_000).default(0),
});

// What an inbox delete targets. `ids` must be non-empty: Mailpit reads an
// empty id list as "delete everything", which only the explicit `all` scope
// may mean.
export const mailDeleteTargetSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("ids"),
    ids: z.array(mailpitIdSchema).min(1).max(500),
  }),
  z.object({
    scope: z.literal("search"),
    query: z.string().trim().min(1).max(500),
  }),
  z.object({ scope: z.literal("all") }),
]);
export type MailDeleteTarget = z.infer<typeof mailDeleteTargetSchema>;

// --- User profiles ---

export const PROFILE_LIMITS = {
  name: 100,
  preferredName: 40,
  title: 80,
  bio: 280,
  statusText: 80,
} as const;
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

export const timeZoneSchema = z
  .string()
  .refine(isValidTimeZone, "Unknown timezone");

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");

export const workingHoursSchema = z
  .object({
    days: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .refine((d) => new Set(d).size === d.length, "Duplicate day"),
    start: hhmm,
    end: hhmm,
  })
  // HH:MM strings compare correctly as text. Overnight shifts are out of scope.
  .refine(
    (w) => w.start < w.end,
    "End must be after start"
  ) satisfies z.ZodType<WorkingHours>;

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

export const statusEmojiSchema = z
  .string()
  .refine(
    (v) =>
      [...graphemes.segment(v)].length === 1 &&
      new TextEncoder().encode(v).length <= 32 &&
      /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(v),
    "Pick a single emoji"
  );

// Trimmed optional text: "" and whitespace become null so the column stays clean.
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .transform((v) => v ?? null);

/**
 * Trim and collapse runs of whitespace to one space. Names are unique and
 * resolve @mentions, so "Ana  Maria" must not coexist with "Ana Maria".
 */
export function normalizeDisplayName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

export const profileInputSchema = z.object({
  name: z
    .string()
    .overwrite(normalizeDisplayName)
    .min(1)
    .max(PROFILE_LIMITS.name),
  // Omitted = unchanged (undefined is skipped by the update); null or blank
  // clears it. .optional() wraps the transform so undefined stays undefined.
  preferredName: optionalText(PROFILE_LIMITS.preferredName).optional(),
  title: optionalText(PROFILE_LIMITS.title),
  bio: optionalText(PROFILE_LIMITS.bio),
  timezone: timeZoneSchema.nullable(),
  workingHours: workingHoursSchema.nullable(),
});
export type ProfileInput = z.infer<typeof profileInputSchema>;

export const statusInputSchema = z
  .object({
    emoji: statusEmojiSchema.nullable(),
    text: optionalText(PROFILE_LIMITS.statusText),
    expiresAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .refine((s) => s.emoji !== null || s.text !== null, "Status is empty");
export type StatusInput = z.infer<typeof statusInputSchema>;
