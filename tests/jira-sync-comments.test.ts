import { execFileSync, spawnSync } from "node:child_process";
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

// Jira comment pull against a real Postgres: complete listing, origin rules
// (Menara-written comments keep their body and reply link), reply links from
// Jira's parentId, attachment media and mentions. The Jira client is a stub.
// Same setup as issue-writes-scratch.test.ts: the local menara-postgres
// container and a scratch database migrated with `menara migrate`, dropped
// afterwards.
//
//   COMMENTS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/jira-sync-comments.test.ts
const enabled = process.env.COMMENTS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "jira_sync_comments_scratch";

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
const ADA = "00000000-0000-7000-8000-0000000000b1";
const BOT = "00000000-0000-7000-8000-0000000000b2";
const CLEO = "00000000-0000-7000-8000-0000000000b3";
const REMOTE_ISSUE = "9001";
const FILE_MEDIA = "aaaa1111-2222-4333-8444-555566667777";

type RemoteComment = {
  id: string;
  body: unknown;
  renderedBody?: string;
  parentId?: string;
  author?: { accountId: string; displayName: string };
  created: string;
};

const paragraph = (value: string) => ({
  type: "paragraph",
  content: [{ type: "text", text: value }],
});
const adf = (...content: unknown[]) => ({ type: "doc", version: 1, content });
// The attribution line pushComment writes (lib/jira/attribution.ts), as ADF.
const attributed = (author: string, value: string) =>
  adf(
    {
      type: "paragraph",
      content: [
        {
          type: "text",
          text: `Written by ${author} via Acme Cloud`,
          marks: [{ type: "em" }],
        },
      ],
    },
    paragraph(value)
  );

