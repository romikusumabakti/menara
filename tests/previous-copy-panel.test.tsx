// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// The previous-version section on the Databases page: shown (and fetched) only
// for an expanded database that has a copy, one GET per such database, the
// buttons follow the role, every action sits behind a confirm and starts a run.

const api = vi.hoisted(() => ({
  getPreviousCopy: vi.fn(),
  undoRestore: vi.fn(),
  adoptPreviousCopy: vi.fn(),
  deletePreviousCopy: vi.fn(),
  createDatabase: vi.fn(),
  dropDatabase: vi.fn(),
  renameDatabase: vi.fn(),
}));
const perms = vi.hoisted(() => ({ granted: new Set<string>() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const dialog = vi.hoisted(() => ({
  confirm: vi.fn(),
  options: [] as { title?: string; description?: React.ReactNode }[],
}));
const refresh = vi.hoisted(() => vi.fn());

// Started runs show a toast (components/run-toasts.tsx); recorded here.
const runToasts = vi.hoisted(() => ({
  start: vi.fn(),
  router: { push: vi.fn() },
}));
vi.mock("@/components/run-toasts", () => ({
  useRunToast: () => runToasts.start,
  useEnvPath: () => "/ACME/dev",
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({
    confirm: dialog.confirm,
    prompt: vi.fn(),
    confirmTyping: vi.fn(),
  }),
}));
vi.mock("@/components/project-role", () => ({
  useProjectCan: (p: Record<string, string[]>) =>
    Object.entries(p).every(([resource, actions]) =>
      actions.every((a) => perms.granted.has(`${resource}:${a}`))
    ),
}));
// A stable object: a new one per render would loop the effects that list it.
vi.mock("@/i18n/navigation", () => {
  const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh };
  return { useRouter: () => router };
});
vi.mock("@/web/api/databases", () => ({
  getPreviousCopyQuery: (environmentId: string, database: string) => ({
    queryKey: ["databases", "getPreviousCopy", [environmentId, database]],
    queryFn: () => api.getPreviousCopy(environmentId, database),
  }),
  undoRestore: api.undoRestore,
  adoptPreviousCopy: api.adoptPreviousCopy,
  deletePreviousCopy: api.deletePreviousCopy,
  createDatabase: api.createDatabase,
  dropDatabase: api.dropDatabase,
  renameDatabase: api.renameDatabase,
}));

import { ManageDatabases } from "../web/routes/$locale/_app/-components/env/databases/manage-databases";
import { PreviousVersionNote } from "../web/routes/$locale/_app/-components/env/databases/previous-copy";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const HOUR = 3_600_000;
const ago = (hours: number) =>
  new Date(Date.now() - hours * HOUR).toISOString();

const baseView = {
  database: "acme",
  mechanism: "swap",
  copyName: "acme__previous",
  createdAt: ago(3),
  sizeBytes: 5 * 1024 * 1024,
  sourceBackup: "acme-2026-12-01.sql.gz",
  restoredBy: { id: "u1", name: "Rina Example" },
  liveExists: true,
  adoptable: false,
  serverMismatch: false,
  verified: true,
  state: "ok",
  artifacts: [],
};

const env = (dbType = "postgres", dbKind = "dedicated") =>
  ({
    id: "e1",
    services: [{ role: "db", dbType, dbKind }],
  }) as never;

let container: HTMLDivElement;
let root: Root;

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

async function mount(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await settle();
}

const databases = [
  {
    name: "acme",
    isDefault: true,
    hasPreviousCopy: true,
    hasUnrecordedPreviousCopy: false,
  },
  {
    name: "other",
    isDefault: false,
    hasPreviousCopy: false,
    hasUnrecordedPreviousCopy: false,
  },
];

async function renderManage(
  environment: never = env(),
  orphanedCopies: { database: string; mechanism: "swap" | "dump" }[] = []
) {
  await mount(
    <ManageDatabases
      environment={environment}
      databases={databases}
      orphanedCopies={orphanedCopies}
    />
  );
}

const text = () => container.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label
  );
const toggle = () =>
  container.querySelector<HTMLElement>('[data-previous-toggle="acme"]');

async function openSection() {
  await click(toggle());
}

function confirmText(): string {
  const box = document.createElement("div");
  const r = createRoot(box);
  act(() =>
    r.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {dialog.options.at(-1)?.title}
        {dialog.options.at(-1)?.description}
      </IntlProvider>
    )
  );
  const out = box.textContent ?? "";
  act(() => r.unmount());
  return out;
}

