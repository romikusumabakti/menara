import { expect, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// Every nav group scrolls in the one sidebar-content area; only the header and
// the account footer stay fixed.

const RUN = Math.random().toString(36).slice(2, 6);
const KEY = `SB${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;

let envPath = "";

test.beforeAll(async ({ request }) => {
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E Sidebar ${RUN}`, key: KEY } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E sidebar server ${RUN}`,
        host: "192.0.2.50",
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
        name: "Staging",
        host: "192.0.2.50:8080",
        url: "https://staging.example.com",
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
  const body = (await env.json()) as { data: { slug: string } };
  envPath = `/en/${KEY}/${body.data.slug}`;
});

test("sidebar scrolls as one area", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 600 });
  await page.goto(envPath);

  const content = page.locator("[data-slot=sidebar-content]");
  const home = content.getByRole("link", { name: "Home", exact: true });
  const footer = page.locator("[data-slot=sidebar-footer]");
  await expect(home).toBeVisible();
  await expect(footer).toBeVisible();

  // Home sits inside the scroll area, so scrolling to the bottom moves it out
  // of view while the footer stays put.
  const scrolls = await content.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.scrollHeight > el.clientHeight;
  });
  expect(scrolls).toBe(true);
  await expect(home).not.toBeInViewport();
  await expect(footer).toBeInViewport();
});

test("collapsed sidebar still shows the Home tooltip", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 600 });
  await page.goto(envPath);
  await expect(page.locator("[data-slot=sidebar-content]")).toBeVisible();
  await page.keyboard.press("Control+b");
  await expect(page.locator("[data-slot=sidebar]")).toHaveAttribute(
    "data-state",
    "collapsed"
  );
  const home = page
    .locator("[data-slot=sidebar-content]")
    .getByRole("link", { name: "Home", exact: true });
  await home.hover();
  await expect(
    page.locator("[data-slot=tooltip-content]", { hasText: "Home" })
  ).toBeVisible();
});

test("opening an environment shows its open section in the sidebar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1254, height: 607 });
  await page.goto(envPath);
  const content = page.locator("[data-slot=sidebar-content]");
  const link = (name: string) =>
    content.getByRole("link", { name, exact: true });
  await expect(link("Dashboard")).toBeInViewport({ ratio: 1 });
  // The rest of its group too, not only the open item.
  await expect(link("Settings").last()).toBeInViewport({ ratio: 1 });

  // A click on an item in view leaves the sidebar where it is.
  const top = () => content.evaluate((el) => el.scrollTop);
  const before = await top();
  expect(before).toBeGreaterThan(0);
  await link("History").click();
  await expect(page).toHaveURL(/\/history$/);
  // Within a pixel: a row that arrives after the first reveal (Assistant) is
  // made up for by the browser's scroll anchoring, which can end 1 px short of
  // the end of the scroll range; the next reveal then closes it.
  expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);

  // Leaving the environment by another way brings the new item into view.
  await page.locator("[data-slot=sidebar-header] a").click();
  await expect(link("Home")).toBeInViewport({ ratio: 1 });
});

test("an environment opened from Projects shows its open section, each time", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1254, height: 607 });
  const content = page.locator("[data-slot=sidebar-content]");
  const link = (name: string) =>
    content.getByRole("link", { name, exact: true });
  await page.goto("/en/projects");
  // In-app navigation, where the router restores the scroll positions it saved
  // for every scrolled element, the sidebar too.
  for (const _ of [1, 2, 3]) {
    await page.locator(`#main-content a[href="${envPath}"]`).first().click();
    await expect(page).toHaveURL(new RegExp(`${envPath}$`));
    await expect(link("Dashboard")).toBeInViewport({ ratio: 1 });
    await expect(link("Settings").last()).toBeInViewport({ ratio: 1 });
    await content.evaluate((el) => {
      el.scrollTop = 0;
    });
    await link("Projects").click();
    await expect(page).toHaveURL(/\/projects$/);
    await expect(link("Projects")).toBeInViewport({ ratio: 1 });
  }
  // Back to the environment, whose sidebar was left at the top.
  await page.goBack();
  await expect(link("Dashboard")).toBeInViewport({ ratio: 1 });
});

test("no edge stays faded once the whole sidebar fits", async ({ page }) => {
  // Short enough to scroll an environment's sidebar past the 96px over which
  // the fade grows, tall enough for the sidebar of Home to fit.
  const short = { width: 1536, height: 640 };
  await page.setViewportSize(short);
  await page.goto(envPath);
  const content = page.locator("[data-slot=sidebar-content]");
  const fade = (edge: "t" | "b") =>
    content.evaluate(
      (el, name) => getComputedStyle(el).getPropertyValue(name),
      `--scroll-fade-${edge}`
    );
  const scrollToEnd = async () => {
    const top = await content.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    expect(top).toBeGreaterThan(96);
    await expect.poll(() => fade("t")).not.toBe("0px");
  };
  const expectNoFade = async () => {
    await expect
      .poll(() => content.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBe(0);
    await expect.poll(() => fade("t")).toBe("0px");
    // Chromium spells a finished animation's zero as a calc().
    await expect
      .poll(() => fade("b"))
      .toMatch(/^(0px|calc\(0% \+ \(0 \* .+\)\))$/);
  };

  // A taller window.
  await scrollToEnd();
  await page.setViewportSize({ width: 1536, height: 1100 });
  await expectNoFade();

  // Leaving the environment, whose groups go away.
  await page.setViewportSize(short);
  await scrollToEnd();
  await page.locator("[data-slot=sidebar-header] a").click();
  await expect(content.getByRole("link", { name: "Dashboard" })).toHaveCount(0);
  await expectNoFade();
});

test("the narrow-screen sidebar opens at the open section", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 607 });
  await page.goto(envPath);
  await page.locator("[data-slot=sidebar-trigger]").click();
  await expect(
    page
      .locator("[data-slot=sidebar-content]")
      .getByRole("link", { name: "Dashboard", exact: true })
  ).toBeInViewport({ ratio: 1 });
});
