import { expect, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

test("creating an issue assigned to me updates the sidebar badge without a reload", async ({
  page,
}) => {
  const key = `E${Date.now().toString(36).slice(-6).toUpperCase()}`;

  await page.goto("/en/projects");
  // "Create project" is the empty state's button, when no other spec has
  // created a project yet.
  await page
    .getByRole("button", { name: /^(New|Create) project$/ })
    .first()
    .click();
  const projectDialog = page.getByRole("dialog");
  await projectDialog.getByLabel("Project name").fill(`E2E ${key}`);
  await projectDialog.getByLabel("Key").fill(key);
  await projectDialog.getByRole("button", { name: "Create project" }).click();
  await expect(projectDialog).toBeHidden();

  await page.goto(`/en/${key}/issues`);
  await expect(page.getByText(/assigned to you/)).toHaveCount(0);

  // Everything from here on must happen in the same document.
  await page.evaluate(() => {
    (window as unknown as { __noReload: boolean }).__noReload = true;
  });

  await page.getByRole("button", { name: "New issue" }).first().click();
  const issueDialog = page.getByRole("dialog", { name: "New issue" });
  await issueDialog.getByLabel("Title").fill("Assigned to me");
  // The dialog's Assignee chip (chip row since the New issue redesign).
  await issueDialog
    .getByRole("group", { name: "Properties" })
    .locator("button", { hasText: "Assignee" })
    .click();
  await page.getByRole("option", { name: /E2E Admin/ }).click();
  await issueDialog.getByRole("button", { name: "Create issue" }).click();

  // On a fresh database the global and the project badge both say 1.
  await expect(
    page.getByText("1 open issue assigned to you").first()
  ).toBeAttached();
  expect(
    await page.evaluate(
      () => (window as unknown as { __noReload?: boolean }).__noReload
    )
  ).toBe(true);
});
