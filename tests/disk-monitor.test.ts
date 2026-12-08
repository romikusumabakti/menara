import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerDisk, ServerDiskMount } from "@/lib/disk/types";

// Disk monitoring: one SSH session per server measures `/`, Docker's root,
// /deployments and the backup folders of the environments whose DB runs
// there; results merge per mount (newer wins), and a server that can't be
// reached is marked unknown with a short code while the sweep goes on.

const ssh = vi.hoisted(() => ({ openSsh: vi.fn() }));
vi.mock("@/lib/ssh", () => ssh);

const creds = vi.hoisted(() => ({ loadServerCredentials: vi.fn() }));
vi.mock("@/lib/environments", () => creds);

const repo = vi.hoisted(() => ({
  listSweepServers: vi.fn(),
  backupFoldersOn: vi.fn(),
  updateServerDisk: vi.fn(),
}));
vi.mock("@/lib/disk/monitor-repository", () => repo);

vi.mock("@/lib/db", () => ({ db: {} }));

const {
  checkAllServersDisk,
  checkServerDisk,
  mergeDisk,
  probeServerDisk,
  recordMeasuredDisk,
} = await import("@/lib/disk/monitor");
const { GiB } = await import("@/lib/disk/status");

const target = (id: string) => ({
  serverId: id,
  host: "192.0.2.10",
  username: "ops",
  password: null,
  auth: "key" as const,
});

const HEADER =
  "Filesystem        1-blocks        Used   Available Capacity Mounted on";
const row = (fs: string, mount: string, free: number, total = 100 * GiB) =>
  `${fs} ${total} ${total - free} ${free} 50% ${mount}`;

type Exec = (command: string) => string;

function session(exec: Exec) {
  return {
    execCommand: vi.fn(async (command: string) => ({
      code: 0,
      signal: null,
      stdout: exec(command),
      stderr: "",
    })),
    dispose: vi.fn(),
  };
}

// Discovery first, then the df sections in check order.
function serverReplies(discovery: string, dfSections: (string | null)[]) {
  return (command: string) =>
    command.includes("__menara_docker_root__")
      ? discovery
      : dfSections
          .map(
            (s, i) =>
              `__menara_df_${i}__\n${s === null ? "" : `${HEADER}\n${s}`}`
          )
          .join("\n");
}

const mount = (
  name: string,
  freeBytes: number,
  checkedAt: string,
  paths = [name]
): ServerDiskMount => ({
  mount: name,
  paths,
  totalBytes: 100 * GiB,
  freeBytes,
  checkedAt,
});

beforeEach(() => {
  vi.clearAllMocks();
  creds.loadServerCredentials.mockImplementation(async (id: string) =>
    target(id)
  );
  repo.backupFoldersOn.mockResolvedValue([]);
  repo.updateServerDisk.mockImplementation(
    async (_id: string, update: (stored: ServerDisk | null) => ServerDisk) =>
      update(null)
  );
});

describe("mergeDisk", () => {
  const T1 = "2026-12-03T01:00:00.000Z";
  const T2 = "2026-12-03T02:00:00.000Z";
  const now = new Date("2026-12-03T02:00:00.000Z");

  it("keeps the newer measurement per mount and recomputes the status", () => {
    const stored: ServerDisk = {
      checkedAt: T2,
      status: "ok",
      mounts: [mount("/", 50 * GiB, T2), mount("/srv", 50 * GiB, T1)],
    };
    const merged = mergeDisk(
      stored,
      [mount("/", 1 * GiB, T1), mount("/srv", 1 * GiB, T2)],
      now
    );
    expect(merged.mounts).toEqual([
      mount("/", 50 * GiB, T2),
      mount("/srv", 1 * GiB, T2),
    ]);
    expect(merged.status).toBe("critical");
    expect(merged.checkedAt).toBe(T2);
    expect(merged.error).toBeUndefined();
  });

  it("drops mounts not measured for a day", () => {
    const merged = mergeDisk(
      {
        checkedAt: "2026-12-01T00:00:00.000Z",
        status: "critical",
        mounts: [mount("/old", 0, "2026-12-01T00:00:00.000Z")],
      },
      [mount("/", 50 * GiB, T2)],
      now
    );
    expect(merged.mounts.map((m) => m.mount)).toEqual(["/"]);
    expect(merged.status).toBe("ok");
  });

  it("keeps a newer failure over an older measurement", () => {
    const merged = mergeDisk(
      { checkedAt: T2, status: "unknown", mounts: [], error: "authFailed" },
      [mount("/", 50 * GiB, T1)],
      now
    );
    expect(merged).toMatchObject({ status: "unknown", error: "authFailed" });
    expect(merged.mounts).toHaveLength(1);
  });

  it("clears a failure once a newer measurement arrives", () => {
    const merged = mergeDisk(
      { checkedAt: T1, status: "unknown", mounts: [], error: "timeout" },
      [mount("/", 50 * GiB, T2)],
      now
    );
    expect(merged.status).toBe("ok");
    expect(merged.error).toBeUndefined();
  });
});

