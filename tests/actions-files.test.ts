import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { OrgRole, ProjectRole } from "@/lib/permissions";

// Server and storage files for agents (batch 12b Task 10): the file actions
// run the scope-taking explorer cores the explorer routes call, with the
// explorer's rights (server:files for a server, the environment's rights for
// its storage, a strong sign-in for both), against a fake database and a fake
// storage backend. Reads run under a strong-read grant; every change waits
// for its own strong approval (reasons strong + files, + irreversible for a
// save or a delete), which a grant never stands in for. An agent's read
// meets lib/agent-files: withheld paths, binaries and files over 128 KiB are
// refused without content, credential lines come back replaced.

const ME = "0197f3a0-1b2c-7def-8000-0123456789a9";
const SERVER = "0197f3a0-1b2c-7def-8000-0123456789a1";
const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";
const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789c1";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
const SECRET = "hunter2-live-db-password";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  activity: [] as Record<string, unknown>[],
  /** Rows per table name, whatever the query's filter. */
  rows: {} as Record<string, Record<string, unknown>[]>,
  /** The file the fake backend serves. */
  file: { body: Buffer.from("x") as Buffer, statSize: 1 as number | null },
  ops: [] as string[],
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/lib/db", async () => {
  const { getTableName: nameOf } = await import("drizzle-orm");
  const query = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const m of ["where", "orderBy", "innerJoin", "leftJoin", "limit"]) {
      q[m] = () => q;
    }
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      Promise.resolve(state.rows[table] ?? []).then(resolve, reject);
    return q;
  };
  return {
    db: {
      select: () => ({
        from: (table: unknown) => query(nameOf(table as never)),
      }),
    },
    pgClient: vi.fn(),
  };
});
vi.mock("@/lib/explorer", () => {
  const backend = {
    list: async (path: string) => {
      state.ops.push(`list ${path}`);
      return [{ name: "app.conf", path: "etc/app.conf", type: "file" }];
    },
    stat: async () =>
      state.file.statSize === null
        ? null
        : {
            name: "f",
            path: "f",
            type: "file",
            sizeBytes: state.file.statSize,
          },
    readStream: async (path: string) => {
      state.ops.push(`read ${path}`);
      return Readable.from([state.file.body]);
    },
    writeStream: async (path: string, body: Readable) => {
      state.ops.push(`write ${path}`);
      body.resume();
    },
    remove: async (path: string) => {
      state.ops.push(`remove ${path}`);
    },
    mkdir: async (path: string) => {
      state.ops.push(`mkdir ${path}`);
    },
    rename: async (from: string, to: string) => {
      state.ops.push(`rename ${from} ${to}`);
    },
    copy: async (from: string, to: string) => {
      state.ops.push(`copy ${from} ${to}`);
    },
  };
  return {
    resolveBackend: async () => backend,
    targetName: async (source: { kind: string }) =>
      source.kind === "s3" ? "ACME · Dev" : "acme-node",
  };
});

const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => null
  ),
  verifiedStrongReadGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async (_input: Record<string, unknown>) => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(
    async (): Promise<{ status: string; id?: string }> => ({ status: "none" })
  ),
  peekApproval: vi.fn(async () => "none"),
  activeStrongReadGrant: vi.fn(
    async (): Promise<{
      id: string;
      proof: { id: string; actionId: string; inputHash: string };
    } | null> => null
  ),
  recentlyDeniedStrongReadGrant: vi.fn(async () => null),
  requestStrongReadGrant: vi.fn(async () => ({
    id: "grant-1",
    url: "https://ops.example.com/approvals/grant-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
  })),
}));
vi.mock("@/lib/approvals/store", () => approvals);

const { REFUSALS } = await import("@/lib/actions/areas/files");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { REDACTED_LINE } = await import("@/lib/assistant/secret-filter");
const { canonicalInputHash } = await import("@/lib/actions/input-hash");
const { MASKED_VALUE } = await import("@/lib/secret-values");
const explorer = await import("@/server/services/explorer");

function scopeOf(
  orgRole: OrgRole,
  extra: Partial<AccessScope> = {}
): AccessScope {
  return {
    userId: ME,
    orgRole,
    projectRoles: {},
    seesAllProjects: orgRole === "admin" || orgRole === "infra",
    ...extra,
  };
}
const admin = scopeOf("admin", { projectRoles: { [PROJECT]: "engineer" } });
const engineer = scopeOf("engineer", {
  projectRoles: { [PROJECT]: "engineer" as ProjectRole },
});
const qa = scopeOf("qa", { projectRoles: { [PROJECT]: "qa" as ProjectRole } });
const caller = (scope: AccessScope) => ({
  scope,
  via: VIA,
  bindingKey: "client-1",
});

