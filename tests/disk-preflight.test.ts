import { beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteCommandError } from "@/lib/remote-command-error";

// Free-space preflight: one SSH call measures every path; a short disk refuses
// the job with a coded DiskFullError, and anything that cannot be measured is
// logged and skipped, never a refusal.

const ssh = vi.hoisted(() => ({ executeRemoteCommand: vi.fn() }));
vi.mock("@/lib/ssh", () => ssh);

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [{ name: "ACME DB 1" }] }),
      }),
    }),
  },
}));

const { ensureFreeSpace, freeSpaceCommand } = await import(
  "@/lib/disk/preflight"
);
const {
  backupNeededBytes,
  databaseSizeCommand,
  dataDirectory,
  estimateDumpBytes,
  restoreNeededBytes,
  transferNeededBytes,
  dockerRootDir,
  backupFileBytes,
} = await import("@/lib/disk/estimates");
const { DiskFullError } = await import("@/lib/disk/errors");
const { GiB } = await import("@/lib/disk/status");

const target = {
  serverId: "s1",
  host: "192.0.2.10",
  username: "ops",
  password: "pw",
  auth: "password" as const,
};
const HEADER =
  "Filesystem        1-blocks        Used   Available Capacity Mounted on";
const row = (mount: string, free: number, total = 100 * GiB) =>
  `/dev/sda1 ${total} ${total - free} ${free} 50% ${mount}`;
const reply = (...sections: (string | null)[]) =>
  sections
    .map((s, i) => `__menara_df_${i}__\n${s === null ? "" : `${HEADER}\n${s}`}`)
    .join("\n");

let lines: string[] = [];
const log = (line: string) => {
  lines.push(line);
};

beforeEach(() => {
  vi.clearAllMocks();
  lines = [];
});

