import { expect, type Page, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// Lists in each other thousands deep: the renderer runs out of stack on them or
// takes minutes, so the page around them has to stay usable.

const KEY = `N${Date.now().toString(36).slice(-5).toUpperCase()}`;
const NESTED = `${"- ".repeat(4_000)}deep`;

test.beforeAll(async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL,
    storageState: AUTH_FILE,
  });
  const post = async (path: string, data: object) => {
    const response = await context.request.post(path, { data });
    expect(response.ok()).toBe(true);
    return (await response.json()) as { success: boolean; data: never };
  };
  const project: { id: string } = (
    await post("/api/project-catalog/add-project", {
      data: { name: `E2E ${KEY}`, key: KEY },
    })
  ).data;
  for (const description of ["Plain", NESTED]) {
    const issue: { id: string } = (
      await post("/api/issues/create-issue", {
        data: { projectId: project.id, title: "Deep lists", description },
      })
    ).data;
    for (const body of [NESTED, "**Below it**"]) {
      await post("/api/issues/add-comment", { issueId: issue.id, body });
    }
  }
  await context.close();
});

async function open(page: Page, number: number) {
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  await page.goto(`/en/issues/key/${KEY}-${number}`);
  await expect(page.getByText("Below it").locator("visible=true")).toHaveCSS(
    "font-weight",
    "600"
  );
  return errors;
}

test("a comment nested too deep is shown as written", async ({ page }) => {
  const errors = await open(page, 1);
  await expect(page.getByText(NESTED, { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("a comment nested too deep is edited as written", async ({ page }) => {
  await open(page, 1);
  await page.getByRole("button", { name: "Comment actions" }).first().click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const box = page.locator("textarea").filter({ hasText: NESTED });
  await expect(box).toBeFocused();
  await box.fill("");
  await page.keyboard.type("Now short");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByText("Now short", { exact: true })).toBeVisible();
  await expect(page.getByText("(edited)")).toBeVisible();
});

test("a description nested too deep is edited as written", async ({ page }) => {
  await open(page, 2);
  const description = page
    .locator('[data-slot="issue-description"]')
    .getByRole("textbox");
  await expect(description).toHaveValue(NESTED);
  await description.fill("- short");
  const saved = page.waitForResponse(
    (r) => r.url().includes("/api/issues/") && r.request().method() === "POST"
  );
  await description.blur();
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await expect(
    page.locator('[data-slot="issue-description"]').getByRole("listitem")
  ).toHaveText("short");
});