const sftp = { kind: "sftp", serverId: SERVER } as const;
const s3 = { kind: "s3", environmentId: ENV } as const;

function action(id: string) {
  const def = getAction(id);
  if (!def) throw new Error(`missing action ${id}`);
  return def;
}

function approved(strong: boolean) {
  approvals.consumeApproval.mockResolvedValue({
    status: "consumed",
    id: "approval-7",
  });
  consumed.consumedApproval.mockResolvedValue({ strong });
}

function grant() {
  approvals.activeStrongReadGrant.mockResolvedValue({
    id: "grant-1",
    proof: { id: "grant-1", actionId: "grant.strongReads", inputHash: "g" },
  });
  consumed.verifiedStrongReadGrant.mockResolvedValue(true);
}

function serveFile(body: string | Buffer, statSize: number | null = null) {
  const buf = typeof body === "string" ? Buffer.from(body) : body;
  state.file = { body: buf, statSize: statSize ?? buf.length };
}

const serverRow = (extra: Row = {}): Row => ({
  id: SERVER,
  name: "acme-node",
  infraOnly: false,
  sftpRoot: "/",
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.activity = [];
  state.ops = [];
  state.rows = {
    servers: [serverRow()],
    environments: [{ projectId: PROJECT, kind: "dev" }],
    environment_storage: [
      {
        endpoint: "https://objects.example.test",
        bucket: "acme-files",
        keyPrefix: null,
      },
    ],
    instance_settings: [],
  };
  serveFile("x");
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  approvals.activeStrongReadGrant.mockResolvedValue(null);
  consumed.consumedApproval.mockResolvedValue(null);
  consumed.verifiedStrongReadGrant.mockResolvedValue(false);
});

const READS = [
  "serverFiles.list",
  "serverFiles.folderStats",
  "serverFiles.read",
];
const CHANGES = [
  "serverFiles.createFolder",
  "serverFiles.rename",
  "serverFiles.move",
  "serverFiles.copy",
  "serverFiles.compress",
];
const IRREVERSIBLE = ["serverFiles.save", "serverFiles.delete"];
const IDS = [...READS, ...CHANGES, ...IRREVERSIBLE];

describe("the file actions' definitions", () => {
  it("registers ten strong actions in the files area, changes under files:write", () => {
    expect(new Set(IDS).size).toBe(10);
    for (const id of IDS) {
      expect(action(id).area, id).toBe("files");
      expect(action(id).strong, id).toBe(true);
      expect(actionScope(action(id)), id).toBe(
        READS.includes(id) ? "read" : "files:write"
      );
    }
    expect(action("serverFiles.read").mcpName).toBe("read_server_file");
    expect(action("serverFiles.save").mcpName).toBe("save_server_file");
  });

  it("asks nothing for a read and strong + files for every change, irreversible for a save or a delete", () => {
    for (const id of READS) {
      expect(
        needsApproval(action(id), { source: sftp }, null, admin).needed
      ).toBe(false);
    }
    for (const id of [...CHANGES, ...IRREVERSIBLE]) {
      const { reasons } = needsApproval(
        action(id),
        { source: sftp },
        null,
        admin
      );
      expect(reasons, id).toEqual(
        IRREVERSIBLE.includes(id)
          ? ["irreversible", "strong", "files"]
          : ["strong", "files"]
      );
    }
  });

  it("words every refusal code in all five locales", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const errors = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"))
        .actionErrors as Record<string, string>;
      for (const code of Object.keys(REFUSALS)) {
        expect(errors[code], `${locale} ${code}`).toBeTruthy();
      }
    }
  });
});

