import { execFileSync, spawnSync } from "node:child_process";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "@/lib/db/schema";

// The assistant context tools (viewer, issue scope, knowledge drafts) against a real Postgres: the local
// menara-postgres container (postgres 18) through its published port, with
// the container's superuser password read from the container and never
// printed. It creates a scratch database, migrates it with `menara migrate`
// and drops it afterwards; no other database is touched.
//
//   ASSISTANT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/assistant-context-scratch.test.ts
const enabled = process.env.ASSISTANT_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "assistant_context_scratch";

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

describe.skipIf(!enabled)("assistant context tools on a real Postgres", () => {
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
    client = postgres(url, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("scopes issues and knowledge drafts to the viewer loaded from the DB", async () => {
    const d = drizzle({ client });
    const { loadAssistantViewer } = await import("@/lib/assistant/viewer");
    const {
      listIssueAttachments,
      visibleIssueByKey,
      searchKnowledgeTool,
      readKnowledgeTool,
    } = await import("@/lib/assistant/tools/context");

    const user = async (id: string, role: string, banned = false) =>
      one(
        await d
          .insert(schema.users)
          .values({
            id,
            name: id,
            email: `${role}-${id.slice(-4)}@example.com`,
            role,
            banned,
          })
          .returning()
      );
    const qa = await user("00000000-0000-7000-8000-00000000a001", "qa");
    const admin = await user("00000000-0000-7000-8000-00000000a002", "admin");
    const banned = await user(
      "00000000-0000-7000-8000-00000000a003",
      "qa",
      true
    );

    const project = async (key: string) =>
      one(
        await d.insert(schema.projects).values({ name: key, key }).returning()
      );
    const kmem = await project("kmem");
    const hmem = await project("hmem");
    await d
      .insert(schema.projectMembers)
      .values({ projectId: kmem.id, userId: qa.id });

    const issue = async (projectId: string, jiraKey: string, title: string) =>
      one(
        await d
          .insert(schema.issues)
          .values({
            projectId,
            number: 1,
            title,
            jiraKey,
            jiraIssueId: jiraKey,
          })
          .returning()
      );
    const own = await issue(kmem.id, "KST-1", "Visible issue");
    const other = await issue(hmem.id, "CRM-1", "Other client issue");
    await d
      .insert(schema.issueComments)
      .values({ issueId: own.id, authorId: admin.id, body: "hello" });

    const qaViewer = await loadAssistantViewer(qa.id);
    const adminViewer = await loadAssistantViewer(admin.id);
    expect(qaViewer.projectIds).toEqual([kmem.id]);
    expect(adminViewer.projectIds).toBe("all");
    await expect(loadAssistantViewer(banned.id)).rejects.toThrow(/banned/);

    expect(await visibleIssueByKey(qaViewer, "CRM-1")).toBeNull();
    expect((await visibleIssueByKey(adminViewer, "CRM-1"))?.issue.title).toBe(
      "Other client issue"
    );
    const mirrored = await visibleIssueByKey(qaViewer, "KST-1");
    if (!mirrored) throw new Error("expected a visible issue");
    // The project has no Jira link: the files come from the database.
    const file = { mime: "image/png", sizeBytes: 3 };
    await d.insert(schema.issueJiraAttachments).values([
      {
        ...file,
        issueId: own.id,
        jiraAttachmentId: "900",
        filename: "mirrored.png",
        jiraCreatedAt: new Date("2026-11-01T00:00:00Z"),
      },
      {
        ...file,
        issueId: other.id,
        jiraAttachmentId: "901",
        filename: "other.png",
      },
    ]);
    const uploaded = (
      filename: string,
      jiraAttachmentId: string | null,
      state = "attached"
    ) => ({
      ...file,
      issueId: own.id,
      storageKey: `issues/${filename}`,
      filename,
      jiraAttachmentId,
      state,
      createdAt: new Date("2026-11-02T00:00:00Z"),
    });
    await d
      .insert(schema.issueAttachments)
      .values([
        uploaded("pushed.png", "950"),
        uploaded("draft.png", "951", "draft"),
        uploaded("local.png", null),
      ]);
    expect(await listIssueAttachments(mirrored)).toEqual({
      attachments: [
        { ...file, id: "950", filename: "pushed.png" },
        { ...file, id: "900", filename: "mirrored.png" },
      ],
      error: null,
    });

    const collection = one(
      await d
        .insert(schema.knowledgeCollections)
        .values({ name: "KB", rank: "a0" })
        .returning()
    );
    const doc = (slug: string, published: boolean) =>
      d.insert(schema.knowledgeDocuments).values({
        collectionId: collection.id,
        title: `Iuran ${slug}`,
        slug,
        content: `# Iuran ${slug}`,
        contentText: `Iuran ${slug}`,
        rank: slug === "draft" ? "a1" : "a2",
        publishedAt: published ? new Date() : null,
        createdById: admin.id,
      });
    await doc("draft", false);
    await doc("published", true);

    const qaHits = await searchKnowledgeTool(qaViewer, "iuran");
    const adminHits = await searchKnowledgeTool(adminViewer, "iuran");
    if (!qaHits.ok || !adminHits.ok) throw new Error("search failed");
    expect(qaHits.data.hits.map((h) => h.slug)).toEqual(["published"]);
    expect(adminHits.data.hits.map((h) => h.slug).sort()).toEqual([
      "draft",
      "published",
    ]);
    expect((await readKnowledgeTool(qaViewer, "draft")).ok).toBe(false);
    expect((await readKnowledgeTool(adminViewer, "draft")).ok).toBe(true);
  });
  it("names each project's group, or none, when the assistant lists projects", async () => {
    const d = drizzle({ client });
    const { loadProjectEntries } = await import("@/lib/assistant/viewer");
    const acme = one(
      await d
        .insert(schema.projectGroups)
        .values({ name: "Acme", rank: "a0" })
        .returning()
    );
    await d
      .insert(schema.projects)
      .values({ name: "Grouped", key: "grp", groupId: acme.id });
    await d.insert(schema.projects).values({ name: "Loose", key: "loose" });
    const entries = await loadProjectEntries();
    expect(
      entries
        .filter((e) => ["grp", "loose"].includes(e.key))
        .map((e) => [e.key, e.group])
    ).toEqual([
      ["grp", "Acme"],
      ["loose", null],
    ]);
  });

  it("flags which of the viewer's projects have source code", async () => {
    const d = drizzle({ client });
    const { loadAssistantViewer, loadProjectEntries, visibleProjects } =
      await import("@/lib/assistant/viewer");
    const member = one(
      await d
        .insert(schema.users)
        .values({
          id: "00000000-0000-7000-8000-00000000a004",
          name: "sources",
          email: "sources@example.com",
          role: "qa",
        })
        .returning()
    );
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
    );
    const project = async (key: string) =>
      one(
        await d.insert(schema.projects).values({ name: key, key }).returning()
      ).id;
    const withRepository = async (projectId: string, componentKey: string) => {
      await d.insert(schema.appComponents).values({
        componentKey,
        ciConnectionId: ci.id,
        repoFullName: `acme/${componentKey}`,
        bundleImage: `${componentKey}-deploy`,
        notifySecret: "x",
      });
      await d
        .insert(schema.projectServices)
        .values({ projectId, componentKey });
    };
    const sourced = await project("SRC");
    const bare = await project("BARE");
    const hidden = await project("HIDDEN");
    await withRepository(sourced, "acme-api");
    await withRepository(hidden, "acme-web");
    await d
      .insert(schema.projectMembers)
      .values(
        [sourced, bare].map((projectId) => ({ projectId, userId: member.id }))
      );

    const viewer = await loadAssistantViewer(member.id);
    const listed = visibleProjects(viewer, await loadProjectEntries());

    expect(listed.map((p) => [p.key, p.hasSources])).toEqual([
      ["BARE", false],
      ["SRC", true],
    ]);
  });
});
