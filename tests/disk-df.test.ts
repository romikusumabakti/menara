import { describe, expect, it } from "vitest";
import { dfCommand, parseDf } from "@/lib/disk/df";

const HEADER =
  "Filesystem        1-blocks        Used   Available Capacity Mounted on";
const MARK = "#menara-mounts";

describe("parseDf read-only filtering", () => {
  it("drops a read-only composefs root", () => {
    const out = [
      HEADER,
      "composefs 26431488 26431488 0 100% /",
      "/dev/sda3 135291469824 55000000000 77000000000 42% /var",
      MARK,
      "composefs / composefs ro,relatime 0 0",
      "/dev/sda3 /var btrfs rw,relatime 0 0",
    ].join("\n");
    expect(parseDf(out).map((m) => m.mount)).toEqual(["/var"]);
  });

  it("drops a read-only bind mount with an escaped space", () => {
    const out = [
      HEADER,
      "/dev/sdb1 100 10 90 10% /srv/my data",
      "/dev/sda3 100 10 90 10% /var",
      MARK,
      "/dev/sdb1 /srv/my\\040data ext4 ro,relatime 0 0",
      "/dev/sda3 /var btrfs rw,relatime 0 0",
    ].join("\n");
    expect(parseDf(out).map((m) => m.mount)).toEqual(["/var"]);
  });

  it("lets the last mount entry for a path win", () => {
    const out = [
      HEADER,
      "/dev/sda3 100 10 90 10% /srv",
      MARK,
      "/dev/sda3 /srv ext4 ro 0 0",
      "/dev/sda3 /srv ext4 rw 0 0",
    ].join("\n");
    expect(parseDf(out).map((m) => m.mount)).toEqual(["/srv"]);
  });

  it("keeps writable mounts when the mounts section is missing", () => {
    const out = [
      HEADER,
      "/dev/sda3 100 10 90 10% /var",
      "overlay 100 10 90 10% /data",
    ].join("\n");
    expect(parseDf(out).map((m) => m.mount)).toEqual(["/var", "/data"]);
  });

  it("falls back to the filesystem name when the mounts section is empty", () => {
    // The marker printed but `cat /proc/self/mounts` produced nothing.
    const out = [
      HEADER,
      "composefs 26431488 26431488 0 100% /",
      "/dev/sda3 100 10 90 10% /var",
      MARK,
      "",
    ].join("\n");
    expect(parseDf(out).map((m) => m.mount)).toEqual(["/var"]);
  });

  it("falls back to the filesystem name without a mounts section", () => {
    for (const fs of ["composefs", "squashfs", "erofs", "iso9660"]) {
      const out = [HEADER, `${fs} 100 100 0 100% /`].join("\n");
      expect(parseDf(out)).toEqual([]);
    }
  });
});

describe("dfCommand mounts section", () => {
  it("still never fails", () => {
    const cmd = dfCommand(["/"]);
    expect(cmd).toContain(`echo '${MARK}'`);
    expect(cmd).toContain("timeout -k 5 20 df -PB1 -- '/'");
    expect(cmd.endsWith("|| true")).toBe(true);
  });
});
