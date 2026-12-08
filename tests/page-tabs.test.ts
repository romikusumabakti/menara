import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Page-level navigation tabs share one look (line, like environment
// settings) and live in the URL (?tab=). In-content switchers (inside a card
// or dialog) keep the default pill look.
const ROUTES = "web/routes/$locale/_app";
const PAGE_TABS = [
  `${ROUTES}/$projectKey.settings.tsx`,
  `${ROUTES}/account.index.tsx`,
  `${ROUTES}/admin.instance.tsx`,
  `${ROUTES}/-components/admin/users/users-client.tsx`,
  `${ROUTES}/-components/env/settings/settings-tabs.tsx`,
  `${ROUTES}/-components/env/databases/databases-tabs.tsx`,
];
const IN_CONTENT_TABS = [
  `${ROUTES}/-components/env/mail/mail-detail.tsx`,
  `${ROUTES}/-components/env/variables/import-env-dialog.tsx`,
];

const source = (path: string) => readFileSync(path, "utf8");

describe("tabs", () => {
  it.each(PAGE_TABS)("%s: page navigation uses line tabs", (path) => {
    expect(source(path)).toMatch(/<TabsList[^>]*variant="line"/);
  });

  it.each(PAGE_TABS)("%s: the selected tab follows the URL", (path) => {
    const tabs = source(path).match(/<Tabs\b[^>]*>/s)?.[0] ?? "";
    expect(tabs).toMatch(/\bvalue=/);
    expect(tabs).toMatch(/onValueChange=/);
    expect(tabs).not.toMatch(/defaultValue=/);
  });

  it.each(IN_CONTENT_TABS)("%s: in-content switcher keeps pills", (path) => {
    expect(source(path)).not.toMatch(/variant="line"/);
  });
});
