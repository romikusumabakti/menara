import { and, eq, gte, inArray, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import { type AccessScope, projectIdOf, roleOn } from "@/lib/access-scope";
import { environmentRuleOf } from "@/lib/actions/approval-rule";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type { AssistantMode } from "@/lib/actions/types";
import { componentTargetBranches } from "@/lib/apps";
import { db } from "@/lib/db";
import {
  activityLog,
  deployTargets,
  environments,
  issues,
  knowledgeDocuments,
  projects,
  runs,
} from "@/lib/db/schema";
import { resolveEnvironmentBySlug } from "@/lib/environment-slug";
import { parseIssueKey } from "@/lib/issue-key";
import { ToolRefusal } from "@/lib/mcp/tool-kit";
import type { ProjectPermissions } from "@/lib/permissions";
import { uuidSchema } from "@/lib/validation";
import { parseAttachmentRef } from "./attachment-refs";
import type { StoredConversationDetail } from "./conversation-store";
import {
  definitionsOf,
  namesTarget,
  readsWith,
  shareClassOf,
} from "./share-class";
import { type SuccessfulCall, successfulCalls } from "./share-content";
import type { ShareRequirements } from "./share-types";
import type { StoredSubject } from "./subject";

/**
 * What a person must hold to read a copy of a chat: everything its questions
 * and its successful calls are known to have touched. Keys and slugs can be
 * renamed, so ids are kept. Something named that resolves to nothing now, or
 * protected data that cannot be tied to a project, leaves the chat to people
 * whose role covers every project (`allProjects`); a document that is gone,
 * to those who manage the knowledge base (`goneDocuments`).
 */

export type Requirement =
  | { ok: true; requirements: ShareRequirements }
  /** A call keeps the chat from being shared. */
  | { ok: false };

/** The project ids a name stands for; null when it names nothing (any more). */
type Found = string[] | null;

type Question = { mode: AssistantMode; projectId: string | null };

/** Reads of the owner's own settings, and a bare count: they name no one. */
const OWN_READS: ReadonlySet<string> = new Set([
  "get_my_profile",
  "get_notification_preferences",
  "get_unread_notification_count",
]);

/** Names the channels, and so the projects, like a list of the projects. */
const CHAT_CHANNELS = "list_chat_channels";
/** Shows rows of team chat among the person's other notifications. */
const BELL = "list_notifications";

/** Names other documents than the one it was asked about. */
const BACKLINKS = "list_knowledge_backlinks";

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap((item) => text(item) ?? []) : [];

const isUuid = (value: string) => uuidSchema.safeParse(value).success;

/** The calls that make something a later call can name, by their activity. */
const CREATES: Readonly<Record<string, string>> = {
  create_project: "project.created",
  create_environment: "environment.created",
  create_environment_setup: "environment.setup",
  create_document: "knowledge.documentCreated",
};

/** When a name was used. */
type Moment = {
  at: Date;
  /** The next message's time; null for the last message. */
  until: Date | null;
  /** The activities of CREATES that the answer's calls so far recorded. */
  made: ReadonlySet<string>;
};

/** What the chat's own calls created: activity by id. */
async function createdIn({
  id,
  messages,
}: StoredConversationDetail): Promise<Map<string, string>> {
  const [first] = messages;
  if (!first) return new Map();
  const rows = await db
    .select({ id: activityLog.entityId, action: activityLog.action })
    .from(activityLog)
    .where(
      and(
        gte(activityLog.createdAt, first.createdAt),
        inArray(activityLog.action, Object.values(CREATES)),
        sql`${activityLog.data} ->> 'viaConversationId' = ${id}`
      )
    );
  return new Map(
    rows.flatMap(({ id: made, action }) => (made ? [[made, action]] : []))
  );
}

/**
 * Looks names up for everyone, not within the owner's scope: a project they
 * have left since still counts. A cut input value matches nothing, so it is
 * never taken for the name it starts like.
 *
 * A key or slug can be taken over once its first holder is gone, so what it
 * named must have existed when the message was written. The exception is what
 * the same answer created before the call that names it. Known limits: an
 * older project or document renamed onto a freed name cannot be told from
 * the first holder; a page retitled after it was read has another slug and
 * counts as missing (the closed side); within one answer the order is
 * checked per kind, not per call: once it created one project, a name it used
 * before it created a second one passes too.
 */
async function createLookup(detail: StoredConversationDetail) {
  const [rows, created] = await Promise.all([
    db
      .select({
        id: projects.id,
        key: projects.key,
        createdAt: projects.createdAt,
      })
      .from(projects),
    createdIn(detail),
  ]);
  const byId = new Map(rows.map((p) => [p.id, p]));
  const idByKey = new Map(rows.map((p) => [p.key.toUpperCase(), p.id]));

  const existed = (
    row: { id: string; createdAt: Date } | undefined,
    { at, until, made }: Moment
  ): boolean =>
    row !== undefined &&
    (row.createdAt <= at ||
      (made.has(created.get(row.id) ?? "") &&
        (until === null || row.createdAt < until)));

  /** By id, which is never reused, or by key. */
  const project = (ref: string, when: Moment): string | null => {
    if (byId.has(ref)) return ref;
    const id = idByKey.get(ref.toUpperCase());
    return id && existed(byId.get(id), when) ? id : null;
  };

  const only = (projectId: string | null | undefined): Found =>
    projectId && byId.has(projectId) ? [projectId] : null;

  return {
    project: (ref: string, when: Moment): Found => only(project(ref, when)),

    projectId: (id: string): Found => only(id),

    environmentId: async (id: string): Promise<Found> =>
      only(await projectIdOf({ environmentId: id })),

    issueId: async (id: string): Promise<Found> =>
      only(await projectIdOf({ issueId: id })),

    /** `KEY/slug`, an id, or a slug within the project `within` names. */
    async environment(
      ref: string,
      within: string | null,
      when: Moment
    ): Promise<Found> {
      if (isUuid(ref)) return only(await projectIdOf({ environmentId: ref }));
      const slash = ref.indexOf("/");
      const key = slash < 0 ? within : ref.slice(0, slash).trim();
      const projectId = key && project(key, when);
      if (!projectId) return null;
      const slug = ref.slice(slash + 1).trim();
      const found = await resolveEnvironmentBySlug(projectId, slug);
      if (!found) return null;
      const { id, projectId: current } = found.environment;
      // The table has no created_at; the uuidv7 id tells (an older v4 one
      // does not, and is taken as there before).
      const [row] = await db
        .select({
          createdMs: sql<
            number | null
          >`extract(epoch from uuid_extract_timestamp(${environments.id})) * 1000`.mapWith(
            Number
          ),
        })
        .from(environments)
        .where(eq(environments.id, id));
      return row &&
        existed({ id, createdAt: new Date(row.createdMs ?? 0) }, when)
        ? only(current)
        : null;
    },

    /**
     * The projects of every issue a key names: Menara's own key and the Jira
     * key of a mirrored issue, all of them when it is ambiguous. Null when
     * one of the keys names none. A key goes with its project: a Jira one is
     * mirrored into another project once its first is gone.
     */
    async issues(keys: string[], when: Moment): Promise<Found> {
      if (keys.length === 0) return [];
      const parsed = keys.map(parseIssueKey);
      const wanted = parsed.flatMap((key) => key ?? []);
      if (wanted.length === 0) return null;
      const own = wanted.flatMap(({ prefix, number }) => {
        const projectId = idByKey.get(prefix);
        return projectId ? [{ projectId, number }] : [];
      });
      const found = await db
        .select({
          projectId: issues.projectId,
          number: issues.number,
          jiraKey: issues.jiraKey,
        })
        .from(issues)
        .where(
          or(
            inArray(
              issues.jiraKey,
              wanted.map(({ key }) => key)
            ),
            ...own.map((o) =>
              and(
                eq(issues.projectId, o.projectId),
                eq(issues.number, o.number)
              )
            )
          )
        );
      const perKey = parsed.map((key) =>
        found.filter(
          (issue) =>
            key !== null &&
            existed(byId.get(issue.projectId), when) &&
            (issue.jiraKey === key.key ||
              (issue.number === key.number &&
                issue.projectId === idByKey.get(key.prefix)))
        )
      );
      return perKey.some((matches) => matches.length === 0)
        ? null
        : perKey.flat().map((issue) => issue.projectId);
    },

    async run(id: string): Promise<Found> {
      if (!isUuid(id)) return null;
      const [row] = await db
        .select({ projectId: environments.projectId })
        .from(runs)
        .innerJoin(environments, eq(environments.id, runs.environmentId))
        .where(eq(runs.id, id))
        .limit(1);
      return only(row?.projectId);
    },

    async deployTarget(id: string): Promise<Found> {
      if (!isUuid(id)) return null;
      const [row] = await db
        .select({ projectId: environments.projectId })
        .from(deployTargets)
        .innerJoin(
          environments,
          eq(environments.id, deployTargets.environmentId)
        )
        .where(eq(deployTargets.id, id))
        .limit(1);
      return only(row?.projectId);
    },

    /**
     * A CI pipeline is open to whoever sees one project that builds the
     * branch (server/services/ci-pipelines requireBranchAccess), so one is
     * enough: the question's, else one the owner sees.
     */
    async pipelines(
      componentKey: string,
      branch: string | null,
      question: Question,
      owner: AccessScope,
      when: Moment
    ): Promise<Found> {
      const building = (await componentTargetBranches(componentKey))
        .filter(
          (target) =>
            target.sourceBranch === branch &&
            existed(byId.get(target.projectId), when)
        )
        .map((target) => target.projectId)
        .sort();
      return only(
        building.find((id) => id === question.projectId) ??
          building.find((id) => roleOn(owner, id) !== null)
      );
    },

    /** The documents of the slugs; null when one of them names none. */
    async documents(slugs: string[], when: Moment): Promise<Found> {
      const wanted = new Set(slugs);
      const found = await db
        .select({
          id: knowledgeDocuments.id,
          createdAt: knowledgeDocuments.createdAt,
        })
        .from(knowledgeDocuments)
        .where(inArray(knowledgeDocuments.slug, [...wanted]));
      const ids = found.filter((row) => existed(row, when)).map(({ id }) => id);
      return ids.length < wanted.size ? null : ids;
    },
  };
}

type Lookup = Awaited<ReturnType<typeof createLookup>>;

/**
 * The project the action itself says the call targets: null when that is
 * missing now or hidden from the owner, undefined when the action does not
 * say, or cannot from an input whose summary no longer fits it.
 */
async function targetOf(
  def: AnyActionDefinition,
  input: unknown,
  owner: AccessScope,
  lookup: Lookup
): Promise<Found | undefined> {
  const parsed = await (def.input as z.ZodType).safeParseAsync(input);
  if (!parsed.success) return undefined;
  try {
    if (def.environmentOf) {
      const environment = await def.environmentOf(parsed.data, owner);
      if (environment?.id) return await lookup.environmentId(environment.id);
      if (!environment && environmentRuleOf(def, parsed.data) !== "none") {
        return null;
      }
    }
    const target = await def.projectOf?.(parsed.data, owner);
    if (!target) return undefined;
    if ("projectId" in target) return lookup.projectId(target.projectId);
    return "issueId" in target
      ? await lookup.issueId(target.issueId)
      : await lookup.environmentId(target.environmentId);
  } catch (error) {
    // The resolvers' refusals. Anything else (the database is down) is not
    // an answer.
    const refused =
      error instanceof ToolRefusal ||
      (error instanceof HTTPException && error.status < 500);
    if (refused) return null;
    throw error;
  }
}

/** What a call's input and metadata name, each looked up. */
async function namedBy(
  def: AnyActionDefinition,
  call: SuccessfulCall,
  question: Question,
  lookup: Lookup,
  when: Moment
): Promise<{ named: Found[]; listed: Found[] }> {
  const input = (call.input ?? {}) as Record<string, unknown>;
  const { meta } = call;
  const named: Found[] = [];

  const projectRef = text(input.project) ?? text(input.projectKey);
  const metaProject = text(meta.project);
  for (const ref of [projectRef, metaProject, text(input.projectId)]) {
    if (ref) named.push(lookup.project(ref, when));
  }
  // The key of a project that create_project made.
  const key = text(input.key);
  if (key && def.area === "projects" && !text(input.projectId)) {
    named.push(lookup.project(key, when));
  }

  const within =
    metaProject ??
    projectRef ??
    (question.mode === "pinned" ? question.projectId : null);
  for (const ref of new Set([
    text(meta.environment),
    text(input.environment),
    text(input.environmentSlug),
  ])) {
    if (ref) named.push(await lookup.environment(ref, within, when));
  }
  for (const id of [
    text(input.environmentId),
    text(input.copyFromEnvironmentId),
  ]) {
    if (id) named.push(await lookup.environmentId(id));
  }

  const runId = text(input.runId);
  if (runId) named.push(await lookup.run(runId));

  // A summary joins the keys of a list; of a cut one the last names nothing.
  const issueKeys = [
    text(input.issue_key),
    ...(def.area === "issues"
      ? [key, ...(text(input.keys)?.split(", ") ?? [])]
      : []),
  ].flatMap((k) => k ?? []);
  if (issueKeys.length > 0) named.push(await lookup.issues(issueKeys, when));

  // `projectKeys` is left out: only list_projects reports it, whose list is
  // a warning case, not a project the chat read.
  const listedKeys = texts(meta.issueKeys);
  const listed =
    listedKeys.length > 0 ? [await lookup.issues(listedKeys, when)] : [];
  return { named, listed };
}

/** Collects what the chat needs, each entry once. */
function createRequirements() {
  const projectIds = new Set<string>();
  const documentIds = new Set<string>();
  const permissions = new Map<string, ProjectPermissions>();
  const flags = {
    allProjects: false,
    goneDocuments: false,
    mayMentionOthers: false,
  };
  return {
    flags,
    projects: (found: Found) => {
      if (!found) flags.allProjects = true;
      for (const id of found ?? []) projectIds.add(id);
    },
    documents: (found: Found) => {
      if (!found) flags.goneDocuments = true;
      for (const id of found ?? []) documentIds.add(id);
    },
    permission: (permission: ProjectPermissions) => {
      permissions.set(JSON.stringify(permission), permission);
    },
    done: (): ShareRequirements => ({
      projects: [...projectIds],
      permissions: [...permissions.values()],
      documents: [...documentIds],
      ...flags,
    }),
  };
}

type Requirements = ReturnType<typeof createRequirements>;

/**
 * Adds the projects whose team chat a call read, sent to or searched, as it
 * recorded them; whether there are any. A record that is missing or broken
 * could stand for any project; only of the bell a missing one is from before it
 * could show chat. General is everybody's and not in it.
 */
function addChatProjects(
  needs: Requirements,
  { tool, meta }: SuccessfulCall,
  lookup: Lookup
): boolean {
  const { chatProjects: ids } = meta;
  if (tool === BELL && ids === undefined) return false;
  if (
    !(
      Array.isArray(ids) &&
      ids.every((id) => typeof id === "string" && isUuid(id))
    )
  ) {
    needs.projects(null);
    return true;
  }
  for (const id of ids) needs.projects(lookup.projectId(id));
  return ids.length > 0;
}

/** Adds what a call needs; whether it names a project. */
async function addCall(
  needs: Requirements,
  call: SuccessfulCall,
  question: Question,
  owner: AccessScope,
  lookup: Lookup,
  when: Moment
): Promise<boolean> {
  const found = shareClassOf(call.tool, call.input);
  if (found.kind === "protected") found.permissions.forEach(needs.permission);

  const definitions = definitionsOf(call.tool);
  const def =
    definitions.find(
      ({ assistant }) =>
        !assistant?.modes || assistant.modes.includes(question.mode)
    ) ?? definitions[0];
  // find_actions, which touches nothing.
  if (!def) return false;

  if (def.area === "knowledge") {
    const { slug, document } = (call.input ?? {}) as Record<string, unknown>;
    // The metadata has the slugs whole.
    const read = texts(call.meta.docSlugs);
    const slugs = read.length > 0 ? read : texts([slug, document]);
    if (slugs.length > 0) needs.documents(await lookup.documents(slugs, when));
    if (slugs.length === 0 || call.tool === BACKLINKS) {
      needs.flags.mayMentionOthers = true;
    }
    return false;
  }

  if (def.area === "chat" && call.tool !== CHAT_CHANNELS) {
    return addChatProjects(needs, call, lookup);
  }
  if (call.tool === BELL) addChatProjects(needs, call, lookup);

  const target =
    call.input === undefined
      ? undefined
      : await targetOf(def, call.input, owner, lookup);
  const { named, listed } = await namedBy(def, call, question, lookup, when);
  if (target !== undefined) named.push(target);
  // The pinned code tools read the question's own project and name none.
  if (def.assistant?.modes?.every((mode) => mode === "pinned")) {
    named.push(
      question.projectId ? lookup.projectId(question.projectId) : null
    );
  }
  if (named.length === 0 && def.area === "deploys") {
    const { componentKey, branch } = (call.input ?? {}) as Record<
      string,
      unknown
    >;
    const component = text(componentKey);
    if (component) {
      named.push(
        await lookup.pipelines(component, text(branch), question, owner, when)
      );
    }
  }
  // An id only the action can follow, which it no longer can: a deleted
  // release, storage connection or deploy.
  if (named.length + listed.length === 0 && namesTarget(def, call.input)) {
    named.push(null);
  }
  for (const ids of [...named, ...listed]) needs.projects(ids);

  if (named.length === 0) {
    if (found.kind === "protected") {
      needs.flags.allProjects = true;
    } else if (
      readsWith(def, call.input) &&
      def.area !== "assistant" &&
      !OWN_READS.has(call.tool)
    ) {
      // A read across projects, also when it tells which issues it listed.
      needs.flags.mayMentionOthers = true;
    }
  }
  return named.length + listed.length > 0;
}

/** Adds what a question's label needs; whether it names a project. */
async function addSubject(
  needs: Requirements,
  subject: StoredSubject,
  lookup: Lookup
): Promise<boolean> {
  switch (subject.kind) {
    case "issue":
      needs.projects(await lookup.issueId(subject.issueId));
      return true;
    case "run":
      needs.projects(await lookup.run(subject.runId));
      return true;
    case "pipeline":
      needs.projects(await lookup.deployTarget(subject.targetId));
      needs.permission({ deploy: ["view"] });
      return true;
    case "serviceLogs":
      needs.projects(await lookup.environmentId(subject.environmentId));
      needs.permission({ service: ["logs"] });
      return true;
    case "document":
      // No project is named, and a deleted document names nothing.
      needs.documents(
        (await db.$count(
          knowledgeDocuments,
          eq(knowledgeDocuments.id, subject.documentId)
        )) > 0
          ? [subject.documentId]
          : null
      );
      return false;
    default:
      // Stored by a later version, before a rollback to this one.
      subject satisfies never;
      needs.flags.allProjects = true;
      return false;
  }
}

/** What reading a copy of the chat takes; `owner` is whose chat it is. */
export async function requirementsOf(
  owner: AccessScope,
  detail: StoredConversationDetail
): Promise<Requirement> {
  const refused = detail.messages.some((message) =>
    successfulCalls(message).some(
      ({ tool, input }) => shareClassOf(tool, input).kind === "unshareable"
    )
  );
  if (refused) return { ok: false };

  const lookup = await createLookup(detail);
  const needs = createRequirements();
  let question: Question = { mode: "auto", projectId: null };
  /** An Automatic question's answers have named no project so far. */
  let untold = false;
  const settleQuestion = () => {
    if (untold) needs.flags.mayMentionOthers = true;
  };

  for (const [index, message] of detail.messages.entries()) {
    let named = false;
    const made = new Set<string>();
    const when: Moment = {
      at: message.createdAt,
      until: detail.messages[index + 1]?.createdAt ?? null,
      made,
    };
    if (message.role === "user") {
      settleQuestion();
      const { context, subject } = message;
      question = {
        mode: !context || context.kind === "auto" ? "auto" : "pinned",
        projectId: context?.projectId ?? null,
      };
      untold = question.mode === "auto";
      if (context?.deleted) needs.projects(null);
      if (question.projectId) {
        needs.projects(lookup.projectId(question.projectId));
      }
      if (subject) named = await addSubject(needs, subject, lookup);
      for (const raw of message.attachmentIds) {
        const ref = parseAttachmentRef(raw);
        needs.projects(ref ? await lookup.issues([ref.issueKey], when) : null);
        named = true;
      }
    }
    for (const call of successfulCalls(message)) {
      const creates = CREATES[call.tool];
      if (creates) made.add(creates);
      if (await addCall(needs, call, question, owner, lookup, when))
        named = true;
    }
    // The code an Automatic answer opened, which the copy lists. After the
    // calls: it may be of a project one of them created.
    for (const { projectKey } of message.sources ?? []) {
      if (projectKey === undefined) continue;
      needs.projects(lookup.project(projectKey, when));
      named = true;
    }
    if (named) untold = false;
  }
  settleQuestion();
  return { ok: true, requirements: needs.done() };
}
