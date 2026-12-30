import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// `buttonVariants()` returns unmerged classes: the base's `border-transparent`
// next to the outline variant's `border-border`. The stylesheet emits the
// transparent one later, so a link styled with the raw string shows a shadow
// and no border. `cn()` keeps only the variant's class, as `Button` does.
const ROOT = join(import.meta.dirname, "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith(".tsx") ? [path] : [];
  });
}

/** The `className={…}` values of a file that call `buttonVariants`. */
function classNames(source: string): string[] {
  return [...source.matchAll(/className=\{/g)].flatMap(({ index }) => {
    const start = index + "className={".length;
    let depth = 1;
    let end = start;
    while (depth > 0 && end < source.length) {
      if (source[end] === "{") depth += 1;
      if (source[end] === "}") depth -= 1;
      end += 1;
    }
    const value = source.slice(start, end - 1).trim();
    return value.includes("buttonVariants(") ? [value] : [];
  });
}

describe("links styled as outline buttons", () => {
  it("merge the variant's classes with cn()", () => {
    const offenders = ["components", "web"]
      .flatMap((dir) => sources(join(ROOT, dir)))
      .filter((file) =>
        classNames(readFileSync(file, "utf8")).some(
          (value) => value.includes('"outline"') && !value.startsWith("cn(")
        )
      )
      .map((file) => relative(ROOT, file));
    expect(offenders).toEqual([]);
  });
});
