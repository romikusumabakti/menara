import {
  type APIRequestContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { AUTH_FILE, expectNoPageScroll } from "./support";

test.use({ storageState: AUTH_FILE, viewport: { width: 1280, height: 800 } });

// An environment on a placeholder server (nothing connects to it) with
// variables whose names and values are long.
async function seed(request: APIRequestContext, key: string, count = 30) {
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E Vars ${key}`, key } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E vars server ${key}`,
        host: "192.0.2.11",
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
        host: "192.0.2.11:8080",
        url: "https://app.example.com/login",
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
  const { data } = (await env.json()) as {
    data: { id: string; slug: string };
  };
  for (let i = 0; i < count; i++) {
    const name = `A_RATHER_LONG_VARIABLE_NAME_FOR_TESTING_${i}`;
    const put = await request.put(
      `/api/environments/${data.id}/variables/${name}`,
      {
        data: {
          kind: "plain",
          value: `https://example.com/${"x".repeat(110)}`,
        },
      }
    );
    expect(put.ok()).toBe(true);
  }
  return data.slug;
}

test("every variable's actions are on screen without scrolling sideways", async ({
  page,
}) => {
  const key = `VT${Date.now().toString(36).slice(-4).toUpperCase()}`;
  const slug = await seed(page.request, key);
  await page.goto(`/en/${key}/${slug}/settings?tab=variables`);
  const table = page.getByRole("table");
  // Bounded, so only the rows in view are rendered (virtualized).
  await expect(table.getByRole("row").nth(5)).toBeVisible();

  await page.locator('[data-slot="table-container"]').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const lastActions = table.getByRole("row").last().getByRole("button").last();
  await expect(lastActions).toBeVisible();
  const box = await lastActions.boundingBox();
  expect(box).not.toBeNull();
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(1280);
  // No horizontal scroll inside the table's wrapper.
  const overflow = await page.evaluate(() => {
    const el = document.querySelector('[data-slot="table-container"]');
    return el ? el.scrollWidth - el.clientWidth : -1;
  });
  expect(overflow).toBeLessThanOrEqual(0);
});

type Rgb = [number, number, number];

/**
 * Reads the on-screen color at each page point (CSS px) from a real
 * screenshot, decoded in the page, so the check sees what is painted —
 * compositing, transitions and overlap included — the same way in every
 * browser.
 */
async function pixels(
  page: Page,
  points: { x: number; y: number }[]
): Promise<Rgb[]> {
  const png = await page.screenshot({ scale: "css" });
  return page.evaluate(
    async ({ data, points }) => {
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(
        new Blob([bytes], { type: "image/png" })
      );
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("no 2d context");
      ctx.drawImage(bitmap, 0, 0);
      return points.map(({ x, y }) => {
        const [r, g, b] = ctx.getImageData(
          Math.round(x),
          Math.round(y),
          1,
          1
        ).data;
        return [r, g, b] as [number, number, number];
      });
    },
    { data: png.toString("base64"), points }
  );
}

const sameColor = (a: Rgb, b: Rgb) =>
  a.every((channel, i) => Math.abs(channel - (b[i] ?? 0)) <= 1);

async function box(locator: Locator) {
  const b = await locator.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

test("hovering a row colors the pinned actions cell", async ({ page }) => {
  const key = `VH${Date.now().toString(36).slice(-4).toUpperCase()}`;
  const slug = await seed(page.request, key);
  await page.goto(`/en/${key}/${slug}/settings?tab=variables`);
  const table = page.getByRole("table");
  // Bounded, so only the rows in view are rendered (virtualized).
  await expect(table.getByRole("row").nth(5)).toBeVisible();
  // Keep the mouse off the table until the hover under test.
  await page.mouse.move(0, 0);

  const row = table.getByRole("row").nth(3);
  const nameCell = row.getByRole("cell").first();
  const actionsCell = row.getByRole("cell").last();
  const name = await box(nameCell);
  const actions = await box(actionsCell);
  // Empty padding in a plain cell (the row's visible color) and in the
  // pinned cell (before its button), both clear of the bottom border.
  const rowPoint = { x: name.x + name.width - 4, y: name.y + 4 };
  const pinnedPoint = { x: actions.x + 4, y: actions.y + 4 };

  const [restRow] = await pixels(page, [rowPoint]);
  await nameCell.hover();
  await expect
    .poll(async () => {
      const [rowColor, pinnedColor] = await pixels(page, [
        rowPoint,
        pinnedPoint,
      ]);
      return (
        !!rowColor &&
        !!pinnedColor &&
        !!restRow &&
        // The hover tint is on, and the pinned cell shows the same color.
        !sameColor(rowColor, restRow) &&
        sameColor(rowColor, pinnedColor)
      );
    })
    .toBe(true);
});

test("scrolled content never shows through the pinned actions cell", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const key = `VS${Date.now().toString(36).slice(-4).toUpperCase()}`;
  const slug = await seed(page.request, key);
  await page.goto(`/en/${key}/${slug}/settings?tab=variables`);
  const table = page.getByRole("table");
  await expect(table.getByRole("row")).toHaveCount(31);
  await page.mouse.move(0, 0);

  const container = page.locator('[data-slot="table-container"]');
  await container.evaluate((el) => {
    el.scrollLeft = 120;
  });
  // The first variable: on screen without scrolling the page.
  const actionsCell = table.getByRole("row").nth(1).getByRole("cell").last();
  const actions = await box(actionsCell);
  const scroller = await box(container);
  // A strip of the pinned cell's padding, top to bottom (border excluded).
  const strip: { x: number; y: number }[] = [];
  for (let x = actions.x + 1; x <= actions.x + 8; x += 1) {
    for (let y = actions.y + 3; y <= actions.y + actions.height - 3; y += 1) {
      strip.push({ x, y });
    }
  }
  // Another row cell really lies under the pinned cell here.
  const under = await actionsCell.evaluate(
    (cell, { x, y }) =>
      document
        .elementsFromPoint(x, y)
        .some((el) => el.tagName === "TD" && el !== cell),
    { x: actions.x + 4, y: actions.y + actions.height / 2 }
  );
  expect(under).toBe(true);

  const rowPoint = { x: scroller.x + 8, y: actions.y + 3 };
  const stripMatchesRow = async () => {
    const [rowColor, ...stripColors] = await pixels(page, [rowPoint, ...strip]);
    return {
      rowColor,
      matches:
        !!rowColor && stripColors.every((color) => sameColor(color, rowColor)),
    };
  };
  // At rest the strip is the plain row color, not the text scrolled under it.
  const rest = await stripMatchesRow();
  expect(rest.matches).toBe(true);
  // Hovered (inside the visible part of the row: `hover()` would scroll it),
  // the strip takes the row's hover tint.
  await page.mouse.move(scroller.x + 100, actions.y + 24);
  await expect
    .poll(async () => {
      const { rowColor, matches } = await stripMatchesRow();
      return (
        matches &&
        !!rowColor &&
        !!rest.rowColor &&
        !sameColor(rowColor, rest.rowColor)
      );
    })
    .toBe(true);
});

test("Variables: only the table scrolls; General keeps page scroll", async ({
  page,
}) => {
  const key = `VB${Date.now().toString(36).slice(-4).toUpperCase()}`;
  const slug = await seed(page.request, key, 60);
  await page.goto(`/en/${key}/${slug}/settings?tab=variables`);
  const table = page.getByRole("table");
  await expect(table).toBeVisible();
  await expectNoPageScroll(page);

  // The table's own region scrolls, and the pinned actions stay on screen.
  const region = page.locator('[data-slot="table-container"]');
  const scrolls = await region.evaluate(
    (el) => el.scrollHeight - el.clientHeight
  );
  expect(scrolls).toBeGreaterThan(100);
  await region.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expectNoPageScroll(page);
  const lastActions = table.getByRole("row").last().getByRole("button").last();
  await expect(lastActions).toBeVisible();
  const box = await lastActions.boundingBox();
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(1280);

  // Forms keep normal page scroll: a short viewport makes General overflow.
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.goto(`/en/${key}/${slug}/settings`);
  await expect(page.getByRole("tab", { name: "General" })).toBeVisible();
  const overflow = await page
    .locator("#main-content")
    .evaluate((main) => main.scrollHeight - main.clientHeight);
  expect(overflow).toBeGreaterThan(50);
});
