import { describe, expect, it } from "vitest";
import { sortProjectsForUser } from "@/lib/projects-sort";

type Env = { id: string; name: string; kind: string | null };
type Project = { id: string; name: string; environments: Env[] };

const env = (id: string, name: string, kind: string | null): Env => ({
  id,
  name,
  kind,
});

const alpha: Project = {
  id: "p-alpha",
  name: "Alpha",
  environments: [
    env("a-prod", "Prod", "prod"),
    env("a-dev", "Dev", "dev"),
    env("a-qa", "QA", "qa"),
  ],
};
const beta: Project = {
  id: "p-beta",
  name: "Beta",
  environments: [env("b-dev", "Dev", "dev"), env("b-qa", "QA", "qa")],
};

describe("sortProjectsForUser", () => {
  it("opened: the project with the most recently opened env comes first", () => {
    const sorted = sortProjectsForUser(
      [alpha, beta],
      "opened",
      { "a-dev": 100, "b-qa": 200 },
      {}
    );
    expect(sorted.map((p) => p.id)).toEqual(["p-beta", "p-alpha"]);
  });

  it("opened: inside a card the opened env leads, never-opened follow in kind/name order", () => {
    const first = sortProjectsForUser(
      [alpha],
      "opened",
      { "a-prod": 50 },
      {}
    )[0];
    expect(first?.environments.map((e) => e.id)).toEqual([
      "a-prod",
      "a-dev",
      "a-qa",
    ]);
  });

  it("opened: opened envs are ordered by last opened, newest first", () => {
    const first = sortProjectsForUser(
      [alpha],
      "opened",
      { "a-dev": 10, "a-qa": 20 },
      {}
    )[0];
    expect(first?.environments.map((e) => e.id)).toEqual([
      "a-qa",
      "a-dev",
      "a-prod",
    ]);
  });

  it("opened: nothing opened keeps the kind/name order", () => {
    const first = sortProjectsForUser([alpha], "opened", {}, {})[0];
    expect(first?.environments.map((e) => e.id)).toEqual([
      "a-dev",
      "a-prod",
      "a-qa",
    ]);
  });

  it("recent: projects follow activity and env order is left as given", () => {
    const sorted = sortProjectsForUser(
      [alpha, beta],
      "recent",
      { "a-dev": 999 },
      { "b-dev": { runAt: new Date(5) } }
    );
    expect(sorted.map((p) => p.id)).toEqual(["p-beta", "p-alpha"]);
    expect(sorted[1]?.environments).toBe(alpha.environments);
  });

  it("name sorts order by name and leave envs alone", () => {
    expect(
      sortProjectsForUser([beta, alpha], "name_asc", {}, {}).map((p) => p.id)
    ).toEqual(["p-alpha", "p-beta"]);
    expect(
      sortProjectsForUser([alpha, beta], "name_desc", {}, {}).map((p) => p.id)
    ).toEqual(["p-beta", "p-alpha"]);
  });

  it("does not mutate its input", () => {
    const input = [alpha, beta];
    sortProjectsForUser(input, "opened", { "b-qa": 1 }, {});
    expect(input).toEqual([alpha, beta]);
    expect(alpha.environments[0]?.id).toBe("a-prod");
  });
});

describe("default sort", () => {
  it("is opened and keeps ?sort= out of the URL", async () => {
    const { DEFAULT_PROJECT_SORT } = await import("@/lib/projects-sort");
    expect(DEFAULT_PROJECT_SORT).toBe("opened");
  });
});
