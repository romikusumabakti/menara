import { execFileSync, spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { messageContextOf } from "@/lib/assistant/context";
import type { StoredConversationDetail } from "@/lib/assistant/conversation-store";
import type { ShareRequirements } from "@/lib/assistant/share-types";
import type { AssistantPart } from "@/lib/assistant/turn-parts";
import * as schema from "@/lib/db/schema";
import { ORG_ROLES } from "@/lib/permissions";

// What a chat needs of its readers (lib/assistant/share-requirements.ts) and
// who meets it (share-access.ts, lib/access-scope.ts), against a real
// Postgres: the local menara-postgres container (postgres 18) through its
// published port, with the container's superuser password read from the
// container and never printed. It creates a scratch database, migrates it
// with `menara migrate` and drops it afterwards; no other database is touched.
//
//   ASSISTANT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/assistant-share-requirements-scratch.test.ts
const enabled = process.env.ASSISTANT_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "assistant_share_requirements_scratch";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));

function psql(db: string, args: string[]) {
  return execFileSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-d",
      db,
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

function one<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("expected a row");
  return row;
}

type Message = StoredConversationDetail["messages"][number];

const message = (values: Partial<Message>): Message => ({
  id: crypto.randomUUID(),
  role: "assistant",
  content: "",
  status: "done",
  errorCode: null,
  sources: null,
  parts: null,
  attachmentIds: [],
  files: [],
  context: null,
  subject: null,
  createdAt: new Date(),
  toolCalls: [],
  rating: null,
  ...values,
});
const chat = (messages: Message[]): StoredConversationDetail => ({
  id: crypto.randomUUID(),
  title: "Chat",
  temporary: false,
  pinnedAt: null,
  messages,
  drafts: [],
});
/** A question about a project, an environment of it, or (automatic) none. */
const ask = (
  project: string | null = null,
  values: Partial<Message> = {}
): Message =>
  message({
    role: "user",
    context: messageContextOf({
      projectId: project,
      projectName: project && "Named",
      environmentId: null,
      environmentName: null,
    }),
    ...values,
  });
const call = (
  toolName: string,
  input: Record<string, unknown> = {},
  meta: Record<string, unknown> = {},
  ok = true
): AssistantPart => ({
  type: "dynamic-tool",
  toolName,
  toolCallId: crypto.randomUUID(),
  state: "output-available",
  input,
  output: { ok, meta },
});
const answer = (...parts: AssistantPart[]) => message({ parts });

const NOTHING: ShareRequirements = {
  projects: [],
  permissions: [],
  documents: [],
  allProjects: false,
  goneDocuments: false,
  mayMentionOthers: false,
};

