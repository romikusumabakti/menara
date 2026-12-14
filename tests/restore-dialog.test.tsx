// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// The restore dialog is its own confirmation: from a backup row it restores
// that file into the backup's database; from "another environment" it picks a
// source and a backup first. The target defaults to the backup's database.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";
const OTHER_ENV = "0197f3a0-1b2c-7def-8000-0123456789e2";
const THIRD_ENV = "0197f3a0-1b2c-7def-8000-0123456789e3";
const ENGINEER = "engineer" as const;

// Started runs show a toast (components/run-toasts.tsx); recorded here.
const runToasts = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@/components/run-toasts", () => ({
  useRunToast: () => runToasts.start,
  useEnvPath: () => "/ACME/dev",
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const api = vi.hoisted(() => ({
  getBackupList: vi.fn(),
  restoreDatabaseBackup: vi.fn(),
}));
vi.mock("@/web/api/backups", () => api);

import { ProjectRoleProvider } from "@/components/project-role";
import type { BackupEntry } from "@/lib/types";
import type { DatabaseEntry } from "@/web/api/databases";
import type {
  EnvironmentListItem,
  EnvironmentWithServers,
} from "@/web/api/environments";
import {
  RestoreDialog,
  restoreTarget,
} from "../web/routes/$locale/_app/-components/env/databases/restore-dialog";

const server = { id: "s1", name: "ACME 1", host: "192.0.2.10", port: 22 };
const dbService = {
  role: "db",
  serverId: "s1",
  server,
  serviceType: "docker",
  serviceName: "acme-postgres",
  dbType: "postgres",
  dbName: "demo_dev",
};
const backendService = {
  role: "backend",
  serverId: "s1",
  server,
  serviceType: "systemd",
  serviceName: "acme-backend",
};

const environmentWith = (services: object[]) =>
  ({
    id: ENV,
    name: "Sandbox",
    projectId: "p1",
    services,
  }) as unknown as EnvironmentWithServers;

const database = (name: string, isDefault = false): DatabaseEntry => ({
  name,
  isDefault,
  hasPreviousCopy: false,
  hasUnrecordedPreviousCopy: false,
});
const DATABASES = [database("demo_dev", true), database("portal_dev")];

const backup = (name: string, db: string | null): BackupEntry => ({
  name,
  size: 2_048,
  modifiedAt: "2026-12-01T08:00:00.000Z",
  note: null,
  createdBy: null,
  recorded: true,
  database: db,
  source: "user",
});

const SOURCES = [
  { id: OTHER_ENV, name: "Staging" },
  { id: THIRD_ENV, name: "Review" },
] as unknown as EnvironmentListItem[];

// Each source's backups: Staging has one of a database this environment
// lacks and one of a database it has; Review has one.
const SOURCE_BACKUPS: Record<string, BackupEntry[]> = {
  [OTHER_ENV]: [
    backup("staging_dev_2026-12-02.sql", "staging_dev"),
    backup("portal_dev_2026-12-03.sql", "portal_dev"),
  ],
  [THIRD_ENV]: [backup("review_dev_2026-12-04.sql", "review_dev")],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const onOpenChange = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  api.restoreDatabaseBackup.mockResolvedValue({ runId: "run-1" });
  api.getBackupList.mockImplementation(async (id: string) => ({
    success: true,
    data: SOURCE_BACKUPS[id] ?? [],
  }));
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("element not found");
  await act(async () => (el as HTMLElement).click());
  await settle();
}

const byText = (selector: string, text: string) =>
  [...document.querySelectorAll(selector)].find((el) =>
    el.textContent?.includes(text)
  );
const restoreButton = () =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === messages.restoreDb.restore
  );
const pickerText = () =>
  document.querySelector("#restore-database-picker")?.textContent ?? "";

async function render({
  services = [dbService],
  rowBackup,
  databases = DATABASES,
}: {
  services?: object[];
  rowBackup?: BackupEntry;
  databases?: DatabaseEntry[];
}) {
  if (!root) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  await act(async () => {
    root?.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ProjectRoleProvider role={ENGINEER}>
          <RestoreDialog
            environment={environmentWith(services)}
            databases={databases}
            sourceEnvironments={SOURCES}
            open
            onOpenChange={onOpenChange}
            backup={rowBackup}
          />
        </ProjectRoleProvider>
      </IntlProvider>
    );
  });
  await settle();
}

