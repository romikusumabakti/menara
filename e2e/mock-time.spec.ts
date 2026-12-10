import { expect, type Page, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The environment Mock time page in both modes, with the clock read STUBBED
// at /api/mock-time: a real read needs the backend's clock API (API mode) or
// SSH to its server (legacy mode), which the e2e app can't reach. The
// project, server and environment are real rows; an environment with a
// mock-time API URL is in API mode, one without it in legacy mode.

const SHOTS = process.env.MOCK_TIME_SHOTS_DIR;
const RUN = Date.now().toString(36);

const CLOCK = {
  now: "2026-12-24T09:30:00.000Z",
  mocked: true,
  frozen: false,
};

let seeded = 0;

async function seedEnvironment(page: Page, mockTimeApiUrl: string | null) {
  seeded += 1;
  const key = `MT${RUN.slice(-3)}${seeded}`.toUpperCase();
  const request = page.request;
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E mock time ${RUN} ${seeded}`, key } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E mock time server ${RUN} ${seeded}`,
        host: "192.0.2.70",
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
        host: "192.0.2.70:8080",
        url: "https://app.example.com/login",
        hasDatabase: false,
        backendServerId: serverId,
        backendServiceType: "docker",
        backendServiceName: "api",
        backendMockTimeApiUrl: mockTimeApiUrl,
        frontendServerId: serverId,
        frontendServiceType: "docker",
        frontendServiceName: "web",
      },
    },
  });
  expect(env.ok()).toBe(true);
  const body = (await env.json()) as { data: { slug: string } };
  return { key, slug: body.data.slug };
}

async function stubClock(page: Page) {
  await page.route("**/api/mock-time/get-clock-state**", (route) =>
    route.fulfill({ json: { success: true, data: CLOCK } })
  );
}

/** The page's cards that are not inside another card. */
function topCards(page: Page) {
  return page.locator(
    "main [data-slot=card]:not([data-slot=card] [data-slot=card])"
  );
}

for (const mode of ["api", "legacy"] as const) {
  test(`mock time renders Clock, Travel and Advanced cards (${mode})`, async ({
    page,
  }, testInfo) => {
    const { key, slug } = await seedEnvironment(
      page,
      mode === "api" ? "https://api.example.com/clock" : null
    );
    await stubClock(page);

    for (const locale of ["en", "id"] as const) {
      await page.goto(`/${locale}/${key}/${slug}/mock-time`);
      const cards = topCards(page);
      await expect(cards).toHaveCount(3);
      const [clock, travel, advanced] = [
        cards.nth(0),
        cards.nth(1),
        cards.nth(2),
      ];

      // Clock: title, mode badge and the actions in the card header.
      const action = clock.locator("[data-slot=card-action]");
      await expect(action.getByRole("button")).toHaveCount(2);
      // Travel: the date-time picker.
      await expect(travel.locator(`#mock-time-${mode}-date`)).toBeVisible();
      // Advanced: collapsed until opened.
      await expect(
        advanced.locator("[data-slot=collapsible-trigger]")
      ).toHaveAttribute("aria-expanded", "false");
      await expect(advanced.locator(`#${mode}-advance-amount`)).toHaveCount(0);

      if (locale === "en") {
        await expect(clock).toContainText("Clock state");
        await expect(clock).toContainText(
          mode === "api" ? "Backend API" : "Legacy (SSH)"
        );
        await expect(action).toContainText("Refresh");
        await expect(action).toContainText("Reset to real time");
        await expect(advanced).toContainText("Advanced options");
      }

      const notice = clock.locator("[data-slot=alert]");
      if (mode === "legacy") {
        // The legacy notice warns without reading as an error.
        await expect(notice).toBeVisible();
        await expect(notice).not.toHaveAttribute("data-variant", "destructive");
        await expect(notice).not.toHaveClass(/destructive/);
      } else {
        await expect(notice).toHaveCount(0);
      }

      if (SHOTS) {
        await page.screenshot({
          path: `${SHOTS}/${testInfo.project.name}-${mode}-${locale}.png`,
          fullPage: true,
        });
      }

      await advanced.locator("[data-slot=collapsible-trigger]").click();
      await expect(advanced.locator(`#${mode}-advance-amount`)).toBeVisible();
      await expect(
        page.locator("main [data-slot=card] [data-slot=card]")
      ).toHaveCount(0);
      if (mode === "api") {
        // Running clock: Advance waits for a freeze.
        await expect(advanced.locator("#api-advance-amount")).toBeDisabled();
      }

      if (SHOTS) {
        await page.mouse.move(0, 0);
        await advanced
          .locator("[data-slot=collapsible-content]")
          .scrollIntoViewIfNeeded();
        await page.screenshot({
          path: `${SHOTS}/${testInfo.project.name}-${mode}-${locale}-advanced.png`,
          fullPage: true,
        });
      }
    }
  });
}
