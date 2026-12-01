import { describe, expect, it } from "vitest";
import { issueKey, parseIssueKey } from "@/lib/issue-key";

describe("parseIssueKey", () => {
  it("normalises a key", () => {
    expect(parseIssueKey(" acme-12 ")).toEqual({
      prefix: "ACME",
      number: 12,
      key: "ACME-12",
    });
    expect(parseIssueKey("BETA2-7")).toEqual({
      prefix: "BETA2",
      number: 7,
      key: "BETA2-7",
    });
  });

  it("rejects what is not a key", () => {
    for (const raw of [
      "A-1",
      "ACME-0",
      "ACME-",
      "ACME12",
      "-12",
      "2ACME-1",
      "",
      // Past the issue number column (int4): never an issue.
      "ACME-2147483648",
      "ACME-99999999999999999999",
    ]) {
      expect(parseIssueKey(raw), raw).toBeNull();
    }
  });
});

describe("issueKey", () => {
  it("uses the Jira key when present", () => {
    expect(issueKey({ projectKey: "ACME", number: 3, jiraKey: "BETA-7" })).toBe(
      "BETA-7"
    );
  });

  it("falls back to the Menara key", () => {
    expect(issueKey({ projectKey: "ACME", number: 3 })).toBe("ACME-3");
    expect(issueKey({ projectKey: "ACME", number: 3, jiraKey: null })).toBe(
      "ACME-3"
    );
  });
});