describe("RestoreDialog", () => {
  it("row backup preselects its own database", async () => {
    await render({
      rowBackup: backup("portal_dev_2026-12-01.sql", "portal_dev"),
    });
    expect(pickerText()).toContain("portal_dev");
    expect(document.querySelector("#restore-backup-picker")).toBeNull();
    expect(document.querySelector("#restore-source-picker")).toBeNull();
    expect(document.body.textContent).toContain(
      "portal_dev_2026-12-01.sql → portal_dev on Sandbox"
    );
  });

  it("an unrecorded file preselects the database its name starts with", async () => {
    await render({
      rowBackup: backup("portal_dev_2026-12-01T08-00-00-000Z.sql.gz", null),
    });
    expect(pickerText()).toContain("portal_dev");
    expect(restoreButton()?.disabled).toBe(false);
  });

  it("an unmatched file leaves the target empty when there are several databases", async () => {
    await render({ rowBackup: backup("mystery_dump.sql.gz", null) });
    expect(pickerText()).toContain(messages.restoreDb.selectDatabase);
    expect(restoreButton()?.disabled).toBe(true);
  });

  it("an unmatched file targets the only database", async () => {
    await render({
      rowBackup: backup("mystery_dump.sql.gz", null),
      databases: [database("demo_dev", true)],
    });
    expect(pickerText()).toContain("demo_dev");
    expect(restoreButton()?.disabled).toBe(false);
  });

  it("reopening with another backup starts from that backup's target", async () => {
    await render({
      rowBackup: backup("portal_dev_2026-12-01.sql", "portal_dev"),
    });
    expect(pickerText()).toContain("portal_dev");
    // Another row's Restore before the form unmounted.
    await render({ rowBackup: backup("demo_dev_2026-12-01.sql", "demo_dev") });
    expect(pickerText()).toContain("demo_dev");
    expect(pickerText()).not.toContain("portal_dev");
    expect(document.body.textContent).toContain(
      "demo_dev_2026-12-01.sql → demo_dev on Sandbox"
    );
  });

  it("unknown backup database leaves the target empty", async () => {
    await render({ rowBackup: backup("gone_db_2026-12-01.sql", "gone_db") });
    expect(pickerText()).toContain(messages.restoreDb.selectDatabase);
    expect(restoreButton()?.disabled).toBe(true);
  });

  it("preselects the first other environment and loads its backups", async () => {
    await render({});
    expect(
      document.querySelector("#restore-source-picker")?.textContent
    ).toContain("Staging");
    expect(api.getBackupList).toHaveBeenCalledTimes(1);
    expect(api.getBackupList).toHaveBeenCalledWith(OTHER_ENV);
    await click(document.querySelector("#restore-source-picker"));
    const sources = [...document.querySelectorAll('[role="option"]')].map(
      (o) => o.textContent
    );
    expect(sources).toEqual(["Staging", "Review"]);
    await click(byText('[role="option"]', "Staging"));
    await click(document.querySelector("#restore-backup-picker"));
    expect(
      byText('[role="option"]', "staging_dev_2026-12-02.sql")
    ).toBeTruthy();
  });

  it("another environment's backup of a database this one lacks targets the default", async () => {
    await render({});
    await click(document.querySelector("#restore-backup-picker"));
    await click(byText('[role="option"]', "staging_dev_2026-12-02.sql"));
    expect(pickerText()).toContain("demo_dev");
    expect(restoreButton()?.disabled).toBe(false);
  });

  it("another environment's backup of a database this one has targets it", async () => {
    await render({});
    await click(document.querySelector("#restore-backup-picker"));
    await click(byText('[role="option"]', "portal_dev_2026-12-03.sql"));
    expect(pickerText()).toContain("portal_dev");
    // The summary names the environment that is overwritten (this one).
    expect(document.body.textContent).toContain(
      "portal_dev_2026-12-03.sql → portal_dev on Sandbox"
    );
    await click(restoreButton());
    expect(api.restoreDatabaseBackup).toHaveBeenCalledWith(ENV, {
      filename: "portal_dev_2026-12-03.sql",
      database: "portal_dev",
      restartBackend: false,
      sourceEnvironmentId: OTHER_ENV,
    });
  });

  it("switching source clears backup and target", async () => {
    await render({});
    await click(document.querySelector("#restore-backup-picker"));
    await click(byText('[role="option"]', "portal_dev_2026-12-03.sql"));
    expect(pickerText()).toContain("portal_dev");
    expect(restoreButton()?.disabled).toBe(false);

    await click(document.querySelector("#restore-source-picker"));
    await click(byText('[role="option"]', "Review"));
    expect(api.getBackupList).toHaveBeenLastCalledWith(THIRD_ENV);
    expect(
      document.querySelector("#restore-backup-picker")?.textContent
    ).toContain(messages.restoreDb.selectBackup);
    expect(pickerText()).toContain(messages.restoreDb.selectDatabase);
    expect(restoreButton()?.disabled).toBe(true);
  });

  it("restores in one step", async () => {
    await render({
      rowBackup: backup("portal_dev_2026-12-01.sql", "portal_dev"),
    });
    await click(restoreButton());
    expect(api.restoreDatabaseBackup).toHaveBeenCalledTimes(1);
    expect(api.restoreDatabaseBackup).toHaveBeenCalledWith(ENV, {
      filename: "portal_dev_2026-12-01.sql",
      database: "portal_dev",
      restartBackend: false,
      sourceEnvironmentId: undefined,
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(runToasts.start).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("hides the restart option without a backend", async () => {
    await render({ rowBackup: backup("demo_dev_2026-12-01.sql", "demo_dev") });
    expect(pickerText()).toContain("demo_dev");
    expect(document.querySelector("#restore-restart-backend")).toBeNull();
  });

  it("offers the restart option when the environment has a backend", async () => {
    await render({
      services: [dbService, backendService],
      rowBackup: backup("demo_dev_2026-12-01.sql", "demo_dev"),
    });
    const box = document.querySelector<HTMLInputElement>(
      "#restore-restart-backend"
    );
    expect(box).not.toBeNull();
    expect(box?.disabled).toBe(false);
    expect(document.body.textContent).toContain("acme-backend");
  });

  it("disables the restart option, saying why, for another database", async () => {
    await render({
      services: [dbService, backendService],
      rowBackup: backup("portal_dev_2026-12-01.sql", "portal_dev"),
    });
    const box = document.querySelector<HTMLInputElement>(
      "#restore-restart-backend"
    );
    expect(box).not.toBeNull();
    expect(box?.disabled).toBe(true);
    expect(document.body.textContent).toContain(
      "Only for demo_dev, the database the backend uses."
    );
    expect(document.body.textContent).not.toContain("acme-backend so it");
  });

  it("shows the backup's note", async () => {
    await render({
      rowBackup: {
        ...backup("portal_dev_2026-12-01.sql", "portal_dev"),
        note: "UAT round 1 data",
      },
    });
    expect(
      document.querySelector("[data-restore-note]")?.textContent
    ).toContain("UAT round 1 data");
  });

  it("shows the note of a backup picked from another environment", async () => {
    api.getBackupList.mockImplementation(async () => ({
      success: true,
      data: [
        {
          ...backup("portal_dev_2026-12-03.sql", "portal_dev"),
          note: "Before the V42 migration",
        },
      ],
    }));
    await render({});
    expect(document.querySelector("[data-restore-note]")).toBeNull();
    await click(document.querySelector("#restore-backup-picker"));
    await click(byText('[role="option"]', "portal_dev_2026-12-03.sql"));
    expect(
      document.querySelector("[data-restore-note]")?.textContent
    ).toContain("Before the V42 migration");
  });

  it("does not restart the backend after switching to another database", async () => {
    await render({
      services: [dbService, backendService],
      rowBackup: backup("demo_dev_2026-12-01.sql", "demo_dev"),
    });
    await click(document.querySelector('[role="checkbox"]'));
    expect(
      document.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")
    ).toBe("true");
    await click(document.querySelector("#restore-database-picker"));
    await click(byText('[role="option"]', "portal_dev"));
    expect(
      document.querySelector<HTMLInputElement>("#restore-restart-backend")
        ?.disabled
    ).toBe(true);
    await click(restoreButton());
    expect(api.restoreDatabaseBackup).toHaveBeenCalledWith(
      ENV,
      expect.objectContaining({ database: "portal_dev", restartBackend: false })
    );
  });

  it("keeps the plain hint when no database is the backend's", async () => {
    await render({
      services: [{ ...dbService, dbName: null }, backendService],
      databases: [database("demo_dev"), database("portal_dev")],
      rowBackup: backup("portal_dev_2026-12-01.sql", "portal_dev"),
    });
    expect(document.body.textContent).not.toContain("Only for ,");
    expect(document.body.textContent).toContain("acme-backend");
    // No known backend database: the operator decides.
    expect(
      document.querySelector<HTMLInputElement>("#restore-restart-backend")
        ?.disabled
    ).toBe(false);
  });

  it("ties the restart reason to the checkbox", async () => {
    await render({
      services: [dbService, backendService],
      rowBackup: backup("portal_dev_2026-12-01.sql", "portal_dev"),
    });
    const box = document.querySelector('[role="checkbox"]');
    const id = box?.getAttribute("aria-describedby");
    expect(id).toBeTruthy();
    expect(document.getElementById(id ?? "")?.textContent).toContain(
      "Only for demo_dev"
    );
  });

  it("shows no note line for a backup without one", async () => {
    await render({
      rowBackup: backup("portal_dev_2026-12-01.sql", "portal_dev"),
    });
    expect(document.querySelector("[data-restore-note]")).toBeNull();
  });

  it("warns once, saying how the current version is kept", async () => {
    await render({
      rowBackup: backup("portal_dev_2026-12-01.sql", "portal_dev"),
    });
    const text = document.body.textContent ?? "";
    expect(text).toContain(messages.restoreDb.dangerNote);
    expect(text).not.toContain(messages.restoreDb.dangerNoteDump);
    act(() => root?.unmount());
    root = null;
    container?.remove();
    await render({
      services: [{ ...dbService, dbType: "mysql" }],
      rowBackup: backup("portal_dev_2026-12-01.sql", "portal_dev"),
    });
    const dump = document.body.textContent ?? "";
    expect(dump).toContain(messages.restoreDb.dangerNoteDump);
    expect(dump).not.toContain(messages.restoreDb.dangerNote);
    expect(dump.split("previous version").length - 1).toBe(1);
  });

  it("does not claim the target is the configured database", () => {
    expect(messages.restoreDb.targetDatabaseHint).not.toContain(
      "configured database"
    );
  });
});

describe("restoreTarget", () => {
  const entry = (name: string, db: string | null) => ({ name, database: db });

  it("takes the backup's database when the environment has it", () => {
    expect(
      restoreTarget(entry("x.sql", "portal_dev"), DATABASES, "demo_dev")
    ).toBe("portal_dev");
  });

  it("leaves the target empty when the backup's database is not here", () => {
    expect(
      restoreTarget(entry("gone_db_1.sql", "gone_db"), DATABASES, "demo_dev")
    ).toBe("");
  });

  it("falls back to the environment default without a backup", () => {
    expect(restoreTarget(undefined, DATABASES, "demo_dev")).toBe("demo_dev");
  });

  it("matches an unrecorded file to a database by its name", () => {
    expect(
      restoreTarget(
        entry("portal_dev_2026-12-01T08-00-00-000Z.sql.gz", null),
        DATABASES,
        "demo_dev"
      )
    ).toBe("portal_dev");
  });

  it("leaves the target empty for an unmatched file when there are several databases", () => {
    expect(
      restoreTarget(entry("mystery_dump.sql.gz", null), DATABASES, "demo_dev")
    ).toBe("");
  });

  it("takes the only database for an unmatched file", () => {
    expect(
      restoreTarget(
        entry("mystery_dump.sql.gz", null),
        [database("demo_dev", true)],
        "demo_dev"
      )
    ).toBe("demo_dev");
  });
});
