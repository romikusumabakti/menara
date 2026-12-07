import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentWithServers } from "@/lib/db/schema";
import { RemoteCommandError } from "@/lib/remote-command-error";

// A SQL Server restore puts the backup's files into the TARGET server's own
// data/log directories (never the backup's, which may be a Windows path), and a
// failed RESTORE surfaces every SQL Server message, not only the final 3013.
// Regression for the 2026-12-07 incident: a Windows .bak restored onto a Linux
// container failed with only "Msg 3013 RESTORE DATABASE is terminating
// abnormally" because MOVE targeted `//acme_core.mdf`.

type Reply = string | Error;
const calls: string[] = [];
let reply: (command: string) => Reply;
vi.mock("@/lib/ssh", () => ({
  executeRemoteCommand: async (_creds: unknown, command: string) => {
    calls.push(command);
    const r = reply(command);
    if (r instanceof Error) throw r;
    return r;
  },
}));

const TARGET = "01a157bd-38bd-7b91-a3f3-c14d8dfffbd1";
const environments: Record<string, EnvironmentWithServers> = {
  [TARGET]: {
    id: TARGET,
    name: "acme",
    services: [
      {
        role: "db",
        serverId: "s1",
        dbType: "mssql",
        dbName: "acme_core",
        dbUser: "sa",
        dbPassword: "pw",
        dbRole: null,
        dbKind: null,
        dbBackupPath: "/var/opt/mssql/backups",
        serviceType: "docker",
        serviceName: "mssql",
        server: { host: "db.test", username: "ops", password: "pw" },
      },
    ],
  } as unknown as EnvironmentWithServers,
};

vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async (id: string) => environments[id],
}));
const output: string[] = [];
const failures: string[] = [];
vi.mock("@/lib/run-progress", () => ({
  appendRunOutput: async (_run: string, line: string) => {
    output.push(line);
  },
  completeRun: async () => {},
  failRun: async (_run: string, message: string) => {
    failures.push(message);
  },
}));

const { processJob } = await import("@/lib/jobs/processor");
const runId = "01a157b8-794f-7f5c-8a72-59f1cdc6808a";
const restore = () =>
  processJob({
    name: "db/restore.requested",
    data: {
      environmentId: TARGET,
      filename: "acme_archive.bak",
      runId,
    },
  } as unknown as Job);

const WIN_DIR =
  "C:\\Program Files\\Microsoft SQL Server\\MSSQL15.MSSQLSERVER\\MSSQL\\DATA\\";
const FILE_LIST = [
  `acme_archive~${WIN_DIR}acme_archive.mdf~D~PRIMARY`,
  `acme_archive_log~${WIN_DIR}acme_archive_log.ldf~L~NULL`,
].join("\n");
const SQL_ERRORS = [
  "Msg 3634, Level 16, State 1, Server db, Line 3",
  "The operating system returned the error '3(The system cannot find the path specified.)' while attempting 'RestoreContainer::ValidateTargetForCreation' on '//acme_core.mdf'.",
  "Msg 3156, Level 16, State 5, Server db, Line 3",
  "File 'acme_archive' cannot be restored to '//acme_core.mdf'. Use WITH MOVE to identify a valid location for the file.",
  "Msg 3119, Level 16, State 1, Server db, Line 3",
  "Problems were identified while planning for the RESTORE statement. Previous messages provide details.",
  "Msg 3013, Level 16, State 1, Server db, Line 3",
  "RESTORE DATABASE is terminating abnormally.",
].join("\n");

const kind = (command: string) =>
  command.includes("FILELISTONLY")
    ? "filelist"
    : command.includes("InstanceDefaultDataPath")
      ? "dirs"
      : command.includes("RESTORE DATABASE")
        ? "restore"
        : command.includes("SET MULTI_USER")
          ? "multiuser"
          : "other";

function serve(overrides: Partial<Record<string, Reply>>) {
  const replies: Record<string, Reply> = {
    filelist: FILE_LIST,
    dirs: "default~/var/opt/mssql/data/~/var/opt/mssql/data/",
    restore: "",
    multiuser: "",
    other: "",
    ...overrides,
  };
  reply = (command) => replies[kind(command)] ?? "";
}