describe.skipIf(!enabled)(
  "who may read a shared chat, on a real Postgres",
  () => {
    let client: ReturnType<typeof postgres>;
    let previousUrl: string | undefined;

    beforeAll(() => {
      const password = encodeURIComponent(
        execFileSync("podman", [
          "exec",
          CONTAINER,
          "printenv",
          "POSTGRES_PASSWORD",
        ])
          .toString()
          .trim()
      );
      const url = `postgres://postgres:${password}@127.0.0.1:5432/${DB_NAME}`;
      psql("postgres", [
        "-c",
        `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`,
        "-c",
        `CREATE DATABASE ${DB_NAME}`,
      ]);
      const result = spawnSync("bun", ["scripts/cli.ts", "migrate"], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          DATABASE_URL: url,
        },
      });
      if (result.status !== 0)
        throw new Error(`migrate failed: ${result.stderr}`);
      // lib/db reads DATABASE_URL lazily, on the first query.
      previousUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = url;
      // UTC like the app's own connections (lib/db), so created_at defaults
      // and now() agree with what the app writes.
      client = postgres(url, {
        max: 1,
        onnotice: () => {},
        connection: { TimeZone: "UTC" },
      });
    });

    afterAll(async () => {
      await client?.end();
      if (previousUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousUrl;
      psql("postgres", [
        "-c",
        `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`,
      ]);
    });

    let d: ReturnType<typeof drizzle>;
    let acme: string;
    let beta: string;
    let dev: string;
    let betaDev: string;
    let betaRun: string;
    let runbook: string;
    let owner: Awaited<ReturnType<typeof scopeOf>>;

    const users = {
      owner: crypto.randomUUID(),
      member: crypto.randomUUID(),
      banned: crypto.randomUUID(),
      lapsed: crypto.randomUUID(),
    };
    const scopeOf = async (userId: string) =>
      (await import("@/lib/access-scope")).accessScopeForUser(userId);
    const newProject = async (key: string) =>
      one(
        await d
          .insert(schema.projects)
          .values({ key, name: `Project ${key}` })
          .returning()
      ).id;
    const newEnvironment = async (projectId: string, slug: string) =>
      one(
        await d
          .insert(schema.environments)
          .values({ projectId, name: slug, slug })
          .returning()
      ).id;
    const newUser = async (
      id: string,
      role: string,
      ban: { banned?: boolean; banExpires?: Date } = {}
    ) => {
      await d.insert(schema.users).values({
        id,
        name: `User ${id}`,
        email: `${id}@example.com`,
        role,
        ...ban,
      });
    };
    const newDocument = async (slug: string) => {
      const collection = one(
        await d
          .insert(schema.knowledgeCollections)
          .values({ name: slug, rank: `a${slug}` })
          .returning()
      );
      return one(
        await d
          .insert(schema.knowledgeDocuments)
          .values({
            collectionId: collection.id,
            title: `Doc ${slug}`,
            slug,
            rank: "a0",
            publishedAt: new Date(),
          })
          .returning()
      ).id;
    };

    const requirementsOf = async (messages: Message[]) =>
      (await import("@/lib/assistant/share-requirements")).requirementsOf(
        owner,
        chat(messages)
      );
    const needs = async (...messages: Message[]) => {
      const found = await requirementsOf(messages);
      if (!found.ok) throw new Error("unshareable");
      return found.requirements;
    };

    beforeAll(async () => {
      d = drizzle({ client });
      await newUser(users.owner, "admin");
      await newUser(users.member, "qa");
      acme = await newProject("ACME");
      beta = await newProject("BETA");
      dev = await newEnvironment(acme, "dev");
      betaDev = await newEnvironment(beta, "dev");
      await d
        .insert(schema.projectMembers)
        .values({ userId: users.member, projectId: acme });
      await d.insert(schema.issues).values([
        { projectId: acme, number: 1, title: "One" },
        { projectId: beta, number: 1, title: "Mirrored", jiraKey: "EXT-7" },
      ]);
      betaRun = one(
        await d
          .insert(schema.runs)
          .values({
            environmentId: betaDev,
            description: "Backup",
            status: "success",
            kind: "backup",
            runAt: new Date(),
          })
          .returning()
      ).id;
      runbook = await newDocument("runbook");
      owner = await scopeOf(users.owner);
    });

    describe("requirementsOf", () => {
      it("needs the project of a question's context", async () => {
        expect(await needs(ask(acme), answer())).toEqual({
          ...NOTHING,
          projects: [acme],
        });
      });

      it("needs every project the calls name, once, and their permissions", async () => {
        expect(
          await needs(
            ask(acme),
            answer(
              call("query_database", {
                environment: "BETA/dev",
                sql: "select",
              }),
              call("query_database", { environment: betaDev, sql: "select" }),
              call(
                "get_service_logs",
                { environment: "ACME/dev", role: "backend" },
                { project: "ACME", environment: "ACME/dev" }
              )
            )
          )
        ).toEqual({
          ...NOTHING,
          projects: [acme, beta],
          permissions: [{ database: ["query"] }, { service: ["logs"] }],
        });
      });

      it("resolves a write by its project key and environment slug", async () => {
        expect(
          await needs(
            ask(),
            answer(
              call("deploy", {
                projectKey: "ACME",
                environmentSlug: "dev",
                component: "api",
                tag: "1",
              })
            )
          )
        ).toEqual({ ...NOTHING, projects: [acme] });
      });

      it("finds an environment by a slug it had before", async () => {
        const id = await newEnvironment(beta, "renamed");
        await d.insert(schema.environmentSlugAliases).values({
          projectId: beta,
          slug: "old-name",
          environmentId: id,
        });
        for (const input of [
          { project: "BETA", environment: "old-name" },
          { project: "beta", environment: "BETA/renamed" },
        ]) {
          const part = call("read_file", { ...input, path: "api/a" }, input);
          expect(await needs(ask(), answer(part))).toEqual({
            ...NOTHING,
            projects: [beta],
          });
        }
      });

      it("keeps a renamed or deleted project for roles over every project", async () => {
        const moved = await newProject("OLD");
        const read = call("read_file", { project: "OLD" }, { project: "OLD" });
        const byId = call("list_project_sources", { projectId: moved });
        expect((await needs(ask(), answer(read))).projects).toEqual([moved]);

        await d
          .update(schema.projects)
          .set({ key: "NEW" })
          .where(eq(schema.projects.id, moved));
        expect(await needs(ask(), answer(read))).toEqual({
          ...NOTHING,
          allProjects: true,
        });
        // Its id still names it.
        expect(await needs(ask(), answer(byId))).toMatchObject({
          projects: [moved],
          allProjects: false,
        });

        await d.delete(schema.projects).where(eq(schema.projects.id, moved));
        expect(await needs(ask(), answer(byId))).toMatchObject({
          projects: [],
          allProjects: true,
        });
      });

      it("keeps a deleted context or environment for them, too", async () => {
        const gone = ask(null, {
          context: messageContextOf({
            projectId: acme,
            projectName: "Acme",
            environmentId: null,
            environmentName: "Dev 9",
          }),
        });
        expect((await needs(gone)).allProjects).toBe(true);
        expect(
          (
            await needs(
              ask(acme),
              answer(call("list_deploys", { environment: "ACME/removed" }))
            )
          ).allProjects
        ).toBe(true);
      });

      it("finds a run by its id", async () => {
        expect(
          await needs(ask(), answer(call("get_run", { runId: betaRun })))
        ).toEqual({ ...NOTHING, projects: [beta] });
        expect(
          (
            await needs(
              ask(acme),
              answer(call("get_run", { runId: crypto.randomUUID() }))
            )
          ).allProjects
        ).toBe(true);
      });

      it("finds issues by Menara's key or a mirrored Jira key", async () => {
        expect(
          await needs(
            ask(),
            answer(
              call("get_issue", { key: "EXT-7" }, { issueKeys: ["EXT-7"] }),
              call("update_issue", { key: "acme-1", title: "x" })
            )
          )
        ).toEqual({ ...NOTHING, projects: [beta, acme] });
        expect(
          await needs(
            ask(acme),
            answer(call("bulk_update_issues", { keys: "ACME-1, EXT-7" }))
          )
        ).toEqual({ ...NOTHING, projects: [acme, beta] });
        // A list cut to its first 120 characters may have named any issue.
        expect(
          (
            await needs(
              ask(acme),
              answer(call("bulk_update_issues", { keys: "ACME-1, EXT…" }))
            )
          ).allProjects
        ).toBe(true);
      });

      it("needs the project of a ticked Jira attachment's issue", async () => {
        expect(
          await needs(ask(acme, { attachmentIds: ["EXT-7:42"] }), answer())
        ).toEqual({ ...NOTHING, projects: [acme, beta] });
        for (const attachmentIds of [["EXT-99:42"], ["malformed"]]) {
          expect((await needs(ask(acme, { attachmentIds }))).allProjects).toBe(
            true
          );
        }
      });

      it("needs what a question's label names", async () => {
        const server = one(
          await d
            .insert(schema.servers)
            .values({
              name: "app-1",
              host: "app-1.example.com",
              username: "deploy",
            })
            .returning()
        ).id;
        const ci = one(
          await d
            .insert(schema.ciConnections)
            .values({
              name: "ci",
              provider: "woodpecker",
              forge: "bitbucket",
              baseUrl: "https://ci.example.com",
            })
            .returning()
        ).id;
        await d.insert(schema.appComponents).values({
          componentKey: "api",
          ciConnectionId: ci,
          repoFullName: "acme/api",
          bundleImage: "api-deploy",
          notifySecret: "x",
        });
        const target = one(
          await d
            .insert(schema.deployTargets)
            .values({
              environmentId: betaDev,
              componentKey: "api",
              serverId: server,
              sourceBranch: "main",
              deployDir: "/srv/api",
              services: ["api"],
            })
            .returning()
        ).id;
        const labeled = (subject: Message["subject"]) =>
          needs(ask(acme, { subject }));
        expect(
          await labeled({ kind: "run", runId: betaRun, label: "" })
        ).toEqual({ ...NOTHING, projects: [acme, beta] });
        expect(
          await labeled({
            kind: "pipeline",
            targetId: target,
            number: 3,
            label: "api #3",
          })
        ).toEqual({
          ...NOTHING,
          projects: [acme, beta],
          permissions: [{ deploy: ["view"] }],
        });
        expect(
          await labeled({
            kind: "serviceLogs",
            environmentId: dev,
            role: "backend",
            label: "backend",
          })
        ).toEqual({
          ...NOTHING,
          projects: [acme],
          permissions: [{ service: ["logs"] }],
        });
        expect(
          await labeled({ kind: "document", documentId: runbook, label: "Doc" })
        ).toEqual({ ...NOTHING, projects: [acme], documents: [runbook] });

        const id = crypto.randomUUID();
        for (const subject of [
          { kind: "issue", issueId: id, label: "" },
          { kind: "run", runId: id, label: "" },
          { kind: "document", documentId: id, label: "" },
          { kind: "pipeline", targetId: id, number: 1, label: "" },
          { kind: "serviceLogs", environmentId: id, role: "db", label: "" },
        ] as const) {
          const document = subject.kind === "document";
          expect(await labeled(subject), subject.kind).toMatchObject({
            allProjects: !document,
            goneDocuments: document,
          });
        }

        // A CI log names its service and branch only.
        const log = call("get_build_step_log", {
          componentKey: "api",
          branch: "main",
          number: 3,
          stepId: 1,
        });
        expect(await needs(ask(), answer(log))).toEqual({
          ...NOTHING,
          projects: [beta],
        });
      });

      it("needs each document read, and warns of a search without any", async () => {
        expect(
          await needs(
            ask(acme),
            answer(
              call(
                "search_knowledge",
                { query: "x" },
                { docSlugs: ["runbook"] }
              )
            )
          )
        ).toEqual({ ...NOTHING, projects: [acme], documents: [runbook] });
        expect(
          await needs(
            ask(acme),
            answer(call("search_knowledge", { query: "x" }, { docSlugs: [] }))
          )
        ).toEqual({ ...NOTHING, projects: [acme], mayMentionOthers: true });

        const removed = await newDocument("removed");
        await d
          .delete(schema.knowledgeDocuments)
          .where(eq(schema.knowledgeDocuments.id, removed));
        expect(
          await needs(
            ask(acme),
            answer(
              call(
                "read_knowledge",
                { slug: "removed" },
                { docSlugs: ["removed"] }
              )
            )
          )
        ).toEqual({ ...NOTHING, projects: [acme], goneDocuments: true });
      });

      it("warns, and no more, when an Automatic question listed projects", async () => {
        const list = call(
          "list_projects",
          {},
          { projectKeys: ["ACME", "BETA"] }
        );
        expect(await needs(ask(), answer(list))).toEqual({
          ...NOTHING,
          mayMentionOthers: true,
        });
        expect(
          await needs(
            ask(),
            answer(list, call("list_builds", { project: "ACME" }))
          )
        ).toEqual({ ...NOTHING, projects: [acme], mayMentionOthers: true });
      });

      it("warns of an Automatic answer that named no project", async () => {
        const text: AssistantPart = { type: "text", text: "Hello" };
        expect((await needs(ask(), answer(text))).mayMentionOthers).toBe(true);
        expect((await needs(ask(acme), answer(text))).mayMentionOthers).toBe(
          false
        );
        expect(
          await needs(ask(), answer(call("list_builds", { project: "ACME" })))
        ).toEqual({ ...NOTHING, projects: [acme] });
      });

      it("warns of a list over all issues, and needs those it returned", async () => {
        expect(
          await needs(
            ask(acme),
            answer(
              call("list_issues", { project: null }, { issueKeys: ["EXT-7"] })
            )
          )
        ).toEqual({
          ...NOTHING,
          projects: [acme, beta],
          mayMentionOthers: true,
        });
      });

      it("reads a pinned question's code as its project's", async () => {
        expect(
          await needs(
            ask(acme),
            answer(
              call("read_file", { path: "api/a.ts" }, { paths: ["api/a.ts"] }),
              call("list_files", { glob: "*", environment: "dev" }),
              call("create_spreadsheet", { filename: "a" }, { madeFileId: "f" })
            )
          )
        ).toEqual({ ...NOTHING, projects: [acme] });
      });

      it("needs the projects whose code an Automatic answer lists", async () => {
        const sources = [
          {
            componentKey: "api",
            repoFullName: "acme/api",
            ciConnectionId: null,
            commitSha: null,
            ref: "main",
            deployed: false,
            deployedAt: null,
            projectKey: "BETA",
          },
        ];
        expect(await needs(ask(), message({ parts: [], sources }))).toEqual({
          ...NOTHING,
          projects: [beta],
        });
      });

      it("keeps protected data without a project for roles over every project", async () => {
        expect(
          await needs(
            ask(acme),
            answer(call("delete_saved_query", { id: crypto.randomUUID() }))
          )
        ).toEqual({
          ...NOTHING,
          projects: [acme],
          permissions: [{ database: ["query"] }],
          allProjects: true,
        });
      });

      it("asks nothing for refused, denied or unfinished calls", async () => {
        const input = { environment: "BETA/dev", sql: "select" };
        expect(
          await needs(
            ask(acme),
            message({
              parts: [
                call("query_database", input, {}, false),
                call("run_command", { command: "id" }, {}, false),
                {
                  type: "dynamic-tool",
                  toolName: "run_command",
                  toolCallId: "c",
                  state: "output-denied",
                  input: {},
                  approval: { id: "a", approved: false },
                },
              ],
              toolCalls: [
                { tool: "query_database", meta: { environment: "BETA/dev" } },
                { tool: "run_command", meta: {} },
              ],
            })
          )
        ).toEqual({ ...NOTHING, projects: [acme] });
      });

      it("counts every recorded call of an answer from before parts", async () => {
        expect(
          await needs(
            ask(acme),
            message({
              toolCalls: [
                { tool: "query_database", meta: { environment: "BETA/dev" } },
              ],
            })
          )
        ).toEqual({
          ...NOTHING,
          projects: [acme, beta],
          permissions: [{ database: ["query"] }],
        });
        expect(
          await needs(
            ask(acme),
            message({ toolCalls: [{ tool: "read_table", meta: {} }] })
          )
        ).toMatchObject({ allProjects: true });
      });

      it("keeps a deleted target named only by an id for them", async () => {
        const app = one(
          await d
            .insert(schema.ciConnections)
            .values({
              name: "ci-releases",
              provider: "woodpecker",
              forge: "bitbucket",
              baseUrl: "https://ci2.example.com",
            })
            .returning()
        ).id;
        await d.insert(schema.appComponents).values({
          componentKey: "web",
          ciConnectionId: app,
          repoFullName: "acme/web",
          bundleImage: "web-deploy",
          notifySecret: "x",
        });
        const release = one(
          await d
            .insert(schema.releases)
            .values({
              projectId: beta,
              componentKey: "web",
              environmentName: "Dev",
              branch: "main",
              tag: "1",
              commitSha: "abc",
              version: "1.0",
            })
            .returning()
        ).id;
        const notes = call("update_release_notes", {
          releaseId: release,
          notes: "Fixes the leak",
        });
        expect(await needs(ask(acme), answer(notes))).toEqual({
          ...NOTHING,
          projects: [acme, beta],
        });
        await d.delete(schema.releases).where(eq(schema.releases.id, release));
        const gone = { ...NOTHING, projects: [acme], allProjects: true };
        expect(await needs(ask(acme), answer(notes))).toEqual(gone);

        const id = crypto.randomUUID();
        for (const part of [
          call("get_s3_connection_location", { connectionId: id }),
          call("check_server_disk", { serverId: id }),
          call("get_deploy", { id }),
        ]) {
          expect(await needs(ask(acme), answer(part)), part.type).toEqual(gone);
        }
        // Ids that name nothing a project holds.
        expect(
          await needs(
            ask(acme),
            answer(
              call("delete_saved_view", { id }),
              call("rename_project_group", { groupId: id, name: "x" })
            )
          )
        ).toEqual({ ...NOTHING, projects: [acme] });
        // From before parts: the id was not recorded, so it may be gone.
        for (const tool of ["get_run", "get_deploy"]) {
          expect(
            await needs(ask(acme), message({ toolCalls: [{ tool, meta: {} }] }))
          ).toEqual(gone);
        }
      });

      it("reads a name taken over since the message as one that is gone", async () => {
        const before = new Date(Date.now() - 60_000);
        const reused = await newProject("REUSE");
        await newEnvironment(reused, "dev");
        await newEnvironment(acme, "reused-env");
        const document = await newDocument("reused-doc");
        const gone = { ...NOTHING, projects: [acme], allProjects: true };
        const parts = [
          call("list_builds", { project: "REUSE" }, { project: "REUSE" }),
          call("list_deploys", {}, { environment: "REUSE/dev" }),
          call("list_deploys", { environment: "ACME/reused-env" }),
          call("read_knowledge", {}, { docSlugs: ["reused-doc"] }),
        ];
        for (const part of parts) {
          const document = part === parts.at(-1);
          expect(
            await needs(
              ask(acme, { createdAt: before }),
              message({ parts: [part], createdAt: before })
            )
          ).toEqual({
            ...NOTHING,
            projects: [acme],
            allProjects: !document,
            goneDocuments: document,
          });
        }
        const { projects, documents, allProjects } = await needs(
          ask(acme),
          answer(...parts)
        );
        expect({ projects, documents, allProjects }).toEqual({
          projects: [acme, reused],
          documents: [document],
          allProjects: false,
        });

        // An issue's key goes with its project, a mirrored one's too.
        await d.insert(schema.issues).values({
          projectId: reused,
          number: 1,
          title: "Relinked",
          jiraKey: "OLDJIRA-1",
          createdAt: new Date(0),
        });
        for (const key of ["REUSE-1", "OLDJIRA-1"]) {
          expect(
            await needs(
              ask(acme),
              message({
                parts: [call("get_issue", { key })],
                createdAt: before,
              })
            )
          ).toEqual(gone);
          expect(
            await needs(
              ask(acme, { attachmentIds: [`${key}:1`], createdAt: before })
            )
          ).toEqual(gone);
        }
      });

      /** Minutes from now: what a test creates lies between two messages. */
      const minute = (n: number) => new Date(Date.now() + n * 60_000);
      const readsAs = async (messages: Message[], conversationId: string) =>
        (await import("@/lib/assistant/share-requirements")).requirementsOf(
          owner,
          { ...chat(messages), id: conversationId }
        );
      const logCreated = (
        conversationId: string,
        ...rows: [action: string, entityId: string][]
      ) =>
        d.insert(schema.activityLog).values(
          rows.map(([action, entityId]) => ({
            action,
            entityId,
            actorId: users.owner,
            data: {
              viaChannel: "assistant",
              viaConversationId: conversationId,
            },
          }))
        );

      it("knows what the chat itself created, also when named later", async () => {
        const conversationId = crypto.randomUUID();
        const project = await newProject("MADE");
        const environment = await newEnvironment(project, "dev");
        const document = await newDocument("made-doc");
        const reads = () => [
          call("list_deploys", { environment: "MADE/dev" }),
          call(
            "read_knowledge",
            { slug: "made-doc" },
            { docSlugs: ["made-doc"] }
          ),
        ];
        const creates = () => [
          call("create_project", { key: "MADE", name: "Made" }),
          call("create_environment", { project: "MADE", name: "dev" }),
          call("create_document", { collection: "c", title: "Made" }),
        ];
        const found = (...parts: AssistantPart[]) =>
          readsAs(
            [
              ask(null, { createdAt: minute(-2) }),
              message({ createdAt: minute(-1), parts }),
              ask(null, { createdAt: minute(1) }),
              message({ createdAt: minute(2), parts: reads() }),
            ],
            conversationId
          );
        const closed = {
          requirements: { allProjects: true, goneDocuments: true },
        };
        const rows: [string, string][] = [
          ["project.created", project],
          ["environment.created", environment],
          ["knowledge.documentCreated", document],
        ];
        expect(await found(...creates(), ...reads())).toMatchObject(closed);
        // Another chat's do not count.
        await logCreated(crypto.randomUUID(), ...rows);
        expect(await found(...creates(), ...reads())).toMatchObject(closed);

        await logCreated(conversationId, ...rows);
        const open = {
          ok: true,
          requirements: {
            ...NOTHING,
            projects: [project],
            documents: [document],
            // create_document names no document.
            mayMentionOthers: true,
          },
        };
        expect(await found(...creates())).toEqual(open);
        expect(await found(...creates(), ...reads())).toEqual(open);
        // Read before the call that created it: it was another one.
        expect(await found(...reads(), ...creates())).toMatchObject(closed);
        // The last answer has no message after it.
        expect(
          await readsAs(
            [
              message({
                createdAt: minute(-1),
                parts: [...creates(), ...reads()],
              }),
            ],
            conversationId
          )
        ).toEqual(open);
      });

      it("knows the project whose code the answer that created it opened", async () => {
        const conversationId = crypto.randomUUID();
        const project = await newProject("SRC");
        await logCreated(conversationId, ["project.created", project]);
        expect(
          await readsAs(
            [
              ask(null, { createdAt: minute(-2) }),
              message({
                createdAt: minute(-1),
                parts: [call("create_project", { key: "SRC", name: "Src" })],
                sources: [
                  {
                    projectKey: "SRC",
                    projectName: "Project SRC",
                    componentKey: "web",
                    repoFullName: "acme/web",
                    ciConnectionId: null,
                    commitSha: null,
                    ref: "main",
                    deployed: false,
                    deployedAt: null,
                    opened: true,
                  },
                ],
              }),
            ],
            conversationId
          )
        ).toEqual({
          ok: true,
          requirements: { ...NOTHING, projects: [project] },
        });
      });

      it("does not take what a later question created anew for what was read", async () => {
        const closing = [
          {
            key: "project",
            create: async (id: string) =>
              logCreated(id, ["project.created", await newProject("AGAIN")]),
            remove: () =>
              d.delete(schema.projects).where(eq(schema.projects.key, "AGAIN")),
            read: call("list_builds", { project: "AGAIN" }),
            creating: call("create_project", { key: "AGAIN", name: "Again" }),
            closed: { allProjects: true },
          },
          {
            key: "document",
            create: async (id: string) =>
              logCreated(id, [
                "knowledge.documentCreated",
                await newDocument("again"),
              ]),
            remove: () =>
              d
                .delete(schema.knowledgeDocuments)
                .where(eq(schema.knowledgeDocuments.slug, "again")),
            read: call(
              "read_knowledge",
              { slug: "again" },
              { docSlugs: ["again"] }
            ),
            creating: call("create_document", {
              collection: "c",
              title: "Again",
            }),
            closed: { goneDocuments: true },
          },
          {
            key: "environment",
            create: async (id: string) =>
              logCreated(id, [
                "environment.created",
                await newEnvironment(acme, "again"),
              ]),
            remove: () =>
              d
                .delete(schema.environments)
                .where(eq(schema.environments.slug, "again")),
            read: call("list_deploys", { environment: "ACME/again" }),
            creating: call("create_environment", {
              project: "ACME",
              name: "again",
            }),
            closed: { allProjects: true },
          },
        ];
        // ACME was created with the suite, after the first messages below.
        await d
          .update(schema.projects)
          .set({ createdAt: new Date(0) })
          .where(eq(schema.projects.id, acme));
        for (const { key, create, remove, read, creating, closed } of closing) {
          const conversationId = crypto.randomUUID();
          const messages = [
            ask(acme, { createdAt: minute(-4) }),
            message({ createdAt: minute(-3), parts: [read] }),
            ask(acme, { createdAt: minute(-2) }),
            message({ createdAt: minute(-1), parts: [creating] }),
          ];
          await create(conversationId);
          await remove();
          await create(conversationId);
          expect(await readsAs(messages, conversationId), key).toMatchObject({
            requirements: closed,
          });
          // Without the first read, it is the chat's own.
          expect(
            await readsAs(messages.slice(2), conversationId),
            key
          ).toMatchObject({
            requirements: { allProjects: false, goneDocuments: false },
          });
        }
      });

      it("warns of notifications and backlinks, not of one's own settings or count", async () => {
        expect(
          await needs(
            ask(acme),
            answer(call("list_notifications", {}, { chatProjects: [] }))
          )
        ).toEqual({ ...NOTHING, projects: [acme], mayMentionOthers: true });
        expect(
          await needs(
            ask(acme),
            answer(call("list_knowledge_backlinks", { document: "runbook" }))
          )
        ).toEqual({
          ...NOTHING,
          projects: [acme],
          documents: [runbook],
          mayMentionOthers: true,
        });
        expect(
          await needs(
            ask(acme),
            answer(
              call("get_my_profile"),
              call("get_notification_preferences"),
              call("get_unread_notification_count"),
              call("set_my_locale", { locale: "en" })
            )
          )
        ).toEqual({ ...NOTHING, projects: [acme] });
      });

      it("needs every project whose chat was read, sent to or searched", async () => {
        const channel = crypto.randomUUID();
        const tools: [string, Record<string, unknown>][] = [
          ["read_chat_channel", { conversationId: channel }],
          ["read_chat_thread", { rootId: crypto.randomUUID() }],
          ["search_chat", { query: "invoice" }],
          ["search_chat", { query: "invoice", conversationId: channel }],
          ["send_chat_message", { conversationId: channel, text: "Hi" }],
        ];
        for (const [tool, input] of tools) {
          const of = (meta: Record<string, unknown>, ok = true) =>
            needs(ask(), answer(call(tool, input, meta, ok)));
          expect(await of({ chatProjects: [acme] }), tool).toEqual({
            ...NOTHING,
            projects: [acme],
          });
          expect(await of({ chatProjects: [acme, beta] }), tool).toEqual({
            ...NOTHING,
            projects: [acme, beta],
          });
          // General is everybody's: only the question's own warning is left.
          expect(await of({ chatProjects: [] }), tool).toEqual({
            ...NOTHING,
            mayMentionOthers: true,
          });
          // A refusal told nothing.
          expect(await of({}, false), tool).toEqual({
            ...NOTHING,
            mayMentionOthers: true,
          });
        }
      });

      it("leaves chat of a project that is gone or unknown to who sees all", async () => {
        const gone = await newProject("CHATGONE");
        await d.delete(schema.projects).where(eq(schema.projects.id, gone));
        const broken: unknown[] = [
          [gone],
          [crypto.randomUUID()],
          ["ACME"],
          [""],
          [null],
          "ACME",
          null,
          undefined,
          { 0: gone },
        ];
        for (const tool of [
          "read_chat_channel",
          "read_chat_thread",
          "search_chat",
          "send_chat_message",
          "list_notifications",
        ]) {
          for (const chatProjects of broken) {
            // As from before a bell could show chat: see below.
            if (tool === "list_notifications" && chatProjects === undefined) {
              continue;
            }
            const found = await needs(
              ask(acme),
              answer(call(tool, {}, { chatProjects }))
            );
            expect(found.allProjects, `${tool} ${chatProjects}`).toBe(true);
            expect(found.projects).toEqual([acme]);
          }
          const partly = await needs(
            ask(),
            answer(call(tool, {}, { chatProjects: [beta, gone] }))
          );
          expect(partly).toMatchObject({ allProjects: true, projects: [beta] });
        }
      });

      it("needs the projects of the chat rows a bell showed", async () => {
        expect(
          await needs(
            ask(acme),
            answer(call("list_notifications", {}, { chatProjects: [beta] }))
          )
        ).toEqual({
          ...NOTHING,
          projects: [acme, beta],
          mayMentionOthers: true,
        });
        // From before it could show any.
        expect(
          await needs(ask(acme), answer(call("list_notifications")))
        ).toEqual({ ...NOTHING, projects: [acme], mayMentionOthers: true });
        // These show no row.
        expect(
          await needs(
            ask(acme),
            answer(
              call("get_unread_notification_count"),
              call("mark_notification_read", { id: crypto.randomUUID() }),
              call("mark_all_notifications_read")
            )
          )
        ).toEqual({ ...NOTHING, projects: [acme] });
      });

      it("warns of a list of the channels like of one of the projects", async () => {
        for (const question of [ask(), ask(acme)]) {
          expect(
            await needs(question, answer(call("list_chat_channels")))
          ).toEqual(
            await needs(
              question,
              answer(call("list_projects", {}, { projectKeys: ["ACME"] }))
            )
          );
        }
      });

      it("follows an old environment slug through the action's own resolver", async () => {
        const id = await newEnvironment(beta, "moved-on");
        await d.insert(schema.environmentSlugAliases).values({
          projectId: beta,
          slug: "before",
          environmentId: id,
        });
        const { getAction } = await import("@/lib/actions/registry");
        const def = getAction("dbClient.query");
        if (!def) throw new Error("expected the action");
        const resolver = vi.spyOn(def, "environmentOf");
        try {
          expect(
            await needs(
              ask(),
              answer(
                call("query_database", {
                  environment: "BETA/before",
                  sql: "select 1",
                })
              )
            )
          ).toEqual({
            ...NOTHING,
            projects: [beta],
            permissions: [{ database: ["query"] }],
          });
          expect(await resolver.mock.results[0]?.value).toMatchObject({ id });
        } finally {
          resolver.mockRestore();
        }
      });

      it("keeps a list of keys its summary cut for roles over every project", async () => {
        const { summarizeToolInput } = await import(
          "@/lib/assistant/turn-parts"
        );
        const bulk = (keys: string[]) =>
          needs(
            ask(acme),
            answer(
              call("bulk_update_issues", {
                ...summarizeToolInput("bulk_update_issues", { keys }),
              })
            )
          );
        expect(await bulk(["ACME-1", "EXT-7"])).toEqual({
          ...NOTHING,
          projects: [acme, beta],
        });
        // The key that names BETA is past the cut.
        const long = [...Array.from({ length: 20 }, () => "ACME-1"), "EXT-7"];
        expect((await bulk(long)).allProjects).toBe(true);
      });

      it("needs one project that builds a CI pipeline's branch", async () => {
        const log = (branch: string) =>
          answer(
            call("get_build_step_log", {
              componentKey: "api",
              branch,
              number: 3,
              stepId: 1,
            })
          );
        expect(await needs(ask(acme), log("main"))).toEqual({
          ...NOTHING,
          projects: [acme, beta],
        });
        // No deploy target builds it any more.
        expect(await needs(ask(acme), log("removed"))).toEqual({
          ...NOTHING,
          projects: [acme],
          allProjects: true,
        });
        expect(
          (
            await needs(
              ask(acme, { createdAt: new Date(0) }),
              message({ parts: log("main").parts, createdAt: new Date(0) })
            )
          ).allProjects
        ).toBe(true);
      });

      it("refuses a chat with a call that cannot be shared", async () => {
        expect(
          await requirementsOf([
            ask(acme),
            answer(
              call("list_builds", { project: "ACME" }),
              call("list_servers"),
              call("run_command", { command: "id" })
            ),
          ])
        ).toEqual({ ok: false });
      });

      it("treats a target hidden from the owner as one that is gone", async () => {
        const { requirementsOf: rule } = await import(
          "@/lib/assistant/share-requirements"
        );
        const found = await rule(
          await scopeOf(users.member),
          chat([
            ask(acme),
            answer(
              call("create_backup", {
                project: "BETA",
                environment: "dev",
                database: "app",
              })
            ),
          ])
        );
        expect(found).toEqual({
          ok: true,
          requirements: {
            ...NOTHING,
            projects: [acme, beta],
            allProjects: true,
          },
        });
      });

      it("passes a database error on rather than reading it as missing", async () => {
        const { requirementsOf: rule } = await import(
          "@/lib/assistant/share-requirements"
        );
        const { getAction } = await import("@/lib/actions/registry");
        const def = getAction("backup.create");
        if (!def) throw new Error("expected the action");
        const down = vi
          .spyOn(def, "environmentOf")
          .mockRejectedValue(new Error("connection refused"));
        try {
          await expect(
            rule(
              owner,
              chat([
                ask(acme),
                answer(
                  call("create_backup", {
                    project: "ACME",
                    environment: "dev",
                    database: "app",
                  })
                ),
              ])
            )
          ).rejects.toThrow("connection refused");
        } finally {
          down.mockRestore();
        }
      });
    });

    describe("canOpenShare", () => {
      it("opens to its owner and to people who qualify now, no one else", async () => {
        const { canOpenShare } = await import("@/lib/assistant/share-access");
        const { insertConversation } = await import(
          "@/lib/assistant/conversation-store"
        );
        const { saveShare } = await import("@/lib/assistant/share-store");
        const outsider = crypto.randomUUID();
        await newUser(outsider, "admin");
        const saved = await saveShare({
          conversationId: await insertConversation({ userId: users.owner }),
          ownerId: users.owner,
          title: "Chat",
          content: { messages: [] },
          requirements: {
            ...NOTHING,
            projects: [acme],
            permissions: [{ database: ["query"] }],
            documents: [runbook],
          },
          files: [],
          userIds: [users.member],
          messageIds: [],
        });
        if (!("shareId" in saved)) throw new Error("expected a share");
        const { shareId } = saved;
        const opens = (userId: string) => canOpenShare(userId, shareId);

        expect(await opens(users.owner)).toBe(true);
        expect(await opens(users.member)).toBe(true);
        // Not on the list, whatever their role; a share that does not exist.
        expect(await opens(outsider)).toBe(false);
        expect(await canOpenShare(users.owner, crypto.randomUUID())).toBe(
          false
        );

        // The document is limited to other roles, then opened again.
        const limit = (visibleToRoles: string[]) =>
          d
            .update(schema.knowledgeCollections)
            .set({ visibleToRoles })
            .where(eq(schema.knowledgeCollections.name, "runbook"));
        await limit(["infra"]);
        expect(await opens(users.member)).toBe(false);
        await limit([]);
        expect(await opens(users.member)).toBe(true);

        const setBanned = (id: string, banned: boolean) =>
          d.update(schema.users).set({ banned }).where(eq(schema.users.id, id));
        await setBanned(users.member, true);
        expect(await opens(users.member)).toBe(false);
        await setBanned(users.member, false);
        await setBanned(users.owner, true);
        expect(await opens(users.member)).toBe(false);
        expect(await opens(users.owner)).toBe(false);
        await setBanned(users.owner, false);

        await d
          .delete(schema.projectMembers)
          .where(eq(schema.projectMembers.userId, users.member));
        expect(await opens(users.member)).toBe(false);
        expect(await opens(users.owner)).toBe(true);
      });
    });

    describe("accessScopesOfActiveUsers", () => {
      it("equals accessScopeForUser for every job role, banned users left out", async () => {
        const { accessScopesOfActiveUsers } = await import(
          "@/lib/access-scope"
        );
        const ids: string[] = [];
        for (const role of ORG_ROLES) {
          const id = crypto.randomUUID();
          await newUser(id, role);
          await d
            .insert(schema.projectMembers)
            .values({ userId: id, projectId: beta });
          ids.push(id);
        }
        await newUser(users.banned, "admin", { banned: true });
        await newUser(users.lapsed, "qa", {
          banned: true,
          banExpires: new Date(Date.now() - 60_000),
        });
        const scopes = await accessScopesOfActiveUsers();
        for (const id of [...ids, users.lapsed]) {
          expect(scopes.get(id)).toEqual(await scopeOf(id));
        }
        expect(scopes.has(users.banned)).toBe(false);
      });
    });
  }
);
