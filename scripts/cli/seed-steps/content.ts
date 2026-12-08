// What makes the demo issues look used: descriptions, comment threads with
// the activity and notifications posting them leaves, QA test runs, the
// DEMO/DEMOPORTAL milestones and parent links, file attachments, saved views
// for the sign-in accounts, more knowledge documents (content-files), and
// the demo environments' variables with their services' templates.
//
// Unlike the steps before it, this one also fills in an instance seeded by an
// older release, so it touches only rows it can prove are demo data: issues of
// a demo project whose number and title match the fixture. It adds what is
// missing and never changes what is there: a description or milestone is set
// only where empty, a comment is added unless the same author already wrote
// the same text on the issue, a test run unless its note is there, a view
// unless its owner has one by that name, an attachment unless the issue has
// a file by that name, a document unless its slug is taken (in a demo
// collection only), a variable template unless its service has that name,
// a variable unless its environment (a seeded one) has that name. A deleted
// comment or variable of its own comes back; a deleted comment from the
// issue fixture (seed-steps/issues, written only with its issue) does not.
// Comments are matched by author and text, so an edited comment of its own
// comes back too: the edited one stays and the original text is added again.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  activityLog,
  appComponents,
  ciConnections,
  environmentVariables,
  issueComments,
  issues,
  labels,
  notifications,
  projectMembers,
  runs,
  savedViews,
  serviceVariableTemplates,
  users,
} from "@/lib/db/schema";
import { issueKey, parseIssueKey } from "@/lib/issue-key";
import { resolveMentions } from "@/lib/mentions";
import {
  appByKey,
  DEMO_APPS,
  DEMO_CI_CONNECTION,
  DEMO_ENVIRONMENTS,
  DEMO_PROJECTS,
} from "../seed-data/catalog";
import {
  DEMO_MILESTONE_ISSUES,
  DEMO_MILESTONES,
  DEMO_PARENT,
  DEMO_PROJECT_KEYS,
  descriptionFor,
  fixtureIssues,
  fixtureSet,
  planComments,
  planTestRuns,
  SAVED_VIEWS,
} from "../seed-data/content-issues";
import { planVariables, templatesFor } from "../seed-data/content-variables";
import type { DemoIssue, PersonRef } from "../seed-data/issues";
import { addDays, addMinutes, notAfter, prng } from "../seed-data/random";
import { seedIssueAttachments, seedKnowledgeContent } from "./content-files";
import { count, personId, type SeedContext } from "./context";
import { seedMilestones } from "./issues";
import { DEMO_ACCOUNTS } from "./people";

/** An object the seed stored in the instance's bucket (content-files). */
export type StoredFile = {
  key: string;
  filename: string;
  mime: string;
  sizeBytes: number;
};

/**
 * The objects stored for this run: attachments by `<projectKey>/<number>/<file>`
 * and document images by `<slug>/<file>` (content-files attachmentSlot,
 * imageSlot).
 */
export type SeededFiles = {
  attachments: Map<string, StoredFile>;
  knowledge: Map<string, StoredFile>;
};

const MINUTE = 60_000;
// A done issue with no resolution time of its own spreads over this long.
const DONE_MIN_SPAN = 6 * 60 * MINUTE;

// Roles that see every project (lib/assignees ORG_WIDE_VISIBLE_ROLES).
const ORG_WIDE = new Set(["admin", "infra", "observer"]);

