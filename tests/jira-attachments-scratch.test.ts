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

// Jira attachment metadata sync (upsert and prune) and the copy of the files to
// object storage (lib/jira/attachment-copy.ts) against a real Postgres; object
// storage and the Jira download are stubs.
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

const stub = vi.hoisted(() => ({
  putObject: vi.fn(async (_key: string, ..._rest: unknown[]) => {}),
  deletedObjects: [] as string[],
  download: vi.fn(),
}));
vi.mock("@/lib/storage", () => ({
  putObject: stub.putObject,
  deleteStoredObjects: async (keys: readonly string[]) => {
    stub.deletedObjects.push(...keys);
  },
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  jiraWorkPending: async () => false,
}));
vi.mock("@/lib/jira/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/client")>()),
  JiraClient: class {
    downloadAttachment = stub.download;
  },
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
const OTHER = "00000000-0000-7000-8000-0000000000a2";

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

    await client`insert into projects (id, name, key) values (${ACME}::uuid, 'ACME', 'ACME'), (${OTHER}::uuid, 'Other', 'OTHR')`;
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

  it("keeps the rows and their files when Jira sends no attachment field, drops them for an empty one", async () => {
    const revision = (hour: string, attachments?: never[] | null) => {
      const issue = remote([], `2026-03-01T${hour}:00:00.000+0000`) as {
        fields: { attachment?: unknown };
      };
      if (attachments === undefined) delete issue.fields.attachment;
      else issue.fields.attachment = attachments;
      return issue as never;
    };
    await sync.applyRemoteIssue(
      ctx(),
      remote([attachment("3", "c.png")], "2026-03-01T14:00:00.000+0000")
    );
    await client`update issue_jira_attachments set storage_key = 'issues/three'`;
    stub.deletedObjects = [];
    for (const issue of [revision("15"), revision("16", null)]) {
      expect(await sync.applyRemoteIssue(ctx(), issue)).toBe("applied");
      expect((await rows()).map((r) => r.id)).toEqual(["3"]);
    }
    expect(stub.deletedObjects).toEqual([]);
    await sync.applyRemoteIssue(ctx(), revision("17", []));
    expect(await rows()).toEqual([]);
    expect(stub.deletedObjects).toEqual(["issues/three"]);
  });

  it.each([
    ["a new issue", { full: false, seeded: false }],
    ["a changed issue", { full: false, seeded: true }],
    ["an unchanged issue in a full sweep", { full: true, seeded: true }],
  ])(
    "applies %s again when its attachments failed the first time",
    async (_what, { full, seeded }) => {
      const id = `93${Number(full)}${Number(seeded)}`;
      const key = `BETA-${id}`;
      const updated = "2026-03-05T10:00:00.000+0000";
      const before = full ? updated : "2026-03-04T10:00:00.000+0000";
      if (seeded) {
        await sync.applyRemoteIssue(ctx(), remote([], before, id, key));
      }
      const stamp = async () => {
        const [row] = await client`select jira_updated_at from issues
          where jira_issue_id = ${id}`;
        if (!row) throw new Error(`no issue ${id}`);
        return (row.jira_updated_at as Date).getTime();
      };
      // An unreadable date: the attachment insert is what fails.
      const broken = remote(
        [{ ...attachment(`${id}1`, "a.png"), created: "no date" }],
        updated,
        id,
        key
      );
      await expect(sync.applyRemoteIssue(ctx(full), broken)).rejects.toThrow();
      // Still older than Jira's revision, so a push of a half-applied issue is
      // a conflict (Jira wins) and does not mark it as applied.
      expect(await stamp()).toBeLessThan(Date.parse(updated));

      const good = remote([attachment(`${id}1`, "a.png")], updated, id, key);
      expect(await sync.applyRemoteIssue(ctx(), good)).toBe("applied");
      expect(
        await client`select a.jira_attachment_id as id
          from issue_jira_attachments a join issues i on i.id = a.issue_id
          where i.jira_issue_id = ${id}`
      ).toEqual([{ id: `${id}1` }]);
      expect(await stamp()).toBe(Date.parse(updated));
      expect(await sync.applyRemoteIssue(ctx(), good)).toBe("skipped");
    }
  );

  it("does not apply an issue again when only its comments failed", async () => {
    const issue = remote(
      [attachment("940", "a.png")],
      "2026-03-05T10:00:00.000+0000",
      "9400",
      "BETA-94"
    );
    const failing = ctx() as { client: { getComments: () => unknown } };
    failing.client.getComments = async () => {
      throw new Error("comments failed");
    };
    await expect(
      sync.applyRemoteIssue(failing as never, issue)
    ).rejects.toThrow("comments failed");
    expect(await sync.applyRemoteIssue(ctx(), issue)).toBe("skipped");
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

  describe("stored copies", () => {
    const issueId = async (jiraIssueId: string) => {
      const [row] = await client<{ id: string }[]>`
        select id from issues where jira_issue_id = ${jiraIssueId}`;
      if (!row) throw new Error(`no issue ${jiraIssueId}`);
      return row.id;
    };
    const storeKey = (jiraAttachmentId: string, key: string | null) =>
      client`update issue_jira_attachments set storage_key = ${key}
        where jira_attachment_id = ${jiraAttachmentId}`;
    const keys = async () =>
      Object.fromEntries(
        (
          await client`select jira_attachment_id as id, storage_key
            from issue_jira_attachments`
        ).map((r) => [r.id, r.storage_key])
      );

    beforeEach(async () => {
      await client`delete from issue_jira_attachments`;
      stub.deletedObjects = [];
      stub.putObject.mockReset();
      stub.download.mockReset();
      stub.download.mockResolvedValue({
        mime: "image/png",
        bytes: new Uint8Array(10),
      });
    });

    it("keeps the storage key when a later sync updates the row", async () => {
      const id = await issueId("9001");
      await sync.syncAttachments(id, [attachment("11", "a.png")]);
      await storeKey("11", "issues/one");
      await sync.syncAttachments(id, [attachment("11", "renamed.png", 99)]);
      expect(await rows()).toEqual([
        { id: "11", filename: "renamed.png", size_bytes: 99 },
      ]);
      expect(await keys()).toEqual({ "11": "issues/one" });
      expect(stub.deletedObjects).toEqual([]);
    });

    it("deletes the object when Jira drops the attachment, one of several and the last one", async () => {
      const id = await issueId("9001");
      await sync.syncAttachments(id, [
        attachment("11", "a.png"),
        attachment("12", "b.png"),
        attachment("13", "not-copied.png"),
      ]);
      await storeKey("11", "issues/one");
      await storeKey("12", "issues/two");
      await sync.syncAttachments(id, [attachment("12", "b.png")]);
      expect(stub.deletedObjects).toEqual(["issues/one"]);
      expect(await keys()).toEqual({ "12": "issues/two" });
      await sync.syncAttachments(id, []);
      expect(stub.deletedObjects).toEqual(["issues/one", "issues/two"]);
      expect(await rows()).toEqual([]);
    });

    it("hasUncopiedAttachments follows the project's rows only", async () => {
      const { hasUncopiedAttachments } = await import(
        "@/lib/jira/attachment-copy"
      );
      const id = await issueId("9001");
      expect(await hasUncopiedAttachments(ACME)).toBe(false);
      await sync.syncAttachments(id, [
        attachment("11", "a.png"),
        attachment("12", "b.png"),
      ]);
      await storeKey("11", "issues/one");
      expect(await hasUncopiedAttachments(ACME)).toBe(true);
      expect(await hasUncopiedAttachments(OTHER)).toBe(false);
      await storeKey("12", "issues/two");
      expect(await hasUncopiedAttachments(ACME)).toBe(false);
    });

    it("counts the project's stored files and lists the missing ones, at most 100", async () => {
      const { getJiraAttachmentCopyFor } = await import(
        "@/server/services/jira"
      );
      const scope = {
        userId: ACME,
        orgRole: "engineer" as const,
        projectRoles: { [ACME]: "viewer" as const },
        seesAllProjects: false,
      };
      const seven = await issueId("9001");
      const eight = await issueId("9002");
      expect(await getJiraAttachmentCopyFor(scope, ACME)).toEqual({
        total: 0,
        stored: 0,
        missing: [],
        running: false,
        lastSyncStatus: null,
      });
      await sync.syncAttachments(eight, [attachment("21", "a.png")]);
      await sync.syncAttachments(seven, [
        attachment("11", "z.png"),
        attachment("12", "b.png"),
        attachment("13", "stored.png"),
      ]);
      await storeKey("13", "issues/one");
      expect(await getJiraAttachmentCopyFor(scope, ACME)).toEqual({
        total: 4,
        stored: 1,
        missing: [
          { issueKey: "BETA-7", filename: "b.png" },
          { issueKey: "BETA-7", filename: "z.png" },
          { issueKey: "BETA-8", filename: "a.png" },
        ],
        running: false,
        lastSyncStatus: null,
      });
      // Another project's files are not counted.
      await client`update issues set project_id = ${OTHER}::uuid
        where id = ${eight}::uuid`;
      expect(await getJiraAttachmentCopyFor(scope, ACME)).toMatchObject({
        total: 3,
        stored: 1,
      });
      await client`update issues set project_id = ${ACME}::uuid
        where id = ${eight}::uuid`;
      await client`insert into issue_jira_attachments
          (issue_id, jira_attachment_id, filename, mime, size_bytes)
        select ${seven}::uuid, 'many-' || n, 'file.png', 'image/png', 1
        from generate_series(1, 120) n`;
      const many = await getJiraAttachmentCopyFor(scope, ACME);
      expect(many.total).toBe(124);
      expect(many.missing).toHaveLength(100);
    });

    it("leaves a key set while the file was being stored, and deletes its own object", async () => {
      const { copyAttachments } = await import("@/lib/jira/attachment-copy");
      const [connection] = await client`
        insert into jira_connections (name, base_url, api_token, webhook_secret)
        values ('Beta Jira', 'https://beta.example.com', 'not-encrypted', 'hook-2')
        returning id`;
      await client`insert into jira_project_links
        (project_id, connection_id, jira_project_key)
        values (${ACME}::uuid, ${connection?.id}::uuid, 'BETA')`;
      try {
        await sync.syncAttachments(await issueId("9001"), [
          attachment("11", "a.png"),
        ]);
        let own = "";
        stub.putObject.mockImplementationOnce(async (key: string) => {
          own = key;
          await storeKey("11", "issues/other");
        });
        expect(await copyAttachments(ACME, { minIntervalMs: 0 })).toEqual({
          copied: 0,
          skipped: 0,
        });
        expect(own).toMatch(/^issues\/[0-9a-f-]{36}$/);
        expect(await keys()).toEqual({ "11": "issues/other" });
        expect(stub.deletedObjects).toEqual([own]);
      } finally {
        await client`delete from jira_connections where id = ${connection?.id}`;
      }
    });

    it("copies the linked project's missing files, past one Jira refuses and one dropped meanwhile", async () => {
      const { copyAttachments } = await import("@/lib/jira/attachment-copy");
      const { JiraError } = await import("@/lib/jira/client");
      const [connection] = await client`
        insert into jira_connections (name, base_url, api_token, webhook_secret)
        values ('Acme Jira', 'https://acme.example.com', 'not-encrypted', 'hook')
        returning id`;
      await client`insert into jira_project_links
        (project_id, connection_id, jira_project_key)
        values (${ACME}::uuid, ${connection?.id}::uuid, 'BETA')`;
      const first = await issueId("9001");
      const second = await issueId("9002");
      const all = ["11", "12", "13", "14"].map((n) =>
        attachment(n, `${n}.png`)
      );
      await sync.syncAttachments(first, all);
      await storeKey("14", "issues/kept");
      // Another project's file is not this copy's.
      await client`update issues set project_id = ${OTHER}::uuid
        where id = ${second}::uuid`;
      await sync.syncAttachments(second, [attachment("21", "other.png")]);

      stub.download.mockImplementation(async (id: string) => {
        if (id === "11") throw new JiraError(403, "refused");
        return { mime: "image/png", bytes: new Uint8Array(10) };
      });
      // Jira drops 12 while its copy is being stored.
      let dropped = "";
      stub.putObject.mockImplementationOnce(async (key: string) => {
        dropped = key;
        await sync.syncAttachments(
          first,
          all.filter((a) => a.id !== "12")
        );
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      expect(await copyAttachments(ACME, { minIntervalMs: 0 })).toEqual({
        copied: 1,
        skipped: 1,
      });
      warn.mockRestore();
      expect(stub.download.mock.calls.map(([id]) => id)).toEqual([
        "11",
        "12",
        "13",
      ]);
      expect(stub.deletedObjects).toEqual([dropped]);
      expect(await keys()).toEqual({
        "11": null,
        "13": expect.stringMatching(/^issues\/[0-9a-f-]{36}$/),
        "14": "issues/kept",
        "21": null,
      });
    });
  });
});
