import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Linking Menara users to Jira accounts by email during a sync (the client is
// a stub, the save a spy), the client's two user endpoints (fetch stubbed)
// and the admin field's check against every Jira connection (db stubbed).

const state = vi.hoisted(() => ({
  connections: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => {
        const query = {
          where: () => query,
          // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve(state.connections).then(resolve),
        };
        return query;
      },
    }),
  },
  pgClient: vi.fn(),
}));
vi.mock("@/lib/secrets", () => ({ decryptSecret: (v: string) => v }));

const { dueForLookup, LOOKUPS_PER_RUN, lookupJiraAccounts, matchAccount } =
  await import("@/lib/jira/account-lookup");
const { JiraClient } = await import("@/lib/jira/client");
const { verifyJiraAccount } = await import("@/lib/jira/accounts");

const NOW = new Date("2026-12-16T09:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const ADA = "00000000-0000-7000-8000-0000000000b1";
const BEN = "00000000-0000-7000-8000-0000000000b2";

const candidate = (
  id: string,
  email: string,
  extra: Partial<Parameters<typeof dueForLookup>[0][number]> = {}
) => ({
  id,
  email,
  banned: false,
  jiraAccountId: null,
  jiraAccountCheckedAt: null,
  ...extra,
});

type Found = { accountId: string; emailAddress?: string; active?: boolean };

function stubClient(
  answers: Record<string, Found[] | Error>,
  flavor: "cloud" | "datacenter" = "cloud"
) {
  const asked: string[] = [];
  return {
    asked,
    client: {
      flavor,
      findUsersByEmail: vi.fn(async (email: string) => {
        asked.push(email);
        const answer = answers[email] ?? [];
        if (answer instanceof Error) throw answer;
        return answer;
      }),
    },
  };
}

function saveSpy() {
  const saved: { userId: string; accountId: string | null; at: Date }[] = [];
  return {
    saved,
    save: async (userId: string, accountId: string | null, at: Date) => {
      saved.push({ userId, accountId, at });
    },
  };
}

describe("matchAccount", () => {
  it("takes a single, active account with the same email in any case", () => {
    expect(
      matchAccount("Ada@Example.com", [
        { accountId: "acc-ada", emailAddress: "ada@example.COM", active: true },
      ])
    ).toBe("acc-ada");
  });

  it("refuses two results, an inactive account, another email or a hidden email", () => {
    const ada = {
      accountId: "acc-ada",
      emailAddress: "ada@example.com",
      active: true,
    };
    expect(
      matchAccount("ada@example.com", [ada, { ...ada, accountId: "acc-2" }])
    ).toBeNull();
    expect(
      matchAccount("ada@example.com", [{ ...ada, active: false }])
    ).toBeNull();
    expect(
      matchAccount("ada@example.com", [
        { ...ada, emailAddress: "ada.other@example.com" },
      ])
    ).toBeNull();
    expect(
      matchAccount("ada@example.com", [{ accountId: "acc-ada", active: true }])
    ).toBeNull();
    expect(matchAccount("ada@example.com", [])).toBeNull();
  });
});

describe("dueForLookup", () => {
  it("takes active, unlinked users not checked in the last 24 hours", () => {
    const rows = [
      candidate("never", "a@example.com"),
      candidate("old", "b@example.com", {
        jiraAccountCheckedAt: new Date(NOW.getTime() - 25 * HOUR),
      }),
      candidate("recent", "c@example.com", {
        jiraAccountCheckedAt: new Date(NOW.getTime() - 23 * HOUR),
      }),
      candidate("linked", "d@example.com", { jiraAccountId: "acc-d" }),
      candidate("banned", "e@example.com", { banned: true }),
    ];
    expect(dueForLookup(rows, NOW).map((r) => r.id)).toEqual(["never", "old"]);
  });

  it("caps a run at LOOKUPS_PER_RUN users", () => {
    const rows = Array.from({ length: LOOKUPS_PER_RUN + 7 }, (_, i) =>
      candidate(`u${i}`, `u${i}@example.com`)
    );
    expect(dueForLookup(rows, NOW)).toHaveLength(LOOKUPS_PER_RUN);
  });

  it("keeps the never-checked users when the cap cuts the list", () => {
    const rows = [
      candidate("checked", "x@example.com", {
        jiraAccountCheckedAt: new Date(NOW.getTime() - 48 * HOUR),
      }),
      candidate("never", "y@example.com"),
    ];
    expect(dueForLookup(rows, NOW, 1).map((r) => r.id)).toEqual(["never"]);
  });
});

describe("lookupJiraAccounts", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("links a user on a single, exact, active match and records the check", async () => {
    const { client } = stubClient({
      "ada@example.com": [
        { accountId: "acc-ada", emailAddress: "ada@example.com", active: true },
      ],
    });
    const { saved, save } = saveSpy();
    const linked = await lookupJiraAccounts(
      client,
      [candidate(ADA, "ada@example.com")],
      { now: NOW, save }
    );
    expect(linked).toEqual(new Map([[ADA, "acc-ada"]]));
    expect(saved).toEqual([{ userId: ADA, accountId: "acc-ada", at: NOW }]);
  });

  it("records the check without an id on two matches, an inactive account or another email", async () => {
    const { client } = stubClient({
      "two@example.com": [
        { accountId: "x1", emailAddress: "two@example.com", active: true },
        { accountId: "x2", emailAddress: "two@example.com", active: true },
      ],
      "off@example.com": [
        { accountId: "x3", emailAddress: "off@example.com", active: false },
      ],
      "other@example.com": [
        { accountId: "x4", emailAddress: "someone@example.com", active: true },
      ],
    });
    const { saved, save } = saveSpy();
    const linked = await lookupJiraAccounts(
      client,
      [
        candidate("two", "two@example.com"),
        candidate("off", "off@example.com"),
        candidate("other", "other@example.com"),
      ],
      { now: NOW, save }
    );
    expect(linked.size).toBe(0);
    // Never-checked users go in id order.
    expect(saved).toEqual([
      { userId: "off", accountId: null, at: NOW },
      { userId: "other", accountId: null, at: NOW },
      { userId: "two", accountId: null, at: NOW },
    ]);
  });

  it("asks nothing for a user checked less than 24 hours ago", async () => {
    const { client, asked } = stubClient({});
    const { saved, save } = saveSpy();
    await lookupJiraAccounts(
      client,
      [
        candidate(ADA, "ada@example.com", {
          jiraAccountCheckedAt: new Date(NOW.getTime() - HOUR),
        }),
      ],
      { now: NOW, save }
    );
    expect(asked).toEqual([]);
    expect(saved).toEqual([]);
  });

  it("skips Data Center entirely and leaves the users unchecked", async () => {
    const { client, asked } = stubClient({}, "datacenter");
    const { saved, save } = saveSpy();
    await lookupJiraAccounts(client, [candidate(ADA, "ada@example.com")], {
      now: NOW,
      save,
    });
    expect(asked).toEqual([]);
    expect(saved).toEqual([]);
  });

  it("stops the run at the first failed lookup, logs once and leaves the rest unchecked", async () => {
    const CLEO = "00000000-0000-7000-8000-0000000000b3";
    const { client, asked } = stubClient({
      "ada@example.com": [
        { accountId: "acc-ada", emailAddress: "ada@example.com", active: true },
      ],
      "ben@example.com": new Error("503 Service Unavailable"),
      "cleo@example.com": [
        {
          accountId: "acc-cleo",
          emailAddress: "cleo@example.com",
          active: true,
        },
      ],
    });
    const { saved, save } = saveSpy();
    const linked = await lookupJiraAccounts(
      client,
      [
        candidate(ADA, "ada@example.com"),
        candidate(BEN, "ben@example.com"),
        candidate(CLEO, "cleo@example.com"),
      ],
      { now: NOW, save }
    );
    expect(asked).toEqual(["ada@example.com", "ben@example.com"]);
    expect(linked).toEqual(new Map([[ADA, "acc-ada"]]));
    expect(saved).toEqual([{ userId: ADA, accountId: "acc-ada", at: NOW }]);
    expect(console.error).toHaveBeenCalledOnce();
  });

  it("looks users up never-checked first, then oldest check, ties by id", async () => {
    const { client, asked } = stubClient({});
    const { save } = saveSpy();
    await lookupJiraAccounts(
      client,
      [
        candidate("c-new", "c-new@example.com", {
          jiraAccountCheckedAt: new Date(NOW.getTime() - 25 * HOUR),
        }),
        candidate("b-never", "b-never@example.com"),
        candidate("d-old", "d-old@example.com", {
          jiraAccountCheckedAt: new Date(NOW.getTime() - 72 * HOUR),
        }),
        candidate("a-never", "a-never@example.com"),
      ],
      { now: NOW, save }
    );
    expect(asked).toEqual([
      "a-never@example.com",
      "b-never@example.com",
      "d-old@example.com",
      "c-new@example.com",
    ]);
  });
});

