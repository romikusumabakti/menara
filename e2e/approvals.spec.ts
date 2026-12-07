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

function approval(status: Status) {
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
  };
}

/** Stubs the approvals API; returns the decisions it received. */
async function stubApprovals(page: Page) {
  const decisions: unknown[] = [];
  let current = approval("pending");
  await page.route("**/api/approvals**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.endsWith("/decide")) {
      const body = request.postDataJSON() as { decision: string };
      decisions.push(body);
      current = approval(body.decision === "deny" ? "denied" : "approved");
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
