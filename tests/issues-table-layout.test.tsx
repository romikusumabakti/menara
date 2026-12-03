import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The issue tables give their pill columns fixed widths (headClassName w-*).
// In an auto-layout table those widths are only hints: nowrap cells push the
// columns wider and the table overflows its card at 1440px. `table-fixed`
// makes the header widths hold and the title column take the rest.

describe("issue tables use a fixed layout", () => {
  // Class pins: SSR of DataTable needs the router and query providers, and
  // jsdom has no layout; the Playwright pass measures the real widths.
  it("DataTable passes tableClassName to the table element", () => {
    const source = readFileSync("components/ui/data-table.tsx", "utf8");
    expect(source).toMatch(
      /<Table\b[\s\S]*?className=\{cn\([\s\S]*?tableClassName/
    );
  });

  // Both lists share one column set (components/issue-table-columns.tsx);
  // the project list leaves out the Project column.
  const PROJECT = "web/routes/$locale/_app/-components/issues-client.tsx";
  const COLUMNS = "components/issue-table-columns.tsx";

  it("the project issues table is table-fixed like the global one", () => {
    const project = readFileSync(PROJECT, "utf8");
    expect(project).toMatch(/tableClassName="table-fixed min-w-\[54\.5rem\]"/);
    expect(project).toContain("issueTableColumns({");
    expect(project).not.toMatch(/showProject/);
  });

  it("the global issues table is table-fixed", () => {
    const source = readFileSync("components/global-issues-client.tsx", "utf8");
    expect(source).toMatch(/tableClassName="[^"]*\btable-fixed\b/);
    expect(source).toMatch(/showProject: true/);
  });

  // The global title takes the width the fixed columns leave (no cap), at
  // least 20rem: at 1280px with the sidebar open that is 50+ characters, so
  // Project, Created and Updated only join from 2xl. e2e/issue-create.spec.ts
  // measures it in a real browser.
  it("gives the title the remaining width, at least 20rem", () => {
    const global = readFileSync("components/global-issues-client.tsx", "utf8");
    const columns = readFileSync(COLUMNS, "utf8");
    expect(columns).not.toMatch(/max-w-\[28rem\]/);
    expect(columns).toMatch(
      /headClassName: "min-w-80",\s*cellClassName: "overflow-hidden",\s*label: t\("columnTitle"\)/
    );
    expect(global).toMatch(/tableClassName="table-fixed min-w-\[54\.5rem\]"/);
    // Global: Project, Created and Updated from 2xl (the default).
    expect(columns).toMatch(
      /"2xl": \{\s*headClassName: "hidden w-28 2xl:table-cell",\s*cellClassName: "hidden truncate 2xl:table-cell",/
    );
    expect(columns).toMatch(/secondaryFrom = "2xl"/);
    expect(global).not.toMatch(/secondaryFrom/);
  });

  // The project list has no Project column, so Environment and Created join
  // from xl, as its table always did; Updated starts hidden.
  it("shows the project table's environment and created from xl", () => {
    const project = readFileSync(PROJECT, "utf8");
    const columns = readFileSync(COLUMNS, "utf8");
    expect(columns).toMatch(
      /xl: \{\s*headClassName: "hidden w-28 xl:table-cell",\s*cellClassName: "hidden truncate xl:table-cell",/
    );
    expect(project).toMatch(/showEnvironment: true,\s*secondaryFrom: "xl",/);
    expect(project).toContain("initialColumnVisibility={{ updatedAt: false }}");
  });

  // Keys are up to 10 letters + "-" + number; w-32 shows DEMOPORTAL-12 whole.
  it("gives the key column w-32 and the full key as a tooltip", () => {
    const columns = readFileSync(COLUMNS, "utf8");
    expect(columns).toMatch(
      /headClassName: "w-32",\s*cellClassName: "truncate",\s*label: t\("columnKey"\)/
    );
    expect(columns).toMatch(/title=\{shownKey\(row\.original\)\}/);
    expect(columns).toMatch(/accessorFn: \(i\) => shownKey\(i\)/);
  });

  it("passes the Jira key to the board cards of both lists", () => {
    const global = readFileSync("components/global-issues-client.tsx", "utf8");
    expect(global).toMatch(
      /keyPrefix: i\.project\.key,\s*jiraKey: i\.jiraKey,/
    );
    const project = readFileSync(
      "web/routes/$locale/_app/-components/issues-client.tsx",
      "utf8"
    );
    expect(project).toMatch(/keyPrefix: projectKey,\s*jiraKey: i\.jiraKey,/);
  });
});