beforeEach(() => {
  calls.length = 0;
  output.length = 0;
  failures.length = 0;
  serve({});
});

describe("SQL Server restore", () => {
  it("moves a Windows backup's files into the Linux target's data directory", async () => {
    await restore();
    const cmd = calls.find((c) => kind(c) === "restore") ?? "";
    // The query is shell-quoted twice, so match the paths, not the quotes.
    expect(cmd).toContain("/var/opt/mssql/data/acme_core.mdf");
    expect(cmd).toContain("/var/opt/mssql/data/acme_core_log.ldf");
    expect(cmd).not.toContain("//acme_core");
    expect(cmd).not.toContain("C:\\Program Files");
  });

  it("uses an existing target's own file directories", async () => {
    serve({
      dirs: "file~/var/opt/mssql/data\\acme_core.mdf~/var/opt/mssql/log/acme_core_log.ldf",
    });
    await restore();
    const cmd = calls.find((c) => kind(c) === "restore") ?? "";
    expect(cmd).toContain("/var/opt/mssql/data/acme_core.mdf");
    expect(cmd).toContain("/var/opt/mssql/log/acme_core_log.ldf");
  });

  it("asks the target for its directories before RESTORE, then resets MULTI_USER", async () => {
    await restore();
    expect(calls.map(kind)).toEqual([
      "filelist",
      "dirs",
      "restore",
      "multiuser",
    ]);
    expect(calls[1]).toContain("acme_core");
    expect(calls[1]).toContain("sys.master_files");
  });

  for (const [label, dirs] of [
    ["fails", new RemoteCommandError(1, "", "Login failed for user 'sa'.")],
    ["returns nothing", ""],
    ["returns NULL", "default~NULL~NULL"],
  ] as const) {
    it(`fails clearly and never restores when the dirs query ${label}`, async () => {
      serve({ dirs });
      await expect(restore()).rejects.toThrow(
        /Could not determine the target data directory/
      );
      expect(calls.map(kind)).not.toContain("restore");
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(
        /Could not determine the target data directory/
      );
    });
  }

  it("reports every SQL Server message of a failed RESTORE, not only 3013", async () => {
    serve({ restore: new RemoteCommandError(1, "", SQL_ERRORS) });
    await expect(restore()).rejects.toThrow(/Msg 3156/);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("Msg 3634");
    expect(failures[0]).toContain(
      "cannot be restored to '//acme_core.mdf'. Use WITH MOVE"
    );
    expect(failures[0]).toContain("Msg 3119");
    expect(failures[0]).toContain("Msg 3013");
    // The restore command itself no longer swallows the earlier messages.
    const cmd = calls.find((c) => kind(c) === "restore") ?? "";
    expect(cmd).not.toContain("BEGIN CATCH");
  });

  it("resets MULTI_USER after a failed RESTORE too", async () => {
    serve({ restore: new RemoteCommandError(1, "", SQL_ERRORS) });
    await expect(restore()).rejects.toThrow();
    expect(calls.map(kind)).toEqual([
      "filelist",
      "dirs",
      "restore",
      "multiuser",
    ]);
  });

  it("keeps the restore error when the MULTI_USER reset fails too", async () => {
    serve({
      restore: new RemoteCommandError(1, "", SQL_ERRORS),
      multiuser: new RemoteCommandError(1, "", "Msg 5064 reset failed"),
    });
    await expect(restore()).rejects.toThrow(/Msg 3156/);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("Msg 3156");
    expect(failures[0]).not.toContain("Msg 5064");
    // The reset's own failure is logged, not lost.
    expect(output.join("\n")).toContain("Msg 5064 reset failed");
  });

  it("still succeeds when only the MULTI_USER reset fails", async () => {
    serve({
      multiuser: new RemoteCommandError(1, "", "Msg 5064 reset failed"),
    });
    await restore();
    expect(failures).toEqual([]);
    expect(output.join("\n")).toContain("Msg 5064 reset failed");
  });
});