describe("reading files", () => {
  it("asks for the strong-read grant before a listing or a read, touching nothing", async () => {
    for (const [id, input] of [
      ["serverFiles.list", { source: sftp }],
      ["serverFiles.read", { source: sftp, path: "etc/app.conf" }],
    ] as const) {
      const result = await runAgentAction(caller(admin), id, input);
      expect(result.status, id).toBe("approvalRequired");
    }
    expect(approvals.requestStrongReadGrant).toHaveBeenCalledTimes(2);
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.ops).toEqual([]);
  });

  it("lists a server's folder under the grant", async () => {
    grant();
    const result = await runAgentAction(caller(admin), "serverFiles.list", {
      source: sftp,
      path: "etc/",
    });
    expect(result).toMatchObject({
      status: "ok",
      output: { entries: [{ name: "app.conf", type: "file" }] },
    });
    expect(state.ops).toEqual(["list etc/"]);
  });

  it("refuses a read without the grant's proof in the core (strong sign-in)", async () => {
    // The runner found a grant the store no longer confirms.
    approvals.activeStrongReadGrant.mockResolvedValue({
      id: "grant-1",
      proof: { id: "grant-1", actionId: "grant.strongReads", inputHash: "g" },
    });
    const result = await runAgentAction(caller(admin), "serverFiles.read", {
      source: sftp,
      path: "etc/app.conf",
    });
    expect(result).toMatchObject({
      status: "refused",
      code: "strong_sign_in_required",
    });
    expect(state.ops).toEqual([]);
  });

  it("replaces credential lines in a read and records it with the agent", async () => {
    grant();
    serveFile(`host=db.internal\nPASSWORD=${SECRET}\nport=5432\n`);
    const result = await runAgentAction(caller(admin), "serverFiles.read", {
      source: sftp,
      path: "etc/app.conf",
    });
    expect(result.status).toBe("ok");
    const output = (result as { output: { content: string; redacted: number } })
      .output;
    expect(output.content).not.toContain(SECRET);
    expect(output.content).toContain(REDACTED_LINE);
    expect(output.content).toContain("port=5432");
    expect(output.redacted).toBe(1);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "files.read",
        entityType: "server",
        entityId: SERVER,
        data: expect.objectContaining({
          path: "etc/app.conf",
          target: "acme-node",
          viaChannel: "mcp",
          viaClient: "ACME Agent",
        }),
      }),
    ]);
  });

  it("withholds .env files and keys without reading them", async () => {
    grant();
    for (const path of [
      ".env",
      "app/.env.production",
      "home/ops/.ssh/id_rsa",
      "certs/site.key",
    ]) {
      const result = await runAgentAction(caller(admin), "serverFiles.read", {
        source: sftp,
        path,
      });
      expect(result, path).toMatchObject({
        status: "refused",
        code: "fileWithheld",
      });
      expect(JSON.stringify(result)).not.toContain(SECRET);
    }
    expect(state.ops).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("refuses a binary and a file over 128 KiB without content", async () => {
    grant();
    serveFile(Buffer.from([0x50, 0x4b, 0x00, 0x01]));
    expect(
      await runAgentAction(caller(admin), "serverFiles.read", {
        source: sftp,
        path: "app.bin",
      })
    ).toMatchObject({ status: "refused", code: "fileNotText" });

    // 600 KiB by its size, and 200 KiB a stat does not report.
    serveFile("a".repeat(10), 600 * 1024);
    expect(
      await runAgentAction(caller(admin), "serverFiles.read", {
        source: sftp,
        path: "var/log/app.log",
      })
    ).toMatchObject({ status: "refused", code: "fileTooLargeForAgent" });
    state.file = { body: Buffer.from("b".repeat(200 * 1024)), statSize: null };
    const unsized = await runAgentAction(caller(admin), "serverFiles.read", {
      source: sftp,
      path: "var/log/app.log",
    });
    expect(unsized).toMatchObject({
      status: "refused",
      code: "fileTooLargeForAgent",
    });
    expect(JSON.stringify(unsized)).not.toContain("bbbb");
    expect(state.activity).toEqual([]);
  });

  it("keeps the editor's read as it was: 512 KiB, the content as is", async () => {
    serveFile(`PASSWORD=${SECRET}\n${"c".repeat(200 * 1024)}`);
    const answer = await explorer.readFileTextFor(
      scopeOf("admin", { strongSignIn: true }),
      sftp,
      "etc/app.conf"
    );
    expect(answer).toMatchObject({ success: true });
    expect((answer as { content: string }).content).toContain(SECRET);
  });
});

