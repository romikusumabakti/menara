import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Dates and times come from the shadcn Calendar + TimeInput
// (components/date-time-picker.tsx), never a native input: the native ones
// follow the OS locale (AM/PM in Firefox en-US) and look different per browser.
const ROOT = join(import.meta.dirname, "..");
const NATIVE = /type=["'](?:date|datetime-local|time|month|week)["']/;

function sourceFiles(): string[] {
  return execFileSync("git", ["ls-files", "web", "components", "*.tsx"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\n")
    .filter(
      (file) => /^(web|components)\/.*\.tsx$/.test(file) && file.length > 0
    );
}

describe("date and time inputs", () => {
  it("no native date or time inputs", () => {
    const files = sourceFiles();
    // A pathspec change must not turn the guard into a vacuous pass.
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.filter((file) =>
      NATIVE.test(readFileSync(join(ROOT, file), "utf8"))
    );
    expect(offenders).toEqual([]);
  });
});
