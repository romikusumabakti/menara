import { expect, type Page, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

// The approval page and the pending list over a stubbed approvals API: what
// an agent's call shows its person, and Approve sending the decision. The
// store and the routes have their own suites (tests/approvals-*.test.ts).

const SHOTS = process.env.APPROVALS_SHOTS_DIR;
const ID = "0193a000-0000-7000-8000-000000000001";

test.use({ storageState: AUTH_FILE });

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([
    { name: "NEXT_LOCALE", value: "en", url: baseURL ?? "" },
  ]);
});

function approval(status: "pending" | "approved") {
  const now = Date.now();
  return {
    id: ID,
    status,
    actionId: "database.drop",
    summary: {
      titleKey: "actions.database.drop",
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
      decisions.push(request.postDataJSON());
      current = approval("approved");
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
  await expect(card.getByText("database.drop")).toBeVisible();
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
  const link = page.getByRole("link", { name: "database.drop" });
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