describe("changing files", () => {
  it("asks a strong approval to save, irreversible, and a grant does not stand in for it", async () => {
    grant();
    const result = await runAgentAction(caller(admin), "serverFiles.save", {
      source: sftp,
      path: "etc/app.conf",
      content: "port=5433\n",
    });
    expect(result.status).toBe("approvalRequired");
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        reasons: ["irreversible", "strong", "files"],
        strong: true,
      })
    );
    expect(state.ops).toEqual([]);
  });

  it("asks an approval to delete", async () => {
    const result = await runAgentAction(caller(admin), "serverFiles.delete", {
      source: sftp,
      path: "tmp/old.log",
    });
    expect(result.status).toBe("approvalRequired");
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["irreversible", "strong", "files"] })
    );
    expect(state.ops).toEqual([]);
  });

  it("saves on its strong approval and records it with the agent and the approval", async () => {
    approved(true);
    const result = await runAgentAction(caller(admin), "serverFiles.save", {
      source: sftp,
      path: "etc/app.conf",
      content: "port=5433\n",
    });
    expect(result).toEqual({ status: "ok", output: {} });
    expect(state.ops).toEqual(["write etc/app.conf"]);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "files.save",
        data: expect.objectContaining({
          path: "etc/app.conf",
          approvalId: "approval-7",
          viaChannel: "mcp",
        }),
      }),
    ]);
  });

  it("refuses a save whose approval was not decided strongly", async () => {
    approved(false);
    const result = await runAgentAction(caller(admin), "serverFiles.save", {
      source: sftp,
      path: "etc/app.conf",
      content: "port=5433\n",
    });
    expect(result).toMatchObject({
      status: "refused",
      code: "strong_sign_in_required",
    });
    expect(state.ops).toEqual([]);
  });

  it("refuses a withheld path, name or folder before any approval", async () => {
    for (const [id, input] of [
      [
        "serverFiles.rename",
        { source: sftp, path: ".env", newName: "env.txt" },
      ],
      [
        "serverFiles.move",
        { source: sftp, path: "home/ops/.ssh/id_ed25519", destDir: "tmp/" },
      ],
      [
        "serverFiles.copy",
        { source: sftp, path: "secrets/db.txt", destDir: "tmp/" },
      ],
      [
        "serverFiles.compress",
        { source: sftp, paths: ["a.txt", ".env"], name: "bundle" },
      ],
      // A folder that holds withheld files, and a name that would make one.
      ["serverFiles.rename", { source: sftp, path: ".git/", newName: "g" }],
      ["serverFiles.copy", { source: sftp, path: "app/node_modules/" }],
      ["serverFiles.rename", { source: sftp, path: "a.txt", newName: ".env" }],
      ["serverFiles.move", { source: sftp, path: "a.txt", destDir: ".git/" }],
      [
        "serverFiles.save",
        { source: sftp, path: "app/.env.local", content: "x" },
      ],
      ["serverFiles.delete", { source: sftp, path: "certs/site.key" }],
      [
        "serverFiles.createFolder",
        { source: sftp, parentPath: "app/", name: ".git" },
      ],
    ] as const) {
      const result = await runAgentAction(caller(admin), id, input);
      expect(result, `${id} ${JSON.stringify(input)}`).toMatchObject({
        status: "refused",
        code: "fileWithheld",
      });
    }
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(approvals.consumeApproval).not.toHaveBeenCalled();
    expect(state.ops).toEqual([]);
  });

  it("still lists a folder that holds withheld files (names only)", async () => {
    grant();
    const result = await runAgentAction(caller(admin), "serverFiles.list", {
      source: sftp,
      path: ".git/",
    });
    expect(result).toMatchObject({ status: "ok" });
  });

  it("shows the path, the size and the content's start with only secret values masked on the approval", () => {
    const content = `host=db\nPASSWORD=${SECRET}\nport=5432\n`;
    const summary = action("serverFiles.save").summary({
      source: sftp,
      path: "etc/app.conf",
      content,
    });
    expect(summary.params).toEqual({
      serverId: SERVER,
      path: "etc/app.conf",
      bytes: Buffer.byteLength(content),
      content: `host=db\nPASSWORD=${MASKED_VALUE}\nport=5432\n`,
    });
    expect(
      String(
        action("serverFiles.save").summary({
          source: sftp,
          path: "big.txt",
          content: "a".repeat(5000),
        }).params.content
      )
    ).toHaveLength(2000);
  });

  it("masks a private key crossing the preview's cut: no body line shows", () => {
    const body = Array.from(
      { length: 40 },
      (_, i) =>
        `MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0t${String(i).padStart(4, "0")}`
    );
    const content = [
      ...Array.from({ length: 200 }, (_, i) => `line ${i}`),
      "-----BEGIN RSA PRIVATE KEY-----",
      ...body,
      "-----END RSA PRIVATE KEY-----",
      "",
    ].join("\n");
    const begin = content.indexOf("-----BEGIN");
    expect(begin).toBeLessThan(2000);
    expect(content.indexOf("-----END")).toBeGreaterThan(2000);
    const preview = String(
      action("serverFiles.save").summary({
        source: sftp,
        path: "deploy/key.pem.txt",
        content,
      }).params.content
    );
    expect(preview.length).toBeLessThanOrEqual(2000);
    expect(preview).toContain(`line 199\n${MASKED_VALUE}\n${MASKED_VALUE}`);
    expect(preview).not.toContain("MIIE");
  });

  it("binds the save's approval to the full content: any change is a new approval", () => {
    const hashOf = (content: string) =>
      canonicalInputHash(
        "serverFiles.save",
        action("serverFiles.save").input.parse({
          source: sftp,
          path: "etc/app.conf",
          content,
        })
      );
    // Beyond the preview, and behind a masked value: still a different hash.
    expect(hashOf(`${"a".repeat(3000)}x`)).not.toBe(
      hashOf(`${"a".repeat(3000)}y`)
    );
    expect(hashOf("PASSWORD=one")).not.toBe(hashOf("PASSWORD=two"));
  });
});

