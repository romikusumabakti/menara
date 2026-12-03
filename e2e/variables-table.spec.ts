import { type APIRequestContext, expect, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE, viewport: { width: 1280, height: 800 } });

// An environment on a placeholder server (nothing connects to it) with
// variables whose names and values are long.
async function seed(request: APIRequestContext, key: string) {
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
  for (let i = 0; i < 30; i++) {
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
  await expect(table.getByRole("row")).toHaveCount(31);
  await expect(page.getByText("Rows per page")).toHaveCount(0);

  const lastActions = table.getByRole("row").last().getByRole("button").last();
  await lastActions.scrollIntoViewIfNeeded();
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
