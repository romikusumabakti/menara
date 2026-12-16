import { expect, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

const RUN = Math.random().toString(36).slice(2, 6);
const KEY = `FV${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;
const ENV_NAME = `Fav ${RUN}`;

let envPath = "";

test.beforeAll(async ({ request }) => {
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E Favorites ${RUN}`, key: KEY } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E favorites server ${RUN}`,
        host: "192.0.2.51",
        username: "ops",
        password: "secret",
      },
    },
  });
  expect(server.ok()).toBe(true);
  const serverId = ((await server.json()) as { data: { id: string } }).data.id;
  const env = await request.post("/api/environments/create-environment", {
    data: {
      data: {
        projectId,
        name: ENV_NAME,
        host: "192.0.2.51:8080",
        url: "https://favorites.example.com",
        dbServerId: serverId,
        dbServiceType: "docker",
        dbServiceName: "db",
        dbType: "postgres",
        dbName: "app",
        dbBackupPath: "/backups",
        backendServerId: serverId,
        backendServiceType: "docker",
        backendServiceName: "api",
        frontendServerId: serverId,
        frontendServiceType: "docker",
        frontendServiceName: "web",
      },
    },
  });
  expect(env.ok()).toBe(true);
  const body = (await env.json()) as { data: { id: string; slug: string } };
  envPath = `/en/${KEY}/${body.data.slug}`;
});

// Leave no star behind: the other specs share this user.
test.afterEach(async ({ page }) => {
  await page.goto(`/en/${KEY}`);
  const remove = page
    .locator("main")
    .getByRole("button", { name: "Remove from favorites", pressed: true });
  while ((await remove.count()) > 0) {
    await remove.first().click();
    await expect(remove).toHaveCount(0);
  }
});

const sidebarFavorites = (page: import("@playwright/test").Page) =>
  page.locator("[data-sidebar=group]").filter({
    has: page.locator("[data-sidebar=group-label]", {
      hasText: /^Favorites$/,
    }),
  });

test("a starred environment shows in the sidebar and Ctrl K, and unstars from the sidebar", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}`);
  const star = page
    .locator("main li", { hasText: ENV_NAME })
    .getByRole("button", { name: "Add to favorites" });
  await star.click();
  await expect(
    page
      .locator("main li", { hasText: ENV_NAME })
      .getByRole("button", { name: "Remove from favorites" })
  ).toHaveAttribute("aria-pressed", "true");

  // Sidebar: env name plus the project key, linking to the dashboard.
  const group = sidebarFavorites(page);
  await expect(group).toBeVisible();
  const item = group.getByRole("link", { name: new RegExp(ENV_NAME) });
  await expect(item).toContainText(KEY);
  await expect(item).toHaveAttribute("href", new RegExp(`/${KEY}/`));

  // Ctrl K: Favorites is the first group, and picking it opens the env.
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator("[cmdk-group]").first()).toContainText(
    "Favorites"
  );
  await dialog.locator("[cmdk-group]").first().getByText(ENV_NAME).click();
  await expect(page).toHaveURL(new RegExp(`${envPath}$`));

  // Unstar from the sidebar's hover action: the group disappears.
  await item.hover();
  await group.getByRole("button", { name: "Remove from favorites" }).click();
  await expect(group).toHaveCount(0);
});

test("the environment menu in the header stars the active environment", async ({
  page,
}) => {
  await page.goto(envPath);
  await page.getByRole("combobox", { name: /Switch environment/ }).click();
  await page.getByRole("option", { name: "Add to favorites" }).click();
  await expect(sidebarFavorites(page)).toContainText(ENV_NAME);

  await page.getByRole("combobox", { name: /Switch environment/ }).click();
  await page.getByRole("option", { name: "Remove from favorites" }).click();
  await expect(sidebarFavorites(page)).toHaveCount(0);
});

test("the star is reachable by keyboard and toggles with Space", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}`);
  const row = page.locator("main li", { hasText: ENV_NAME });
  const star = row.getByRole("button", { name: "Add to favorites" });
  await star.focus();
  await expect(star).toBeVisible();
  await expect(star).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Space");
  const starred = row.getByRole("button", { name: "Remove from favorites" });
  await expect(starred).toHaveAttribute("aria-pressed", "true");
  await starred.focus();
  await page.keyboard.press("Space");
  await expect(
    row.getByRole("button", { name: "Add to favorites" })
  ).toHaveAttribute("aria-pressed", "false");
});
