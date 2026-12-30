import { eq } from "drizzle-orm";
import { type AccessScope, can, roleOn } from "@/lib/access-scope";
import { db } from "@/lib/db";
import {
  deployments,
  deployTargets,
  environments,
  issues,
  projects,
  runs,
} from "@/lib/db/schema";
import { issueKey } from "@/lib/issue-key";
import { canViewDoc } from "@/lib/knowledge";
import { runHref } from "@/lib/nav-path";
import { canOrg } from "@/lib/permissions";
import { findService } from "@/lib/services";
import { sharedDbServiceConfined } from "@/server/services/database-hosts";
import {
  type MessageSubject,
  type QuestionSubjectInput,
  type StoredSubject,
  subjectId,
} from "./subject";
import { type ScreenSubject, subjectNote } from "./system-prompt";

/**
 * Whether a person may open the object a question names, by the rules of the
 * page that shows it, and what the chat and the model are told about it. From
 * the database only: people ask exactly when a server or the CI service is
 * failing, so neither is contacted (a pipeline number is not verified).
 */

export type ResolvedSubject = {
  stored: StoredSubject;
  /** The object's page, without a locale prefix. */
  href: string;
  /** What the model is told (subjectNote). */
  note: string;
};

type Found = {
  stored: StoredSubject;
  href: string;
  screen: ScreenSubject;
};

/** "hidden" exists, but the scope may not open it. */
type Lookup = Found | "hidden" | "missing";

const environmentColumns = {
  projectId: environments.projectId,
  projectKey: projects.key,
  slug: environments.slug,
};

const environmentPath = (row: { projectKey: string; slug: string }) =>
  `/${row.projectKey}/${row.slug}`;

type Input<K extends QuestionSubjectInput["kind"]> = Extract<
  QuestionSubjectInput,
  { kind: K }
>;

async function lookupIssue(
  scope: AccessScope,
  { kind, issueId }: Input<"issue">
): Promise<Lookup> {
  const [row] = await db
    .select({
      projectId: issues.projectId,
      projectKey: projects.key,
      number: issues.number,
      jiraKey: issues.jiraKey,
    })
    .from(issues)
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .where(eq(issues.id, issueId))
    .limit(1);
  if (!row) return "missing";
  if (!roleOn(scope, row.projectId)) return "hidden";
  const key = issueKey(row);
  return {
    stored: { kind, issueId, label: key },
    href: `/${row.projectKey}/issues/${row.number}`,
    screen: { kind, key, menaraKey: `${row.projectKey}-${row.number}` },
  };
}

async function lookupDocument(
  scope: AccessScope,
  { kind, documentId }: Input<"document">
): Promise<Lookup> {
  const doc = await db.query.knowledgeDocuments.findFirst({
    where: { id: documentId },
    columns: { slug: true, title: true, publishedAt: true, createdById: true },
    with: { collection: { columns: { visibleToRoles: true } } },
  });
  // The FK makes the collection non-null; the relation type does not know it.
  if (!doc?.collection) return "missing";
  const visible = canViewDoc(
    { ...doc, collection: doc.collection },
    {
      userId: scope.userId,
      role: scope.orgRole,
      canManage: canOrg(scope.orgRole, { knowledge: ["manage"] }),
    }
  );
  if (!visible) return "hidden";
  return {
    stored: { kind, documentId, label: doc.title },
    href: `/knowledge/${doc.slug}`,
    screen: { kind, slug: doc.slug },
  };
}

async function lookupRun(
  scope: AccessScope,
  { kind, runId }: Input<"run">
): Promise<Lookup> {
  const [row] = await db
    .select({
      ...environmentColumns,
      runKind: runs.kind,
      tag: deployments.tag,
    })
    .from(runs)
    .innerJoin(environments, eq(environments.id, runs.environmentId))
    .innerJoin(projects, eq(projects.id, environments.projectId))
    .leftJoin(deployments, eq(deployments.runId, runs.id))
    .where(eq(runs.id, runId))
    .limit(1);
  if (!row) return "missing";
  if (!roleOn(scope, row.projectId)) return "hidden";
  const { runKind } = row;
  return {
    stored: {
      kind,
      runId,
      label: runKind === "deploy" ? (row.tag ?? "") : "",
      ...(runKind ? { runKind } : {}),
    },
    href: runHref(environmentPath(row), runId),
    screen: { kind, runId, runKind },
  };
}

