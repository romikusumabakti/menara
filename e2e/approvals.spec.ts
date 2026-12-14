import { expect, type Page, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

// The approval flow end to end over a stubbed approvals API (no MCP client
// or model needed): what an agent's call shows its person (the action's
// localized title, the client, the environment, why it waits), Approve and
// Deny sending the decision, and the list emptying once nothing waits. The
// store and the routes have their own suites (tests/approvals-*.test.ts).

const SHOTS = process.env.APPROVALS_SHOTS_DIR;
const ID = "0193a000-0000-7000-8000-000000000001";

test.use({ storageState: AUTH_FILE });

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([
    { name: "NEXT_LOCALE", value: "en", url: baseURL ?? "" },
  ]);
});

type Status = "pending" | "approved" | "denied";

function approval(status: Status, overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: ID,
    status,
    actionId: "databases.drop",
    summary: {
      titleKey: "actions.databases.drop",
      params: { database: "acme_app" },
      target: "acme_app",
    },
    reasons: ["irreversible", "demo"],
    strong: false,
    channel: "mcp",
    clientName: "ACME Agent",
    conversationId: null,
    environment: { id: "e1", name: "ACME demo", kind: "demo" },
    createdAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 9 * 60_000).toISOString(),
    decidedAt: status === "pending" ? null : new Date(now).toISOString(),
    consumedAt: null,
    ...overrides,
  };
}

/** Stubs the approvals API; returns the decisions it received. */
async function stubApprovals(
  page: Page,
  overrides: Record<string, unknown> = {}
) {
  const decisions: unknown[] = [];
  let current = approval("pending", overrides);
  await page.route("**/api/approvals**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.endsWith("/decide")) {
      const body = request.postDataJSON() as { decision: string };
      decisions.push(body);
      current = approval(
        body.decision === "deny" ? "denied" : "approved",
        overrides
      );
      return route.fulfill({ json: current });
    }
    if (path === "/api/approvals") {
      return route.fulfill({
        json: current.status === "pending" ? [current] : [],
      });
    }
    return route.fulfill({ json: current });
  });
  return decisions;
}

test("the approval page shows the call and records Approve", async ({
  page,
}, testInfo) => {
  const decisions = await stubApprovals(page);
  await page.goto(`/en/approvals/${ID}`);

  const card = page.locator("[data-slot=card]");
  await expect(card.getByText("Drop a database")).toBeVisible();
  await expect(card.getByText("ACME Agent")).toBeVisible();
  await expect(card.getByText("ACME demo")).toBeVisible();
  await expect(
    card.getByText("Removes or overwrites data for good")
  ).toBeVisible();
  await expect(card.getByText(/Expires in \d+:\d\d/)).toBeVisible();
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-approval-pending.png`,
      // Finite animations jump to their end state: the settled page.
      animations: "disabled",
    });
  }

  await card.getByRole("button", { name: "Approve" }).click();
  await expect(card.getByText("Approved", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Approve" })).toHaveCount(0);
  expect(decisions).toEqual([{ decision: "approve" }]);
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-approval-approved.png`,
      // Finite animations jump to their end state: the settled page.
      animations: "disabled",
    });
  }
});

test("the list shows pending approvals and links to each", async ({
  page,
}, testInfo) => {
  await stubApprovals(page);
  await page.goto("/en/approvals");
  await expect(
    page.getByRole("heading", { name: "Approvals", exact: true })
  ).toBeVisible();
  const link = page.getByRole("link", { name: "Drop a database" });
  await expect(link).toHaveAttribute("href", `/en/approvals/${ID}`);
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-approvals-list.png`,
      // Finite animations jump to their end state: the settled page.
      animations: "disabled",
    });
  }
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/en/approvals/${ID}$`));
});

