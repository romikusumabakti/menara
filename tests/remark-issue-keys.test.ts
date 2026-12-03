import { describe, expect, it } from "vitest";
import { remarkIssueKeys } from "@/lib/remark-issue-keys";

type Node = { type: string; value?: string; url?: string; children?: Node[] };

const PERSON = "01a1cf0c-cbe7-7c1f-8d24-a07d69372000";
const link = (url: string, text: string): Node => ({
  type: "link",
  url,
  children: [{ type: "text", value: text }],
});
const run = (children: Node[], prefixes = ["ACME", "BETA"]) => {
  const tree: Node = {
    type: "root",
    children: [{ type: "paragraph", children }],
  };
  remarkIssueKeys({ prefixes: new Set(prefixes) })(tree as never);
  return tree.children?.[0]?.children ?? [];
};

describe("remarkIssueKeys: issue keys the model linked to a person", () => {
  it("re-points a key link with a profile URL to the issue", () => {
    const [node] = run([
      link(`https://x.test/people/${PERSON}`, 'BETA-15 "Task Management"'),
    ]);
    expect(node).toMatchObject({ type: "link", url: "/issues/key/BETA-15" });
  });

  it("handles a relative, locale-prefixed profile URL and a bare key", () => {
    const [node] = run([link(`/en/people/${PERSON}`, "ACME-12")]);
    expect(node).toMatchObject({ type: "link", url: "/issues/key/ACME-12" });
  });

  it("unwraps the link to its text when the key's project is unknown", () => {
    const nodes = run([link(`/people/${PERSON}`, "ZZZ-3 broken export")]);
    expect(nodes).toEqual([{ type: "text", value: "ZZZ-3 broken export" }]);
  });

  it("leaves a person link with a name as it is", () => {
    const [node] = run([link(`/people/${PERSON}`, "Jovi")]);
    expect(node).toMatchObject({ url: `/people/${PERSON}` });
  });

  it("leaves a key link that already points somewhere else", () => {
    const [node] = run([
      link("https://jira.example.com/browse/BETA-15", "BETA-15"),
    ]);
    expect(node).toMatchObject({
      url: "https://jira.example.com/browse/BETA-15",
    });
  });

  it("still links keys in plain text", () => {
    const nodes = run([{ type: "text", value: "see ACME-2" }]);
    expect(nodes[1]).toMatchObject({ type: "link", url: "/issues/key/ACME-2" });
  });
});