beforeEach(() => {
  perms.granted = new Set([
    "database:create",
    "database:restore",
    "database:drop",
    "database:backup",
    "database:rename",
  ]);
  api.getPreviousCopy.mockResolvedValue(baseView);
  api.undoRestore.mockResolvedValue({ runId: "run-undo" });
  api.deletePreviousCopy.mockResolvedValue({ runId: "run-delete" });
  api.adoptPreviousCopy.mockResolvedValue({ copyName: "acme__previous" });
  dialog.options = [];
  dialog.confirm.mockImplementation(async (o) => {
    dialog.options.push(o);
    return true;
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("previous version section", () => {
  it("offers the section only for a database with a copy and fetches only that one", async () => {
    await renderManage();
    expect(container.querySelectorAll("[data-previous-toggle]")).toHaveLength(
      1
    );
    expect(api.getPreviousCopy).not.toHaveBeenCalled();
    await openSection();
    expect(api.getPreviousCopy).toHaveBeenCalledTimes(1);
    expect(api.getPreviousCopy).toHaveBeenCalledWith("e1", "acme");
  });

  it("says when, how big, by which file and who", async () => {
    await renderManage();
    await openSection();
    expect(text()).toContain(
      "Previous version from 3 hours ago (5 MB), replaced by a restore of acme-2026-12-01.sql.gz by Rina Example"
    );
  });

  it("words an undone restore and an unknown time", async () => {
    api.getPreviousCopy.mockResolvedValue({
      ...baseView,
      createdAt: null,
      sourceBackup: "undo",
      restoredBy: null,
    });
    await renderManage();
    await openSection();
    expect(text()).toContain(
      "Previous version from unknown time (5 MB), replaced by undoing a restore"
    );
  });

  it("undoes a restore behind a confirm and shows the run", async () => {
    await renderManage();
    await openSection();
    await click(button("Undo restore"));
    expect(confirmText()).toContain(
      "acme goes back to the version from 3 hours ago; the current version becomes the previous version"
    );
    expect(api.undoRestore).toHaveBeenCalledWith("e1", "acme");
    expect(runToasts.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "run-undo", title: "Undo restore · acme" })
    );
  });

  it("does nothing when the confirm is declined", async () => {
    dialog.confirm.mockResolvedValue(false);
    await renderManage();
    await openSection();
    await click(button("Undo restore"));
    expect(api.undoRestore).not.toHaveBeenCalled();
  });

  it("deletes the previous version behind a confirm that says Undo is gone", async () => {
    await renderManage();
    await openSection();
    await click(button("Delete previous version"));
    expect(confirmText()).toContain("Undo will no longer be possible");
    expect(api.deletePreviousCopy).toHaveBeenCalledWith("e1", "acme");
    expect(runToasts.start).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "run-delete",
        title: "Delete previous version · acme",
      })
    );
  });

  it("follows the role: undo needs restore, delete needs drop or backup", async () => {
    perms.granted = new Set(["database:restore"]);
    await renderManage();
    await openSection();
    expect(button("Undo restore")?.disabled).toBe(false);
    expect(button("Delete previous version")?.disabled).toBe(true);
    act(() => root.unmount());
    container.remove();

    // A safety dump is deleted with the backup permission, not drop.
    perms.granted = new Set(["database:backup"]);
    api.getPreviousCopy.mockResolvedValue({
      ...baseView,
      mechanism: "dump",
      copyName: "acme_previous_20261201.sql.gz",
    });
    await renderManage(env("mysql", "dedicated"));
    await openSection();
    expect(button("Undo restore")?.disabled).toBe(true);
    expect(button("Delete previous version")?.disabled).toBe(false);
  });

  it("offers no undo for a half-finished swap and names what is left", async () => {
    api.getPreviousCopy.mockResolvedValue({
      ...baseView,
      state: "needsReview",
      artifacts: ["acme__retiring", "acme__swapping"],
    });
    await renderManage();
    await openSection();
    expect(button("Undo restore")).toBeUndefined();
    expect(text()).toContain("acme__retiring, acme__swapping");
    expect(text()).toContain("Ask an engineer to resolve");
  });

  it("records an unrecorded copy only after a confirm that names size and age", async () => {
    api.getPreviousCopy.mockResolvedValue({
      ...baseView,
      adoptable: true,
      createdAt: ago(48),
    });
    await renderManage();
    await openSection();
    expect(text()).toContain(
      "An earlier copy named acme__previous exists (5 MB, created 2 days ago) but isn't recorded."
    );
    await click(button("Keep as previous version"));
    expect(confirmText()).toContain("5 MB");
    expect(confirmText()).toContain("2 days ago");
    expect(confirmText()).toContain("next restore");
    expect(api.adoptPreviousCopy).toHaveBeenCalledWith("e1", "acme");
    expect(refresh).toHaveBeenCalled();
  });

  it("opens the section for an unrecorded copy the list flags, so Adopt is reachable", async () => {
    api.getPreviousCopy.mockResolvedValue({
      ...baseView,
      adoptable: true,
      createdAt: ago(48),
    });
    await mount(
      <ManageDatabases
        environment={env()}
        databases={[
          {
            name: "acme",
            isDefault: true,
            hasPreviousCopy: false,
            hasUnrecordedPreviousCopy: true,
          },
          {
            name: "other",
            isDefault: false,
            hasPreviousCopy: false,
            hasUnrecordedPreviousCopy: false,
          },
        ]}
        orphanedCopies={[]}
      />
    );
    expect(container.querySelectorAll("[data-previous-toggle]")).toHaveLength(
      1
    );
    await openSection();
    expect(api.getPreviousCopy).toHaveBeenCalledWith("e1", "acme");
    await click(button("Keep as previous version"));
    expect(api.adoptPreviousCopy).toHaveBeenCalledWith("e1", "acme");
  });

  it("offers only a record removal for a copy on another server", async () => {
    api.getPreviousCopy.mockResolvedValue({
      ...baseView,
      serverMismatch: true,
    });
    await renderManage();
    await openSection();
    expect(text()).toContain("This previous version is on another server");
    expect(button("Undo restore")).toBeUndefined();
    await click(button("Delete previous version"));
    expect(confirmText()).toContain("Only Menara's record");
  });

  it("notes an unchecked copy while a restore holds the lock", async () => {
    api.getPreviousCopy.mockResolvedValue({ ...baseView, verified: false });
    await renderManage();
    await openSection();
    expect(text()).toContain("Not checked — a restore is in progress");
  });

  describe("a dropped database", () => {
    const gone = { ...baseView, database: "gone", liveExists: false };
    const orphans = [{ database: "gone", mechanism: "swap" as const }];
    const openGone = () =>
      click(
        container.querySelector<HTMLElement>('[data-previous-toggle="gone"]')
      );

    it("lists it, and reads its copy only when the row opens", async () => {
      api.getPreviousCopy.mockResolvedValue(gone);
      await renderManage(env(), orphans);
      expect(text()).toContain("gone (dropped)");
      expect(api.getPreviousCopy).not.toHaveBeenCalled();
      await openGone();
      expect(api.getPreviousCopy).toHaveBeenCalledTimes(1);
      expect(api.getPreviousCopy).toHaveBeenCalledWith("e1", "gone");
    });

    it("restores the previous version as itself behind a one-line confirm", async () => {
      api.getPreviousCopy.mockResolvedValue(gone);
      await renderManage(env(), orphans);
      await openGone();
      expect(button("Undo restore")).toBeUndefined();
      await click(button("Restore previous version as gone"));
      expect(confirmText()).toContain(
        "gone is created again from its previous version."
      );
      expect(api.undoRestore).toHaveBeenCalledWith("e1", "gone");
      expect(runToasts.start).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Restore previous version · gone" })
      );
    });

    it("does nothing when that confirm is declined", async () => {
      api.getPreviousCopy.mockResolvedValue(gone);
      dialog.confirm.mockResolvedValue(false);
      await renderManage(env(), orphans);
      await openGone();
      await click(button("Restore previous version as gone"));
      expect(api.undoRestore).not.toHaveBeenCalled();
    });

    it("deletes the copy with the same confirm and gating as the section", async () => {
      api.getPreviousCopy.mockResolvedValue(gone);
      await renderManage(env(), orphans);
      await openGone();
      await click(button("Delete previous version"));
      expect(confirmText()).toContain("Undo will no longer be possible");
      expect(api.deletePreviousCopy).toHaveBeenCalledWith("e1", "gone");
    });

    it("keeps both buttons behind the role", async () => {
      perms.granted = new Set();
      api.getPreviousCopy.mockResolvedValue(gone);
      await renderManage(env(), orphans);
      await openGone();
      expect(button("Restore previous version as gone")?.disabled).toBe(true);
      expect(button("Delete previous version")?.disabled).toBe(true);
    });

    it("offers no restore while the copy needs an engineer", async () => {
      api.getPreviousCopy.mockResolvedValue({
        ...gone,
        state: "needsReview",
        artifacts: ["gone__retiring"],
      });
      await renderManage(env(), orphans);
      await openGone();
      expect(button("Restore previous version as gone")).toBeUndefined();
      expect(text()).toContain("gone__retiring");
    });

    it("follows the page search", async () => {
      const many = Array.from({ length: 9 }, (_, i) => ({
        name: `db${i}`,
        isDefault: false,
        hasPreviousCopy: false,
        hasUnrecordedPreviousCopy: false,
      }));
      await mount(
        <ManageDatabases
          environment={env()}
          databases={many}
          orphanedCopies={[...orphans, { database: "lost", mechanism: "swap" }]}
        />
      );
      expect(text()).toContain("gone (dropped)");
      const input = container.querySelector("input") as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value"
        )?.set?.call(input, "lo");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await settle();
      expect(text()).toContain("lost (dropped)");
      expect(text()).not.toContain("gone (dropped)");
    });
  });
});

describe("restore dialog note", () => {
  it("adds nothing where the warning already says the current version is kept", async () => {
    await mount(<PreviousVersionNote environment={env()} />);
    expect(text()).toBe("");
  });

  it("says a safety dump is saved first where databases cannot be swapped", async () => {
    await mount(<PreviousVersionNote environment={env("mysql")} />);
    expect(text()).toContain("saved as a backup file first");
    act(() => root.unmount());
    container.remove();
    await mount(
      <PreviousVersionNote environment={env("postgres", "shared")} />
    );
    expect(text()).toContain("saved as a backup file first");
  });

  it("no longer calls a restore final", () => {
    for (const key of [
      "dangerNote",
      "confirmDescription",
      "confirmDescriptionCrossEnvironment",
    ] as const) {
      const note = messages.restoreDb[key];
      expect(note).not.toContain("cannot be undone");
      expect(note).toContain("previous version");
    }
    expect(messages.restoreDb.dangerNote).toBe(
      "Restoring replaces the current database. The current version is kept as the previous version until your next restore."
    );
  });
});
