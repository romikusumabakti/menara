import { execFileSync, spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { HTTPException } from "hono/http-exception";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as schema from "@/lib/db/schema";

// Emoji reactions on comments (server/services/issues.ts
// addCommentReactionFor / removeCommentReactionFor and the detail payload)
// against a real Postgres: idempotent add and remove, one grapheme of emoji
// only, a comment on an issue the caller cannot read answers like a missing
// one, reactions mirrored from Jira (no Menara user) render by their display
// name, and nothing notifies. Same setup as issue-replies-scratch.test.ts: the
// local menara-postgres container and a scratch database migrated with
// `menara migrate`, dropped afterwards.
//
//   COMMENTS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/comment-reactions-scratch.test.ts
const enabled = process.env.COMMENTS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "comment_reactions_scratch";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: async () => {},
}));
vi.mock("@/lib/notifications/bus", () => ({
  publishNotification: async () => {},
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

// What a refused call answers: the HTTP status and code it throws.
async function refusal(call: Promise<unknown>) {
  try {
    await call;
  } catch (error) {
    if (error instanceof HTTPException) {
      return {
        status: error.status,
        code: (error as { code?: string }).code,
      };
    }
    throw error;
  }
  throw new Error("expected a refusal");
}

const u = (n: number) =>
  `00000000-0000-7000-8000-00000000f2${String(n).padStart(2, "0")}`;
const ADA = u(1);
const BO = u(2);
const OUTSIDER = u(3);
const MISSING = "00000000-0000-7000-8000-0000000000ff";

describe.skipIf(!enabled)("comment reactions on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let projectId = "";
  let nextNumber = 1;

  const seedIssue = async () =>
    one(
      await d
        .insert(schema.issues)
        .values({
          projectId,
          number: nextNumber++,
          title: "Checkout total",
          createdById: ADA,
        })
        .returning()
    );
  const seedComment = async (issueId: string, authorId = ADA) =>
    one(
      await d
        .insert(schema.issueComments)
        .values({ issueId, authorId, body: "Total is wrong" })
        .returning()
    );
  const scope = async (id: string) =>
    (await import("@/lib/access-scope")).accessScopeForUser(id);
  const service = () => import("@/server/services/issues");
  const reactionsOf = async (viewer: string, issueNumber: number) => {
    const { getIssueDetailFor } = await service();
    const detail = await getIssueDetailFor(
      await scope(viewer),
      "ACME",
      issueNumber
    );
    return detail?.comments.map((c) => c.reactions);
  };

  beforeAll(async () => {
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
    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    d = drizzle({ client });

    for (const [id, name, role] of [
      [ADA, "Ada", "engineer"],
      [BO, "Bo", "engineer"],
      [OUTSIDER, "Outsider", "staff"],
    ] as const) {
      await d.insert(schema.users).values({
        id,
        name,
        email: `${name.toLowerCase()}@example.com`,
        role,
      });
    }
    projectId = one(
      await d
        .insert(schema.projects)
        .values({ name: "ACME", key: "ACME" })
        .returning()
    ).id;
    for (const userId of [ADA, BO]) {
      await d.insert(schema.projectMembers).values({ projectId, userId });
    }
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  beforeEach(async () => {
    await d.delete(schema.notifications);
  });

  it("adds a reaction once, however often it is added, and removes it", async () => {
    const { addCommentReactionFor, removeCommentReactionFor } = await service();
    const issue = await seedIssue();
    const comment = await seedComment(issue.id);
    const ada = await scope(ADA);

    const added = await addCommentReactionFor(ada, comment.id, "👍");
    expect(added).toEqual({
      success: true,
      reactions: [{ emoji: "👍", count: 1, mine: true, names: ["Ada"] }],
    });
    await addCommentReactionFor(ada, comment.id, "👍");
    expect(await reactionsOf(ADA, issue.number)).toEqual([
      [{ emoji: "👍", count: 1, mine: true, names: ["Ada"] }],
    ]);

    expect(await removeCommentReactionFor(ada, comment.id, "👍")).toEqual({
      success: true,
      reactions: [],
    });
    // Removing what is not there is a no-op, not an error.
    expect(await removeCommentReactionFor(ada, comment.id, "👍")).toEqual({
      success: true,
      reactions: [],
    });
    expect(await reactionsOf(ADA, issue.number)).toEqual([[]]);
    expect(await d.select().from(schema.notifications)).toEqual([]);
  });

  it("groups by emoji in first-reaction order, from the viewer's side, with Jira reactors by name", async () => {
    const { addCommentReactionFor } = await service();
    const issue = await seedIssue();
    const first = await seedComment(issue.id);
    const second = await seedComment(issue.id, BO);
    await addCommentReactionFor(await scope(BO), first.id, "🎉");
    await addCommentReactionFor(await scope(ADA), first.id, "👍");
    await addCommentReactionFor(await scope(ADA), first.id, "🎉");
    // Mirrored from Jira: no Menara user, the display name kept for rendering.
    await d.insert(schema.issueCommentReactions).values({
      commentId: first.id,
      jiraAccountId: "acc-1",
      displayName: "Jira Person",
      emoji: "👍",
    });
    await addCommentReactionFor(await scope(BO), second.id, "🚀");

    expect(await reactionsOf(ADA, issue.number)).toEqual([
      [
        { emoji: "🎉", count: 2, mine: true, names: ["Bo", "Ada"] },
        { emoji: "👍", count: 2, mine: true, names: ["Ada", "Jira Person"] },
      ],
      [{ emoji: "🚀", count: 1, mine: false, names: ["Bo"] }],
    ]);
    expect((await reactionsOf(BO, issue.number))?.[0]).toEqual([
      { emoji: "🎉", count: 2, mine: true, names: ["Bo", "Ada"] },
      { emoji: "👍", count: 2, mine: false, names: ["Ada", "Jira Person"] },
    ]);
  });

  it("refuses anything but a single emoji with a coded 400", async () => {
    const { addCommentReactionFor, removeCommentReactionFor } = await service();
    const issue = await seedIssue();
    const comment = await seedComment(issue.id);
    const ada = await scope(ADA);
    for (const emoji of ["abc", "👍👍", "", " ", "a", "1"]) {
      expect(
        await refusal(addCommentReactionFor(ada, comment.id, emoji)),
        emoji
      ).toEqual({ status: 400, code: "invalidEmoji" });
    }
    expect(
      await refusal(removeCommentReactionFor(ada, comment.id, "abc"))
    ).toEqual({ status: 400, code: "invalidEmoji" });
    // Sequences that are one emoji: a flag, a keycap, a family, a skin tone,
    // a tag flag.
    for (const emoji of ["🇮🇩", "1️⃣", "👨‍👩‍👧", "👍🏽", "❤️", "🏴󠁧󠁢󠁳󠁣󠁴󠁿"]) {
      expect(
        (await addCommentReactionFor(ada, comment.id, emoji)).success,
        emoji
      ).toBe(true);
    }
  });

  it("stores one form per emoji: selector variants are the same reaction", async () => {
    const { addCommentReactionFor, removeCommentReactionFor } = await service();
    const issue = await seedIssue();
    const comment = await seedComment(issue.id);
    const ada = await scope(ADA);
    const bo = await scope(BO);

    await addCommentReactionFor(ada, comment.id, "👍");
    await addCommentReactionFor(bo, comment.id, "👍\uFE0F");
    await addCommentReactionFor(ada, comment.id, "👍\uFE0E");
    await addCommentReactionFor(ada, comment.id, "❤");
    const { reactions } = await addCommentReactionFor(bo, comment.id, "❤️");
    expect(reactions).toEqual([
      { emoji: "👍", count: 2, mine: true, names: ["Ada", "Bo"] },
      { emoji: "❤️", count: 2, mine: true, names: ["Ada", "Bo"] },
    ]);

    // Removing `❤` removes the stored `❤️`.
    expect(
      (await removeCommentReactionFor(ada, comment.id, "❤")).reactions
    ).toEqual([
      { emoji: "👍", count: 2, mine: true, names: ["Ada", "Bo"] },
      { emoji: "❤️", count: 1, mine: false, names: ["Bo"] },
    ]);
    const stored = await d
      .select({ emoji: schema.issueCommentReactions.emoji })
      .from(schema.issueCommentReactions)
      .where(eq(schema.issueCommentReactions.commentId, comment.id));
    expect(stored.map((r) => r.emoji).sort()).toEqual(["❤️", "👍", "👍"].sort());
  });

  it("refuses junk that renders as more than one emoji", async () => {
    const { addCommentReactionFor } = await service();
    const issue = await seedIssue();
    const comment = await seedComment(issue.id);
    const ada = await scope(ADA);
    for (const emoji of [
      "👍\u200d👍",
      "👍\u0301\u0301\u0301\u0301",
      "1\u20e3",
      "👍".repeat(40),
    ]) {
      expect(
        await refusal(addCommentReactionFor(ada, comment.id, emoji)),
        emoji
      ).toEqual({ status: 400, code: "invalidEmoji" });
    }
  });

  it("answers a comment on an unreadable issue like a missing one: 404", async () => {
    const { addCommentReactionFor, removeCommentReactionFor } = await service();
    const issue = await seedIssue();
    const other = await seedIssue();
    const comment = await seedComment(issue.id);
    const outsider = await scope(OUTSIDER);

    expect(
      await refusal(addCommentReactionFor(outsider, comment.id, "👍"))
    ).toEqual({ status: 404, code: "commentNotFound" });
    expect(
      await refusal(removeCommentReactionFor(outsider, comment.id, "👍"))
    ).toEqual({ status: 404, code: "commentNotFound" });
    expect(
      await refusal(addCommentReactionFor(await scope(ADA), MISSING, "👍"))
    ).toEqual({ status: 404, code: "commentNotFound" });
    // Named under another issue (an agent's key): not that issue's comment.
    expect(
      await refusal(
        addCommentReactionFor(await scope(ADA), comment.id, "👍", other.id)
      )
    ).toEqual({ status: 404, code: "commentNotFound" });
    expect(
      await d
        .select()
        .from(schema.issueCommentReactions)
        .where(eq(schema.issueCommentReactions.commentId, comment.id))
    ).toEqual([]);
  });
});
