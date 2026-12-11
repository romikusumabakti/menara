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
  // A project key is 2-10 characters (`projectKeySchema`): MT + 6 + 1.
  const key = `MT${RUN.slice(-6)}${seeded}`.toUpperCase();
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

async function stubClock(page: Page, clock: typeof CLOCK = CLOCK) {
  await page.unrouteAll();
  await page.route("**/api/mock-time/get-clock-state**", (route) =>
    route.fulfill({ json: { success: true, data: clock } })
  );
}

/** The page's cards that are not inside another card. */
function topCards(page: Page) {
  return page.locator(
    "main [data-slot=card]:not([data-slot=card] [data-slot=card])"
  );
}

for (const mode of ["api", "legacy"] as const) {
  test(`mock time renders one Clock card with Set date & time inside (${mode})`, async ({
    page,
  }, testInfo) => {
    // A laptop-height window: Travel (what QA use most) must not need a
    // scroll, the legacy notice above the card included.
    await page.setViewportSize({ width: 1440, height: 760 });
    const { key, slug } = await seedEnvironment(
      page,
      mode === "api" ? "https://api.example.com/clock" : null
    );
    const shot = async (name: string) => {
      if (!SHOTS) return;
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: `${SHOTS}/${testInfo.project.name}-${mode}-${name}.png`,
        fullPage: true,
      });
    };

    for (const locale of ["en", "id"] as const) {
      await stubClock(page);
      await page.goto(`/${locale}/${key}/${slug}/mock-time`);
      const cards = topCards(page);
      await expect(cards).toHaveCount(1);
      const clock = cards.nth(0);
      const target = clock.getByRole("region", {
        name: locale === "en" ? "Set date & time" : "Atur tanggal & waktu",
      });
      await expect(
        page.locator("main [data-slot=card] [data-slot=card]")
      ).toHaveCount(0);

      // Clock: Refresh and Reset (mocked) in the header, the step row or
      // Freeze under the status line.
      const action = clock.locator("[data-slot=card-action]");
      await expect(action.getByRole("button")).toHaveCount(2);
      await expect(target.locator(`#mock-time-${mode}-date`)).toBeVisible();
      // The hero clock: a 24-hour time (`16:30:04`, `16.30.04`) over its date
      // and zone (`Thu, Dec 24, 2026, GMT+7`, `Kam, 24 Des 2026, WIB`).
      await expect(clock.locator("[data-slot=clock-time]")).toHaveText(
        /^\d{2}[:.]\d{2}[:.]\d{2}$/
      );
      await expect(clock.locator("[data-slot=clock-date]")).toHaveText(
        /2026.*\S$/
      );
      // Measured on the loaded clock, not the skeleton.
      const travel = target.getByRole("button", {
        name: "Travel",
        exact: true,
      });
      await expect(travel).toBeInViewport({ ratio: 1 });
      // Set date & time comes before the step row or Freeze.
      const later =
        mode === "api"
          ? clock.getByRole("button", {
              name: locale === "en" ? "Freeze" : "Bekukan",
              exact: true,
            })
          : clock.locator("#legacy-advance-amount");
      const [travelBox, laterBox] = [
        await travel.boundingBox(),
        await later.boundingBox(),
      ];
      expect(travelBox?.y ?? 0).toBeLessThan(laterBox?.y ?? 0);
      // The header's action lines up with the cards' right edge.
      const docs = await page
        .getByRole("button", {
          name: locale === "en" ? "API docs" : "Dokumentasi API",
        })
        .boundingBox();
      const card = await clock.boundingBox();
      expect(
        Math.abs(
          (docs?.x ?? 0) +
            (docs?.width ?? 0) -
            (card?.x ?? 0) -
            (card?.width ?? 0)
        )
      ).toBeLessThan(1);

      if (locale === "en") {
        await expect(clock).toContainText("Clock");
        await expect(clock).toContainText(
          mode === "api" ? "via Backend API" : "via Legacy (SSH)"
        );
        await expect(action).toContainText("Refresh");
        await expect(action).toContainText("Reset to real time");
        await expect(target).toContainText("Set date & time");
      }

      if (mode === "api") {
        // Running clock: Freeze, no step row.
        await expect(clock.locator("#api-advance-amount")).toHaveCount(0);
        await expect(
          clock.getByRole("button", {
            name: locale === "en" ? "Freeze" : "Bekukan",
            exact: true,
          })
        ).toBeVisible();
      } else {
        await expect(clock.locator("#legacy-advance-amount")).toBeVisible();
      }

      const notice = page.locator("main [data-slot=alert]");
      if (mode === "legacy") {
        // The legacy notice sits above both cards: Step and Travel both
        // change the server clock and restart the backend.
        await expect(notice).toBeVisible();
        await expect(
          page.locator("main [data-slot=card] [data-slot=alert]")
        ).toHaveCount(0);
        await expect(notice).not.toHaveClass(/destructive/);
        // Titled, with the way out: set up the clock API in settings.
        await expect(notice.locator("[data-slot=alert-title]")).toBeVisible();
        await expect(
          notice.locator("[data-slot=alert-action] a")
        ).toHaveAttribute("href", new RegExp(`/${slug}/settings\\?tab=mail$`));
      } else {
        await expect(notice).toHaveCount(0);
      }
      await shot(locale);
    }

    if (mode === "api") {
      // Frozen clock: step row and Resume instead of Freeze.
      await stubClock(page, { ...CLOCK, frozen: true });
      await page.goto(`/en/${key}/${slug}/mock-time`);
      const clock = topCards(page).nth(0);
      await expect(clock.locator("#api-advance-amount")).toBeEnabled();
      await expect(clock.getByRole("button", { name: "Resume" })).toBeVisible();
      await shot("en-frozen");
      await page.goto(`/ar/${key}/${slug}/mock-time`);
      await expect(
        topCards(page).nth(0).locator("#api-advance-amount")
      ).toBeEnabled();
      await shot("ar-frozen");
    } else {
      // A server clock that reads real time still offers Reset (only Reset
      // turns NTP back on), worded as an NTP resync and not red.
      await stubClock(page, {
        ...CLOCK,
        now: new Date().toISOString(),
        mocked: false,
      });
      await page.goto(`/en/${key}/${slug}/mock-time`);
      const clock = topCards(page).nth(0);
      await expect(clock).toContainText("Real time");
      await expect(
        clock.getByRole("button", { name: "Resync with NTP" })
      ).not.toHaveClass(/(^|\s)text-destructive(\s|$)/);
      await shot("en-real");
      // Its confirm dialog is worded like the button.
      await clock.getByRole("button", { name: "Resync with NTP" }).click();
      const confirm = page.getByRole("alertdialog");
      await expect(confirm.getByRole("heading")).toHaveText("Resync with NTP");
      await expect(
        confirm.getByRole("button", { name: "Resync with NTP" })
      ).toBeVisible();
      await confirm.getByRole("button", { name: "Cancel" }).click();
    }
  });
}

