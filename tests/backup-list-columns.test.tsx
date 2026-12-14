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
const confirm = vi.fn(async () => false);
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm }),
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
    environment = { id: "e1", services: [] },
    timeZone = "UTC",
  }: {
    canRestore?: boolean;
    sourceEnvironments?: unknown[];
    environment?: unknown;
    timeZone?: string;
  } = {}
) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone={timeZone}>
          <BackupList
            environment={environment as never}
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

  it("reads an unrecorded file's database from this environment's databases", async () => {
    await render(
      [
        entry("portal_dev_1.sql.gz", { database: "portal_dev" }),
        entry("portal_dev_demo_2.sql.gz"),
        entry("gone_3.sql.gz"),
      ],
      ["portal_dev", "portal_dev_demo"]
    );
    const dbIndex = [...document.querySelectorAll("thead th")].findIndex(
      (h) => h.textContent?.trim() === "Database"
    );
    const db = (name: string) =>
      rowOf(name)?.querySelectorAll("td")[dbIndex]?.textContent?.trim();
    expect(db("portal_dev_demo_2.sql.gz")).toBe("portal_dev_demo");
    expect(db("gone_3.sql.gz")).toBe("—");
  });

  it("prefers a longer database for an unrecorded file the server read short", async () => {
    await render(
      [
        entry("app_test_1.sql.gz", { database: "app" }),
        entry("app_test_2.sql.gz", { database: "app", recorded: true }),
      ],
      ["app", "app_test"]
    );
    const dbIndex = [...document.querySelectorAll("thead th")].findIndex(
      (h) => h.textContent?.trim() === "Database"
    );
    const db = (name: string) =>
      rowOf(name)?.querySelectorAll("td")[dbIndex]?.textContent?.trim();
    expect(db("app_test_1.sql.gz")).toBe("app_test");
    // A recorded database is what the backup was taken from.
    expect(db("app_test_2.sql.gz")).toBe("app");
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

  it("gives source labels an avatar-sized icon", async () => {
    await render(
      [
        entry("a.sql.gz", { source: "pre-deploy" }),
        entry("b.sql.gz", { source: "external" }),
      ],
      []
    );
    expect(
      rowOf("a.sql.gz")?.querySelector("[data-source-icon]")
    ).not.toBeNull();
    expect(
      rowOf("b.sql.gz")?.querySelector("[data-source-icon]")
    ).not.toBeNull();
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
  // "Restore from another environment…" sits in the toolbar's ⋯ menu.
  const otherButton = () =>
    document.querySelector<HTMLButtonElement>(
      'button[aria-label="More backup actions"]'
    ) ?? undefined;
  const otherItem = () =>
    [...document.querySelectorAll('[role="menuitem"]')].find(
      (i) => i.textContent?.trim() === "Restore from another environment…"
    ) as HTMLElement | undefined;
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

  it("the toolbar ⋯ menu's entry opens the dialog without a backup", async () => {
    await render([entry("portal_dev_1.sql.gz")], [], {
      sourceEnvironments: sources,
    });
    const button = otherButton();
    expect(button).toBeTruthy();
    await act(async () => button?.click());
    await settle();
    expect(otherItem()).toBeTruthy();
    await act(async () => otherItem()?.click());
    await settle();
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

const GiB = 1024 ** 3;
// A database server whose backup folder sits on a mount with `freeGiB` of 100.
const envWithFree = (freeGiB: number) => ({
  id: "e1",
  services: [
    {
      role: "db",
      dbBackupPath: "/backups",
      server: {
        id: "s1",
        name: "db-1",
        disk: {
          checkedAt: NOW,
          status: freeGiB < 10 ? "warning" : "ok",
          mounts: [
            {
              mount: "/",
              paths: ["/backups"],
              totalBytes: 100 * GiB,
              freeBytes: freeGiB * GiB,
              checkedAt: NOW,
            },
          ],
        },
      },
    },
  ],
});
const selectOlderButton = () =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === messages.databases.selectOlderBackups
  );
const selectedText = () =>
  [...document.querySelectorAll("span")].find((s) =>
    /\d+ rows? selected/.test(s.textContent ?? "")
  )?.textContent;

describe("one-line rows", () => {
  it("renders the name on one line", async () => {
    await render([entry("app_2026-12-01T00-00-00Z.sql.gz")], []);
    const name = document.querySelector("[data-backup-name]");
    expect(name?.className).toContain("truncate");
    expect(name?.className).not.toContain("line-clamp");
  });

  it("shows modified as an absolute local time", async () => {
    await render(
      [entry("app_1.sql.gz", { modifiedAt: "2026-12-08T16:41:28.000Z" })],
      [],
      { timeZone: "Asia/Jakarta" }
    );
    const cell = document.querySelector("[data-backup-modified]")?.textContent;
    expect(cell).toContain("Dec 8, 2026");
    expect(cell).toContain("23:41");
  });
});

describe("select older backups", () => {
  const rows = [
    entry("a_1.sql.gz", { database: "a", modifiedAt: "2026-12-01T00:00:00Z" }),
    entry("a_2.sql.gz", { database: "a", modifiedAt: "2026-12-03T00:00:00Z" }),
  ];

  it("selects older backups on a low disk", async () => {
    await render(rows, ["a"], { environment: envWithFree(3) });
    await act(async () => selectOlderButton()?.click());
    expect(selectedText()).toBe("1 row selected");
  });

  it("hides the button on a disk with room", async () => {
    await render(rows, ["a"], { environment: envWithFree(60) });
    expect(selectOlderButton()).toBeUndefined();
  });

  it("hides the button when nothing is older", async () => {
    await render([rows[1]], ["a"], { environment: envWithFree(3) });
    expect(selectOlderButton()).toBeUndefined();
  });

  it("lists every picked file in the delete confirm", async () => {
    await render(
      [
        ...rows,
        entry("b_1.sql.gz", {
          database: "b",
          modifiedAt: "2026-12-01T00:00:00Z",
        }),
        entry("b_2.sql.gz", {
          database: "b",
          modifiedAt: "2026-12-02T00:00:00Z",
        }),
      ],
      ["a", "b"],
      { environment: envWithFree(3) }
    );
    await act(async () => selectOlderButton()?.click());
    expect(selectedText()).toBe("2 rows selected");
    const del = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === messages.common.delete
    );
    confirm.mockClear();
    await act(async () => del?.click());
    const { description } = (
      confirm.mock.calls[0] as unknown as [{ description: React.ReactElement }]
    )[0];
    const html = document.createElement("div");
    const r = createRoot(html);
    await act(async () => r.render(description));
    expect(html.textContent).toContain("a_1.sql.gz");
    expect(html.textContent).toContain("b_1.sql.gz");
    act(() => r.unmount());
  });
});

describe("toolbar summary", () => {
  it("counts, totals and shows the free space", async () => {
    await render(
      [entry("a.sql.gz", { size: 2 * GiB }), entry("b.sql.gz", { size: GiB })],
      [],
      { environment: envWithFree(8) }
    );
    const summary = document.querySelector('[data-slot="table-count"]');
    expect(summary?.textContent).toContain("2 backups");
    expect(summary?.textContent).toContain("3 GB");
    expect(summary?.textContent).toContain("8 GB free");
    expect(document.querySelector("[data-backup-footer]")).toBeNull();
  });

  it("only totals when the folder's mount is unknown", async () => {
    await render([entry("a.sql.gz", { size: GiB })], []);
    const summary = document.querySelector('[data-slot="table-count"]');
    expect(summary?.textContent).toContain("1 GB");
    expect(summary?.textContent).not.toContain("free");
  });
});

describe("search", () => {
  const search = () =>
    document.querySelector<HTMLInputElement>(
      `input[placeholder="${messages.databases.searchBackups}"]`
    );
  async function type(value: string) {
    const input = search();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(input, value);
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const names = () =>
    [...document.querySelectorAll("[data-backup-name]")].map(
      (n) => n.textContent
    );

  it("finds a pasted file name, ignoring case and surrounding spaces", async () => {
    await render(
      [
        entry("demo_qa_2026-12-06T17-41-28-900Z.sql.gz"),
        entry("demo_qa_pre_release_2026-12-08T16-40-05-218Z.sql.gz"),
        entry("demo_demo_2026-12-08T16-41-29-100Z.sql.gz"),
      ],
      []
    );
    expect(search()).not.toBeNull();
    await type("  DEMO_QA_pre_release_2026-12-08T16-40-05-218Z.sql.gz \n");
    expect(names()).toEqual([
      "demo_qa_pre_release_2026-12-08T16-40-05-218Z.sql.gz",
    ]);
    await type("demo_qa");
    expect(names()).toHaveLength(2);
  });
});
