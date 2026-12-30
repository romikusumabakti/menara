import { globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A page is laid out by its own width, not the window's: the app shell wraps
// `<main>` in a container named `page`, and page code uses its variants
// (`@3xl/page:` for `lg:`, `@5xl/page:` for `xl:`, `@7xl/page:` for `2xl:`,
// `md:@lg/page:` for `md:`, whose `md:` keeps it off phones). This guard fails on a
// viewport variant in page code. `sm:` stays: it only tells phones apart.
//
// What renders outside `<main>` keeps viewport variants, because the container
// does not reach it: the shell itself, and everything in a portal (dialogs,
// sheets, popovers). Each such file is listed here with its reason; `classes`
// narrows the entry to those classes in a file that also holds page code.

type Allowed = { path: string; classes?: string[]; reason: string };

const ALLOWED: Allowed[] = [
  {
    path: "components/ui/sidebar.tsx",
    reason: "the shell's sidebar, which the page sits beside",
  },
  {
    path: "components/command-palette.tsx",
    reason: "its button sits in the app header, its dialog in a portal",
  },
  {
    path: "web/routes/$locale/_app/route.tsx",
    classes: ["md:flex"],
    reason: "the server time in the app header",
  },
  {
    path: "components/ui/alert-dialog.tsx",
    reason: "rendered in a portal",
  },
  {
    path: "components/ui/calendar.tsx",
    reason: "rendered in a popover's portal",
  },
  {
    path: "web/routes/$locale/_app/-components/env/deploys/pipeline-sheet.tsx",
    reason: "a sheet, rendered in a portal",
  },
  {
    path: "components/ui/alert.tsx",
    classes: ["md:text-pretty"],
    reason: "text wrapping, shared with dialogs",
  },
  {
    path: "components/ui/input.tsx",
    classes: ["md:text-sm"],
    reason: "16px text on phones stops iOS zooming in; shared with dialogs",
  },
  {
    path: "components/ui/textarea.tsx",
    classes: ["md:text-sm"],
    reason: "16px text on phones stops iOS zooming in; shared with dialogs",
  },
  {
    path: "web/routes/$locale/_app/-components/project/issue-detail-client.tsx",
    classes: ["md:text-xs"],
    reason: "overrides the Textarea's own md:text-sm",
  },
  {
    path: "components/knowledge-editor.tsx",
    classes: ["max-lg:hidden"],
    reason: "for the New issue dialog; its page variant sits beside it",
  },
];

const VIEWPORT =
  /(?<![\w@/-])(?:(?:max-|min-)?(?:md|lg|xl|2xl)|(?:min|max)-\[[^\]\s]+\]):(?=[\w[\-*!&@])[^\s"'`]*/g;
// `md` together with the page's width is the page variant of `md`.
const PAGE_MD = /^md:@\w+\/page:/;

function viewportClasses(source: string): string[] {
  return (source.match(VIEWPORT) ?? []).filter((c) => !PAGE_MD.test(c));
}

function allowed(path: string, className: string): boolean {
  const entry = ALLOWED.find((a) => a.path === path);
  return !!entry && (entry.classes?.includes(className) ?? true);
}

const FILES = globSync("{web,components}/**/*.tsx").map((path) => ({
  path,
  classes: viewportClasses(readFileSync(path, "utf8")),
}));

describe("page layouts follow the page's width", () => {
  it("finds viewport variants, and only those", () => {
    expect(
      viewportClasses(
        '"lg:flex max-lg:hidden data-[side=left]:lg:w-1 min-[900px]:p-2 xl:[writing-mode:x]"'
      )
    ).toEqual([
      "lg:flex",
      "max-lg:hidden",
      "lg:w-1",
      "min-[900px]:p-2",
      "xl:[writing-mode:x]",
    ]);
    expect(
      viewportClasses(
        '"sm:flex @3xl/page:flex @max-3xl/page:hidden md:@lg/page:flex @md/field-group:flex" { md: "x", lg: 1 }'
      )
    ).toEqual([]);
  });

  it("page code has no viewport variant", () => {
    const found = FILES.flatMap(({ path, classes }) =>
      classes.filter((c) => !allowed(path, c)).map((c) => `${path}: ${c}`)
    );
    expect(found).toEqual([]);
  });

  it("every allowlist entry is still needed", () => {
    const stale = ALLOWED.filter(({ path, classes }) => {
      const used = FILES.find((f) => f.path === path)?.classes ?? [];
      return used.length === 0 || classes?.some((c) => !used.includes(c));
    });
    expect(stale).toEqual([]);
  });

  it("the shell names the container around <main>", () => {
    const shell = readFileSync("web/routes/$locale/_app/route.tsx", "utf8");
    expect(shell).toMatch(/<PageContainer>[\s\S]*id="main-content"/);
    const container = readFileSync("components/page-container.tsx", "utf8");
    expect(container).toContain('className="@container/page ');
  });
});