describe.skipIf(!enabled)("jira comment sync on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let sync: typeof import("@/lib/jira/sync");
  let remoteComments: RemoteComment[] = [];
  let complete = true;
  let total: number | undefined;
  let updated = Date.parse("2026-03-01T10:00:00.000Z");

  const remote = (attachments: { id: string; filename: string }[] = []) => {
    updated += 60_000;
    return {
      id: REMOTE_ISSUE,
      key: "BETA-7",
      fields: {
        summary: "seven",
        description: null,
        // A fresh revision every call, so the stale-skip never hides a pass.
        updated: new Date(updated).toISOString(),
        attachment: attachments.map((a) => ({ ...a, mimeType: null })),
      },
    } as never;
  };

  const ctx = () =>
    ({
      projectId: ACME,
      full: false,
      client: {
        baseUrl: "https://acme.atlassian.net",
        getChangelog: async () => ({ values: [], isLast: true }),
        getComments: async () => ({
          comments: remoteComments,
          complete,
          total,
        }),
      },
      link: { mappingOverrides: null },
      usersByAccount: new Map([["acc-ada", { id: ADA, name: "Ada" }]]),
      usersByEmail: new Map(),
      labelIds: new Map(),
      pendingParents: new Map(),
    }) as never;

  const issueId = async () => {
    const [row] =
      await client`select id from issues where jira_issue_id = ${REMOTE_ISSUE}`;
    return row?.id as string;
  };

  const comments = () =>
    client<
      {
        id: string;
        jira_comment_id: string | null;
        body: string;
        origin: string;
        parent_id: string | null;
      }[]
    >`select id, jira_comment_id, body, origin, parent_id
      from issue_comments order by created_at, id`;

  const byJiraId = async (jiraId: string) =>
    (await comments()).find((c) => c.jira_comment_id === jiraId);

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
    await client`insert into users (id, name, email, email_verified, jira_account_id)
      values (${ADA}::uuid, 'Ada', 'ada@example.com', true, 'acc-ada'),
             (${BOT}::uuid, 'Bot', 'bot@example.com', true, null)`;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  beforeEach(async () => {
    remoteComments = [];
    complete = true;
    total = undefined;
    await client`delete from issue_comments`;
  });

  it("inserts pulled comments as origin jira", async () => {
    remoteComments = [
      {
        id: "19001",
        body: adf(paragraph("from Jira")),
        author: { accountId: "acc-ada", displayName: "Ada" },
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19001")).toMatchObject({
      body: "from Jira",
      origin: "jira",
      parent_id: null,
    });
  });

  it("keeps the body of a Menara-written comment when Jira's copy differs", async () => {
    await sync.applyRemoteIssue(ctx(), remote());
    const issue = await issueId();
    await client`insert into issue_comments
        (issue_id, author_id, body, created_at, jira_comment_id, origin)
      values (${issue}, ${BOT}, 'local **rich** body',
        '2026-03-01 09:59:58', '19002', 'menara')`;
    remoteComments = [
      {
        id: "19002",
        body: adf(paragraph("lossy copy")),
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19002")).toMatchObject({
      body: "local **rich** body",
      origin: "menara",
    });
  });

  it("flips a comment whose Jira copy carries the attribution line to menara", async () => {
    await sync.applyRemoteIssue(ctx(), remote());
    const issue = await issueId();
    // Backfilled as jira by the migration although Menara wrote it.
    await client`insert into issue_comments
        (issue_id, author_id, body, created_at, jira_comment_id, origin)
      values (${issue}, ${BOT}, 'written in Menara',
        '2026-03-01 09:59:58', '19003', 'jira')`;
    remoteComments = [
      {
        id: "19003",
        body: attributed("Bot", "written in Menara, as Jira renders it"),
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19003")).toMatchObject({
      body: "written in Menara",
      origin: "menara",
    });
  });

  it("corrects a row an older sync inserted as menara", async () => {
    await sync.applyRemoteIssue(ctx(), remote());
    const issue = await issueId();
    // An older build's sync: the row carries Jira's own creation time.
    await client`insert into issue_comments
        (issue_id, author_id, body, created_at, jira_comment_id, origin)
      values (${issue}, ${ADA}, 'old rendering',
        '2026-03-01 10:00:00', '19004', 'menara')`;
    remoteComments = [
      {
        id: "19004",
        body: adf(paragraph("new rendering")),
        author: { accountId: "acc-ada", displayName: "Ada" },
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19004")).toMatchObject({
      body: "new rendering",
      origin: "jira",
    });
  });

  it("links a Jira reply to its root, also when the root comes later", async () => {
    remoteComments = [
      {
        id: "19011",
        body: adf(paragraph("reply")),
        parentId: "19010",
        created: "2026-03-01T10:01:00.000+0000",
      },
      {
        id: "19010",
        body: adf(paragraph("root")),
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    const root = await byJiraId("19010");
    expect(root?.parent_id).toBeNull();
    expect((await byJiraId("19011"))?.parent_id).toBe(root?.id);
  });

  it("never rewrites the reply link of a Menara-written comment", async () => {
    await sync.applyRemoteIssue(ctx(), remote());
    const issue = await issueId();
    const [root] = await client`insert into issue_comments
        (issue_id, body, created_at, jira_comment_id, origin)
      values (${issue}, 'root', '2026-03-01 09:00:00', '19020', 'jira')
      returning id`;
    await client`insert into issue_comments
        (issue_id, author_id, body, created_at, jira_comment_id, origin, parent_id)
      values (${issue}, ${BOT}, 'my reply', '2026-03-01 09:59:58', '19021',
        'menara', ${root?.id})`;
    // Pushed flat (Jira ignored parentId): no parentId comes back.
    remoteComments = [
      {
        id: "19020",
        body: adf(paragraph("root")),
        created: "2026-03-01T09:00:00.000+0000",
      },
      {
        id: "19021",
        body: attributed("Bot", "my reply"),
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19021")).toMatchObject({
      body: "my reply",
      origin: "menara",
      parent_id: root?.id,
    });
  });

  it("renders attachments and mentions in a pulled comment", async () => {
    remoteComments = [
      {
        id: "19030",
        body: adf(
          {
            type: "paragraph",
            content: [
              { type: "text", text: "cc " },
              { type: "mention", attrs: { id: "acc-ada", text: "@Ada L" } },
            ],
          },
          {
            type: "mediaGroup",
            content: [
              { type: "media", attrs: { type: "file", id: FILE_MEDIA } },
            ],
          },
          {
            type: "mediaGroup",
            content: [{ type: "media", attrs: { type: "file", id: "gone" } }],
          }
        ),
        renderedBody: `<a href="/rest/api/3/attachment/content/10001" data-media-services-id="${FILE_MEDIA}">report.xlsx</a>`,
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(
      ctx(),
      remote([{ id: "10001", filename: "report.xlsx" }])
    );
    const issue = await issueId();
    expect((await byJiraId("19030"))?.body).toBe(
      [
        `cc [@Ada](/people/${ADA})`,
        `[📎 report.xlsx](/api/issues/jira-attachments/10001/content?issue=${issue})`,
        "_[attachment in Jira](https://acme.atlassian.net/browse/BETA-7?focusedCommentId=19030)_",
      ].join("\n\n")
    );
  });

  it("links a user by email before the pull, so their Jira mention is a link in the same sync", async () => {
    await client`insert into users (id, name, email, email_verified)
      values (${CLEO}::uuid, 'Cleo', 'cleo@example.com', true)`;
    const searched: string[] = [];
    const stub = {
      baseUrl: "https://acme.atlassian.net",
      flavor: "cloud" as const,
      findUsersByEmail: async (email: string) => {
        searched.push(email);
        return email === "cleo@example.com"
          ? [
              {
                accountId: "acc-cleo",
                emailAddress: "Cleo@example.com",
                active: true,
              },
            ]
          : [];
      },
      getChangelog: async () => ({ values: [], isLast: true }),
      getComments: async () => ({ comments: remoteComments, complete: true }),
    };
    remoteComments = [
      {
        id: "19040",
        body: adf({
          type: "paragraph",
          content: [
            { type: "text", text: "ping " },
            { type: "mention", attrs: { id: "acc-cleo", text: "@Cleo" } },
          ],
        }),
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    const context = await sync.createContext(
      ACME,
      { mappingOverrides: null } as never,
      stub as never,
      { lookupAccounts: true }
    );
    // Ada is linked already; Bot and Cleo are looked up.
    expect(searched.sort()).toEqual(["bot@example.com", "cleo@example.com"]);
    await sync.applyRemoteIssue(context, remote());
    expect((await byJiraId("19040"))?.body).toBe(
      `ping [@Cleo](/people/${CLEO})`
    );
    const rows = await client<
      { email: string; jira_account_id: string | null; checked: boolean }[]
    >`select email, jira_account_id, jira_account_checked_at is not null as checked
      from users order by email`;
    expect(rows).toEqual([
      { email: "ada@example.com", jira_account_id: "acc-ada", checked: false },
      { email: "bot@example.com", jira_account_id: null, checked: true },
      { email: "cleo@example.com", jira_account_id: "acc-cleo", checked: true },
    ]);

    // Checked a moment ago: the next sync asks Jira nothing.
    searched.length = 0;
    await sync.createContext(
      ACME,
      { mappingOverrides: null } as never,
      stub as never,
      { lookupAccounts: true }
    );
    expect(searched).toEqual([]);
    await client`delete from users where id = ${CLEO}::uuid`;
    await client`update users set jira_account_checked_at = null`;
  });

  it("looks nobody up on the webhook path", async () => {
    const CONNECTION = "00000000-0000-7000-8000-0000000000c1";
    await client`insert into jira_connections
        (id, name, base_url, flavor, email, api_token, webhook_secret)
      values (${CONNECTION}::uuid, 'ACME Jira', 'https://acme.atlassian.net',
        'cloud', 'bot@example.com', 'plain-token', 'hook-secret')`;
    await client`insert into jira_project_links
        (project_id, connection_id, jira_project_key)
      values (${ACME}::uuid, ${CONNECTION}::uuid, 'BETA')`;
    const paths: string[] = [];
    const issue = remote();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const { pathname } = new URL(String(input));
        paths.push(pathname);
        if (pathname.endsWith(`/issue/${REMOTE_ISSUE}`))
          return Response.json(issue);
        if (pathname.endsWith(`/issue/${REMOTE_ISSUE}/comment`))
          return Response.json({
            comments: [],
            startAt: 0,
            maxResults: 50,
            total: 0,
          });
        if (pathname.endsWith(`/issue/${REMOTE_ISSUE}/changelog`))
          return Response.json({ values: [], isLast: true });
        return Response.json([]);
      })
    );
    try {
      // Bot is unlinked and never checked: a sweep would look him up.
      expect(await sync.syncIssueById(CONNECTION, REMOTE_ISSUE)).toEqual({
        result: "applied",
        projectId: ACME,
      });
      expect(paths).toContain(`/rest/api/3/issue/${REMOTE_ISSUE}`);
      expect(paths.filter((p) => p.endsWith("/user/search"))).toEqual([]);
      const [bot] = await client<{ checked: boolean }[]>`
        select jira_account_checked_at is not null as checked
        from users where id = ${BOT}::uuid`;
      expect(bot?.checked).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      await client`delete from jira_connections where id = ${CONNECTION}::uuid`;
    }
  });

  it("prunes only after a complete listing", async () => {
    await sync.applyRemoteIssue(ctx(), remote());
    const issue = await issueId();
    await client`insert into issue_comments
        (issue_id, body, created_at, jira_comment_id, origin)
      values (${issue}, 'gone in Jira', '2026-03-01 08:00:00', '19040', 'jira')`;
    complete = false;
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19040")).toBeDefined();
    complete = true;
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19040")).toBeUndefined();
  });

  it("never prunes a Menara-written comment deleted in Jira", async () => {
    await sync.applyRemoteIssue(ctx(), remote());
    const issue = await issueId();
    await client`insert into issue_comments
        (issue_id, author_id, body, created_at, jira_comment_id, origin)
      values (${issue}, ${BOT}, 'mine', '2026-03-01 08:00:00', '19050', 'menara'),
             (${issue}, null, 'theirs', '2026-03-01 08:00:00', '19051', 'jira')`;
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19050")).toMatchObject({
      body: "mine",
      origin: "menara",
    });
    expect(await byJiraId("19051")).toBeUndefined();
  });

  it("skips the prune when fewer comments were seen than Jira's total", async () => {
    await sync.applyRemoteIssue(ctx(), remote());
    const issue = await issueId();
    await client`insert into issue_comments
        (issue_id, body, created_at, jira_comment_id, origin)
      values (${issue}, 'skipped by paging', '2026-03-01 08:00:00', '19060', 'jira')`;
    remoteComments = [
      {
        id: "19061",
        body: adf(paragraph("listed")),
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    total = 2;
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19060")).toBeDefined();
    total = 1;
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19060")).toBeUndefined();
    expect(await byJiraId("19061")).toBeDefined();
  });

  it("keeps an attributed comment the sync inserted as jira on every pull", async () => {
    remoteComments = [
      {
        id: "19070",
        body: attributed("Eve", "pushed by another instance"),
        author: { accountId: "acc-ada", displayName: "Ada" },
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19070")).toMatchObject({
      body: "pushed by another instance",
      origin: "jira",
    });
    remoteComments = [
      {
        id: "19070",
        body: attributed("Eve", "pushed by another instance, edited"),
        author: { accountId: "acc-ada", displayName: "Ada" },
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19070")).toMatchObject({
      body: "pushed by another instance, edited",
      origin: "jira",
    });
  });

  it("does not freeze a backfilled Jira comment that starts like an attribution line", async () => {
    await sync.applyRemoteIssue(ctx(), remote());
    const issue = await issueId();
    // Backfilled as menara by an older build; Jira's creation time matches.
    await client`insert into issue_comments
        (issue_id, author_id, body, created_at, jira_comment_id, origin)
      values (${issue}, ${ADA}, 'old', '2026-03-01 10:00:00', '19080', 'menara')`;
    remoteComments = [
      {
        id: "19080",
        body: attributed("Somebody", "quoted text"),
        author: { accountId: "acc-ada", displayName: "Ada" },
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    expect(await byJiraId("19080")).toMatchObject({
      body: "quoted text",
      origin: "jira",
    });
  });

  it("attaches a Jira reply to a reply to the thread's root", async () => {
    remoteComments = [
      {
        id: "19092",
        body: adf(paragraph("reply to reply")),
        parentId: "19091",
        created: "2026-03-01T10:02:00.000+0000",
      },
      {
        id: "19091",
        body: adf(paragraph("reply")),
        parentId: "19090",
        created: "2026-03-01T10:01:00.000+0000",
      },
      {
        id: "19090",
        body: adf(paragraph("root")),
        created: "2026-03-01T10:00:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    const root = await byJiraId("19090");
    expect(root?.parent_id).toBeNull();
    expect((await byJiraId("19091"))?.parent_id).toBe(root?.id);
    expect((await byJiraId("19092"))?.parent_id).toBe(root?.id);
  });

  it("attaches a Jira reply to a Menara reply to that reply's root", async () => {
    await sync.applyRemoteIssue(ctx(), remote());
    const issue = await issueId();
    const [root] = await client`insert into issue_comments
        (issue_id, body, created_at, jira_comment_id, origin)
      values (${issue}, 'root', '2026-03-01 09:00:00', '19100', 'jira')
      returning id`;
    await client`insert into issue_comments
        (issue_id, author_id, body, created_at, jira_comment_id, origin, parent_id)
      values (${issue}, ${BOT}, 'my reply', '2026-03-01 09:59:58', '19101',
        'menara', ${root?.id})`;
    remoteComments = [
      {
        id: "19100",
        body: adf(paragraph("root")),
        created: "2026-03-01T09:00:00.000+0000",
      },
      {
        id: "19101",
        body: attributed("Bot", "my reply"),
        created: "2026-03-01T10:00:00.000+0000",
      },
      {
        id: "19102",
        body: adf(paragraph("answer")),
        parentId: "19101",
        created: "2026-03-01T10:05:00.000+0000",
      },
    ];
    await sync.applyRemoteIssue(ctx(), remote());
    expect((await byJiraId("19102"))?.parent_id).toBe(root?.id);
  });
});