describe("probeServerDisk", () => {
  it("measures /, Docker's root, /deployments and backup folders in one session", async () => {
    repo.backupFoldersOn.mockResolvedValue([
      // Bind-mounted: measured at its host source.
      {
        serviceType: "docker",
        serviceName: "acme-db",
        path: "/var/opt/mssql/backups/acme",
      },
      // In the container's writable layer: measured inside the container.
      {
        serviceType: "docker",
        serviceName: "acme-pg",
        path: "/backups",
      },
      // A host service: measured on the host.
      {
        serviceType: "systemd",
        serviceName: "postgresql",
        path: "/var/lib/postgresql/backups",
      },
    ]);
    const discovery = [
      "__menara_docker_root__",
      "/var/lib/docker",
      "__menara_deployments__",
      "/deployments",
      "__menara_mounts_0__",
      "/var/opt/mssql/data\t/srv/acme/data",
      "/var/opt/mssql/backups\t/srv/acme/backups",
      "__menara_mounts_1__",
      "/var/lib/postgresql/data\t/var/lib/docker/volumes/pg/_data",
    ].join("\n");
    const s = session(
      serverReplies(discovery, [
        row("/dev/sda1", "/", 40 * GiB),
        row("/dev/sda1", "/", 40 * GiB),
        row("/dev/sdb1", "/var/lib/docker", 3 * GiB, 10 * GiB),
        row("/dev/sda1", "/", 40 * GiB),
        row("/dev/sdc1", "/srv", 80 * GiB),
        row("overlay", "/", 3 * GiB, 10 * GiB),
        row("/dev/sda1", "/", 40 * GiB),
      ])
    );
    ssh.openSsh.mockResolvedValue(s);

    const disk = await probeServerDisk("s1");

    expect(ssh.openSsh).toHaveBeenCalledTimes(1);
    expect(s.dispose).toHaveBeenCalled();
    const [discoveryCommand, dfCommand] = s.execCommand.mock.calls.map(
      (c) => c[0]
    );
    expect(discoveryCommand).toContain("docker info -f");
    expect(discoveryCommand).toContain("docker inspect");
    expect(discoveryCommand).toContain("'acme-db'");
    expect(dfCommand).toContain("/srv/acme/backups/acme");
    expect(dfCommand).toContain("docker exec 'acme-pg'");
    expect(dfCommand).toContain("/var/lib/postgresql/backups");

    expect(disk.status).toBe("warning");
    expect(disk.error).toBeUndefined();
    expect(
      disk.mounts.map(({ mount, paths, freeBytes }) => ({
        mount,
        paths,
        freeBytes,
      }))
    ).toEqual([
      {
        mount: "/",
        paths: ["/", "/var", "/deployments", "/var/lib/postgresql/backups"],
        freeBytes: 40 * GiB,
      },
      {
        mount: "/var/lib/docker",
        paths: ["/var/lib/docker"],
        freeBytes: 3 * GiB,
      },
      { mount: "/srv", paths: ["/srv/acme/backups/acme"], freeBytes: 80 * GiB },
      { mount: "acme-pg:/", paths: ["/backups"], freeBytes: 3 * GiB },
    ]);
  });

  it("skips Docker's root and /deployments when the host has neither", async () => {
    const s = session(
      serverReplies("__menara_docker_root__\n__menara_deployments__\n", [
        row("/dev/sda1", "/", 40 * GiB),
      ])
    );
    ssh.openSsh.mockResolvedValue(s);
    const disk = await probeServerDisk("s1");
    expect(s.execCommand.mock.calls[1]?.[0]).not.toContain("/deployments");
    expect(disk.mounts.map((m) => m.mount)).toEqual(["/"]);
    expect(disk.status).toBe("ok");
  });

  it("measures /var on a composefs host without Docker", async () => {
    // Fedora atomic: `/` is a read-only composefs image, /var the real disk.
    const mounts = [
      "#menara-mounts",
      "composefs / composefs ro,relatime 0 0",
      "/dev/sda3 /var btrfs rw,relatime 0 0",
    ].join("\n");
    const s = session(
      serverReplies("__menara_docker_root__\n__menara_deployments__\n", [
        `composefs 26431488 26431488 0 100% /\n${mounts}`,
        `${row("/dev/sda3", "/var", 70 * GiB)}\n${mounts}`,
      ])
    );
    ssh.openSsh.mockResolvedValue(s);
    const disk = await probeServerDisk("s1");
    expect(disk.error).toBeUndefined();
    expect(disk.status).toBe("ok");
    expect(disk.mounts.map(({ mount, paths }) => ({ mount, paths }))).toEqual([
      { mount: "/var", paths: ["/var"] },
    ]);
  });

  it("reports a host whose every measured mount is read-only as ok with no mounts", async () => {
    const readOnly = (mount: string) =>
      [
        `composefs 100 100 0 100% ${mount}`,
        "#menara-mounts",
        `composefs ${mount} composefs ro 0 0`,
      ].join("\n");
    const s = session(
      serverReplies("__menara_docker_root__\n__menara_deployments__\n", [
        readOnly("/"),
        readOnly("/var"),
      ])
    );
    ssh.openSsh.mockResolvedValue(s);
    const disk = await probeServerDisk("s1");
    expect(disk).toMatchObject({ status: "ok", mounts: [] });
    expect(disk.error).toBeUndefined();
  });

  it("still reports probeFailed when nothing could be measured", async () => {
    const s = session(
      serverReplies("__menara_docker_root__\n__menara_deployments__\n", [
        null,
        null,
      ])
    );
    ssh.openSsh.mockResolvedValue(s);
    const disk = await probeServerDisk("s1");
    expect(disk).toMatchObject({ status: "unknown", error: "probeFailed" });
  });

  it("reports a rejected sign-in as authFailed without the SSH text", async () => {
    ssh.openSsh.mockRejectedValue(
      Object.assign(
        new Error("All configured authentication methods failed at 192.0.2.10"),
        { level: "client-authentication" }
      )
    );
    const disk = await probeServerDisk("s1");
    expect(disk).toMatchObject({ status: "unknown", error: "authFailed" });
    expect(JSON.stringify(disk)).not.toContain("192.0.2.10");
  });

  it("reports a refused connection as unreachable", async () => {
    ssh.openSsh.mockRejectedValue(
      Object.assign(new Error("connect ECONNREFUSED 192.0.2.10:22"), {
        level: "client-socket",
      })
    );
    expect(await probeServerDisk("s1")).toMatchObject({
      status: "unknown",
      error: "unreachable",
    });
  });

  it("reports any other connect error as probeFailed", async () => {
    ssh.openSsh.mockRejectedValue(
      Object.assign(new Error("Cannot parse privateKey"), {
        level: "client-protocol",
      })
    );
    expect(await probeServerDisk("s1")).toMatchObject({
      status: "unknown",
      error: "probeFailed",
    });
  });

  it("reports a host key change as hostKeyMismatch", async () => {
    const { HostKeyMismatchError } = await import("@/lib/ssh-connect");
    ssh.openSsh.mockRejectedValue(
      new HostKeyMismatchError("SHA256:offered", "SHA256:pinned")
    );
    expect(await probeServerDisk("s1")).toMatchObject({
      status: "unknown",
      error: "hostKeyMismatch",
    });
  });

  it("reports a credentials-load failure as probeFailed", async () => {
    creds.loadServerCredentials.mockRejectedValue(
      new Error("decrypt failed: bad key")
    );
    const disk = await probeServerDisk("s1");
    expect(disk).toMatchObject({ status: "unknown", error: "probeFailed" });
    expect(JSON.stringify(disk)).not.toContain("decrypt");
    expect(ssh.openSsh).not.toHaveBeenCalled();
  });

  it("reports a backup-folder lookup failure as probeFailed", async () => {
    repo.backupFoldersOn.mockRejectedValue(new Error("db down"));
    expect(await probeServerDisk("s1")).toMatchObject({
      status: "unknown",
      error: "probeFailed",
    });
  });

  it("times out a remote command that never answers and disposes the session", async () => {
    vi.useFakeTimers();
    try {
      const s = session(() => "");
      s.execCommand.mockImplementation(() => new Promise(() => {}));
      ssh.openSsh.mockResolvedValue(s);
      const probe = probeServerDisk("s1");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await probe).toMatchObject({
        status: "unknown",
        error: "timeout",
      });
      expect(s.dispose).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failing remote command as probeFailed", async () => {
    const s = session(() => "");
    s.execCommand.mockResolvedValue({
      code: 1,
      signal: null,
      stdout: "",
      stderr: "bash: secret detail",
    });
    ssh.openSsh.mockResolvedValue(s);
    const disk = await probeServerDisk("s1");
    expect(disk).toMatchObject({ status: "unknown", error: "probeFailed" });
    expect(JSON.stringify(disk)).not.toContain("secret detail");
    expect(s.dispose).toHaveBeenCalled();
  });
});

