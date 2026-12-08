import { describe, expect, it } from "vitest";
import { dfCommand, parseDf } from "@/lib/disk/df";
import { DiskFullError, isDiskFullOutput } from "@/lib/disk/errors";
import { GiB, mountStatus, worstStatus } from "@/lib/disk/status";

const HEADER =
  "Filesystem        1-blocks        Used   Available Capacity Mounted on";

describe("parseDf", () => {
  it("parses rows, skipping the header, and reads Available as free", () => {
    const out = [
      HEADER,
      "/dev/sda2     107374182400 32212254720 75161927680      31% /",
      "/dev/sdb1     214748364800 21474836480 193273528320      10% /deployments",
    ].join("\n");
    expect(parseDf(out)).toEqual([
      {
        filesystem: "/dev/sda2",
        totalBytes: 107374182400,
        freeBytes: 75161927680,
        mount: "/",
      },
      {
        filesystem: "/dev/sdb1",
        totalBytes: 214748364800,
        freeBytes: 193273528320,
        mount: "/deployments",
      },
    ]);
  });

  it("drops duplicate mounts", () => {
    const out = [
      HEADER,
      "/dev/sda2 100 10 90 10% /",
      "/dev/sda2 100 10 90 10% /",
    ].join("\n");
    expect(parseDf(out)).toHaveLength(1);
  });

  it("keeps mount paths with spaces", () => {
    const out = [HEADER, "/dev/sdc1 100 10 90 10% /mnt/my data/backups"].join(
      "\n"
    );
    expect(parseDf(out)[0]?.mount).toBe("/mnt/my data/backups");
  });

  it("skips '-' lines, blanks and garbage", () => {
    const out = [
      HEADER,
      "",
      "overlay - - - - /var/lib/docker/overlay2/x",
      "df: /deployments: No such file or directory",
      "/dev/sda2 100 10 90 10% /",
    ].join("\n");
    expect(parseDf(out).map((m) => m.mount)).toEqual(["/"]);
  });

  it("handles CRLF and empty input", () => {
    expect(parseDf("")).toEqual([]);
    expect(parseDf(`${HEADER}\r\n/dev/sda2 100 10 90 10% /\r\n`)).toHaveLength(
      1
    );
  });
});

describe("dfCommand", () => {
  it("quotes each path and tolerates failure", () => {
    expect(dfCommand(["/", "/my dir", "it's"])).toBe(
      "timeout -k 5 20 df -PB1 -- '/' '/my dir' 'it'\\''s' 2>/dev/null; echo '#menara-mounts'; cat /proc/self/mounts 2>/dev/null || true"
    );
  });
});

describe("mountStatus", () => {
  const m = (total: number, free: number) => ({
    totalBytes: total,
    freeBytes: free,
  });
  const big = 1000 * GiB;
  it("is ok above both warning limits", () => {
    expect(mountStatus(m(big, 0.1 * big + 1))).toBe("ok");
  });
  it("warns at exactly-below 10%", () => {
    expect(mountStatus(m(big, 0.1 * big - 1))).toBe("warning");
  });
  it("warns below 5 GiB on a small disk, ok at exactly 5 GiB", () => {
    expect(mountStatus(m(20 * GiB, 5 * GiB - 1))).toBe("warning");
    expect(mountStatus(m(20 * GiB, 5 * GiB))).toBe("ok");
  });
  it("is critical below 5% and below 2 GiB, warning at the boundaries", () => {
    expect(mountStatus(m(big, 0.05 * big - 1))).toBe("critical");
    expect(mountStatus(m(big, 0.05 * big))).toBe("warning");
    expect(mountStatus(m(20 * GiB, 2 * GiB - 1))).toBe("critical");
    expect(mountStatus(m(20 * GiB, 2 * GiB))).toBe("warning");
  });
  it("treats a zero-size mount as critical", () => {
    expect(mountStatus(m(0, 0))).toBe("critical");
  });
});

describe("worstStatus", () => {
  it("picks the worst, ok for none", () => {
    expect(worstStatus([])).toBe("ok");
    expect(worstStatus(["ok", "warning"])).toBe("warning");
    expect(worstStatus(["warning", "critical", "ok"])).toBe("critical");
  });
});

describe("isDiskFullOutput", () => {
  it.each([
    "tar: x: Cannot write: No space left on device",
    "write error: ENOSPC",
    'ERROR: could not extend file "base/16384/2619": No space left on device',
    'PANIC: could not write to file "pg_wal/xlogtemp.1": ENOSPC',
    "Msg 1101, Level 17, State 1, Line 1\nCould not allocate a new page",
    "Msg 1105, Level 17, State 2, Server ACME, Line 1",
    "Msg 9002, Level 17, State 2: The transaction log for database is full",
    "There is not enough space on the disk.",
    "ERROR 1030 (HY000): Got error 28 from storage engine (errno 28)",
    "ERROR 1114 (HY000): The table is full",
    "Disk full (/tmp/#sql.MYI); waiting for someone to free some space",
  ])("detects %s", (text) => {
    expect(isDiskFullOutput(text)).toBe(true);
  });
  it.each([
    "connection refused",
    "FATAL: password authentication failed",
    "Permission denied",
    "Disk full report.txt",
    "disk full alert sent",
    "Error 9002 occurrences in report",
    "Error 1105 rows skipped",
    "Msg 1105 rows skipped",
    "could not extend file x: Input/output error",
    'relation "x" does not exist',
    "",
  ])("ignores %j", (text) => {
    expect(isDiskFullOutput(text)).toBe(false);
  });
});

describe("DiskFullError", () => {
  it("carries a stable code and params", () => {
    const e = new DiskFullError({ server: "Dev 2", host: "192.0.2.15" });
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe("diskFull");
    expect(e.params).toEqual({ server: "Dev 2", host: "192.0.2.15" });
    expect(e.message).toBe("The disk on Dev 2 (192.0.2.15) is full.");
  });
  it("includes path, free and needed when known", () => {
    const e = new DiskFullError({
      server: "Dev 2",
      host: "192.0.2.15",
      path: "/var/backups",
      freeBytes: 0.8 * GiB,
      neededBytes: 2 * GiB,
    });
    expect(e.message).toBe(
      "The disk on Dev 2 (192.0.2.15) is full: 0.8 GiB left in /var/backups; this needs about 2.0 GiB."
    );
  });
});
