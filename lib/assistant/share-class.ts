import { z } from "zod";
import "@/lib/actions/index";
import { riskOf, strongOf } from "@/lib/actions/approval-rule";
import { permissionFor, permissionVariants } from "@/lib/actions/permission";
import { type AnyActionDefinition, listActions } from "@/lib/actions/registry";
import type { ActionArea, ActionPermission } from "@/lib/actions/types";
import type { ProjectPermissions } from "@/lib/permissions";
import { assistantToolName, FIND_ACTIONS } from "./action-tools";

/**
 * What a call that returned data means for sharing its chat, from the
 * action's own definition: nothing beyond the project it touched (plain), a
 * permission its reader must hold too (protected), or no sharing at all.
 * What cannot be judged counts as the strictest.
 */
export type ShareClass =
  | { kind: "plain" }
  | { kind: "protected"; permissions: ProjectPermissions[] }
  | { kind: "unshareable" };

/** Areas whose every result is protected data, a write's included. */
const PROTECTED_AREAS: ReadonlySet<ActionArea> = new Set([
  "dbClient",
  "mail",
  "variables",
]);

/** What everyone who sees a project holds on it. */
const PLAIN_READS: ReadonlySet<string> = new Set([
  "project:read",
  "deploy:view",
  "assistant:use",
]);

/** Org-wide, but only a warning case (the dialog says so). */
const WARNING_ONLY = "recent_activity";

/**
 * Reads whose core shows more to who holds more than their statement asks:
 * variable names, the repositories of the whole CI connection.
 */
const FULLER_READS: Readonly<Record<string, ProjectPermissions>> = {
  get_setup_copy_source: { variable: ["read"] },
  list_importable_repositories: { deploy: ["configure"] },
};

/** The actions the Assistant offers under `tool`, one per question context. */
export function definitionsOf(tool: string): AnyActionDefinition[] {
  return listActions().filter((def) => assistantToolName(def) === tool);
}

/** Whether the call reads; one that cannot be told apart does. */
export function readsWith(def: AnyActionDefinition, input: unknown): boolean {
  try {
    return riskOf(def, input) === "read";
  } catch {
    return true;
  }
}

type JsonSchema = {
  type?: string;
  format?: string;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
} & Partial<Record<"anyOf" | "oneOf" | "allOf", JsonSchema[]>>;

const branchesOf = (schema: JsonSchema): JsonSchema[] => [
  schema,
  ...[schema.anyOf, schema.oneOf, schema.allOf].flatMap((group) =>
    (group ?? []).flatMap(branchesOf)
  ),
];

/** Every top-level field the action's input can have. */
export const fieldsOf = (def: AnyActionDefinition): [string, JsonSchema][] =>
  branchesOf(
    z.toJSONSchema(def.input, {
      io: "input",
      unrepresentable: "any",
    }) as JsonSchema
  ).flatMap(({ properties }) => Object.entries(properties ?? {}));

/** Whether an input summary drops the field (turn-parts summarizeToolInput). */
const isDropped = (field: JsonSchema): boolean =>
  branchesOf(field).some(
    ({ type, items }) =>
      type === "object" || (type === "array" && items?.type !== "string")
  );

/**
 * Whether the action's rules follow the input, and `input` lacks a field a
 * summary would have dropped: then the call may have set it.
 */
function mayHaveLostRule(def: AnyActionDefinition, input: unknown): boolean {
  if (typeof def.strong !== "function" && !("variants" in def.permission)) {
    return false;
  }
  const given = (input ?? {}) as Record<string, unknown>;
  return fieldsOf(def).some(
    ([key, field]) => given[key] === undefined && isDropped(field)
  );
}

const ID_NAME = /(^|_)(id|ids|key|keys|slug)$|(Id|Ids|Key|Keys|Slug)$/;

const holdsUuid = (field: JsonSchema): boolean =>
  branchesOf(field).some(
    ({ format, items }) =>
      format === "uuid" || (items !== undefined && holdsUuid(items))
  );

/** The inputs of the action that look like an id, by name or format. */
export const idInputsOf = (def: AnyActionDefinition): string[] => [
  ...new Set(
    fieldsOf(def).flatMap(([key, field]) =>
      ID_NAME.test(key) || holdsUuid(field) ? [key] : []
    )
  ),
];

/**
 * Whether an id-like input names something a project holds or uses
 * ("target"): a call that names one and nothing that is still found has lost
 * its project. "person": a user, whose id a copy leaves out (share-content
 * USER_ID_INPUTS). "other": secrets, groups, the owner's own things. A test
 * makes every id-like input of the registry decided here.
 */
export const ID_INPUTS: Readonly<
  Record<string, "target" | "person" | "other">
