import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lucideAliases } from "./support/lucide-aliases";

// App code imports lucide icons by their canonical name, so one vocabulary
// matches the library's current naming. lucide keeps old names as aliases;
// the installed d.ts says which names those are. Registry files under
// components/ui keep the registry's own `*Icon` names, and tests/e2e are exempt.
const ROOT = join(import.meta.dirname, "..");
const EXEMPT = /^(components\/ui|tests|e2e)\//;

function sourceFiles(): string[] {
  return execFileSync("git", ["ls-files", "*.ts", "*.tsx"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file && !EXEMPT.test(file));
}

describe("lucide icon names", () => {
  it("uses canonical lucide names", () => {
    const dts = readFileSync(
      join(ROOT, "node_modules/lucide-react/dist/lucide-react.d.ts"),
      "utf8"
    );
    const aliases = lucideAliases(dts);
    // A d.ts format change must not turn the guard into a vacuous pass.
    expect(aliases.size).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      const source = readFileSync(join(ROOT, file), "utf8");
      for (const match of source.matchAll(
        /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']lucide-react["']/g
      )) {
        for (const entry of (match[1] ?? "").split(",")) {
          const name =
            entry
              .trim()
              .replace(/^type\s+/, "")
              .split(/\s+as\s+/)[0] ?? "";
          const canonical = aliases.get(name);
          if (canonical) offenders.push(`${file}: ${name} → ${canonical}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("spins loaders only through Spinner", () => {
    // A loading indicator is the shadcn Spinner (accessible name, one look).
    // RefreshCw on a refresh button may still spin: it is not a loader icon.
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      const source = readFileSync(join(ROOT, file), "utf8");
      const importsLoader = [
        ...source.matchAll(
          /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']lucide-react["']/g
        ),
      ].some((match) => /\bLoader\w*\b/.test(match[1] ?? ""));
      if (importsLoader && source.includes("animate-spin"))
        offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("flags an alias added by the installed version", () => {
    const dts = readFileSync(
      join(ROOT, "tests/fixtures/lucide-aliases.d.ts"),
      "utf8"
    );
    expect([...lucideAliases(dts)]).toEqual([
      ["OldAlpha", "Alpha"],
      ["Gamma", "Beta"],
    ]);
  });
});
