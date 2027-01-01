import { describe, expect, it } from "vitest";
import { findTargets } from "@/lib/chat/targets";

// What a message links to: issue keys, issue links and run links, as the
// rendered text shows them.

const ORIGIN = "https://menara.example.com";
const RUN = "01900000-0000-7000-8000-0000000000a1";
const OTHER_RUN = "01900000-0000-7000-8000-0000000000a2";

const LIST = `- ACME-1

> ACME-2

| a | b |
| - | - |
| ACME-3 | \`ACME-4\` |`;

const found = (body: string) =>
  findTargets(body, ORIGIN).map((target) =>
    target.kind === "issue" ? target.key : target.runId
  );

describe("findTargets", () => {
  it.each([
    ["a key", "See ACME-12 please", ["ACME-12"]],
    ["a key beside punctuation", "(ACME-12), ACME-13.", ["ACME-12", "ACME-13"]],
    ["a key in bold", "**ACME-12** and ~~ACME-13~~", ["ACME-12", "ACME-13"]],
    ["a key in a list, quote and table", LIST, ["ACME-1", "ACME-2", "ACME-3"]],
    ["a key on the next line", "First\nACME-12", ["ACME-12"]],
    ["the number 0", "ACME-0", []],
    ["a number no issue can have", "ACME-99999999999", []],
    ["a lowercase word", "acme-12", []],
    ["a key inside a word", "xACME-12 ACME-12b ACME-12-3 a/ACME-12", []],
    ["a key in code", "`ACME-12` and ``ACME-13``", []],
    ["a key in a code block", "```\nACME-12\n```\n\n    ACME-13", []],
    ["a key in HTML", '<b title="ACME-12">x</b>\n\n<!-- ACME-13 -->', []],
    ["the text of an image", "![ACME-12](https://example.com/a.png)", []],
    ["an empty text", "", []],
  ])("%s", (_, body, expected) => {
    expect(found(body)).toEqual(expected);
  });

  it.each([
    ["the issue page", `${ORIGIN}/ACME/issues/12`, ["ACME-12"]],
    ["the address by key", `${ORIGIN}/issues/key/BETA-7`, ["BETA-7"]],
    ["a locale", `${ORIGIN}/id/ACME/issues/12`, ["ACME-12"]],
    ["a comment of it", `${ORIGIN}/en/ACME/issues/12?comment=1#x`, ["ACME-12"]],
    ["a sentence", `See ${ORIGIN}/ACME/issues/12.`, ["ACME-12"]],
    ["parentheses", `(${ORIGIN}/ACME/issues/12)`, ["ACME-12"]],
    ["angle brackets", `<${ORIGIN}/ACME/issues/12>`, ["ACME-12"]],
    ["a named link", "[this one](/ACME/issues/12)", ["ACME-12"]],
    ["a reference", "[this one][1]\n\n[1]: /ACME/issues/12", ["ACME-12"]],
    ["a lowercase address", `${ORIGIN}/issues/key/acme-12`, ["ACME-12"]],
    ["a run", `${ORIGIN}/en/ACME/live/history/${RUN}`, [RUN]],
    [
      "a run in capitals",
      `/x ${ORIGIN}/ACME/live/history/${RUN.toUpperCase()}`,
      [RUN],
    ],
    ["the history", `${ORIGIN}/ACME/live/history`, []],
    ["no run id", `${ORIGIN}/ACME/live/history/latest`, []],
    ["the issue list", `${ORIGIN}/ACME/issues`, []],
    ["something under an issue", `${ORIGIN}/ACME/issues/12/files`, []],
    ["a broken escape", `${ORIGIN}/issues/key/%E0%A4%A`, []],
    ["an endpoint", `${ORIGIN}/api/issues/key/ACME-12`, []],
    ["another origin", "https://example.org/ACME/issues/12", []],
    ["another scheme", "http://menara.example.com/ACME/issues/12", []],
    ["another port", `${ORIGIN}:8443/ACME/issues/12`, []],
    ["another host after an @", `${ORIGIN}@example.org/ACME/issues/12`, []],
    ["no scheme", "[x](//example.org/ACME/issues/12)", []],
    ["the text of another link", "[ACME-12](https://example.org/)", []],
    ["a key in another address", "https://example.org/?q=ACME-12 ok", []],
    ["a link in code", `\`${ORIGIN}/ACME/issues/12\``, []],
  ])("a link to or with %s", (_, body, expected) => {
    expect(found(body)).toEqual(expected);
  });

  it("works on an origin without a dot", () => {
    const origin = "http://localhost:3100";
    expect(findTargets(`${origin}/ACME/issues/12`, origin)).toEqual([
      { kind: "issue", key: "ACME-12" },
    ]);
  });

  it("gives each target once, in the order of the text", () => {
    const body = `ACME-2, [x](/ACME/live/history/${RUN}) ACME-1
${ORIGIN}/ACME/issues/2 ${ORIGIN}/BETA/old/history/${RUN} ACME-1
${ORIGIN}/ACME/live/history/${OTHER_RUN} [y](/ACME/issues/3)`;
    expect(findTargets(body, ORIGIN)).toEqual([
      { kind: "issue", key: "ACME-2" },
      { kind: "run", runId: RUN },
      { kind: "issue", key: "ACME-1" },
      { kind: "run", runId: OTHER_RUN },
      { kind: "issue", key: "ACME-3" },
    ]);
  });

  it("does not take a mention for a target", () => {
    expect(found(`[@ACME-12 Example](/people/${RUN}) hi`)).toEqual([]);
  });

  it("takes no long time for a hostile text", () => {
    const hostile = [
      `${ORIGIN}/${".".repeat(19_000)}`,
      `https://${".".repeat(19_000)}x`,
      "<a".repeat(10_000),
      "[".repeat(20_000),
      `${"A".repeat(19_000)}-1`,
      "A-".repeat(10_000),
      "https://a.b/ ".repeat(1_500),
      "\u0002".repeat(20_000),
      "ACME-1 ".repeat(2_800),
    ];
    for (const body of hostile) {
      const started = performance.now();
      findTargets(body, ORIGIN);
      expect(performance.now() - started, body.slice(0, 12)).toBeLessThan(250);
    }
  });
});