describe("JiraClient user endpoints", () => {
  const cloud = new JiraClient({
    baseUrl: "https://acme.atlassian.net",
    flavor: "cloud",
    email: "bot@example.com",
    token: "secret-token",
  });
  const dataCenter = new JiraClient({
    baseUrl: "https://jira.example.com",
    flavor: "datacenter",
    email: null,
    token: "secret-token",
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(answer: () => Response) {
    const urls: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        urls.push(new URL(String(input)));
        return answer();
      })
    );
    return urls;
  }

  it("searches users by email on Cloud and keeps id, email and active", async () => {
    const urls = stubFetch(() =>
      Response.json([
        {
          accountId: "acc-ada",
          emailAddress: "ada@example.com",
          active: true,
          displayName: "Ada",
        },
        { accountId: "acc-hidden", active: true },
      ])
    );
    expect(await cloud.findUsersByEmail("ada@example.com")).toEqual([
      { accountId: "acc-ada", emailAddress: "ada@example.com", active: true },
      { accountId: "acc-hidden", active: true },
    ]);
    expect(urls[0]?.pathname).toBe("/rest/api/3/user/search");
    expect(urls[0]?.searchParams.get("query")).toBe("ada@example.com");
  });

  it("reads one user by account id, by username on Data Center", async () => {
    const urls = stubFetch(() =>
      Response.json({ accountId: "acc-ada", displayName: "Ada" })
    );
    expect(await cloud.getUser("acc-ada")).toEqual({
      accountId: "acc-ada",
      displayName: "Ada",
    });
    expect(urls[0]?.pathname).toBe("/rest/api/3/user");
    expect(urls[0]?.searchParams.get("accountId")).toBe("acc-ada");

    const dcUrls = stubFetch(() =>
      Response.json({ name: "ada", displayName: "Ada" })
    );
    expect(await dataCenter.getUser("ada")).toEqual({
      accountId: "ada",
      displayName: "Ada",
    });
    expect(dcUrls[0]?.pathname).toBe("/rest/api/2/user");
    expect(dcUrls[0]?.searchParams.get("username")).toBe("ada");
  });

  it("answers an unknown account with a 404 JiraError", async () => {
    stubFetch(() => new Response("{}", { status: 404 }));
    await expect(cloud.getUser("nobody")).rejects.toMatchObject({
      name: "JiraError",
      status: 404,
    });
  });
});