describe("rights", () => {
  it("refuses a person without server:files before any approval", async () => {
    const result = await runAgentAction(caller(qa), "serverFiles.delete", {
      source: sftp,
      path: "tmp/old.log",
    });
    expect(result).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("refuses an engineer an infra-only server's files before any grant or approval", async () => {
    state.rows.servers = [serverRow({ infraOnly: true })];
    for (const [id, input] of [
      ["serverFiles.list", { source: sftp }],
      ["serverFiles.delete", { source: sftp, path: "tmp/old.log" }],
    ] as const) {
      const result = await runAgentAction(caller(engineer), id, input);
      expect(result, id).toMatchObject({
        status: "refused",
        code: "forbidden",
      });
    }
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.ops).toEqual([]);
    // The org role's own right reaches it: an admin is asked as usual.
    await runAgentAction(caller(admin), "serverFiles.delete", {
      source: sftp,
      path: "tmp/old.log",
    });
    expect(approvals.requestApproval).toHaveBeenCalledTimes(1);
  });

  it("keeps an infra-only server's files with the org role's own right in the core too", async () => {
    state.rows.servers = [serverRow({ infraOnly: true })];
    grant();
    const result = await runAgentAction(caller(engineer), "serverFiles.list", {
      source: sftp,
    });
    expect(result).toMatchObject({ status: "refused", code: "forbidden" });
    expect(state.ops).toEqual([]);
  });

  it("refuses an engineer a storage inside the backup destination before any grant or approval", async () => {
    state.rows.instance_settings = [
      {
        endpoint: "https://backups.example.test",
        bucket: "acme-files",
        keyPrefix: null,
      },
    ];
    for (const [id, input] of [
      ["serverFiles.list", { source: s3 }],
      ["serverFiles.createFolder", { source: s3, name: "exports" }],
    ] as const) {
      const result = await runAgentAction(caller(engineer), id, input);
      expect(result, id).toMatchObject({
        status: "refused",
        code: "forbidden",
      });
    }
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.ops).toEqual([]);
  });

  it("applies the agent environment rule to a storage: prod refused for an engineer before any approval", async () => {
    state.rows.environments = [{ projectId: PROJECT, kind: "prod" }];
    const result = await runAgentAction(
      caller(engineer),
      "serverFiles.delete",
      {
        source: s3,
        path: "uploads/a.png",
      }
    );
    expect(result).toMatchObject({
      status: "refused",
      code: "agentEnvironmentReadOnly",
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("asks an engineer's approval for a change on a dev storage, an admin's elevated one on prod", async () => {
    await runAgentAction(caller(engineer), "serverFiles.createFolder", {
      source: s3,
      name: "exports",
    });
    expect(approvals.requestApproval).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reasons: ["strong", "files"],
        environmentId: ENV,
      })
    );
    state.rows.environments = [{ projectId: PROJECT, kind: "prod" }];
    await runAgentAction(caller(admin), "serverFiles.createFolder", {
      source: s3,
      name: "exports",
    });
    expect(approvals.requestApproval).toHaveBeenLastCalledWith(
      expect.objectContaining({ reasons: ["strong", "files", "elevated"] })
    );
  });

  it("refuses a storage read to a role without the environment's variable:read", async () => {
    grant();
    const result = await runAgentAction(caller(qa), "serverFiles.list", {
      source: s3,
    });
    expect(result).toMatchObject({ status: "refused", code: "forbidden" });
    expect(state.ops).toEqual([]);
  });

  it("reads an environment's storage for an engineer under the grant", async () => {
    grant();
    const result = await runAgentAction(caller(engineer), "serverFiles.list", {
      source: s3,
    });
    expect(result).toMatchObject({ status: "ok" });
    expect(state.ops).toEqual(["list "]);
  });
});
