// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRoleProvider } from "@/components/project-role";
import messages from "../messages/en.json";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/web/api/deploy-locks", () => ({
  getDeployLockQuery: (id: string) => ({
    queryKey: ["deploy-locks", "getDeployLock", id],
    queryFn: async () => ({ lock: null, heldCount: 0 }),
  }),
  lockEnvironment: vi.fn(),
  unlockEnvironment: vi.fn(),
  forceUnlockEnvironment: vi.fn(),
}));
vi.mock("@/web/api/session", () => ({
  meQuery: () => ({
    queryKey: ["me"],
    queryFn: async () => ({ user: { id: "u-me" }, orgRole: "member" }),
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
