// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// The Restore form on an environment without a backend service (a supported
// state): the restart option is not offered, and the form still renders.

const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";
const ENGINEER = "engineer" as const;

// Started runs show a toast (components/run-toasts.tsx); recorded here.
const runToasts = vi.hoisted(() => ({
  start: vi.fn(),
  router: { push: vi.fn() },
}));
vi.mock("@/components/run-toasts", () => ({
  useRunToast: () => runToasts.start,
  useEnvPath: () => "/ACME/dev",
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock("@/web/api/backups", () => ({
  getBackupList: vi.fn(),
  restoreDatabaseBackup: vi.fn(),
}));

import { ProjectRoleProvider } from "@/components/project-role";
import type { EnvironmentWithServers } from "@/web/api/environments";
import { RestoreDatabase } from "../web/routes/$locale/_app/-components/env/restore-database";

const server = { id: "s1", name: "ACME 1", host: "192.0.2.10", port: 22 };
const dbService = {
  role: "db",
  serverId: "s1",
  server,
  serviceType: "docker",
  serviceName: "acme-postgres",
  dbType: "postgres",
  dbName: "acme",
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

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderForm(environment: EnvironmentWithServers) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ProjectRoleProvider role={ENGINEER}>
          <RestoreDatabase
            environment={environment}
            backups={[]}
            databases={[{ name: "acme", isDefault: true } as never]}
            sourceEnvironments={[]}
          />
        </ProjectRoleProvider>
      </IntlProvider>
    );
  });
  return container;
}

describe("RestoreDatabase", () => {
  it("restore form without a backend hides the restart option", () => {
    const el = renderForm(environmentWith([dbService]));
    expect(el.querySelector("#restore-backup-picker")).not.toBeNull();
    expect(el.querySelector("#restore-restart-backend")).toBeNull();
  });

  it("offers the restart option when the environment has a backend", () => {
    const el = renderForm(environmentWith([dbService, backendService]));
    expect(el.querySelector("#restore-restart-backend")).not.toBeNull();
    expect(el.textContent).toContain("acme-backend");
  });

  it("puts Advanced options after the backup picker and restart option", () => {
    const el = renderForm(environmentWith([dbService, backendService]));
    const advanced = [...el.querySelectorAll("button")].find(
      (b) => b.textContent === messages.restoreDb.advancedOptions
    );
    expect(advanced).toBeDefined();
    const follows = (node: Element | null) =>
      Boolean(
        node &&
          advanced &&
          node.compareDocumentPosition(advanced) &
            Node.DOCUMENT_POSITION_FOLLOWING
      );
    expect(follows(el.querySelector("#restore-backup-picker"))).toBe(true);
    expect(follows(el.querySelector("#restore-restart-backend"))).toBe(true);
  });
});