describe("checkServerDisk", () => {
  it("keeps the stored mounts when the probe fails", async () => {
    const stored: ServerDisk = {
      checkedAt: "2026-12-03T00:00:00.000Z",
      status: "ok",
      mounts: [mount("/", 50 * GiB, "2026-12-03T00:00:00.000Z")],
    };
    repo.updateServerDisk.mockImplementation(async (_id, update) =>
      update(stored)
    );
    ssh.openSsh.mockRejectedValue(
      Object.assign(new Error("Timed out while waiting for handshake"), {
        level: "client-timeout",
      })
    );
    const disk = await checkServerDisk("s1");
    expect(disk).toMatchObject({
      status: "unknown",
      error: "timeout",
      mounts: stored.mounts,
    });
  });
});

describe("checkServerDisk on a host with only read-only mounts", () => {
  it("clears a stored failure with an ok result", async () => {
    const stored: ServerDisk = {
      checkedAt: "2026-12-03T00:00:00.000Z",
      status: "unknown",
      mounts: [],
      error: "probeFailed",
    };
    repo.updateServerDisk.mockImplementation(async (_id, update) =>
      update(stored)
    );
    const readOnly = (mount: string) =>
      `composefs 100 100 0 100% ${mount}\n#menara-mounts\ncomposefs ${mount} composefs ro 0 0`;
    ssh.openSsh.mockResolvedValue(
      session(
        serverReplies("__menara_docker_root__\n__menara_deployments__\n", [
          readOnly("/"),
          readOnly("/var"),
        ])
      )
    );
    const disk = await checkServerDisk("s1");
    expect(disk).toMatchObject({ status: "ok", mounts: [] });
    expect(disk?.error).toBeUndefined();
    expect(Date.parse(disk?.checkedAt ?? "")).toBeGreaterThan(
      Date.parse(stored.checkedAt)
    );
  });
});