> = {
  accessIdpId: "other",
  accessKeyId: "other",
  accessPolicyId: "other",
  accountId: "other",
  after: "other",
  apiKey: "other",
  appId: "target",
  around: "other",
  attachmentId: "target",
  attachment_id: "target",
  backendMockTimeApiKey: "other",
  backendServerId: "target",
  backupId: "target",
  before: "other",
  commentId: "target",
  componentKey: "target",
  connectionId: "target",
  conversationId: "target",
  copyFromEnvironmentId: "target",
  cursorId: "target",
  databaseHostId: "target",
  dbServerId: "target",
  defaultServerId: "target",
  deploymentId: "target",
  environmentId: "target",
  environmentSlug: "target",
  file_id: "other",
  from: "other",
  frontendServerId: "target",
  groupId: "other",
  guestId: "target",
  id: "target",
  into: "other",
  invitationId: "other",
  invitationIds: "other",
  issue_key: "target",
  jiraAccountId: "other",
  jiraProjectKey: "other",
  key: "target",
  keys: "target",
  messageId: "target",
  ownerId: "person",
  parentCommentId: "target",
  projectId: "target",
  projectKey: "target",
  releaseId: "target",
  revisionId: "target",
  rootId: "target",
  runId: "target",
  runIds: "target",
  secretKey: "other",
  serverId: "target",
  serverIds: "target",
  slug: "target",
  stepId: "target",
  tokenId: "other",
  tunnelId: "target",
  userId: "person",
  userIds: "person",
  zoneId: "target",
};

/** The same names meaning something else in one tool, by `tool.input`. */
const ID_INPUT_EXCEPTIONS: ReadonlySet<string> = new Set([
  // Only filters a list open to whoever works with projects.
  "list_database_hosts.serverId",
  // The owner's own.
  "delete_saved_view.id",
  "mark_notification_read.id",
]);

/**
 * Whether the call gave an id that names a target. One that is not decided
 * does, and so does a call whose input was not recorded but takes one.
 */
export function namesTarget(def: AnyActionDefinition, input: unknown): boolean {
  const given = input as Record<string, unknown> | undefined;
  return idInputsOf(def).some(
    (key) =>
      ID_INPUTS[key] !== "other" &&
      ID_INPUTS[key] !== "person" &&
      !ID_INPUT_EXCEPTIONS.has(`${assistantToolName(def)}.${key}`) &&
      (given === undefined || (given[key] ?? "") !== "")
  );
}

function needsStrong(def: AnyActionDefinition, input: unknown): boolean {
  try {
    return strongOf(def, input) || mayHaveLostRule(def, input);
  } catch {
    return true;
  }
}

function statementsOf(
  def: AnyActionDefinition,
  input: unknown
): readonly ActionPermission[] {
  try {
    return [permissionFor(def, input)];
  } catch {
    return permissionVariants(def);
  }
}

/** An org right other than the knowledge base's and projects' own. */
const isOrgWide = ({ org }: Extract<ActionPermission, { org: unknown }>) =>
  Object.keys(org).some((key) => key !== "knowledge" && key !== "project");

const isPlain = (permission: ProjectPermissions): boolean =>
  Object.entries(permission).every(([resource, actions]) =>
    actions.every((action) => PLAIN_READS.has(`${resource}:${action}`))
  );

function classOf(def: AnyActionDefinition, input: unknown): ShareClass {
  if (needsStrong(def, input)) return { kind: "unshareable" };
  const reads = readsWith(def, input);
  const statements = statementsOf(def, input);
  if (
    assistantToolName(def) !== WARNING_ONLY &&
    statements.some(
      (statement) =>
        ("org" in statement && isOrgWide(statement)) ||
        ("engineerAnywhere" in statement && reads)
    )
  ) {
    return { kind: "unshareable" };
  }
  const fuller = FULLER_READS[assistantToolName(def)];
  const permissions = fuller
    ? [fuller]
    : statements.flatMap((statement) =>
        "project" in statement ? [statement.project] : []
      );
  return PROTECTED_AREAS.has(def.area) || (reads && !permissions.every(isPlain))
    ? { kind: "protected", permissions }
    : { kind: "plain" };
}

/**
 * The class of a successful call, by the tool name the Assistant called and
 * the input as recorded (a summary; undefined when none was).
 */
export function shareClassOf(toolName: string, input: unknown): ShareClass {
  if (toolName === FIND_ACTIONS) return { kind: "plain" };
  const classes = definitionsOf(toolName).map((def) => classOf(def, input));
  if (
    classes.length === 0 ||
    classes.some(({ kind }) => kind === "unshareable")
  ) {
    return { kind: "unshareable" };
  }
  const permissions = classes.flatMap((found) =>
    found.kind === "protected" ? found.permissions : []
  );
  return classes.some(({ kind }) => kind === "protected")
    ? { kind: "protected", permissions }
    : { kind: "plain" };
}
