import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

// completeRun / failRun with { onlyIfStarted: true } (provision runs): the
// update is conditional on status = 'started', and a guarded call that
// changed nothing reports false and sends no notification. Unguarded
// calls (every other run kind) keep the plain update by id.

const fake = vi.hoisted(() => ({
  wheres: [] as unknown[],
  returned: [] as { id: string }[],
  usedReturning: false,
  selects: 0,
  // Rows each successive select(...).limit() resolves to; empty when drained.
  selectRows: [] as unknown[][],
}));

vi.mock("@/lib/db", () => ({
  db: {
    update: () => ({
      set: () => ({
        where: (cond: unknown) => {
          fake.wheres.push(cond);
          return Object.assign(Promise.resolve(undefined), {
            returning: async () => {
              fake.usedReturning = true;
              return fake.returned;
            },
          });
        },
      }),
    }),
    select: () => {
      fake.selects++;
      const where = () => ({
        limit: async () => fake.selectRows.shift() ?? [],
      });
      return {
        from: () => ({ where, innerJoin: () => ({ where }) }),
      };
    },
  },
}));
const notifyRunFailed = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications", () => ({
  notifyRunFailed,
  notifyRunSucceeded: vi.fn(),
  recipientsExcept: vi.fn(() => []),
}));

const { completeRun, failRun } = await import("@/lib/run-progress");
const dialect = new PgDialect();
const rendered = (i: number) =>
  dialect.sqlToQuery(fake.wheres[i] as Parameters<PgDialect["sqlToQuery"]>[0]);

beforeEach(() => {
  fake.wheres = [];
  fake.returned = [];
  fake.usedReturning = false;
  fake.selects = 0;
  fake.selectRows = [];
  notifyRunFailed.mockClear();
});

describe("guarded run completion", () => {
  it("completes only a started run; a closed one reports false", async () => {
    await expect(completeRun("r1", { onlyIfStarted: true })).resolves.toBe(
      false
    );
    const q = rendered(0);
    expect(q.sql).toBe('(("runs"."id" = $1) and ("runs"."status" = $2))');
    expect(q.params).toEqual(["r1", "started"]);
    fake.returned = [{ id: "r1" }];
    await expect(completeRun("r1", { onlyIfStarted: true })).resolves.toBe(
      true
    );
  });

  it("a guarded failRun on a closed run neither changes it nor notifies", async () => {
    await expect(failRun("r1", "boom", { onlyIfStarted: true })).resolves.toBe(
      false
    );
    expect(rendered(0).params).toEqual(["r1", "started"]);
    expect(fake.selects).toBe(0);
  });

  it("unguarded calls keep the plain update by id", async () => {
    await completeRun("r1");
    await failRun("r1", "boom");
    expect(rendered(0).sql).toBe('"runs"."id" = $1');
    expect(rendered(1).sql).toBe('"runs"."id" = $1');
    expect(fake.usedReturning).toBe(false);
    // Both look up the run to notify who cares about it.
    expect(fake.selects).toBe(2);
  });

  it("a guarded completeRun on a closed run does not notify", async () => {
    await completeRun("r1", { onlyIfStarted: true });
    expect(fake.selects).toBe(0);
  });

  it("the outcome notification carries the run id for its run page", async () => {
    fake.selectRows = [
      [
        {
          userId: "u1",
          environmentId: "e1",
          description: "Deploy web v1",
          kind: "deploy",
          triggeredBy: null,
        },
      ],
      [
        {
          name: "Staging",
          ownerId: null,
          projectId: "p1",
          projectName: "ACME",
          slug: "staging",
          projectKey: "ACME",
        },
      ],
    ];
    await failRun("r1", "boom");
    expect(notifyRunFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "r1",
        projectKey: "ACME",
        envSlug: "staging",
      })
    );
  });
});