describe("checkServerDisk with a newer stored result", () => {
  it("does not let a failed probe overwrite a result stored after it started", async () => {
    // Check now stored "ok" at t2 while a sweep probe started at t1 < t2,
    // which then fails.
    const newer: ServerDisk = {
      checkedAt: new Date(Date.now() + 60_000).toISOString(),
      status: "ok",
      mounts: [
        mount("/", 50 * GiB, new Date(Date.now() + 60_000).toISOString()),
      ],
    };
    let written: ServerDisk | undefined;
    repo.updateServerDisk.mockImplementation(async (_id, update) => {
      written = update(newer);
      return written;
    });
    ssh.openSsh.mockRejectedValue(
      Object.assign(new Error("auth"), { level: "client-authentication" })
    );
    const disk = await checkServerDisk("s1");
    expect(written).toEqual(newer);
    expect(disk).toEqual(newer);
  });
});

const sweepRows = (...ids: string[]) =>
  ids.map((id) => ({
    id,
    disk: null,
    credentialsChangedAt: new Date("2026-12-01T00:00:00.000Z"),
  }));

describe("checkAllServersDisk", () => {
  it("does not retry a server whose sign-in or host key failed until its credentials or pinned key change", async () => {
    const failedAt = "2026-12-03T10:00:00.000Z";
    const failed = (error: string) => ({
      checkedAt: failedAt,
      status: "unknown" as const,
      mounts: [],
      error,
    });
    repo.listSweepServers.mockResolvedValue([
      // Failed sign-in, nothing changed since: skipped.
      {
        id: "auth",
        disk: failed("authFailed"),
        credentialsChangedAt: new Date("2026-12-03T09:00:00.000Z"),
      },
      // Host key mismatch, nothing changed since: skipped.
      {
        id: "hostkey",
        disk: failed("hostKeyMismatch"),
        credentialsChangedAt: new Date("2026-12-03T09:00:00.000Z"),
      },
      // Password edited after the failure: probed again.
      {
        id: "edited",
        disk: failed("authFailed"),
        credentialsChangedAt: new Date("2026-12-03T10:05:00.000Z"),
      },
      // Unreachable is not a sign-in failure: probed again.
      {
        id: "down",
        disk: failed("unreachable"),
        credentialsChangedAt: new Date("2026-12-03T09:00:00.000Z"),
      },
    ]);
    ssh.openSsh.mockResolvedValue(
      session(
        serverReplies("__menara_docker_root__\n__menara_deployments__\n", [
          row("/dev/sda1", "/", 40 * GiB),
        ])
      )
    );
    repo.updateServerDisk.mockImplementation(async (_id: string, update) =>
      update(null)
    );

    await checkAllServersDisk();

    const probed = creds.loadServerCredentials.mock.calls.map((c) => c[0]);
    expect(probed.sort()).toEqual(["down", "edited"]);
  });

  it("marks a failing server unknown and still checks the others", async () => {
    repo.listSweepServers.mockResolvedValue(sweepRows("s1", "s2"));
    ssh.openSsh.mockImplementation(async (t: { serverId: string }) => {
      if (t.serverId === "s1") {
        throw Object.assign(new Error("auth"), {
          level: "client-authentication",
        });
      }
      return session(
        serverReplies("__menara_docker_root__\n__menara_deployments__\n", [
          row("/dev/sda1", "/", 40 * GiB),
        ])
      );
    });
    const written = new Map<string, ServerDisk>();
    repo.updateServerDisk.mockImplementation(async (id: string, update) => {
      const disk = update(null);
      written.set(id, disk);
      return disk;
    });

    await checkAllServersDisk();

    expect(written.get("s1")).toMatchObject({
      status: "unknown",
      error: "authFailed",
    });
    expect(written.get("s2")).toMatchObject({ status: "ok" });
  });

  it("goes on when storing one server's result throws", async () => {
    repo.listSweepServers.mockResolvedValue(sweepRows("s1", "s2"));
    ssh.openSsh.mockResolvedValue(
      session(
        serverReplies("__menara_docker_root__\n__menara_deployments__\n", [
          row("/dev/sda1", "/", 40 * GiB),
        ])
      )
    );
    repo.updateServerDisk.mockRejectedValueOnce(new Error("db down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await checkAllServersDisk();
    expect(repo.updateServerDisk).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});

describe("recordMeasuredDisk", () => {
  it("merges a job's measurement into its server", async () => {
    const measured = [mount("/", 50 * GiB, new Date().toISOString())];
    await recordMeasuredDisk(target("s1"))(measured);
    expect(repo.updateServerDisk).toHaveBeenCalledWith(
      "s1",
      expect.any(Function)
    );
  });

  it("ignores an unsaved server and never throws", async () => {
    await recordMeasuredDisk({ ...target("s1"), serverId: null })([]);
    expect(repo.updateServerDisk).not.toHaveBeenCalled();
    repo.updateServerDisk.mockRejectedValueOnce(new Error("db down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      recordMeasuredDisk(target("s1"))([
        mount("/", GiB, new Date().toISOString()),
      ])
    ).resolves.toBeUndefined();
    error.mockRestore();
  });
});

describe("server views", () => {
  it("expose the disk status, never more than a short error code", async () => {
    const { serverView, toSafeServer } = await import("@/lib/server-view");
    const disk: ServerDisk = {
      checkedAt: "2026-12-03T00:00:00.000Z",
      status: "unknown",
      mounts: [],
      error: "authFailed",
    };
    const row = {
      id: "s1",
      name: "ACME 1",
      host: "192.0.2.10",
      username: "ops",
      auth: "password",
      password: "pw",
      sshKeyId: null,
      keyError: "passwordRejected",
      hostKeyOfferedFingerprint: null,
      disk,
    } as unknown as Parameters<typeof toSafeServer>[0];
    expect(toSafeServer(row).disk).toEqual(disk);
    expect(serverView(row).disk).toEqual(disk);
  });
});