async function lookupPipeline(
  scope: AccessScope,
  { kind, targetId, number }: Input<"pipeline">
): Promise<Lookup> {
  const [row] = await db
    .select({
      ...environmentColumns,
      componentKey: deployTargets.componentKey,
      branch: deployTargets.sourceBranch,
    })
    .from(deployTargets)
    .innerJoin(environments, eq(environments.id, deployTargets.environmentId))
    .innerJoin(projects, eq(projects.id, environments.projectId))
    .where(eq(deployTargets.id, targetId))
    .limit(1);
  if (!row) return "missing";
  if (!can(scope, row.projectId, { deploy: ["view"] })) return "hidden";
  const { componentKey, branch } = row;
  return {
    stored: { kind, targetId, number, label: `${componentKey} #${number}` },
    href: `${environmentPath(row)}/deploys?ci=${targetId}:${number}`,
    screen: { kind, number, componentKey, branch },
  };
}

async function lookupServiceLogs(
  scope: AccessScope,
  { kind, environmentId, role }: Input<"serviceLogs">
): Promise<Lookup> {
  const environment = await db.query.environments.findFirst({
    where: { id: environmentId },
    columns: { id: true, projectId: true, slug: true },
    with: {
      project: { columns: { key: true } },
      services: { columns: { role: true, dbKind: true, dbName: true } },
    },
  });
  if (!environment?.project) return "missing";
  // The right on the environment first: whether it has the service is only
  // said to someone who may read its logs.
  if (!can(scope, environment.projectId, { service: ["logs"] })) {
    return "hidden";
  }
  if (!findService(environment, role)) return "missing";
  // As the Logs page: server:manage counts for a strong sign-in only, which a
  // scope without a session (the worker's) never has.
  const grantRole = scope.strongSignIn ? scope.orgRole : null;
  if (sharedDbServiceConfined(environment, grantRole, role)) return "hidden";
  const { slug } = environment;
  const projectKey = environment.project.key;
  return {
    stored: { kind, environmentId, role, label: role },
    href: `${environmentPath({ projectKey, slug })}/services/${role}/logs`,
    screen: { kind, environment: `${projectKey}/${slug}`, role },
  };
}

function lookup(
  scope: AccessScope,
  input: QuestionSubjectInput
): Promise<Lookup> {
  switch (input.kind) {
    case "issue":
      return lookupIssue(scope, input);
    case "document":
      return lookupDocument(scope, input);
    case "run":
      return lookupRun(scope, input);
    case "pipeline":
      return lookupPipeline(scope, input);
    case "serviceLogs":
      return lookupServiceLogs(scope, input);
    default:
      // Stored by a later version, before a rollback to this one: its label is
      // all that can be told.
      input satisfies never;
      return Promise.resolve("hidden");
  }
}

/** Looks each object up once: follow-up questions usually name the same. */
function lookupEach(scope: AccessScope) {
  const seen = new Map<string, Promise<Lookup>>();
  return (subject: StoredSubject): Promise<Lookup> => {
    const id = subjectId(subject);
    const found = seen.get(id) ?? lookup(scope, subject);
    seen.set(id, found);
    return found;
  };
}

/**
 * The object a question is sent with; null when it is missing or the scope
 * may not open it, so the two cannot be told apart.
 */
export async function resolveSubject(
  scope: AccessScope,
  input: QuestionSubjectInput
): Promise<ResolvedSubject | null> {
  const found = await lookup(scope, input);
  if (typeof found === "string") return null;
  const { stored, href, screen } = found;
  return { stored, href, note: subjectNote(screen) };
}

/**
 * The stored subjects of someone's own questions as the chat shows them, in
 * the same order. The label is always the stored one, which its reader saw
 * when they asked: a later name never reaches someone who lost access. They
 * get no link, and neither does a deleted object, which is marked.
 */
export async function describeSubjects(
  scope: AccessScope,
  subjects: StoredSubject[]
): Promise<MessageSubject[]> {
  const find = lookupEach(scope);
  return Promise.all(
    subjects.map(async (subject) => {
      const found = await find(subject);
      return {
        kind: subject.kind,
        label: subject.label,
        runKind: subject.runKind ?? null,
        href: typeof found === "string" ? null : found.href,
        deleted: found === "missing",
      };
    })
  );
}

/**
 * What the model may be told was on screen for each question of a turn, in
 * the same order: null where there was nothing, or where the object is gone
 * or no longer open to the person asking.
 */
export async function screenSubjects(
  scope: AccessScope,
  subjects: readonly (StoredSubject | null)[]
): Promise<(ScreenSubject | null)[]> {
  const find = lookupEach(scope);
  return Promise.all(
    subjects.map(async (subject) => {
      const found = subject && (await find(subject));
      return found && typeof found !== "string" ? found.screen : null;
    })
  );
}
