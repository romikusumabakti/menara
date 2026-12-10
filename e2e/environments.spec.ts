import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

const APP_URL = "https://app.example.com/login";

// A project with one environment bound to a placeholder server; nothing here
// connects to it. Each test seeds its own project (keys are unique).
async function seedEnvironment(
  request: APIRequestContext,
  key: string,
  extra: { name?: string; kind?: string; url?: string }[] = [{}]
) {
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E Env ${key}`, key } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;

  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E server ${key}`,
        host: "192.0.2.10",
        username: "ops",
        password: "secret",
      },
    },
  });
  expect(server.ok()).toBe(true);
  const serverId = ((await server.json()) as { data: { id: string } }).data.id;

  let slug = "";
  for (const { name = "Staging", kind, url = APP_URL } of extra) {
    const env = await request.post("/api/environments/create-environment", {
      data: {
        data: {
          projectId,
          name,
          kind,
          host: "192.0.2.10:8080",
          url,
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
    const body = (await env.json()) as {
      success: boolean;
      data: { slug: string };
    };
    expect(body.success).toBe(true);
    slug = body.data.slug;
  }
  return { slug };
}

// The overview row is a stretched link: the env name's link covers the whole
// row, with the URL icon layered above it.
function overviewRow(page: Page, key: string) {
  return page
    .locator(`a[href$="/${key}/staging"]`)
    .locator("xpath=ancestor::li[1]");
}

test("an environment row opens the environment, by name or empty row space", async ({
  page,
}) => {
  const key = "EROW";
  const { slug } = await seedEnvironment(page.request, key);

  await page.goto("/en/projects");
  const row = overviewRow(page, key);
  await row.getByRole("link", { name: "Staging", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/en/${key}/${slug}$`));

  // Empty space at the row's far end (beside the chevron) is the same link.
  await page.goto("/en/projects");
  const box = await overviewRow(page, key).boundingBox();
  if (!box) throw new Error("environment row not rendered");
  await page.mouse.click(box.x + box.width - 40, box.y + box.height / 2);
  await expect(page).toHaveURL(new RegExp(`/en/${key}/${slug}$`));
});

for (const surface of ["projects", "project"] as const) {
  test(`the host link opens a new tab and leaves the ${surface} page where it is`, async ({
    page,
  }) => {
    const key = surface === "projects" ? "EURL" : "EUR2";
    const { slug } = await seedEnvironment(page.request, key);

    await page.goto(surface === "projects" ? "/en/projects" : `/en/${key}`);
    const row = overviewRow(page, key);
    const link = row.getByRole("link", {
      name: `Open ${APP_URL} in a new tab`,
    });
    await expect(link).toHaveCount(1);
    await expect(link).toHaveText("app.example.com");
    await expect(link).toHaveAttribute("href", APP_URL);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", /\bnoopener\b/);
    await expect(link.locator("svg[aria-hidden=true]")).toHaveCount(1);
    // No separate leading icon button.
    await expect(
      row.getByRole("link", { name: /Open .* in a new tab/ })
    ).toHaveCount(1);

    const before = page.url();
    const popupPromise = page.context().waitForEvent("page");
    await link.click();
    const popup = await popupPromise;
    await popup.close();
    expect(page.url()).toBe(before);

    // Clicking the row away from the host link still opens the environment.
    const box = await row.boundingBox();
    if (!box) throw new Error("environment row not rendered");
    await page.mouse.click(box.x + box.width - 40, box.y + box.height / 2);
    await expect(page).toHaveURL(new RegExp(`/en/${key}/${slug}$`));
  });
}

test("an environment without a URL shows no host link", async ({ page }) => {
  const key = "ENOU";
  await seedEnvironment(page.request, key, [{ url: "" }]);
  await page.goto("/en/projects");
  await expect(overviewRow(page, key)).toBeVisible();
  await expect(
    overviewRow(page, key).getByRole("link", { name: /in a new tab/ })
  ).toHaveCount(0);
});

test("hovering the activity text explains it in a tooltip", async ({
  page,
}) => {
  const key = "EACT";
  await seedEnvironment(page.request, key);
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto("/en/projects");
  await overviewRow(page, key).getByText("No runs yet").hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(
    "No runs yet"
  );
});

// Alphabetical order would be Alpha, Beta, Zulu; kind order is dev, release, prod.
test("project page lists environments as rows in kind order", async ({
  page,
}) => {
  const key = "EKND";
  const host = "alpha-environment.example.com";
  await seedEnvironment(page.request, key, [
    { name: "Alpha Live", kind: "prod", url: `https://${host}/` },
    { name: "Beta Test", kind: "release", url: `https://${host}/` },
    { name: "Zulu Build", kind: "dev", url: `https://${host}/` },
  ]);
  const names = ["Zulu Build", "Beta Test", "Alpha Live"];

  await page.setViewportSize({ width: 1254, height: 800 });
  await page.goto(`/en/${key}`);
  const rows = page.locator("main li");
  await expect(rows).toHaveCount(3);
  for (const [i, name] of names.entries())
    await expect(rows.nth(i)).toContainText(name);

  // Same order as the Projects page lists this project.
  await page.goto("/en/projects");
  await expect(page.locator(`li:has(a[href*="/${key}/"])`)).toHaveText(
    names.map((n) => new RegExp(n))
  );

  // The host is not cut off at 1254 px.
  await page.goto(`/en/${key}`);
  const hostEl = page.getByText(host, { exact: true }).first();
  await expect(hostEl).toBeVisible();
  const clipped = await hostEl.evaluate(
    (el) => el.scrollWidth > el.clientWidth
  );
  expect(clipped).toBe(false);
});

test("a long environment list on the project page scrolls with the page", async ({
  page,
}) => {
  const key = "ELNG";
  await seedEnvironment(
    page.request,
    key,
    Array.from({ length: 20 }, (_, i) => ({
      name: `Env ${String(i + 1).padStart(2, "0")}`,
    }))
  );

  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto(`/en/${key}`);
  const rows = page.locator("main li");
  await expect(rows).toHaveCount(20);
  const last = rows.last();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  // The page's own scroll container moved (not a clipped inner box).
  const scrollTop = await page
    .locator("main.overflow-y-auto")
    .evaluate((el) => el.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);

  // The card is not clipped: it is as tall as all its rows.
  const card = page.locator("main [data-slot=card]");
  const cardHeight = (await card.boundingBox())?.height ?? 0;
  const rowsHeight = await rows.evaluateAll((els) =>
    els.reduce((sum, el) => sum + el.getBoundingClientRect().height, 0)
  );
  expect(cardHeight).toBeGreaterThanOrEqual(rowsHeight);
});
