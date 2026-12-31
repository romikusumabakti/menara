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
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
} & Partial<Record<"anyOf" | "oneOf" | "allOf", JsonSchema[]>>;

const branchesOf = (schema: JsonSchema): JsonSchema[] => [
  schema,
  ...[schema.anyOf, schema.oneOf, schema.allOf].flatMap((group) =>
    (group ?? []).flatMap(branchesOf)
  ),
];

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
  const schema = z.toJSONSchema(def.input, {
    io: "input",
    unrepresentable: "any",
  }) as JsonSchema;
  const given = (input ?? {}) as Record<string, unknown>;
  return branchesOf(schema).some(({ properties }) =>
    Object.entries(properties ?? {}).some(
      ([key, field]) => given[key] === undefined && isDropped(field)
    )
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
