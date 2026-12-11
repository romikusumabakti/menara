// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

// The backup table's Database column and filter, the source-aware "By" labels
// and the hover-revealed row tools.

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedChanges: () => {} }));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/databases",
  useSearchParams: () => new URLSearchParams(),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/web/api/backups", () => ({
  deleteBackups: vi.fn(),
  setBackupNote: vi.fn(),
  createDatabaseBackup: vi.fn(),
}));
vi.mock("@/components/user/user-name", () => ({
  UserName: ({ user }: { user: { name: string } | null }) => (
    <span>{user?.name}</span>
  ),
}));
vi.mock("../web/routes/$locale/_app/-components/env/backup-database", () => ({
  BackupDatabase: () => null,
}));
// The dialog itself is covered by restore-dialog.test.tsx; here only which
// entry opened it matters.
vi.mock(
  "../web/routes/$locale/_app/-components/env/databases/restore-dialog",
  () => ({
    RestoreDialog: ({
      open,
      backup,
    }: {
      open: boolean;
      backup?: { name: string };
    }) =>
      open ? (
        <div data-restore-dialog data-backup={backup?.name ?? ""} />
      ) : null,
  })
);

import { BackupList } from "../web/routes/$locale/_app/-components/env/databases/backup-list";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = "2026-12-03T10:00:00.000Z";
const entry = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  size: 2048,
  modifiedAt: NOW,
  note: null,
  createdBy: null,
  recorded: false,
  database: null,
  source: "unknown",
  ...extra,
});

let container: HTMLDivElement;
let root: Root;
let restoreLayout: () => void;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function render(
  rows: unknown[],
  databaseNames: string[],
  {
    canRestore = true,
    sourceEnvironments = [],
  }: { canRestore?: boolean; sourceEnvironments?: unknown[] } = {}
) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <BackupList
            environment={{ id: "e1", services: [] } as never}
            databases={databaseNames.map((name) => ({ name })) as never}
            backups={rows as never}
            canBackup
            canRestore={canRestore}
            sourceEnvironments={sourceEnvironments as never}
          />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await settle();
}

const rowOf = (name: string) =>
  [...document.querySelectorAll("tbody tr")].find((r) =>
    r.textContent?.includes(name)
  );
const facetButton = () =>
  [...document.querySelectorAll('[data-slot="combobox-trigger"]')].find(
    (b) => b.textContent?.trim() === "Database"
  );

beforeEach(() => {
  restoreLayout = stubTableLayout({ regionHeight: () => 2000 });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  restoreLayout();
});

describe("database column", () => {
  it("shows the database as a column and filter", async () => {
    await render(
      [
        entry("portal_dev_1.sql.gz", { database: "portal_dev" }),
        entry("shop_dev_1.sql.gz", { database: "shop_dev" }),
      ],
      ["portal_dev", "shop_dev"]
    );
    const headers = [...document.querySelectorAll("thead th")].map((h) =>
      h.textContent?.trim()
    );
    expect(headers).toContain("Database");
    expect(rowOf("portal_dev_1.sql.gz")?.textContent).toContain("portal_dev");
    expect(facetButton()).toBeTruthy();
  });

  it("has no filter with a single database but keeps the column", async () => {
    await render(
      [entry("portal_dev_1.sql.gz", { database: "portal_dev" })],
      ["portal_dev"]
    );
    const headers = [...document.querySelectorAll("thead th")].map((h) =>
      h.textContent?.trim()
    );
    expect(headers).toContain("Database");
    expect(facetButton()).toBeUndefined();
  });
});

describe("creator labels", () => {
  it("labels creators by source", async () => {
    await render(
      [
        entry("a.sql.gz", { source: "pre-deploy" }),
        entry("b.sql.gz", { source: "external" }),
        entry("c.sql.gz", { source: "unknown" }),
        entry("d.sql.gz", {
          source: "user",
          createdBy: { id: "u1", name: "Casey Rivera" },
        }),
      ],
      []
    );
    const byIndex = [...document.querySelectorAll("thead th")].findIndex(
      (h) => h.textContent?.trim() === "By"
    );
    const by = (name: string) =>
      rowOf(name)?.querySelectorAll("td")[byIndex]?.textContent?.trim();
    expect(by("a.sql.gz")).toBe("Pre-deploy");
    expect(by("b.sql.gz")).toBe("Outside Menara");
    expect(by("c.sql.gz")).toBe("—");
    expect(by("d.sql.gz")).toBe("Casey Rivera");
  });
});

