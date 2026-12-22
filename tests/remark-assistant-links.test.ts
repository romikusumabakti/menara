import { describe, expect, it } from "vitest";
import { remarkAssistantLinks } from "@/lib/remark-assistant-links";

type Node = {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: Node[];
};

const ORIGIN = "https://menara.example.com";
const projects = [{ key: "ACME", name: "Acme Membership" }];

const text = (value: string): Node => ({ type: "text", value });
const link = (url: string, label: string): Node => ({
  type: "link",
  url,
  children: [text(label)],
});
const transform = (nodes: Node[], origin = ORIGIN) => {
  const tree: Node = { type: "root", children: nodes };
  remarkAssistantLinks({ projects, origin })(tree);
  return tree.children ?? [];
};
const run = (node: Node, origin = ORIGIN) =>
  transform([{ type: "paragraph", children: [node] }], origin)[0]?.children;

describe("remarkAssistantLinks: links named after a project", () => {
  it.each([
    ["Acme Membership (ACME)", "https://menara.invalidhost/ACME"],
    ["ACME", "https://acme"],
    ["Acme Membership (ACME)", "#"],
    ["Acme Membership (ACME)", `${ORIGIN}/`],
    ["Acme Membership (ACME)", `${ORIGIN}/issues/key/ACME-12`],
    ["Acme Membership (ACME)", `${ORIGIN}/ACMEX`],
    [" acme membership (acme) ", "https://acme"],
    ["acme", "https://docs.example.com/a"],
  ])("points [%s](%s) at the project", (label, url) => {
    expect(run(link(url, label))).toEqual([link("/ACME", label)]);
  });

  it.each([
    ["Acme Membership (ACME)", `${ORIGIN}/ACME/dev-1`],
    ["Acme Membership (ACME)", `${ORIGIN}/en/ACME`],
    ["ACME", "/ACME?tab=issues"],
    ["Dev 1 (ACME)", `${ORIGIN}/ACME/dev-1`],
    ["ACME-12", `${ORIGIN}/issues/key/ACME-12`],
    // The bare name is not a project link: a real address stays.
    ["Acme Membership", "https://docs.example.com/a"],
    ["Acme Membership", `${ORIGIN}/BETA`],
  ])("leaves [%s](%s) as it is", (label, url) => {
    expect(run(link(url, label))).toEqual([link(url, label)]);
  });

  it("reads the text through inline formatting and keeps it", () => {
    const children = [{ type: "strong", children: [text("ACME")] }];
    expect(run({ type: "link", url: "#", children })).toEqual([
      { type: "link", url: "/ACME", children },
    ]);
  });
});

describe("remarkAssistantLinks: invented addresses", () => {
  it.each([
    ["e3c3103903", "https://example.invalid"],
    ["x", "https://menara"],
    ["x", "#"],
    ["Beta (BETA)", "https://acme"],
    ["Acme Membership", "https://acme"],
    ["x", "http://app.example/path"],
    ["x", "http://app.TEST"],
    ["x", "//acme/ACME"],
  ])("turns [%s](%s) into its text", (label, url) => {
    expect(run(link(url, label))).toEqual([text(label)]);
  });

  it.each([
    ["section", "#setup"],
    ["docs", "https://docs.example.com/a"],
    ["x", "/people"],
    ["x", "mailto:someone@example.test"],
    ["x", "http://[::1]:8080/"],
  ])("leaves [%s](%s) as it is", (label, url) => {
    expect(run(link(url, label))).toEqual([link(url, label)]);
  });

  it("never judges a link on the instance's own origin by its host", () => {
    const url = "http://localhost:3000/ACME";
    expect(run(link(url, "x"), "http://localhost:3000")).toEqual([
      link(url, "x"),
    ]);
  });

  it("keeps the formatting inside an unwrapped link", () => {
    const children = [
      text("see "),
      { type: "emphasis", children: [text("this")] },
    ];
    expect(run({ type: "link", url: "#", children })).toEqual(children);
  });
});

describe("remarkAssistantLinks: reference-style links", () => {
  const reference = (label: string): Node => ({
    type: "linkReference",
    identifier: "1",
    children: [text(label)],
  });
  const definition: Node = {
    type: "definition",
    identifier: "1",
    url: "https://acme",
  };
  const paragraph = (label: string) =>
    transform([
      { type: "paragraph", children: [reference(label)] },
      definition,
    ])[0]?.children;

  it("repairs or unwraps a use by its definition's address", () => {
    expect(paragraph("ACME")).toEqual([
      expect.objectContaining({ type: "link", url: "/ACME" }),
    ]);
    expect(paragraph("x")).toEqual([text("x")]);
  });
});