type IssueRow = {
  id: string;
  number: number;
  title: string;
  description: string;
  status: string;
  jiraKey: string | null;
  milestoneId: string | null;
  parentId: string | null;
  environmentId: string | null;
  createdById: string | null;
  assigneeId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export async function seedDemoContent(
  ctx: SeedContext,
  // The files uploadDemoFiles stored in the bucket before the transaction.
  files: SeededFiles
): Promise<void> {
  const accounts = new Set(
    DEMO_ACCOUNTS.flatMap((a) => ctx.people.get(a.name)?.id ?? [])
  );
  const roles = await rolesOf(ctx);

  for (const key of DEMO_PROJECT_KEYS) {
    const project = ctx.projects.get(key);
    const set = fixtureSet(key);
    if (!project || !set) continue;
    const rows = await ctx.tx
      .select({
        id: issues.id,
        number: issues.number,
        title: issues.title,
        description: issues.description,
        status: issues.status,
        jiraKey: issues.jiraKey,
        milestoneId: issues.milestoneId,
        parentId: issues.parentId,
        environmentId: issues.environmentId,
        createdById: issues.createdById,
        assigneeId: issues.assigneeId,
        createdAt: issues.createdAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(eq(issues.projectId, project.id));
    // Demo issues only: the number and the title both match the fixture.
    const byNumber = new Map(rows.map((r) => [r.number, r]));
    const matched = fixtureIssues(key).flatMap((fixture) => {
      const row = byNumber.get(fixture.number);
      return row && row.title === fixture.title ? [{ row, fixture }] : [];
    });

    const members = await ctx.tx
      .select({ userId: projectMembers.userId })
      .from(projectMembers)
      .where(eq(projectMembers.projectId, project.id));
    const memberIds = new Set(members.map((m) => m.userId));
    // The people the app would resolve mentions against: those who can see
    // the project. Staff (and anyone without a membership) see none.
    const visible = [...ctx.people.values()].filter((p) => {
      const role = roles.get(p.id);
      return (
        role !== undefined &&
        (ORG_WIDE.has(role) || (role !== "staff" && memberIds.has(p.id)))
      );
    });
    const visibleIds = new Set(visible.map((p) => p.id));

    for (const { row, fixture } of matched) {
      const description = descriptionFor(key, fixture);
      if (description && row.description.trim() === "") {
        const updated = await ctx.tx
          .update(issues)
          .set({ description })
          .where(
            and(eq(issues.id, row.id), sql`trim(${issues.description}) = ''`)
          )
          .returning({ id: issues.id });
        count(ctx, "descriptions", updated.length);
      }
      await seedComments(ctx, key, row, fixture, {
        visible,
        visibleIds,
        accounts,
      });
      await seedTestRuns(ctx, key, row, fixture);
      await seedIssueAttachments(
        ctx,
        {
          id: row.id,
          projectKey: key,
          number: row.number,
          key: keyOf(key, row),
          set,
          when: (at) => lifetime(ctx, row, at),
        },
        files.attachments,
        (userId) => visibleIds.has(userId) && accounts.has(userId)
      );
    }

    if (set === "DEMO") {
      await planDemoIssues(ctx, project.id, matched);
    }
  }
  await seedSavedViews(ctx, roles);
  await seedKnowledgeContent(ctx, files.knowledge);
  await seedVariables(ctx);
}

/** The org role of each person the seed knows. */
async function rolesOf(ctx: SeedContext): Promise<Map<string, string>> {
  const ids = [...ctx.people.values()].map((p) => p.id);
  if (ids.length === 0) return new Map();
  const rows = await ctx.tx
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(and(inArray(users.id, ids), eq(users.banned, false)));
  return new Map(rows.map((r) => [r.id, r.role ?? "staff"]));
}

/**
 * When something `at` (0–1) through the issue's life happened: between its
 * creation and now, never before it was opened and never after now. A
 * resolved or closed issue's life ends just before it was resolved (its
 * updatedAt, the time of the status change entry), so nothing comes after
 * the resolution; one resolved with no time of its own (an older seed's
 * sample issue, updatedAt = createdAt) gets a few hours.
 */
function lifetime(ctx: SeedContext, row: IssueRow, at: number): Date {
  const start = row.createdAt.getTime();
  const latest = ctx.now.getTime() - MINUTE;
  const done = row.status === "resolved" || row.status === "closed";
  const end = done
    ? Math.min(
        latest,
        Math.max(row.updatedAt.getTime() - MINUTE, start + DONE_MIN_SPAN)
      )
    : latest;
  const when = start + at * Math.max(0, end - start);
  return new Date(Math.max(start, Math.min(when, latest)));
}

const keyOf = (projectKey: string, row: IssueRow) =>
  issueKey({ projectKey, number: row.number, jiraKey: row.jiraKey });

/** The key and number a notification shows (lib/notifications shownKeyParts). */
function shownKey(
  projectKey: string,
  row: IssueRow
): { key: string; number: number } {
  const parsed = parseIssueKey(keyOf(projectKey, row));
  return parsed
    ? { key: parsed.prefix, number: parsed.number }
    : { key: projectKey, number: row.number };
}

async function seedComments(
  ctx: SeedContext,
  projectKey: string,
  row: IssueRow,
  fixture: DemoIssue,
  people: {
    visible: { id: string; name: string }[];
    visibleIds: Set<string>;
    accounts: Set<string>;
  }
): Promise<void> {
  const { tx } = ctx;
  const thread = await tx
    .select({
      authorId: issueComments.authorId,
      body: issueComments.body,
      createdAt: issueComments.createdAt,
    })
    .from(issueComments)
    .where(eq(issueComments.issueId, row.id));
  const have = new Set(thread.map((c) => `${c.authorId}\n${c.body}`));
  const key = keyOf(projectKey, row);

  for (const planned of planComments(projectKey, fixture)) {
    const authorId = personId(ctx, planned.author);
    if (!authorId || have.has(`${authorId}\n${planned.body}`)) continue;
    const at = lifetime(ctx, row, planned.at);
    await tx
      .insert(issueComments)
      .values({ issueId: row.id, authorId, body: planned.body, createdAt: at });
    count(ctx, "comments");
    have.add(`${authorId}\n${planned.body}`);
    // What server/services/issues addCommentFor writes after the comment.
    await tx.insert(activityLog).values({
      actorId: authorId,
      action: "issue.commented",
      entityType: "issue",
      entityId: row.id,
      data: { key },
      createdAt: at,
    });
    count(ctx, "activity");

    // Its notifications, for the sign-in accounts only (staff cannot sign
    // in): a mention for whoever is @named, a comment notice for the
    // reporter, the assignee and earlier commenters, never the author.
    const mentioned = new Set(
      resolveMentions(planned.body, people.visible).map((u) => u.id)
    );
    const followers = [
      row.createdById,
      row.assigneeId,
      ...thread.filter((c) => c.createdAt < at).map((c) => c.authorId),
    ].filter((id): id is string => Boolean(id) && !mentioned.has(id as string));
    type Kind = "issue_mention" | "issue_commented";
    const recipients: [string, Kind][] = [
      ...[...mentioned].map((id): [string, Kind] => [id, "issue_mention"]),
      ...[...new Set(followers)].map((id): [string, Kind] => [
        id,
        "issue_commented",
      ]),
    ];
    for (const [userId, type] of recipients) {
      if (
        userId === authorId ||
        !people.accounts.has(userId) ||
        !people.visibleIds.has(userId)
      ) {
        continue;
      }
      // Most older ones were opened already; the last two days' are unread.
      const opened =
        at.getTime() < ctx.now.getTime() - 2 * 24 * 3600_000 &&
        prng(`${row.id}:${planned.body}:${userId}`)() < 0.7;
      await tx.insert(notifications).values({
        userId,
        type,
        data: { ...shownKey(projectKey, row), title: row.title },
        href: `/${projectKey}/issues/${row.number}`,
        readAt: opened ? notAfter(addMinutes(at, 45), ctx.now) : null,
        createdAt: at,
      });
      count(ctx, "notifications");
    }
    thread.push({ authorId, body: planned.body, createdAt: at });
  }
}

/** QA results the way server/services/test-runs records them. */
async function seedTestRuns(
  ctx: SeedContext,
  projectKey: string,
  row: IssueRow,
  fixture: DemoIssue
): Promise<void> {
  const { tx } = ctx;
  const planned = planTestRuns(projectKey, fixture);
  // Only on a demo environment: the run belongs to it.
  const environment = [...ctx.environments.values()].find(
    (e) => e.id === row.environmentId && e.seeded
  );
  if (planned.length === 0 || !environment) return;
  const recorded = await tx
    .select({ description: runs.description })
    .from(runs)
    .where(and(eq(runs.issueId, row.id), eq(runs.kind, "test")));
  const have = new Set(recorded.map((r) => r.description));
  for (const run of planned) {
    const userId = personId(ctx, run.tester);
    if (!userId || have.has(run.note)) continue;
    const at = lifetime(ctx, row, run.at);
    await tx.insert(runs).values({
      environmentId: environment.id,
      userId,
      description: run.note,
      status: run.passed ? "success" : "failed",
      kind: "test",
      issueId: row.id,
      output: run.note,
      runAt: at,
      completedAt: at,
    });
    count(ctx, "testRuns");
    await tx.insert(activityLog).values({
      actorId: userId,
      action: "test.recorded",
      entityType: "test",
      entityId: row.id,
      data: {
        key: keyOf(projectKey, row),
        result: run.passed ? "pass" : "fail",
      },
      createdAt: at,
    });
    count(ctx, "activity");
  }
}

/** DEMO/DEMOPORTAL milestones, and their issues' milestone and parent. */
async function planDemoIssues(
  ctx: SeedContext,
  projectId: string,
  matched: { row: IssueRow }[]
): Promise<void> {
  const ids = await seedMilestones(ctx, projectId, DEMO_MILESTONES);
  const rowOf = (n: number) => matched.find((m) => m.row.number === n)?.row;
  for (const [slot, numbers] of Object.entries(DEMO_MILESTONE_ISSUES)) {
    const milestoneId = ids.get(slot);
    if (!milestoneId) continue;
    for (const n of numbers) {
      const row = rowOf(n);
      if (!row || row.milestoneId) continue;
      const updated = await ctx.tx
        .update(issues)
        .set({ milestoneId })
        .where(and(eq(issues.id, row.id), isNull(issues.milestoneId)))
        .returning({ id: issues.id });
      count(ctx, "issueLinks", updated.length);
    }
  }
  const parent = rowOf(DEMO_PARENT.parent);
  if (!parent) return;
  for (const n of DEMO_PARENT.children) {
    const row = rowOf(n);
    if (!row || row.parentId) continue;
    const updated = await ctx.tx
      .update(issues)
      .set({ parentId: parent.id })
      .where(and(eq(issues.id, row.id), isNull(issues.parentId)))
      .returning({ id: issues.id });
    count(ctx, "issueLinks", updated.length);
  }
}

// The project an account's board view opens: one it can see.
const BOARD_PROJECTS: Record<string, readonly string[]> = {
  member: ["DEMOPORTAL", "DEMO"],
  orgWide: ["NPMB", "NPCP", "BSAC", "DEMOPORTAL", "DEMO"],
};

/** Two saved issue views per sign-in account, added by name when missing. */
async function seedSavedViews(
  ctx: SeedContext,
  roles: Map<string, string>
): Promise<void> {
  const { tx } = ctx;
  const [bug] = await tx
    .select({ id: labels.id })
    .from(labels)
    .where(eq(labels.name, "bug"));
  for (const account of DEMO_ACCOUNTS) {
    const person = ctx.people.get(account.name as PersonRef);
    if (!person) continue;
    const role = roles.get(person.id) ?? account.orgRole;
    const projectKey = BOARD_PROJECTS[
      ORG_WIDE.has(role) ? "orgWide" : "member"
    ]?.find((k) => ctx.projects.has(k));
    const projectId = projectKey ? ctx.projects.get(projectKey)?.id : undefined;
    const existing = await tx
      .select({ name: savedViews.name })
      .from(savedViews)
      .where(eq(savedViews.userId, person.id));
    const names = new Set(existing.map((v) => v.name));
    for (const view of SAVED_VIEWS) {
      if (names.has(view.name)) continue;
      const params: Record<string, string> =
        view.kind === "myBugs"
          ? bug
            ? { mine: "1", label: bug.id }
            : { mine: "1" }
          : projectId
            ? { project: projectId, view: "board", group: "assignee" }
            : { view: "board", group: "assignee" };
      await tx.insert(savedViews).values({
        userId: person.id,
        name: view.name,
        params,
        createdAt: addMinutes(ctx.now, -60 * 24 * 7),
      });
      count(ctx, "savedViews");
    }
  }
}

/**
 * Variable templates for the demo services, and the variables of every demo
 * environment, the way the Variables page stores them: plain values in
 * clear, secret and generated ones encrypted. A template is added unless its
 * service has one by that name, a variable unless its environment has one:
 * what a person changed (or added) stays as it is.
 */
async function seedVariables(ctx: SeedContext): Promise<void> {
  const { tx } = ctx;
  // Demo services only: the catalog's keys on the placeholder CI connection.
  const demoKeys = DEMO_APPS.flatMap((a) => a.components).map(
    (c) => c.componentKey
  );
  const services = await tx
    .select({ key: appComponents.componentKey })
    .from(appComponents)
    .innerJoin(
      ciConnections,
      eq(ciConnections.id, appComponents.ciConnectionId)
    )
    .where(
      and(
        inArray(appComponents.componentKey, demoKeys),
        eq(ciConnections.name, DEMO_CI_CONNECTION.name),
        eq(ciConnections.baseUrl, DEMO_CI_CONNECTION.baseUrl)
      )
    );
  const demoServices = new Set(services.map((s) => s.key));
  for (const component of DEMO_APPS.flatMap((a) => a.components)) {
    if (!demoServices.has(component.componentKey)) continue;
    const createdAt = addDays(ctx.now, -34);
    const added = await tx
      .insert(serviceVariableTemplates)
      .values(
        templatesFor(component).map((t) => ({
          componentKey: component.componentKey,
          ...t,
          createdAt,
          updatedAt: createdAt,
        }))
      )
      .onConflictDoNothing({
        target: [
          serviceVariableTemplates.componentKey,
          serviceVariableTemplates.name,
        ],
      })
      .returning({ id: serviceVariableTemplates.id });
    count(ctx, "variableTemplates", added.length);
  }

  // Set by the infra engineer when the environments were set up.
  const infra = personId(ctx, "joko") ?? personId(ctx, "demo-infra");
  for (const [index, project] of DEMO_PROJECTS.entries()) {
    for (const { slug } of DEMO_ENVIRONMENTS) {
      const env = ctx.environments.get(`${project.key}/${slug}`);
      if (!env?.seeded) continue;
      const at = addMinutes(addDays(ctx.now, -33), 60 + index * 10);
      const planned = planVariables(
        project,
        slug,
        appByKey(project.app).components,
        env.id
      );
      const added = await tx
        .insert(environmentVariables)
        .values(
          planned.map((v) => ({
            environmentId: env.id,
            name: v.name,
            kind: v.kind,
            // server/services/variables encode: plain in clear.
            value: v.kind === "plain" ? v.value : ctx.encryptSecret(v.value),
            updatedBy: infra,
            createdAt: at,
            updatedAt: at,
          }))
        )
        .onConflictDoNothing({
          target: [
            environmentVariables.environmentId,
            environmentVariables.name,
          ],
        })
        .returning({ id: environmentVariables.id });
      count(ctx, "variables", added.length);
    }
  }
}