describe("row tools", () => {
  it("show on focus: copy and edit-note buttons reveal, Restore and the menu stay", async () => {
    await render([entry("a.sql.gz")], []);
    const row = rowOf("a.sql.gz");
    const reveal = [
      "opacity-0",
      "group-hover/row:opacity-100",
      "group-focus-within/row:opacity-100",
      "focus-visible:opacity-100",
    ];
    const copy = row?.querySelector('button[aria-label^="Copy"]');
    const edit = row?.querySelector('button[aria-label="Edit note"]');
    for (const btn of [copy, edit]) {
      expect(btn).toBeTruthy();
      for (const cls of reveal) expect(btn?.className).toContain(cls);
    }
    const restore = row?.querySelector('button[aria-label="Restore"]');
    expect(restore).toBeTruthy();
    expect(restore?.className).not.toContain("opacity-0");
    const menu = row?.querySelector('button[aria-label="Backup actions"]');
    expect(menu?.className ?? "").not.toContain("opacity-0");
  });
});

describe("by column sorting", () => {
  it("sorts by the label it shows, not only the user name", async () => {
    await render(
      [
        entry("a.sql.gz", { source: "pre-deploy" }),
        entry("b.sql.gz", { source: "external" }),
        entry("c.sql.gz", {
          source: "user",
          createdBy: { id: "u1", name: "Casey Rivera" },
        }),
        entry("d.sql.gz", {
          source: "user",
          createdBy: { id: "u2", name: "Alex Moore" },
        }),
      ],
      []
    );
    const header = [...document.querySelectorAll("thead th button")].find(
      (b) => b.textContent?.trim() === "By"
    ) as HTMLButtonElement | undefined;
    expect(header).toBeTruthy();
    await act(async () => header?.click());
    await settle();
    const names = [...document.querySelectorAll("[data-backup-name]")].map(
      (n) => n.textContent
    );
    expect(names).toEqual(["d.sql.gz", "c.sql.gz", "b.sql.gz", "a.sql.gz"]);
  });
});

describe("restore entry points", () => {
  const sources = [{ id: "e2", name: "Portal QA", dbType: "postgres" }];
  const otherButton = () =>
    [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Restore from another environment…"
    );
  const dialog = () =>
    document.querySelector("[data-restore-dialog]") as HTMLElement | null;

  it("a row's Restore opens the dialog with that backup", async () => {
    await render([entry("portal_dev_1.sql.gz")], [], {
      sourceEnvironments: sources,
    });
    expect(dialog()).toBeNull();
    const restore = rowOf("portal_dev_1.sql.gz")?.querySelector(
      'button[aria-label="Restore"]'
    ) as HTMLButtonElement | null;
    await act(async () => restore?.click());
    expect(dialog()?.dataset.backup).toBe("portal_dev_1.sql.gz");
  });

  it("the toolbar button opens the dialog without a backup", async () => {
    await render([entry("portal_dev_1.sql.gz")], [], {
      sourceEnvironments: sources,
    });
    const button = otherButton();
    expect(button).toBeTruthy();
    await act(async () => button?.click());
    expect(dialog()).toBeTruthy();
    expect(dialog()?.dataset.backup).toBe("");
  });

  it("hides the toolbar button without another environment", async () => {
    await render([entry("portal_dev_1.sql.gz")], []);
    expect(otherButton()).toBeUndefined();
  });

  it("hides the toolbar button without restore permission", async () => {
    await render([entry("portal_dev_1.sql.gz")], [], {
      canRestore: false,
      sourceEnvironments: sources,
    });
    expect(otherButton()).toBeUndefined();
  });
});
