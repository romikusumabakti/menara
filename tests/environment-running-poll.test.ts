import { describe, expect, it } from "vitest";
import {
  getEnvironmentRunningQuery,
  getProjectRunningQuery,
} from "../web/api/environments";

// The Services card follows a running deploy: poll while any target deploys.

type Poll = (query: { state: { data: unknown } }) => number | false;
const poll = (items: { status: { kind: string } }[] | undefined) =>
  (getEnvironmentRunningQuery("e1").refetchInterval as Poll)({
    state: { data: items && { items } },
  });

describe("getProjectRunningQuery polling", () => {
  const pollProject = (kinds: Record<string, string[]>) =>
    (getProjectRunningQuery("p1").refetchInterval as Poll)({
      state: {
        data: Object.fromEntries(
          Object.entries(kinds).map(([id, list]) => [
            id,
            list.map((kind) => ({ status: { kind } })),
          ])
        ),
      },
    });

  it("polls while any environment has a target deploying", () => {
    expect(pollProject({ e1: ["live"], e2: ["live", "deploying"] })).toBe(5000);
    expect(pollProject({ e1: ["live"], e2: ["failed"] })).toBe(false);
    expect(pollProject({})).toBe(false);
  });

  it("refreshes with everything that refreshes an environment's own", () => {
    expect(getProjectRunningQuery("p1").queryKey.slice(0, 2)).toEqual(
      getEnvironmentRunningQuery("e1").queryKey.slice(0, 2)
    );
  });
});

describe("getEnvironmentRunningQuery polling", () => {
  it("polls every 5 s while a target deploys", () => {
    expect(
      poll([{ status: { kind: "live" } }, { status: { kind: "deploying" } }])
    ).toBe(5000);
  });

  it("does not poll otherwise", () => {
    expect(
      poll([{ status: { kind: "live" } }, { status: { kind: "failed" } }])
    ).toBe(false);
    expect(poll([])).toBe(false);
    expect(poll(undefined)).toBe(false);
  });
});
