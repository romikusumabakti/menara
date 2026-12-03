import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deleteBackupsCommand, parseBackupListing } from "@/lib/backup-listing";

// The delete script itself, run by a local bash on a scratch folder: it
// removes exactly the named files under the backup folder and lists what is
// left, whatever the names and the folder path look like.

let root: string;
let folder: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "backup-delete-"));
  // A path with a space and a quote, as a configured backup path may have.
  folder = join(root, "db backups 'acme'");
  mkdirSync(folder);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const run = (script: string) =>
  execFileSync("bash", ["-c", script], { encoding: "utf8", cwd: root });
const left = (output: string) =>
  parseBackupListing(output, "\\.(sql|sql\\.gz|bak)").map((b) => b.name);

describe("deleteBackupsCommand", () => {
  it("removes only the named files and lists the rest", () => {
    for (const name of ["a.sql", "b.sql.gz", "c.bak", "-rf.sql"]) {
      writeFileSync(join(folder, name), "x");
    }
    const output = run(deleteBackupsCommand(folder, ["a.sql", "-rf.sql"]));
    expect(existsSync(join(folder, "a.sql"))).toBe(false);
    expect(existsSync(join(folder, "-rf.sql"))).toBe(false);
    expect(left(output).sort()).toEqual(["b.sql.gz", "c.bak"]);
  });

  it("leaves files outside the folder alone, even with the same name", () => {
    writeFileSync(join(folder, "a.sql"), "x");
    writeFileSync(join(root, "a.sql"), "outside");
    run(deleteBackupsCommand(folder, ["a.sql"]));
    expect(existsSync(join(root, "a.sql"))).toBe(true);
  });

  it("removes a symlink, not what it points to, and never a folder", () => {
    writeFileSync(join(root, "target.sql"), "outside");
    symlinkSync(join(root, "target.sql"), join(folder, "link.sql"));
    mkdirSync(join(folder, "dir.sql"));
    writeFileSync(join(folder, "dir.sql", "inner.sql"), "x");
    run(deleteBackupsCommand(folder, ["link.sql", "dir.sql"]));
    expect(existsSync(join(folder, "link.sql"))).toBe(false);
    expect(existsSync(join(root, "target.sql"))).toBe(true);
    expect(existsSync(join(folder, "dir.sql", "inner.sql"))).toBe(true);
  });

  it("reports a file it could not remove as still there", () => {
    writeFileSync(join(folder, "a.sql"), "x");
    writeFileSync(join(folder, "b.sql"), "x");
    // rm is shadowed by a function that refuses b.sql, like a permission error.
    const script = `rm() { for f in "$@"; do case "$f" in */b.sql) echo "rm: cannot remove" >&2;; --|-f) ;; *) command rm -f -- "$f";; esac; done; return 1; }; ${deleteBackupsCommand(folder, ["a.sql", "b.sql"])}`;
    expect(left(run(script))).toEqual(["b.sql"]);
  });

  it("stays short for 200 long names under a long path", () => {
    const names = Array.from(
      { length: 200 },
      (_, i) => `${"n".repeat(240)}_${String(i).padStart(3, "0")}.sql.gz`
    );
    const script = deleteBackupsCommand(`/${"p".repeat(1023)}`, names);
    expect(script.length).toBeLessThan(64 * 1024);
  });
});
