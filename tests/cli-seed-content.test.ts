import { describe, expect, it } from "vitest";
import { resolveMentions } from "@/lib/mentions";
import {
  isReservedVariableName,
  variableNameSchema,
  variableValueSchema,
} from "@/lib/variables/validation";
import {
  appByKey,
  DEMO_ENVIRONMENTS,
  DEMO_PROJECTS,
} from "@/scripts/cli/seed-data/catalog";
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
import {
  BACKEND_TEMPLATES,
  FRONTEND_TEMPLATES,
  MISSING_REQUIRED,
  planVariables,
  templatesFor,
} from "@/scripts/cli/seed-data/content-variables";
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

describe("demo environment variables", () => {
  const envs = DEMO_PROJECTS.flatMap((project) =>
    DEMO_ENVIRONMENTS.map((e) => ({
      project,
      slug: e.slug,
      components: appByKey(project.app).components,
      at: `${project.key}/${e.slug}`,
    }))
  );
  const plan = (e: (typeof envs)[number], seed = `seed-${e.at}`) =>
    planVariables(e.project, e.slug, e.components, seed);
  // Spelled out, as in naming-guard.test.ts, so this file does not say it.
  const productWord = new RegExp(["p", "a", "n", "e", "l"].join(""), "i");

  it("is deterministic per environment seed, and differs between seeds", () => {
    for (const e of envs) expect(plan(e)).toEqual(plan(e));
    const [a] = envs;
    if (!a) throw new Error("no demo environments");
    const secretOf = (seed: string) =>
      plan(a, seed).find((v) => v.name === "DB_PASSWORD")?.value;
    expect(secretOf("one")).not.toBe(secretOf("two"));
  });

  it("plans 8–14 valid variables of every kind per environment", () => {
    for (const e of envs) {
      const vars = plan(e);
      expect(vars.length, e.at).toBeGreaterThanOrEqual(8);
      expect(vars.length, e.at).toBeLessThanOrEqual(14);
      expect(new Set(vars.map((v) => v.name)).size, e.at).toBe(vars.length);
      expect(new Set(vars.map((v) => v.kind)), e.at).toEqual(
        new Set(["plain", "secret", "generated"])
      );
      for (const v of vars) {
        expect(variableNameSchema().safeParse(v.name).success, v.name).toBe(
          true
        );
        expect(isReservedVariableName(v.name)).toBe(false);
        expect(variableValueSchema.safeParse(v.value).success, v.name).toBe(
          true
        );
      }
    }
  });

  it("fits values to the environment and keeps hosts fictional", () => {
    for (const e of envs) {
      const vars = new Map(plan(e).map((v) => [v.name, v]));
      expect(vars.get("APP_URL")?.value).toBe(
        `https://${e.project.key.toLowerCase()}-${e.slug}.example.invalid`
      );
      expect(vars.get("DB_HOST")?.value).toBe(`db-${e.slug}.example.invalid`);
      for (const v of vars.values()) {
        expect(v.value).not.toMatch(productWord);
        if (v.kind !== "plain") continue;
        for (const [host] of v.value.matchAll(
          /[a-z0-9-]+(\.[a-z0-9-]+)+(?=[/:]|$)/gi
        )) {
          expect(host, `${e.at} ${v.name}`).toMatch(/\.example\.invalid$/);
        }
      }
      expect(vars.get("JWT_SECRET")?.value).toMatch(/^[A-Za-z0-9_-]{48}$/);
    }
    const levels = envs
      .filter((e) => e.project.key === "BSAC")
      .map((e) => plan(e).find((v) => v.name === "LOG_LEVEL")?.value);
    expect(levels).toEqual(["debug", "info", "warn"]);
  });

  it("defines templates the way the Variables page accepts them", () => {
    for (const t of [...BACKEND_TEMPLATES, ...FRONTEND_TEMPLATES]) {
      expect(variableNameSchema().safeParse(t.name).success, t.name).toBe(true);
      expect(t.description).not.toMatch(productWord);
      if (t.defaultValue !== null) {
        expect(t.kind, t.name).toBe("plain");
        expect(t.defaultValue).not.toContain("{host}");
      }
      if (t.generatedLength !== null) {
        expect(t.kind, t.name).toBe("generated");
        expect(t.generatedLength).toBeGreaterThanOrEqual(16);
        expect(t.generatedLength).toBeLessThanOrEqual(128);
      }
    }
    // A backend and a frontend never define the same name (no conflict).
    const backend = new Set(BACKEND_TEMPLATES.map((t) => t.name));
    expect(FRONTEND_TEMPLATES.some((t) => backend.has(t.name))).toBe(false);
  });

  it("fills every required template variable but one, in one QA environment", () => {
    const gaps = envs.flatMap((e) => {
      const names = new Set(plan(e).map((v) => v.name));
      return e.components
        .flatMap(templatesFor)
        .filter((t) => t.required && !names.has(t.name))
        .map((t) => ({ at: e.at, name: t.name }));
    });
    expect(gaps).toEqual([
      { at: MISSING_REQUIRED.environment, name: MISSING_REQUIRED.name },
    ]);
    expect(MISSING_REQUIRED.environment).toMatch(/\/qa$/);
    const missing = [...BACKEND_TEMPLATES, ...FRONTEND_TEMPLATES].find(
      (t) => t.name === MISSING_REQUIRED.name
    );
    // A secret: Fill from template cannot fill it, so the warning stays.
    expect(missing?.kind).toBe("secret");
  });
});
