import { inArray } from "drizzle-orm";
import {
  type AccessScope,
  AccessScopeError,
  accessScopeForUser,
  accessScopesOfActiveUsers,
  can,
  roleOn,
} from "@/lib/access-scope";
import { db } from "@/lib/db";
import { projects } from "@/lib/db/schema";
import { canViewDoc } from "@/lib/knowledge";
import {
  canOrg,
  canProject,
  type ProjectPermissions,
  projectRoleForOrgRole,
} from "@/lib/permissions";
import {
  findShareCopy,
  recipientsOfShare,
  type ShareCopy,
  type ShareRow,
} from "./share-store";
import type { ShareRequirements } from "./share-types";

/**
 * Who may read a shared chat: whoever meets everything the chat was found to
 * need when it was copied (./share-requirements), by the rights they hold
 * now. Checked when sharing and again at every open.
 */

/**
 * Why a person may not read a shared chat; the client words it. A name is
 * null when who asks cannot see what it names (targetsSeenBy).
 */
export type ShareBlocker =
  /** The account is deactivated; shareBlocker is only asked of active ones. */
  | { reason: "inactive" }
  | { reason: "noProject" }
  | { reason: "project"; name: string | null }
  /** `resource.action`, e.g. "database.query". */
  | { reason: "permission"; permission: string }
  | { reason: "document"; title: string | null }
  | { reason: "allProjects" };

/** What a chat's requirements name, as it is now; a deleted one is absent. */
export type ShareTargets = {
  /** Names by project id. */
  projects: ReadonlyMap<string, string | null>;
  documents: ReadonlyMap<
    string,
    { title: string | null } & Parameters<typeof canViewDoc>[0]
  >;
};

export async function loadShareTargets(
  requirements: Pick<ShareRequirements, "projects" | "documents">
): Promise<ShareTargets> {
  const [found, documents] = await Promise.all([
    requirements.projects.length === 0
      ? []
      : db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .where(inArray(projects.id, requirements.projects)),
    requirements.documents.length === 0
      ? []
      : db.query.knowledgeDocuments.findMany({
          where: { id: { in: requirements.documents } },
          columns: {
            id: true,
            title: true,
            publishedAt: true,
            createdById: true,
          },
          with: { collection: { columns: { visibleToRoles: true } } },
        }),
  ]);
  return {
    projects: new Map(found.map(({ id, name }) => [id, name])),
    documents: new Map(
      // The FK makes the collection non-null; the relation type does not
      // know it.
      documents.flatMap(({ id, collection, ...doc }) =>
        collection ? [[id, { ...doc, collection }] as const] : []
      )
    ),
  };
}

/** The reader as the knowledge base judges them. */
const docViewer = (scope: AccessScope) => ({
  userId: scope.userId,
  role: scope.orgRole,
  canManage: canOrg(scope.orgRole, { knowledge: ["manage"] }),
});

/**
 * The targets with the names only of what `viewer` can see now: the owner of
 * a chat may have lost a project or a document that it touched, and does not
 * learn its later name from why someone else cannot open it.
 */
export function targetsSeenBy(
  viewer: AccessScope,
  { projects: live, documents }: ShareTargets
): ShareTargets {
  const reader = docViewer(viewer);
  return {
    projects: new Map(
      [...live].map(([id, name]) => [id, roleOn(viewer, id) ? name : null])
    ),
    documents: new Map(
      [...documents].map(([id, doc]) => [
        id,
        canViewDoc(doc, reader) ? doc : { ...doc, title: null },
      ])
    ),
  };
}

/** Each action of the statements on its own, so a refusal can name it. */
function singleActions(
  permissions: readonly ProjectPermissions[]
): { name: string; permission: ProjectPermissions }[] {
  return permissions.flatMap((permission) =>
    Object.entries(permission).flatMap(([resource, actions]) =>
      actions.map((action) => ({
        name: `${resource}.${action}`,
        permission: { [resource]: [action] } as ProjectPermissions,
      }))
    )
  );
}

