import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Forms are built on the shadcn `Field` family (FieldLabel, FieldDescription,
// FieldError), not on a bare Label plus a hand-rolled <p>. The registry's
// `Field` composes `Label` itself inside components/ui/, which is why that
// folder is exempt. Any other exemption goes in ALLOWED with a one-line reason.
const ALLOWED: Record<string, string> = {};

const ROOT = join(import.meta.dirname, "..");
const SKIP = new Set(["node_modules", ".git", ".bun", "dist", "tests"]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("forms use Field", () => {
  it("no file outside components/ui imports @/components/ui/label", () => {
    const offenders = sources(ROOT)
      .map((file) => relative(ROOT, file))
      .filter((file) => !file.startsWith(`${join("components", "ui")}/`))
      .filter((file) => !(file in ALLOWED))
      .filter((file) =>
        /from\s+["']@\/components\/ui\/label["']/.test(
          readFileSync(join(ROOT, file), "utf8")
        )
      );
    expect(offenders).toEqual([]);
  });
});
