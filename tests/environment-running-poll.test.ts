import { describe, expect, it } from "vitest";
import { getEnvironmentRunningQuery } from "../web/api/environments";

// The Services card follows a running deploy: poll while any target deploys.

type Poll = (query: { state: { data: unknown } }) => number | false;
const poll = (items: { status: { kind: string } }[] | undefined) =>
  (getEnvironmentRunningQuery("e1").refetchInterval as Poll)({
    state: { data: items && { items } },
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