/** Pure: the first thing that keeps `scope` from reading; null when nothing. */
export function shareBlocker(
  scope: AccessScope,
  requirements: ShareRequirements,
  targets: ShareTargets
): ShareBlocker | null {
  if (!scope.seesAllProjects && Object.keys(scope.projectRoles).length === 0) {
    return { reason: "noProject" };
  }
  const { projects: live, documents } = targets;
  const untold =
    requirements.allProjects ||
    requirements.projects.some((id) => !live.has(id));
  if (untold && !scope.seesAllProjects) return { reason: "allProjects" };

  const projectIds = requirements.projects.filter((id) => live.has(id));
  const unseen = projectIds.find((id) => !roleOn(scope, id));
  if (unseen) return { reason: "project", name: live.get(unseen) ?? null };

  // The job role is asked too: the rows of a deleted project, or of one that
  // could not be told, leave no project to ask the permission on.
  const role = projectRoleForOrgRole(scope.orgRole);
  const lacking = singleActions(requirements.permissions).find(
    ({ permission }) =>
      !canProject(role, permission) ||
      projectIds.some((id) => !can(scope, id, permission))
  );
  if (lacking) return { reason: "permission", permission: lacking.name };

  const viewer = docViewer(scope);
  // A deleted document may have been limited to some roles.
  const gone =
    requirements.goneDocuments ||
    requirements.documents.some((id) => !documents.has(id));
  if (gone && !viewer.canManage) {
    return { reason: "permission", permission: "knowledge.manage" };
  }
  for (const id of requirements.documents) {
    const document = documents.get(id);
    if (document && !canViewDoc(document, viewer)) {
      return { reason: "document", title: document.title };
    }
  }
  return null;
}

/** Null for someone who could not be signed in (unknown, deactivated). */
async function activeScope(userId: string): Promise<AccessScope | null> {
  try {
    return await accessScopeForUser(userId);
  } catch (error) {
    if (error instanceof AccessScopeError) return null;
    throw error;
  }
}

/**
 * The share if the user may open it now: its owner, or one of its people who
 * meets its requirements, while the owner is active. Null for any other, a
 * share that does not exist included. The row and its files are the ones that
 * were checked, so an update of the copy meanwhile cannot slip in.
 */
export async function openShare(
  userId: string,
  shareId: string
): Promise<ShareCopy | null> {
  const share = await findShareCopy(shareId);
  if (!share) return null;
  const isOwner = share.ownerId === userId;
  if (!isOwner && !(await recipientsOfShare(shareId)).includes(userId)) {
    return null;
  }
  if (!(await activeScope(share.ownerId))) return null;
  if (isOwner) return share;
  const scope = await activeScope(userId);
  if (!scope) return null;
  const targets = await loadShareTargets(share.requirements);
  return shareBlocker(scope, share.requirements, targets) ? null : share;
}

/** Whether openShare would open it. */
export async function canOpenShare(
  userId: string,
  shareId: string
): Promise<boolean> {
  return (await openShare(userId, shareId)) !== null;
}

/**
 * Those of the shares a recipient has (share-store sharesWithRecipient) that
 * they may open now, by openShare's rule with one set of queries for all.
 */
export async function openableShares<
  S extends Pick<ShareRow, "ownerId" | "requirements">,
>(recipientId: string, shares: S[]): Promise<S[]> {
  if (shares.length === 0) return [];
  const scopes = await accessScopesOfActiveUsers();
  const scope = scopes.get(recipientId);
  if (!scope) return [];
  const targets = await loadShareTargets({
    projects: [...new Set(shares.flatMap((s) => s.requirements.projects))],
    documents: [...new Set(shares.flatMap((s) => s.requirements.documents))],
  });
  return shares.filter(
    ({ ownerId, requirements }) =>
      scopes.has(ownerId) && shareBlocker(scope, requirements, targets) === null
  );
}
