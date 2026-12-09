// The access model in one place, as better-auth access-control statements.
// Pure and client-safe, so the server guards (lib/authz) and the button-hiding
// UI read the same table.
//
// Each user holds one global job role (`user.role`, ORG_ROLES). It decides
// both the org-level rights (orgRoles) and, on every project the user can see,
// which project statement set applies (ProjectRole: viewer, qa or engineer).
// ProjectRole is that statement-set key, not a stored per-project value.
// admin, infra and observer see every project; engineer, qa, ba and pm see
// the projects they are members of. ba and pm hold exactly the qa set (they
// only carry a different label). staff sees no project at all, even with a
// membership row, and only reads the knowledge base; it is also the floor for
// a user nobody assigned a role to. Roles are defined in code on purpose;
// admins only assign them.

import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements } from "better-auth/plugins/admin/access";

export const ORG_ROLES = [
  "admin",
  "infra",
  "engineer",
  "qa",
  "ba",
  "pm",
  "staff",
  "observer",
] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

// The project statement sets a job role maps to (projectRoleForOrgRole).
export const PROJECT_ROLES = ["viewer", "qa", "engineer"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

// Org-scoped statements. `user`/`session` extend better-auth's admin-plugin
// defaults so its own endpoints (setRole, banUser, …) resolve against the
// same roles.
const orgStatements = {
  ...defaultStatements,
  user: [...defaultStatements.user, "invite", "offboard"],
  project: ["create", "delete"],
  server: ["read", "manage", "terminal", "files"],
  storage: ["read", "files"],
  tunnel: ["read", "manage"],
  integration: ["manage"],
  knowledge: ["read", "write", "manage"],
  audit: ["read"],
  // The Menara instance itself: its backups and updates (Admin → Instance).
  instance: ["manage"],
  // The code assistant's settings: API key, model, effort and daily cap.
  assistant: ["manage"],
} as const;

export const orgAc = createAccessControl(orgStatements);

const infraOps = {
  server: ["read", "manage", "terminal", "files"],
  storage: ["read", "files"],
  tunnel: ["read", "manage"],
} as const;

export const orgRoles = {
  admin: orgAc.newRole({
    user: [...defaultStatements.user, "invite", "offboard"],
    session: [...defaultStatements.session],
    project: ["create", "delete"],
    ...infraOps,
    integration: ["manage"],
    knowledge: ["read", "write", "manage"],
    audit: ["read"],
    instance: ["manage"],
    assistant: ["manage"],
  }),
  infra: orgAc.newRole({
    ...infraOps,
    knowledge: ["read", "write"],
    audit: ["read"],
  }),
  // engineer also gets engineerOrgGrant, through canOrgAccess (below).
  engineer: orgAc.newRole({
    knowledge: ["read", "write"],
  }),
  qa: orgAc.newRole({
    knowledge: ["read", "write"],
  }),
  // ba and pm are qa under another name: the same org rights.
  ba: orgAc.newRole({
    knowledge: ["read", "write"],
  }),
  pm: orgAc.newRole({
    knowledge: ["read", "write"],
  }),
  // Non-IT staff and management: Home and reading the knowledge base.
  staff: orgAc.newRole({
    knowledge: ["read"],
  }),
  observer: orgAc.newRole({
    user: ["list"],
    server: ["read"],
    storage: ["read"],
    tunnel: ["read"],
    knowledge: ["read"],
    audit: ["read"],
  }),
} satisfies Record<OrgRole, unknown>;

// What the engineer job role adds at org level: the Servers and Storage pages,
// the server terminal and the file explorers, fleet-wide. Kept out of
// orgRoles.engineer so restricted targets, decided by canOrg alone, stay
// admin/infra-only. Managing servers, storage connections and tunnels stays
// with admin/infra.
const engineerOrgGrant = orgAc.newRole({
  server: ["read", "terminal", "files"],
  storage: ["read", "files"],
});

// Project-scoped statements, checked against the statement set the caller's
// job role maps to on a project they can see (effectiveProjectRole).
const projectStatements = {
  project: ["read"],
  issue: ["write", "delete"],
  mail: ["read", "delete"],
  clock: ["control"],
  // `query` opens environment databases in the DB client (data level on
  // disposable environments, read-only elsewhere); `queryFull` makes it the
  // full login there (schema changes). lib/db-client/access decides.
  database: [
    "backup",
    "restore",
    "create",
    "drop",
    "rename",
    "query",
    "queryFull",
  ],
  // `restart` alone is the QA subset; `control` adds start and stop.
  service: ["logs", "restart", "control"],
  environment: ["create", "update", "delete"],
  member: ["manage"],
  // Acknowledge a failed run so it leaves Home's "Needs attention" for everyone.
  run: ["acknowledge"],
  // Menara deploys: anyone can see history; only engineers trigger, roll back
  // or edit deploy targets.
  deploy: ["view", "run", "rollback", "configure"],
  // Environment variables (the managed .env): reading includes secret values.
  variable: ["read", "write"],
  // Client releases of legacy artifacts: engineers only; listing needs
  // `deploy: view`, deleting is the org-level `server:manage`.
  release: ["create", "download"],
  // Ask the code assistant about a project; every role that sees the project.
  assistant: ["use"],
} as const;

export const projectAc = createAccessControl(projectStatements);

const viewerStatements = {
  project: ["read"],
  service: ["logs"],
  deploy: ["view"],
  assistant: ["use"],
} as const;

const qaStatements = {
  ...viewerStatements,
  issue: ["write"],
  mail: ["read", "delete"],
  clock: ["control"],
  database: ["backup", "restore", "query"],
  // QA restarts services to retest; start and stop stay with engineers.
  service: ["logs", "restart"],
  run: ["acknowledge"],
} as const;

export const projectRoles = {
  viewer: projectAc.newRole(viewerStatements),
  qa: projectAc.newRole(qaStatements),
  engineer: projectAc.newRole({
    project: ["read"],
    issue: ["write", "delete"],
    mail: ["read", "delete"],
    clock: ["control"],
    database: [
      "backup",
      "restore",
      "create",
      "drop",
      "rename",
      "query",
      "queryFull",
    ],
    service: ["logs", "restart", "control"],
    environment: ["create", "update", "delete"],
    member: ["manage"],
    run: ["acknowledge"],
    deploy: ["view", "run", "rollback", "configure"],
    variable: ["read", "write"],
    release: ["create", "download"],
    assistant: ["use"],
  }),
} satisfies Record<ProjectRole, unknown>;

type Request<S extends Record<string, readonly string[]>> = {
  [K in keyof S]?: readonly S[K][number][];
};
export type OrgPermissions = Request<typeof orgStatements>;
export type ProjectPermissions = Request<typeof projectStatements>;

// `includes` on a readonly tuple, not `in` on an object: a role string such as
// "toString" must not match an inherited Object.prototype key.
export function isOrgRole(value: string): value is OrgRole {
  return (ORG_ROLES as readonly string[]).includes(value);
}

// Unknown org roles — legacy `member`/`viewer`/`maintainer`, typos, forged
// values — floor to `staff`, the least privileged role: it sees no project
// and only reads the knowledge base.
export function normalizeOrgRole(role: string | null | undefined): OrgRole {
  return role && isOrgRole(role) ? role : "staff";
}

// The project statement set a job role holds on any project it can see.
// staff sees none (effectiveProjectRole), so its "viewer" here never grants
// anything; it only keeps the answer total and below engineer.
export function projectRoleForOrgRole(
  orgRole: string | null | undefined
): ProjectRole {
  const org = normalizeOrgRole(orgRole);
  if (org === "admin" || org === "infra" || org === "engineer") {
    return "engineer";
  }
  if (org === "qa" || org === "ba" || org === "pm") return "qa";
  if (org === "observer") return "viewer";
  // staff: never applied, see effectiveProjectRole.
  return "viewer";
}

// admin, infra and observer see every project; engineer, qa, ba and pm only
// the projects they are members of; staff none.
export function seesAllProjects(orgRole: string | null | undefined): boolean {
  const org = normalizeOrgRole(orgRole);
  return org === "admin" || org === "infra" || org === "observer";
}

// Whether the role works with projects at all. staff (and every unknown role,
// which floors to it) does not: the navigation, the command palette and the
// people pages that carry project data stay hidden from it.
export function hasProjects(orgRole: string | null | undefined): boolean {
  return normalizeOrgRole(orgRole) !== "staff";
}

// The statement set that applies to one user on one project. A membership
// makes the project visible to engineer, qa, ba and pm; it never changes the
// set. staff (and every unknown role, which floors to it) sees no project even
// with a membership row, e.g. one left over from an earlier role.
// Null = no access, and the project must look like it does not exist.
export function effectiveProjectRole(
  orgRole: string | null | undefined,
  isMember: boolean
): ProjectRole | null {
  const org = normalizeOrgRole(orgRole);
  if (org === "staff") return null;
  return seesAllProjects(org) || isMember ? projectRoleForOrgRole(org) : null;
}

// Org actions a session may perform however it signed in (a password alone
// included). Everything else, including any statement added later, needs a
// strong sign-in (lib/sign-in-method#isStrongSignIn): the terminal, file
// explorers, management and instance settings.
const WEAK_ALLOWED_ORG_ACTIONS: ReadonlySet<string> = new Set([
  "server:read",
  "storage:read",
  "tunnel:read",
  "user:list",
  "knowledge:read",
  "knowledge:write",
  "knowledge:manage",
  "audit:read",
  "project:create",
]);

// True when any requested resource:action is outside the weak-allowed set.
export function requiresStrongSignIn(perms: OrgPermissions): boolean {
  return Object.entries(perms).some(([resource, actions]) =>
    (actions ?? []).some(
      (action) => !WEAK_ALLOWED_ORG_ACTIONS.has(`${resource}:${action}`)
    )
  );
}

export function canOrg(
  role: string | null | undefined,
  perms: OrgPermissions
): boolean {
  return orgRoles[normalizeOrgRole(role)].authorize(perms as never).success;
}

// canOrg, plus the engineer grant above for job roles that hold the engineer
// set (holdsEngineerAnywhere). The server guards (lib/authz) and the UI both
// use it.
export function canOrgAccess(
  orgRole: string | null | undefined,
  perms: OrgPermissions
): boolean {
  if (canOrg(orgRole, perms)) return true;
  return (
    holdsEngineerAnywhere(orgRole) &&
    engineerOrgGrant.authorize(perms as never).success
  );
}

// Restricted targets (infra-only servers, the instance backup bucket) are
// decided by the org role alone: the engineer grant does not reach them.
export function canOrgAccessTarget(
  orgRole: string | null | undefined,
  perms: OrgPermissions,
  restricted: boolean
): boolean {
  return restricted ? canOrg(orgRole, perms) : canOrgAccess(orgRole, perms);
}

export function canProject(
  role: ProjectRole | null,
  perms: ProjectPermissions
): boolean {
  if (!role) return false;
  return projectRoles[role].authorize(perms as never).success;
}

// True when the role holds at least one of the alternatives (each alternative
// is a full request, checked like canProject).
export function canAnyProject(
  role: ProjectRole | null,
  alternatives: ProjectPermissions[]
): boolean {
  return alternatives.some((perms) => canProject(role, perms));
}

// Creating an environment binds it to servers (and their stored credentials),
// so it needs org-level server:manage on top of environment:create on the
// project. Changing an existing environment's bindings needs the same.
export function canCreateEnvironment(
  orgRole: string | null | undefined,
  projectRole: ProjectRole | null
): boolean {
  return (
    canProject(projectRole, { environment: ["create"] }) &&
    canOrg(orgRole, { server: ["manage"] })
  );
}

// What setting up a new environment asks of the caller's project role: the
// environment, its deploy targets and its variables (the setup service and
// the New environment page's guard).
export const SETUP_PERMISSIONS = {
  environment: ["create"],
  deploy: ["configure", "run"],
  variable: ["write"],
} as const satisfies ProjectPermissions;

// Who may put a new environment on a server, by the server's placement policy.
// `restricted` is the rule above, plus one exception: the project's own default
// server admits its engineers without org server:manage. `open` admits project
// engineers (environment:create) without org server:manage, so QA never
// creates environments. Existing environments are never re-checked: placement
// only gates new bindings.
export function canPlaceEnvironment(
  orgRole: string | null | undefined,
  projectRole: ProjectRole | null,
  placement: "restricted" | "open",
  isProjectDefault: boolean
): boolean {
  if (placement === "open" || isProjectDefault) {
    return canProject(projectRole, { environment: ["create"] });
  }
  return canCreateEnvironment(orgRole, projectRole);
}

// Creating a project is for admins (project:create) and for every job role
// that holds the engineer set (infra, engineer). The creator always becomes a
// member of the new project (see addProject).
export function canCreateProject(orgRole: string | null | undefined): boolean {
  if (canOrg(orgRole, { project: ["create"] })) return true;
  return holdsEngineerAnywhere(orgRole);
}

// Project groups are organizational and grant nothing; creating, renaming,
// reordering, merging and deleting them take the org project:create statement
// (admin). Unlike canCreateProject, the engineer set does not reach it.
// Assigning an existing group to a project is part of creating or editing it.
export function canManageProjectGroups(
  orgRole: string | null | undefined
): boolean {
  return canOrg(orgRole, { project: ["create"] });
}

// True for the job roles that hold the engineer set on the projects they see
// (admin, infra, engineer). The name predates global roles, when engineer was
// held per project.
export function holdsEngineerAnywhere(
  orgRole: string | null | undefined
): boolean {
  return projectRoleForOrgRole(orgRole) === "engineer";
}

// Registering an app activates a repository in the CI server and sets its
// notify secret, so it is for admins (integration:manage) and for the job
// roles that hold the engineer set (infra, engineer). A generated pipeline
// commits its build spec with Menara's forge token, so choosing one needs
// integration:manage (the New environment page registers detection's spec for
// engineers). Retrying a pipeline file commit and secret rotation stay with
// integration:manage.
export function canRegisterApp(orgRole: string | null | undefined): boolean {
  if (canOrg(orgRole, { integration: ["manage"] })) return true;
  return holdsEngineerAnywhere(orgRole);
}
