// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogProvider } from "@/components/dialog-provider";
import messages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

const api = vi.hoisted(() => ({ setBackupNote: vi.fn() }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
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
const backups = [
  {
    name: "acme_2026-12-01.sql.gz",
    size: 1024,
    modifiedAt: NOW,
    note: "before the ACME migration",
    createdBy: { id: "u1", name: "QA One", image: null },
    recorded: true,
  },
  {
    name: "acme_2026-12-02.sql.gz",
    size: 2048,
    modifiedAt: NOW,
    note: null,
    createdBy: null,
    recorded: false,
  },
] as never;

let container: HTMLDivElement;
let root: Root;
let restoreLayout: () => void;

async function render(canBackup: boolean) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <DialogProvider>
            <BackupList
              environment={{ id: "e1", services: [] } as never}
              databases={[]}
              backups={backups}
              canBackup={canBackup}
              canRestore={false}
              sourceEnvironments={[]}
            />
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

beforeEach(() => {
  restoreLayout = stubTableLayout({ regionHeight: () => 2000 });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
  restoreLayout();
});

describe("backup list notes", () => {
  it("shows the note and creator of a recorded file, dashes for the rest", async () => {
    await render(false);
    const rows = [...document.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(2);
    const [recorded, unrecorded] = rows.map((r) => r.textContent ?? "");
    expect(recorded).toContain("before the ACME migration");
    expect(recorded).toContain("QA One");
    expect(unrecorded).not.toContain("QA One");
    expect(unrecorded).toContain("—");
  });

  it("offers inline editing only to database:backup holders", async () => {
    await render(false);
    expect(document.querySelector('[aria-label="Edit note"]')).toBeNull();
    act(() => root.unmount());
    container.remove();
    await render(true);
    expect(document.querySelectorAll('[aria-label="Edit note"]')).toHaveLength(
      2
    );
  });

  it("saves an edited note through the API", async () => {
    api.setBackupNote.mockResolvedValue({ success: true });
    await render(true);
    const edit = document.querySelector('[aria-label="Edit note"]');
    await act(async () => {
      (edit as HTMLElement).click();
    });
    const area = document.querySelector("textarea") as HTMLTextAreaElement;
    expect(area.value).toBe("before the ACME migration");
    expect(area.maxLength).toBe(2000);
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set;
    await act(async () => {
      setter?.call(area, "keep until sign-off");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Save"
    );
    await act(async () => {
      save?.click();
    });
    expect(api.setBackupNote).toHaveBeenCalledWith(
      "e1",
      "acme_2026-12-01.sql.gz",
      "keep until sign-off"
    );
  });

  async function startEditing() {
    api.setBackupNote.mockResolvedValue({ success: true });
    await render(true);
    const edit = document.querySelector('[aria-label="Edit note"]');
    await act(async () => {
      (edit as HTMLElement).click();
    });
    return document.querySelector("textarea") as HTMLTextAreaElement;
  }

  it("cancels the editor on Escape without saving", async () => {
    const area = await startEditing();
    await act(async () => {
      area.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
    });
    expect(document.querySelector("textarea")).toBeNull();
    expect(api.setBackupNote).not.toHaveBeenCalled();
  });

  it("saves on Ctrl+Enter and on Cmd+Enter, but not on a bare Enter", async () => {
    const area = await startEditing();
    await act(async () => {
      area.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
    });
    expect(api.setBackupNote).not.toHaveBeenCalled();
    await act(async () => {
      area.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          bubbles: true,
        })
      );
    });
    expect(api.setBackupNote).toHaveBeenCalledTimes(1);
    const again = await (async () => {
      const edit = document.querySelector('[aria-label="Edit note"]');
      await act(async () => {
        (edit as HTMLElement).click();
      });
      return document.querySelector("textarea") as HTMLTextAreaElement;
    })();
    await act(async () => {
      again.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: true,
          bubbles: true,
        })
      );
    });
    expect(api.setBackupNote).toHaveBeenCalledTimes(2);
  });
});

describe("backup names", () => {
  it("keeps the full name in the cell and copies it from the row", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    await render(false);
    const name = "acme_2026-12-02.sql.gz";
    const cell = [...document.querySelectorAll("[data-backup-name]")].find(
      (el) => el.textContent === name
    );
    expect(cell).toBeDefined();
    const copy = document.querySelector(`[aria-label="Copy ${name}"]`);
    await act(async () => {
      (copy as HTMLElement).click();
    });
    expect(writeText).toHaveBeenCalledWith(name);
  });
});
