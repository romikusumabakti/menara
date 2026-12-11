// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

// Deleting backups from the list: a row action and a bulk action, both behind
// a confirm dialog that lists the names, then the route with exactly those
// names, a toast and a list refetch.

const api = vi.hoisted(() => ({
  deleteBackups: vi.fn(),
  setBackupNote: vi.fn(),
}));
const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));
const dialog = vi.hoisted(() => ({
  confirm: vi.fn(),
  options: [] as { title?: string; description?: React.ReactNode }[],
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: dialog.confirm }),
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
  deleteBackups: api.deleteBackups,
  setBackupNote: api.setBackupNote,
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

import { BackupList } from "../web/routes/$locale/_app/-components/env/databases/backup-list";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = "2026-12-03T10:00:00.000Z";
const NAMES = [
  "acme_2026-12-01.sql.gz",
  "acme_2026-12-02.sql.gz",
  "acme_2026-12-03.sql.gz",
];
const backups = NAMES.map((name, i) => ({
  name,
  size: 1024 * (i + 1),
  modifiedAt: NOW,
  note: null,
  createdBy: null,
  recorded: false,
})) as never;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let restoreLayout: () => void;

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

async function render(
  canBackup: boolean,
  canRestore = false,
  rows: unknown = backups
) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient();
  vi.spyOn(queryClient, "invalidateQueries");
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <BackupList
            environment={{ id: "e1", services: [] } as never}
            databases={[]}
            backups={rows as never}
            canBackup={canBackup}
            canRestore={canRestore}
            sourceEnvironments={[]}
          />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

// What the confirm dialog would show as its description.
function descriptionText(): { text: string; scrolls: boolean } {
  const box = document.createElement("div");
  const r = createRoot(box);
  act(() =>
    r.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {dialog.options.at(-1)?.description}
      </IntlProvider>
    )
  );
  const text = box.textContent ?? "";
  const scrolls = box.querySelector(".overflow-y-auto") !== null;
  act(() => r.unmount());
  return { text, scrolls };
}

const rowOf = (name: string) =>
  [...document.querySelectorAll("tbody tr")].find((r) =>
    r.textContent?.includes(name)
  );
const buttonByText = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label
  );
const menuItem = (label: string) =>
  [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
    el.textContent?.includes(label)
  );

beforeEach(() => {
  restoreLayout = stubTableLayout({ regionHeight: () => 2000 });
  dialog.options = [];
  dialog.confirm.mockImplementation(async (options) => {
    dialog.options.push(options);
    return true;
  });
  api.deleteBackups.mockImplementation(
    async (_env: string, names: string[]) => ({
      deleted: names,
      failed: [],
    })
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
  restoreLayout();
});

describe("backup list delete", () => {
  it("offers no delete without database:backup", async () => {
    await render(false, true);
    expect(document.querySelector('[role="checkbox"]')).toBeNull();
    // Restore stays; there is no menu holding a delete.
    expect(
      document.querySelector('button[aria-label="Restore"]')
    ).not.toBeNull();
    expect(
      document.querySelector(
        `button[aria-label="${messages.databases.backupActions}"]`
      )
    ).toBeNull();
  });

  it("deletes one backup from its row after confirming the name", async () => {
    await render(true);
    const row = rowOf(NAMES[1] as string);
    await click(
      row?.querySelector(
        `button[aria-label="${messages.databases.backupActions}"]`
      )
    );
    await click(menuItem(messages.common.delete));
    expect(dialog.confirm).toHaveBeenCalledTimes(1);
    const { text } = descriptionText();
    expect(text).toContain(NAMES[1]);
    expect(text).not.toContain(NAMES[0]);
    expect(api.deleteBackups).toHaveBeenCalledWith("e1", [NAMES[1]]);
    expect(toast.success).toHaveBeenCalledWith("Backup deleted");
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["backups", "getBackupList", ["e1"]],
    });
  });

  it("deletes only the selected rows from the bulk action", async () => {
    await render(true);
    await click(rowOf(NAMES[0] as string)?.querySelector('[role="checkbox"]'));
    await click(rowOf(NAMES[2] as string)?.querySelector('[role="checkbox"]'));
    await click(buttonByText(messages.common.delete));
    const { text, scrolls } = descriptionText();
    expect(text).toContain(NAMES[0]);
    expect(text).toContain(NAMES[2]);
    expect(text).not.toContain(NAMES[1]);
    expect(scrolls).toBe(true);
    expect(dialog.options.at(-1)?.title).toBe("Delete 2 backups?");
    expect(api.deleteBackups).toHaveBeenCalledTimes(1);
    expect(
      [...((api.deleteBackups.mock.calls[0]?.[1] ?? []) as string[])].sort()
    ).toEqual([NAMES[0], NAMES[2]]);
    expect(toast.success).toHaveBeenCalledWith("2 backups deleted");
    // The selection is cleared after a successful delete.
    expect(buttonByText(messages.common.delete)).toBeUndefined();
  });

  it("calls nothing when the dialog is canceled", async () => {
    dialog.confirm.mockResolvedValue(false);
    await render(true);
    await click(rowOf(NAMES[0] as string)?.querySelector('[role="checkbox"]'));
    await click(buttonByText(messages.common.delete));
    expect(api.deleteBackups).not.toHaveBeenCalled();
  });

  it("warns with the files that could not be removed", async () => {
    api.deleteBackups.mockResolvedValue({
      deleted: [NAMES[0]],
      failed: [NAMES[2]],
    });
    await render(true);
    await click(rowOf(NAMES[0] as string)?.querySelector('[role="checkbox"]'));
    await click(rowOf(NAMES[2] as string)?.querySelector('[role="checkbox"]'));
    await click(buttonByText(messages.common.delete));
    expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining(NAMES[2] as string)
    );
    expect(queryClient.invalidateQueries).toHaveBeenCalled();
  });

  it("shows the server's refusal", async () => {
    api.deleteBackups.mockRejectedValue(
      new Error("This backup is being restored")
    );
    await render(true);
    await click(rowOf(NAMES[0] as string)?.querySelector('[role="checkbox"]'));
    await click(buttonByText(messages.common.delete));
    expect(toast.error).toHaveBeenCalledWith("This backup is being restored");
  });
  it("disables the bulk delete with a hint past 200 selected backups", async () => {
    const many = Array.from({ length: 201 }, (_, i) => ({
      name: `acme_${String(i).padStart(3, "0")}.sql.gz`,
      size: 1,
      modifiedAt: NOW,
      note: null,
      createdBy: null,
      recorded: false,
    }));
    await render(true, false, many);
    await click(
      document.querySelector(`[aria-label="${messages.dataTable.selectAll}"]`)
    );
    const del = buttonByText(messages.common.delete) as HTMLButtonElement;
    expect(del.disabled).toBe(true);
    expect(document.body.textContent).toContain(
      "Select at most 200 backups to delete."
    );
    await click(del);
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(api.deleteBackups).not.toHaveBeenCalled();
    // Back within the limit, the button works again.
    await click(rowOf("acme_000.sql.gz")?.querySelector('[role="checkbox"]'));
    expect(
      (buttonByText(messages.common.delete) as HTMLButtonElement).disabled
    ).toBe(false);
  });
});
