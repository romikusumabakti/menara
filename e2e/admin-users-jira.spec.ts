import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { type JiraStub, startJiraStub } from "./jira-stub";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// An admin links a person to their Jira account in Admin › Users: the id is
// checked against Jira (a local stub) before it is saved, an unknown id is
// refused with nothing saved, an empty field unlinks, and without a Jira
// connection a new id is refused.

const RUN = Date.now().toString(36);
const EMAIL = `jira-linkee-${RUN}@example.com`;
const NAME = `Jira Linkee ${RUN}`;
const KNOWN = "5f0c0ffee0ddba11ac0ffee1";

let stub: JiraStub;
let connectionId: string | undefined;
const sql = postgres(process.env.DATABASE_URL ?? "", { max: 1 });

test.beforeAll(async ({ browser, baseURL }) => {
  stub = await startJiraStub([{ accountId: KNOWN, displayName: "Linkee" }]);
  await sql`insert into users (id, name, email, email_verified)
    values (gen_random_uuid(), ${NAME}, ${EMAIL}, true)`;
  const context = await browser.newContext({
    baseURL,
    storageState: AUTH_FILE,
  });
  try {
    const created = await context.request.post(
      "/api/integrations/jira/create-jira-connection",
      {
        data: {
          data: {
            name: `E2E Jira ${RUN}`,
            baseUrl: stub.baseUrl,
            flavor: "cloud",
            email: "bot@example.com",
            apiToken: "e2e-jira-token",
          },
        },
      }
    );
    expect(created.ok()).toBe(true);
    const body = (await created.json()) as {
      success: boolean;
      data?: { id: string };
    };
    expect(body.success).toBe(true);
    connectionId = body.data?.id;
  } finally {
    await context.close();
  }
});

test.afterAll(async () => {
  if (connectionId) {
    await sql`delete from jira_connections where id = ${connectionId}`;
  }
  await sql`delete from users where email = ${EMAIL}`;
  await sql.end();
  await stub?.close();
});

const storedId = async () => {
  const [row] = await sql<{ jira_account_id: string | null }[]>`
    select jira_account_id from users where email = ${EMAIL}`;
  return row?.jira_account_id ?? null;
};

async function openJiraDialog(page: Page) {
  const row = page.getByRole("row").filter({ hasText: EMAIL });
  await row.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("menuitem", { name: "Jira account" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByText("Jira account", { exact: true })).toBeVisible();
  return dialog;
}

test("an admin links a person to a Jira account Jira knows", async ({
  page,
}) => {
  await page.goto("/en/admin/users");
  let dialog = await openJiraDialog(page);
  const field = dialog.getByLabel("Jira account ID");
  await expect(field).toHaveValue("");
  await expect(
    dialog.getByText("In Jira, open their profile", { exact: false })
  ).toBeVisible();

  // Unknown to Jira: refused, nothing saved.
  await field.fill("no-such-account");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(
    page.getByText("Jira has no account with this ID.")
  ).toBeVisible();
  expect(await storedId()).toBeNull();

  dialog = await openJiraDialog(page);
  await dialog.getByLabel("Jira account ID").fill(KNOWN);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Jira account updated")).toBeVisible();
  await expect.poll(storedId).toBe(KNOWN);
  expect(stub.calls).toContain(`GET /rest/api/3/user?accountId=${KNOWN}`);

  // The field shows the stored id; emptying it unlinks.
  await page.reload();
  dialog = await openJiraDialog(page);
  await expect(dialog.getByLabel("Jira account ID")).toHaveValue(KNOWN);
  await dialog.getByLabel("Jira account ID").fill("");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Jira account updated").first()).toBeVisible();
  await expect.poll(storedId).toBeNull();
});

test("without a Jira connection a new id is refused", async ({ page }) => {
  if (connectionId) {
    await sql`delete from jira_connections where id = ${connectionId}`;
    connectionId = undefined;
  }
  await page.goto("/en/admin/users");
  const dialog = await openJiraDialog(page);
  await dialog.getByLabel("Jira account ID").fill(KNOWN);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(
    page.getByText(
      "Connect Jira first: there is no Jira connection to check this ID against."
    )
  ).toBeVisible();
  expect(await storedId()).toBeNull();
});