test("API docs open at the top, with the header in view", async ({
  page,
}, testInfo) => {
  const { key, slug } = await seedEnvironment(page, null);
  await stubClock(page);
  await page.goto(`/en/${key}/${slug}/mock-time`);
  const trigger = page.getByRole("button", { name: "API docs" });

  // Mouse and keyboard: opening must not focus the first copy button deep
  // in the docs, which scrolled them down.
  for (const open of ["click", "keyboard"] as const) {
    if (open === "click") await trigger.click();
    else {
      await trigger.focus();
      await page.keyboard.press("Enter");
    }
    const sheet = page.getByRole("dialog", { name: "Time Mocking API" });
    await expect(sheet).toBeVisible();
    // The title shows once, in the header, not again as the doc's H1.
    await expect(
      sheet.getByText("Time Mocking API", { exact: true })
    ).toHaveCount(1);
    // Give a late focus or scroll a chance to land before reading it.
    await page.waitForTimeout(300);
    const scrolled = await sheet.evaluate((el) =>
      Math.max(
        el.scrollTop,
        ...[...el.querySelectorAll("*")].map((child) => child.scrollTop)
      )
    );
    expect(scrolled).toBe(0);
    // The docs region takes focus, so the keyboard scrolls it at once.
    const body = sheet.locator("[data-slot=sheet-body]");
    await expect(body).toBeFocused();
    if (SHOTS && open === "click") {
      await page.screenshot({
        path: `${SHOTS}/${testInfo.project.name}-docs.png`,
      });
    }
    // Scrolling the docs keeps the title and Close in view.
    await body.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(
      sheet.getByRole("heading", { level: 2 }).first()
    ).toBeInViewport();
    await expect(sheet.getByRole("button", { name: "Close" })).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
  }
});
