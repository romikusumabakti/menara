import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { locales } from "@/i18n/locales";

// The previous copy's activity rows and refusals, in every locale, with the
// parameters the code sends.

type Catalog = Record<string, Record<string, string>>;
const catalog = (locale: string): Catalog =>
  JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));

const ACTIVITY: Record<string, string[]> = {
  databaseRestoreUndone: ["{actor}", "{database}", "{environment}"],
  databasePreviousCopyDeleted: [
    "{actor}",
    "{database}",
    "{environment}",
    "{forgotten, select,",
  ],
  databasePreviousCopyAdopted: ["{actor}", "{database}", "{environment}"],
};
const ACTION: Record<string, string[]> = {
  previousCopyNotFound: ["{database}"],
  previousCopyExists: ["{database}"],
  databaseIsPreviousCopy: ["{database}", "{of}"],
  restoreNameReserved: ["{name}"],
  previousCopyNotAdoptable: ["{database}"],
  restoreLocationBusy: ["{database}"],
};
const RUN: Record<string, string[]> = {
  previousCopyNotFound: ["{database}"],
  previousCopyStale: ["{database}", "{copy}"],
  restoreUndoFailed: ["{state, select,"],
  previousCopyExists: ["{database}"],
  databaseIsPreviousCopy: ["{database}", "{of}"],
  databaseRenameFailed: ["{state, select,", "{from}", "{to}"],
  restoreTargetExists: ["{database}"],
};

describe("previous copy messages", () => {
  const en = catalog("en");
  for (const locale of locales) {
    it(`${locale} has every message with its parameters`, () => {
      const own = catalog(locale);
      for (const [section, keys] of [
        ["activity", ACTIVITY],
        ["actionErrors", ACTION],
        ["runErrors", RUN],
      ] as const) {
        for (const [key, params] of Object.entries(keys)) {
          const text = own[section]?.[key] ?? "";
          for (const p of params)
            expect(text, `${section}.${key}`).toContain(p);
          // No tag-like text in ICU messages.
          expect(text, `${section}.${key}`).not.toMatch(/<\w+>/);
          if (locale !== "en") {
            expect(text, `${section}.${key}`).not.toBe(en[section]?.[key]);
          }
        }
      }
    });
  }

  it("the activity page renders both actions", () => {
    const page = readFileSync(
      "web/routes/$locale/_app/-components/admin/activity-feed.tsx",
      "utf8"
    );
    expect(page).toContain('case "database.restoreUndone"');
    expect(page).toContain('case "database.previousCopyDeleted"');
    expect(page).toContain('case "database.previousCopyAdopted"');
  });
});
