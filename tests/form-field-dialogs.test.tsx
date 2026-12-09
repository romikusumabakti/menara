// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRoleProvider } from "@/components/project-role";
import messages from "../messages/en.json";

const mock = vi.hoisted(() => ({
  state: { lock: null, heldCount: 0 } as {
    lock: {
      lockedBy: { id: string; name: string } | null;
      reason: string;
      expiresAt: string;
    } | null;
    heldCount: number;
  },
  orgRole: "member",
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/web/api/deploy-locks", () => ({
  getDeployLockQuery: (id: string) => ({
    queryKey: ["deploy-locks", "getDeployLock", id],
    queryFn: async () => mock.state,
  }),
  lockEnvironment: vi.fn(),
  unlockEnvironment: vi.fn(),
  forceUnlockEnvironment: vi.fn(),
}));
vi.mock("@/web/api/session", () => ({
  meQuery: () => ({
    queryKey: ["me"],
    queryFn: async () => ({ user: { id: "u-me" }, orgRole: mock.orgRole }),
  }),
}));
vi.mock("@/web/api/backups", () => ({
  createDatabaseBackup: vi.fn(),
  getBackupListQuery: () => ({ queryKey: ["backups"] }),
}));
vi.mock("@/components/run-toasts", () => ({
  useRunToast: () => vi.fn(),
  useEnvPath: () => "/en/p/e",
}));
vi.mock("@/components/database-picker", () => ({
  DatabasePicker: ({ id }: { id?: string }) => <input id={id} readOnly />,
}));

import { BackupDatabase } from "../web/routes/$locale/_app/-components/env/backup-database";
import { DeployLockControl } from "../web/routes/$locale/_app/-components/env/deploys/deploy-lock";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ROLE = "engineer" as const;
let root: Root;
let container: HTMLDivElement;

async function mount(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ProjectRoleProvider role={ROLE}>{node}</ProjectRoleProvider>
        </IntlProvider>
      </QueryClientProvider>
    )
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const click = (text: string) =>
  act(async () => {
    const button = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === text
    );
    (button as HTMLElement).click();
  });

beforeEach(() => {
  mock.state = { lock: null, heldCount: 0 };
  mock.orgRole = "member";
  document.body.innerHTML = "";
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("dialog forms on Field", () => {
  it("lock reason is required with an inline error", async () => {
    await mount(<DeployLockControl environmentId="e1" />);
    await click(messages.deploys.lock.lock);
    const reason = document.querySelector<HTMLInputElement>(
      "#deploy-lock-reason"
    );
    expect(reason?.required).toBe(true);
    expect(reason?.getAttribute("aria-invalid")).not.toBe("true");
    expect(document.body.textContent).toContain(
      "Shown to anyone who tries to deploy. Up to 200 characters."
    );

    const form = reason?.closest("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
    });
    expect(reason?.getAttribute("aria-invalid")).toBe("true");
    const error = reason
      ?.closest("[data-slot=field]")
      ?.querySelector("[data-slot=field-error]");
    expect(error?.textContent).toBe(messages.common.required);
  });

  it("force unlock describes where the reason goes, not the lock hint", async () => {
    mock.state = {
      lock: {
        lockedBy: { id: "someone", name: "Dana" },
        reason: "Freeze",
        expiresAt: "2026-11-30T10:00:00Z",
      },
      heldCount: 0,
    };
    mock.orgRole = "admin";
    await mount(<DeployLockControl environmentId="e1" />);
    const more = document.querySelector(
      `button[aria-label="${messages.deploys.lock.moreActions}"]`
    );
    await act(async () => (more as HTMLElement).click());
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(
      (i) => i.textContent?.trim() === messages.deploys.lock.forceUnlock
    );
    await act(async () => (item as HTMLElement).click());
    const field = document
      .querySelector("#deploy-force-reason")
      ?.closest("[data-slot=field]");
    const text = field?.querySelector(
      "[data-slot=field-description]"
    )?.textContent;
    expect(text).toBe("Recorded in the activity log. Up to 200 characters.");
    expect(text).not.toBe(messages.deploys.lock.reasonHint);
  });

  it("backup note label says optional and sits last", async () => {
    await mount(
      <BackupDatabase
        environment={
          {
            id: "e1",
            services: [{ role: "db", type: "docker", dbName: "app", id: "s1" }],
          } as never
        }
        databases={[]}
      />
    );
    await click(messages.backupDb.runBackup);
    const fields = [
      ...document.querySelectorAll("[role=dialog] [data-slot=field]"),
    ];
    const note = document.querySelector("#backup-note");
    expect(fields.at(-1)?.contains(note)).toBe(true);
    expect(fields.at(-1)?.textContent).toContain("(optional)");
  });
});
