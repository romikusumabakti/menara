import { describe, expect, it } from "vitest";
import { resolveMentions } from "@/lib/mentions";
import {
  COMMENTERS,
  DEMO_MILESTONE_ISSUES,
  DEMO_PARENT,
  descriptionFor,
  displayName,
  fixtureIssues,
  fixtureSet,
  ISSUE_DESCRIPTIONS,
  planComments,
  planTestRuns,
} from "@/scripts/cli/seed-data/content-issues";
import type { PersonRef } from "@/scripts/cli/seed-data/issues";

// The plan behind seedDemoContent; the scratch suite (cli-seed.test.ts)
// covers writing it, re-runs and human edits.

const SETS = ["DEMO", "NPMB", "NPCP", "BSAC"] as const;
const all = SETS.flatMap((key) =>
  fixtureIssues(key).map((issue) => ({ key, issue }))
);

describe("demo issue descriptions", () => {
  it("covers every fixture issue, and only those without one", () => {
    for (const { key, issue } of all) {
      expect(
        descriptionFor(key, issue).trim(),
        `${key}-${issue.number}`
      ).not.toBe("");
    }
    for (const key of SETS) {
      const numbers = new Set(fixtureIssues(key).map((i) => i.number));
      for (const n of Object.keys(ISSUE_DESCRIPTIONS[key]).map(Number)) {
        expect(numbers.has(n), `${key}-${n}`).toBe(true);
        const issue = fixtureIssues(key).find((i) => i.number === n);
        expect(issue?.description, `${key}-${n}`).toBeUndefined();
      }
    }
  });

  it("mixes short notes, steps to reproduce and long specs", () => {
    const texts = all.map(({ key, issue }) => descriptionFor(key, issue));
    const long = texts.filter((t) => t.includes("## "));
    const medium = texts.filter((t) => !t.includes("## ") && t.includes("\n"));
    const short = texts.filter((t) => !t.includes("\n"));
    for (const group of [short, medium, long]) {
      expect(group.length / texts.length).toBeGreaterThan(0.25);
      expect(group.length / texts.length).toBeLessThan(0.42);
    }
    for (const text of long) {
      expect(text).toMatch(/^\| --- \|/m);
      expect(text).toContain("```");
      expect(text).toMatch(/\]\(https:\/\/[a-z.-]+\.invalid\//);
      expect(text).toMatch(/^(- |1\. )/m);
    }
  });

  it("is fictional: no product word, links only to .invalid hosts", () => {
    const texts = [
      ...all.map(({ key, issue }) => descriptionFor(key, issue)),
      ...all.flatMap(({ key, issue }) =>
        planComments(key, issue).map((c) => c.body)
      ),
    ];
    // Spelled out, as in naming-guard.test.ts, so this file does not say it.
    const productWord = new RegExp(["p", "a", "n", "e", "l"].join(""), "i");
    for (const text of texts) {
      expect(text).not.toMatch(productWord);
      for (const [, host] of text.matchAll(/https?:\/\/([^/\s)]+)/g)) {
        expect(host).toMatch(/\.invalid$/);
      }
    }
  });
});

