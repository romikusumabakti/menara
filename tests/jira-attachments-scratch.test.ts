import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Jira attachment metadata sync (upsert and prune) against a real Postgres.
// Same setup as knowledge-writes-scratch.test.ts: the local menara-postgres
// container, a scratch database migrated with `menara migrate` and dropped
// afterwards; no other database is touched.
//
//   JIRA_ATTACHMENTS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/jira-attachments-scratch.test.ts
const enabled = process.env.JIRA_ATTACHMENTS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "jira_attachments_scratch";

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

const ACME = "00000000-0000-7000-8000-0000000000a1";

const attachment = (id: string, filename: string, size = 10) => ({
  id,
  filename,
  mimeType: "image/png",
  size,
  created: "2026-03-01T10:00:00.000+0000",
});

describe.skipIf(!enabled)("jira attachment sync on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let sync: typeof import("@/lib/jira/sync");

  const remote = (
    attachments: ReturnType<typeof attachment>[],
    updated: string,
    id = "9001",
    key = "BETA-7"
  ) =>
    ({
      id,
      key,
      fields: {
        summary: "seven",
        description: {
          type: "doc",
          content: [
            {
              type: "mediaSingle",
              content: [{ type: "media", attrs: { alt: "a.png" } }],
            },
          ],
        },
        updated,
        attachment: attachments,
      },
    }) as never;

  const ctx = (full = false) =>
    ({
      projectId: ACME,
      full,
      client: {
        getChangelog: async () => ({ values: [], isLast: true }),
        getComments: async () => ({ comments: [], complete: true }),
      },
      link: { mappingOverrides: null },
      usersByAccount: new Map(),
      usersByEmail: new Map(),
      labelIds: new Map(),
      pendingParents: new Map(),
    }) as never;

  const rows = () =>
    client`select jira_attachment_id as id, filename, size_bytes
      from issue_jira_attachments order by jira_attachment_id`;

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
    client = postgres(url, { max: 1, onnotice: () => {} });

    sync = await import("@/lib/jira/sync");

    await client`insert into projects (id, name, key) values (${ACME}::uuid, 'ACME', 'ACME')`;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("stores attachment metadata", async () => {
    await sync.applyRemoteIssue(
      ctx(),
      remote(
        [attachment("1", "a.png"), attachment("2", "b.pdf")],
        "2026-03-01T10:00:00.000+0000"
      )
    );
    expect(await rows()).toEqual([
      { id: "1", filename: "a.png", size_bytes: 10 },
      { id: "2", filename: "b.pdf", size_bytes: 10 },
    ]);
    const [issue] = await client`select id, description from issues`;
    expect(issue?.description).toBe(
      `![a.png](/api/issues/jira-attachments/1/content?issue=${issue?.id}&inline=1)`
    );
  });

  it("updates changed metadata in place", async () => {
    await sync.applyRemoteIssue(
      ctx(),
      remote(
        [attachment("1", "a.png", 99), attachment("2", "b.pdf")],
        "2026-03-01T11:00:00.000+0000"
      )
    );
    expect((await rows())[0]).toEqual({
      id: "1",
      filename: "a.png",
      size_bytes: 99,
    });
  });

  it("drops attachments that are gone from Jira", async () => {
    await sync.applyRemoteIssue(
      ctx(),
      remote([attachment("2", "b.pdf")], "2026-03-01T12:00:00.000+0000")
    );
    expect((await rows()).map((r) => r.id)).toEqual(["2"]);
    await sync.applyRemoteIssue(
      ctx(),
      remote([], "2026-03-01T13:00:00.000+0000")
    );
    expect(await rows()).toEqual([]);
  });

  it("re-applies an unchanged issue on a full sweep, not on an incremental one", async () => {
    const updated = "2026-03-02T10:00:00.000+0000";
    const attachmentsOf = () =>
      client`select a.jira_attachment_id as id
        from issue_jira_attachments a join issues i on i.id = a.issue_id
        where i.jira_issue_id = '9002'`;
    const issueOf = async () => {
      const [row] = await client`select id, description, jira_updated_at
        from issues where jira_issue_id = '9002'`;
      return row;
    };
    // Mirrored before attachments were synced: no rows, no inline image.
    await sync.applyRemoteIssue(ctx(), remote([], updated, "9002", "BETA-8"));
    const before = await issueOf();
    expect(before?.description).not.toContain("/api/issues/jira-attachments/");

    const withImage = remote(
      [attachment("5", "a.png")],
      updated,
      "9002",
      "BETA-8"
    );
    expect(await sync.applyRemoteIssue(ctx(), withImage)).toBe("skipped");
    expect(await attachmentsOf()).toEqual([]);

    expect(await sync.applyRemoteIssue(ctx(true), withImage)).toBe("applied");
    expect(await attachmentsOf()).toEqual([{ id: "5" }]);
    const after = await issueOf();
    expect(after?.description).toBe(
      `![a.png](/api/issues/jira-attachments/5/content?issue=${after?.id}&inline=1)`
    );
    // Same remote revision stored: a later push sees no false conflict.
    expect(after?.jira_updated_at).toEqual(before?.jira_updated_at);
  });
});
