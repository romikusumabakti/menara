import { describe, expect, it } from "vitest";
import { matchesIssueSearch } from "@/lib/issue-search";

// The project board filters its full list in the browser; it must match what
// the server's `q` matches (title, description, ACME-42, Jira key), ignoring
// case, so switching between table and board never changes the result set.

const issue = {
  number: 42,
  title: "Login button misaligned",
  description: "Stack trace mentions TypeError in checkout",
  jiraKey: "OPS-7",
};

describe("matchesIssueSearch", () => {
  it("matches everything for an empty or blank query", () => {
    expect(matchesIssueSearch(issue, "", "ACME")).toBe(true);
    expect(matchesIssueSearch(issue, "   ", "ACME")).toBe(true);
  });

  it("matches the title", () => {
    expect(matchesIssueSearch(issue, "button", "ACME")).toBe(true);
  });

  it("matches the description", () => {
    expect(matchesIssueSearch(issue, "typeerror", "ACME")).toBe(true);
  });

  it("matches the issue key as one string", () => {
    expect(matchesIssueSearch(issue, "ACME-42", "ACME")).toBe(true);
    expect(matchesIssueSearch(issue, "me-4", "ACME")).toBe(true);
    expect(matchesIssueSearch(issue, "ACME-43", "ACME")).toBe(false);
  });

  it("matches the Jira key", () => {
    expect(matchesIssueSearch(issue, "ops-7", "ACME")).toBe(true);
  });

  it("ignores case and surrounding spaces", () => {
    expect(matchesIssueSearch(issue, "  LOGIN Button ", "ACME")).toBe(true);
  });

  it("rejects a query no field contains, with or without optional fields", () => {
    expect(matchesIssueSearch(issue, "deploy", "ACME")).toBe(false);
    expect(
      matchesIssueSearch(
        { number: 1, title: "Plain", description: null, jiraKey: null },
        "ops",
        "ACME"
      )
    ).toBe(false);
  });
});