test("Deny from the list's page ends the call and empties the list", async ({
  page,
}) => {
  const decisions = await stubApprovals(page);
  await page.goto("/en/approvals");
  await page.getByRole("link", { name: "Drop a database" }).click();
  await expect(page).toHaveURL(new RegExp(`/en/approvals/${ID}$`));

  const card = page.locator("[data-slot=card]");
  await expect(card.getByText("Changes a demo environment")).toBeVisible();
  await card.getByRole("button", { name: "Deny" }).click();
  await expect(card.getByText("Denied", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Deny" })).toHaveCount(0);
  expect(decisions).toEqual([{ decision: "deny" }]);

  await page.goto("/en/approvals");
  await expect(
    page.getByText("Nothing is waiting for your approval.")
  ).toBeVisible();
});

test("the approval page shows what will change: new values, a script's lines, secrets as changed", async ({
  page,
}, testInfo) => {
  const sql = "BEGIN;\nUPDATE accounts SET plan = 'pro' WHERE id = 7;\nCOMMIT;";
  await stubApprovals(page, {
    actionId: "dbClient.execute",
    summary: {
      titleKey: "actions.dbClient.execute",
      params: {
        sql,
        sourceBranch: "release/2.0",
        dbPassword: "[changed]",
        healthUrl: "[removed]",
      },
    },
    reasons: ["statement"],
  });
  await page.goto(`/en/approvals/${ID}`);

  const card = page.locator("[data-slot=card]");
  await expect(card.getByText("release/2.0")).toBeVisible();
  const script = card.locator("dd", { hasText: "UPDATE accounts" });
  await expect(script).toHaveCSS("white-space", "pre-wrap");
  // The script keeps its three lines (20px each), not one run-on line.
  const box = await script.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(58);
  await expect(card.locator("dd", { hasText: /^changed$/ })).toBeVisible();
  await expect(card.locator("dd", { hasText: /^removed$/ })).toBeVisible();
  await expect(card.getByText("[changed]")).toHaveCount(0);
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-approval-values.png`,
      animations: "disabled",
    });
  }
});

test("a strong-read grant states its 30 minutes, is approved, then revoked while active", async ({
  page,
}, testInfo) => {
  const now = Date.now();
  const base = {
    ...approval("pending"),
    actionId: "grant.strongReads",
    kind: "strongReads",
    summary: {
      titleKey: "approvals.grant.strongReads",
      params: { minutes: 30 },
    },
    reasons: ["strongRead"],
    strong: true,
    environment: null,
    revokedAt: null,
  };
  let current: Record<string, unknown> = base;
  const calls: string[] = [];
  await page.route("**/api/approvals**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.endsWith("/decide")) {
      calls.push("decide");
      current = {
        ...base,
        status: "approved",
        decidedAt: new Date(now).toISOString(),
        // Active for 30 minutes from the decision.
        expiresAt: new Date(now + 30 * 60_000).toISOString(),
      };
      return route.fulfill({ json: current });
    }
    if (request.method() === "POST" && path.endsWith("/revoke")) {
      calls.push("revoke");
      current = {
        ...current,
        status: "revoked",
        revokedAt: new Date().toISOString(),
      };
      return route.fulfill({ json: current });
    }
    return route.fulfill({ json: current });
  });
  await page.goto(`/en/approvals/${ID}`);

  const card = page.locator("[data-slot=card]");
  await expect(
    card.getByText("Allow reads that need a strong sign-in for 30 minutes")
  ).toBeVisible();
  await expect(
    card.getByText(
      /For 30 minutes after you approve, ACME Agent can read, as you, what needs a strong sign-in/
    )
  ).toBeVisible();
  await expect(
    card.getByText("Reads what needs a strong sign-in")
  ).toBeVisible();
  await expect(card.getByRole("button", { name: "Revoke" })).toHaveCount(0);

  await card.getByRole("button", { name: "Approve" }).click();
  await expect(card.getByText(/^Active, (30:00|29:\d\d) left$/)).toBeVisible();
  const revoke = card.getByRole("button", { name: "Revoke" });
  await expect(revoke).toBeVisible();
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-grant-active.png`,
      animations: "disabled",
    });
  }

  await revoke.click();
  await expect(card.getByText("Revoked", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Revoke" })).toHaveCount(0);
  expect(calls).toEqual(["decide", "revoke"]);
});

test("an agent's pending calls are approved together from one page", async ({
  page,
}) => {
  const ids = [1, 2, 3, 4].map(
    (n) => `0193a000-0000-7000-8000-00000000010${n}`
  );
  const [first, second, third, other] = ids as [string, string, string, string];
  const store = new Map<string, ReturnType<typeof approval>>();
  const seed = (id: string, clientName: string, target: string) =>
    store.set(
      id,
      approval("pending", {
        id,
        kind: "call",
        clientName,
        bindingKey: clientName,
        summary: {
          titleKey: "actions.databases.drop",
          params: { database: target },
          target,
        },
      })
    );
  seed(first, "ACME Agent", "acme_one");
  seed(second, "ACME Agent", "acme_two");
  seed(third, "ACME Agent", "acme_three");
  seed(other, "Other Agent", "other_app");
  const pending = () =>
    [...store.values()].filter((entry) => entry.status === "pending");

  // The approvals API over one in-memory store, as the routes behave: the
  // pending list, one approval, its agent's other pending calls, and a
  // batch decision.
  await page.route("**/api/approvals**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path === "/api/approvals/decide") {
      const body = request.postDataJSON() as {
        ids: string[];
        decision: string;
      };
      const decided = body.ids.map((id) => {
        const entry = store.get(id);
        if (!entry) throw new Error(`unknown approval ${id}`);
        const next = {
          ...entry,
          status: body.decision === "deny" ? "denied" : "approved",
          decidedAt: new Date().toISOString(),
        } as ReturnType<typeof approval>;
        store.set(id, next);
        return next;
      });
      return route.fulfill({ json: { decided, refused: [] } });
    }
    if (path === "/api/approvals") return route.fulfill({ json: pending() });
    const [, , , id, suffix] = path.split("/") as [
      string,
      string,
      string,
      string,
      string | undefined,
    ];
    const entry = store.get(id);
    if (!entry) return route.fulfill({ status: 404, json: {} });
    if (suffix === "related") {
      return route.fulfill({
        json: pending().filter(
          (candidate) =>
            candidate.id !== id &&
            (candidate as { bindingKey?: string }).bindingKey ===
              (entry as { bindingKey?: string }).bindingKey
        ),
      });
    }
    return route.fulfill({ json: entry });
  });

  await page.goto(`/en/approvals/${first}`);
  await expect(
    page.getByRole("button", { name: "Approve 3", exact: true })
  ).toBeVisible();
  await expect(page.getByText("other_app")).toHaveCount(0);

  await page.getByRole("button", { name: "Approve 3", exact: true }).click();
  await expect(page.getByText("3 calls approved")).toBeVisible();

  // The list holds only the other agent's call; the three are approved.
  await page.goto("/en/approvals");
  await expect(page.getByText("other_app")).toBeVisible();
  await expect(page.getByText("acme_one")).toHaveCount(0);
  for (const id of [first, second, third]) {
    const status = await page.evaluate(async (url) => {
      const response = await fetch(url);
      return ((await response.json()) as { status: string }).status;
    }, `/api/approvals/${id}`);
    expect(status).toBe("approved");
  }
});