describe("verifyJiraAccount", () => {
  const connection = (baseUrl: string) => ({
    id: baseUrl,
    baseUrl,
    flavor: "cloud",
    email: "bot@example.com",
    apiToken: "token",
  });

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    state.connections = [];
  });

  function stubSites(status: Record<string, number>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        const code = status[url.origin] ?? 404;
        return code === 200
          ? Response.json({ accountId: "acc-ada", displayName: "Ada" })
          : new Response("{}", { status: code });
      })
    );
  }

  it("is notConnected without a Jira connection", async () => {
    expect(await verifyJiraAccount("acc-ada")).toBe("notConnected");
  });

  it("is found when any connection knows the account", async () => {
    state.connections = [
      connection("https://acme.atlassian.net"),
      connection("https://beta.atlassian.net"),
    ];
    stubSites({ "https://beta.atlassian.net": 200 });
    expect(await verifyJiraAccount("acc-ada")).toBe("found");
  });

  it("is unknown when every connection answers 404", async () => {
    state.connections = [connection("https://acme.atlassian.net")];
    stubSites({});
    expect(await verifyJiraAccount("acc-ada")).toBe("unknown");
  });

  it("is checkFailed when a connection could not answer", async () => {
    state.connections = [connection("https://acme.atlassian.net")];
    stubSites({ "https://acme.atlassian.net": 403 });
    expect(await verifyJiraAccount("acc-ada")).toBe("checkFailed");
  });
});