describe("demo comment threads", () => {
  it("is deterministic per project and issue", () => {
    for (const { key, issue } of all) {
      expect(planComments(key, issue)).toEqual(planComments(key, issue));
    }
    const [first] = fixtureIssues("DEMO");
    expect(first).toBeDefined();
    if (first) {
      expect(fixtureSet("DEMOPORTAL")).toBe("DEMO");
      expect(planComments("DEMOPORTAL", first)).not.toEqual(
        planComments("DEMO", first)
      );
    }
  });

  it("gives 2–6 comments per issue with the fixture's, at least 2 new", () => {
    for (const { key, issue } of all) {
      const planned = planComments(key, issue);
      const total = planned.length + (issue.comments?.length ?? 0);
      expect(planned.length, `${key}-${issue.number}`).toBeGreaterThanOrEqual(
        2
      );
      expect(total, `${key}-${issue.number}`).toBeLessThanOrEqual(6);
    }
  });

  it("plans one comment per (author, body), in order through the issue's life", () => {
    for (const { key, issue } of all) {
      const planned = planComments(key, issue);
      const ids = planned.map((c) => `${c.author}\n${c.body}`);
      expect(new Set(ids).size).toBe(ids.length);
      const times = planned.map((c) => c.at);
      expect(times).toEqual([...times].sort((a, b) => a - b));
      expect(times.every((t) => t > 0 && t < 1)).toBe(true);
    }
  });

  it("writes as people of the project, and mentions about one in four", () => {
    const planned = all.flatMap(({ key, issue }) => {
      const set = fixtureSet(key);
      const people = set ? COMMENTERS[set] : undefined;
      const pool = new Set<PersonRef>([
        ...(people?.engineers ?? []),
        ...(people?.qa ?? []),
        ...(people?.others ?? []),
        // Fixture assignees and reporters write too.
        ...(issue.assignee ? [issue.assignee] : []),
        ...(issue.createdBy ? [issue.createdBy] : []),
      ]);
      return planComments(key, issue).map((c) => ({ c, pool }));
    });
    for (const { c, pool } of planned) expect(pool.has(c.author)).toBe(true);

    const mentions = planned.filter(({ c }) => c.mentions);
    const share = mentions.length / planned.length;
    expect(share).toBeGreaterThan(0.15);
    expect(share).toBeLessThan(0.35);
    for (const { c, pool } of mentions) {
      const target = c.mentions as PersonRef;
      expect(target).not.toBe(c.author);
      expect(pool.has(target)).toBe(true);
      // The app's mention format: the display name after @.
      const people = [...pool].map((ref) => ({ ref, name: displayName(ref) }));
      expect(resolveMentions(c.body, people).map((p) => p.ref)).toEqual([
        target,
      ]);
    }
    expect(
      planned.filter(({ c }) => c.body.includes("```")).length
    ).toBeGreaterThan(10);
  });

  it("closes a done issue with QA's verification", () => {
    for (const { key, issue } of all) {
      if (issue.status !== "resolved" && issue.status !== "closed") continue;
      const last = planComments(key, issue).at(-1);
      const set = fixtureSet(key);
      expect(
        set && COMMENTERS[set].qa.includes(last?.author as PersonRef)
      ).toBe(true);
    }
  });
});

describe("demo test runs", () => {
  it("records 1–3 results on QA-pinned issues only, the last passing once done", () => {
    let runs = 0;
    let passed = 0;
    for (const { key, issue } of all) {
      const planned = planTestRuns(key, issue);
      if (issue.environment !== "qa") {
        expect(planned).toEqual([]);
        continue;
      }
      expect(planned.length).toBeGreaterThanOrEqual(1);
      expect(planned.length).toBeLessThanOrEqual(3);
      const notes = planned.map((r) => r.note);
      expect(new Set(notes).size).toBe(notes.length);
      expect(planned.slice(0, -1).every((r) => !r.passed)).toBe(true);
      if (issue.status === "resolved" || issue.status === "closed") {
        expect(planned.at(-1)?.passed).toBe(true);
      }
      runs += planned.length;
      passed += planned.filter((r) => r.passed).length;
    }
    expect(passed).toBeGreaterThan(0);
    expect(passed).toBeLessThan(runs);
  });
});

describe("demo milestones and parents", () => {
  it("plans about half the DEMO issues and links children to an existing issue", () => {
    const numbers = new Set(fixtureIssues("DEMO").map((i) => i.number));
    const planned = [
      ...DEMO_MILESTONE_ISSUES.past,
      ...DEMO_MILESTONE_ISSUES.next,
    ];
    expect(planned.length).toBe(numbers.size / 2);
    expect(planned.every((n) => numbers.has(n))).toBe(true);
    expect(numbers.has(DEMO_PARENT.parent)).toBe(true);
    expect(DEMO_PARENT.children.every((n) => numbers.has(n))).toBe(true);
  });
});