describe("ensureFreeSpace", () => {
  it("refuses with diskFull when df reports less than the need", async () => {
    ssh.executeRemoteCommand.mockResolvedValue(
      reply(row("/var/lib/docker", 0.5 * GiB))
    );
    const err = await ensureFreeSpace(
      target,
      [{ path: "/var/lib/docker/backups", neededBytes: 2 * GiB }],
      log
    ).catch((e) => e);
    expect(err).toBeInstanceOf(DiskFullError);
    expect(err.params).toEqual({
      server: "ACME DB 1",
      host: "192.0.2.10",
      path: "/var/lib/docker/backups",
      freeBytes: 0.5 * GiB,
      neededBytes: 2 * GiB,
    });
    expect(ssh.executeRemoteCommand).toHaveBeenCalledTimes(1);
  });

  it("allows the job when every path has enough room", async () => {
    ssh.executeRemoteCommand.mockResolvedValue(
      reply(row("/", 40 * GiB), row("/srv", 3 * GiB))
    );
    await expect(
      ensureFreeSpace(
        target,
        [
          { path: "/opt/acme", neededBytes: 2 * GiB },
          { path: "/srv/docker", neededBytes: 2 * GiB },
        ],
        log
      )
    ).resolves.toBeUndefined();
    expect(lines.some((l) => l.startsWith("✓ /srv/docker: 3.0 GiB free"))).toBe(
      true
    );
  });

  it("proceeds and logs when the df call fails", async () => {
    ssh.executeRemoteCommand.mockRejectedValue(
      new RemoteCommandError(255, "", "connection reset")
    );
    await expect(
      ensureFreeSpace(target, [{ path: "/opt", neededBytes: GiB }], log)
    ).resolves.toBeUndefined();
    expect(lines.at(-1)).toMatch(/Could not check free disk space/);
  });

  it("skips a path df could not measure and still checks the others", async () => {
    ssh.executeRemoteCommand.mockResolvedValue(reply(null, row("/", 0)));
    const err = await ensureFreeSpace(
      target,
      [
        { path: "/missing", neededBytes: GiB },
        { path: "/opt", neededBytes: GiB },
      ],
      log
    ).catch((e) => e);
    expect(lines).toContain(
      "⚠ Could not measure free space for /missing — skipping that check"
    );
    expect(err).toBeInstanceOf(DiskFullError);
    expect(err.params.path).toBe("/opt");
  });

  it("skips Kubernetes services without connecting", async () => {
    await ensureFreeSpace(
      target,
      [
        {
          path: "/backups",
          neededBytes: GiB,
          inside: { serviceType: "kubernetes", serviceName: "acme-db" },
        },
      ],
      log
    );
    expect(ssh.executeRemoteCommand).not.toHaveBeenCalled();
    expect(lines[0]).toMatch(/Kubernetes/);
  });

  it("hands the measured mounts to onMeasured, paths merged per mount", async () => {
    ssh.executeRemoteCommand.mockResolvedValue(
      reply(row("/", 40 * GiB), row("/", 40 * GiB))
    );
    const onMeasured = vi.fn();
    await ensureFreeSpace(
      target,
      [
        { path: "/opt/a", neededBytes: GiB },
        { path: "/opt/b", neededBytes: GiB },
      ],
      log,
      onMeasured
    );
    expect(onMeasured).toHaveBeenCalledWith([
      expect.objectContaining({
        mount: "/",
        paths: ["/opt/a", "/opt/b"],
        freeBytes: 40 * GiB,
      }),
    ]);
  });

  it("names a mount measured inside a Docker container after the container", async () => {
    ssh.executeRemoteCommand.mockResolvedValue(
      reply(row("/", 40 * GiB), row("/", 40 * GiB))
    );
    const onMeasured = vi.fn();
    await ensureFreeSpace(
      target,
      [
        {
          path: "/backups",
          neededBytes: GiB,
          inside: { serviceType: "docker", serviceName: "acme-db" },
        },
        { path: "/opt/a", neededBytes: GiB },
      ],
      log,
      onMeasured
    );
    expect(onMeasured).toHaveBeenCalledWith([
      expect.objectContaining({ mount: "acme-db:/", paths: ["/backups"] }),
      expect.objectContaining({ mount: "/", paths: ["/opt/a"] }),
    ]);
  });

  it("measures inside the DB container and walks up to an existing ancestor", () => {
    const command = freeSpaceCommand(
      [
        {
          path: "/var/opt/mssql/backups",
          neededBytes: GiB,
          inside: { serviceType: "docker", serviceName: "acme-mssql" },
        },
        { path: "/opt/acme", neededBytes: GiB },
      ],
      target
    );
    expect(command).toContain("echo __menara_df_0__; docker exec 'acme-mssql'");
    expect(command).toContain("echo __menara_df_1__; p='/opt/acme';");
    expect(command).toContain('df -PB1 -- "$p"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
    expect(command).toContain('p="${p%/*}"');
  });
});

describe("thresholds", () => {
  it("backup needs max(1 GiB, estimate)", () => {
    expect(backupNeededBytes(null)).toBe(GiB);
    expect(backupNeededBytes(0.2 * GiB)).toBe(GiB);
    expect(backupNeededBytes(3 * GiB)).toBe(3 * GiB);
  });

  it("restore needs 3x a .gz file and 1.2x a .sql or .bak file, at least 2 GiB", () => {
    expect(restoreNeededBytes("acme.sql.gz", 10 * GiB)).toBe(30 * GiB);
    expect(restoreNeededBytes("acme.bak", 10 * GiB)).toBe(12 * GiB);
    expect(restoreNeededBytes("acme.sql", 10 * GiB)).toBe(12 * GiB);
    expect(restoreNeededBytes("acme.sql.gz", 0.1 * GiB)).toBe(2 * GiB);
    expect(restoreNeededBytes("acme.bak", null)).toBe(2 * GiB);
  });

  it("restore subtracts the size of the database it replaces", () => {
    // 30 GiB .bak over an existing 30 GiB database: 36 - 30 = 6 GiB.
    expect(restoreNeededBytes("acme.bak", 30 * GiB, 30 * GiB)).toBe(6 * GiB);
    expect(restoreNeededBytes("acme.sql.gz", 2 * GiB, 5 * GiB)).toBe(2 * GiB);
    expect(restoreNeededBytes("acme.bak", 30 * GiB, null)).toBe(36 * GiB);
  });

  it("a transfer target needs the file plus 1 GiB", () => {
    expect(transferNeededBytes(5 * GiB)).toBe(6 * GiB);
    expect(transferNeededBytes(null)).toBe(GiB);
  });
});

describe("estimates", () => {
  const pg = {
    dbType: "postgres" as const,
    dbKind: null,
    dbRole: null,
    serviceType: "docker" as const,
    serviceName: "acme-postgres",
  };

  it("estimates a gzip dump at 0.3 of the database size", async () => {
    ssh.executeRemoteCommand.mockResolvedValue("10000\n");
    await expect(estimateDumpBytes(target, pg, "acme", true)).resolves.toBe(
      3000
    );
    await expect(estimateDumpBytes(target, pg, "acme", false)).resolves.toBe(
      10000
    );
    expect(ssh.executeRemoteCommand.mock.calls[0]?.[1]).toContain(
      "pg_database_size"
    );
  });

  const mssql = {
    dbType: "mssql" as const,
    dbPassword: "secret",
    serviceType: "docker" as const,
    serviceName: "acme-mssql",
  };
  // 40 GiB allocated in the data files, 12 GiB of it used.
  const mssqlSizes = async (_t: unknown, command: string) =>
    command.includes("FILEPROPERTY")
      ? `Changed database context to 'acme'.\n${12 * GiB}\n`
      : `${40 * GiB}\n`;

  it("estimates a SQL Server backup from used space, 0.3 when compressed", async () => {
    ssh.executeRemoteCommand.mockImplementation(mssqlSizes);
    const estimate = await estimateDumpBytes(target, mssql, "acme", true);
    expect(estimate).toBe(Math.ceil(12 * GiB * 0.3));
    expect(backupNeededBytes(estimate)).toBeCloseTo(3.6 * GiB, -3);
    const command = ssh.executeRemoteCommand.mock.calls[0]?.[1] as string;
    expect(command).toContain("sys.database_files");
    expect(command).toContain("USE [acme]");
    expect(command).not.toContain("master_files");
  });

  it("estimates an uncompressed SQL Server backup at 1.0 of used space", async () => {
    ssh.executeRemoteCommand.mockImplementation(mssqlSizes);
    await expect(estimateDumpBytes(target, mssql, "acme", false)).resolves.toBe(
      12 * GiB
    );
  });

  it("returns null when the size query fails or prints no number", async () => {
    ssh.executeRemoteCommand.mockRejectedValueOnce(new Error("boom"));
    await expect(estimateDumpBytes(target, pg, "acme", true)).resolves.toBe(
      null
    );
    ssh.executeRemoteCommand.mockResolvedValueOnce("ERROR: permission denied");
    await expect(estimateDumpBytes(target, pg, "acme", true)).resolves.toBe(
      null
    );
  });

  it("never connects a shared binding as postgres", () => {
    const command = databaseSizeCommand(
      { ...pg, dbKind: "shared", dbRole: "cnry_sb" },
      "cnry_sb",
      target
    );
    expect(command).not.toContain("-U postgres");
    expect(command).toContain("current_database()");
  });

  it("reads the data directory per engine and skips shared bindings", async () => {
    ssh.executeRemoteCommand.mockResolvedValue("/var/lib/postgresql/data\n");
    await expect(dataDirectory(target, pg)).resolves.toBe(
      "/var/lib/postgresql/data"
    );
    expect(ssh.executeRemoteCommand.mock.calls[0]?.[1]).toContain(
      "SHOW data_directory"
    );
    await expect(
      dataDirectory(target, { ...pg, dbKind: "shared", dbRole: "x" })
    ).resolves.toBe(null);
    ssh.executeRemoteCommand.mockResolvedValue("/var/lib/mysql/\n");
    await expect(
      dataDirectory(target, {
        dbType: "mysql",
        dbPassword: "pw",
        serviceType: "systemd",
        serviceName: "mariadb",
      })
    ).resolves.toBe("/var/lib/mysql/");
    expect(ssh.executeRemoteCommand.mock.calls.at(-1)?.[1]).toContain(
      "@@datadir"
    );
    ssh.executeRemoteCommand.mockResolvedValue("/var/opt/mssql/data/\n");
    await expect(
      dataDirectory(target, {
        dbType: "mssql",
        dbPassword: "pw",
        serviceType: "docker",
        serviceName: "acme-mssql",
      })
    ).resolves.toBe("/var/opt/mssql/data/");
    expect(ssh.executeRemoteCommand.mock.calls.at(-1)?.[1]).toContain(
      "InstanceDefaultDataPath"
    );
  });

  it("reads a backup file size and Docker's root dir, null on failure", async () => {
    ssh.executeRemoteCommand.mockResolvedValueOnce("123456\n");
    await expect(
      backupFileBytes(target, pg, "/backups/acme.sql.gz")
    ).resolves.toBe(123456);
    ssh.executeRemoteCommand.mockResolvedValueOnce("/var/lib/docker\n");
    await expect(dockerRootDir(target)).resolves.toBe("/var/lib/docker");
    ssh.executeRemoteCommand.mockRejectedValueOnce(new Error("no docker"));
    await expect(dockerRootDir(target)).resolves.toBe(null);
  });
});
