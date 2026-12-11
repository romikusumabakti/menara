// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiskBanner } from "@/components/disk-banner";
import { DiskUsage } from "@/components/disk-usage";
import type { ServerDisk } from "@/lib/disk/types";
import messages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

const api = vi.hoisted(() => ({ checkDisk: vi.fn() }));
const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedChanges: () => {} }));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/servers",
  useSearchParams: () => new URLSearchParams(),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: vi.fn(), confirmTyping: vi.fn() }),
}));
vi.mock("@/web/api/servers", () => ({
  bulkDeleteServers: vi.fn(),
  deleteServer: vi.fn(),
  checkServerDisk: api.checkDisk,
}));
vi.mock("../web/routes/$locale/_app/-components/env/backup-database", () => ({
  BackupDatabase: () => null,
}));

import { BackupList } from "../web/routes/$locale/_app/-components/env/databases/backup-list";
import { DiskCard } from "../web/routes/$locale/_app/-components/servers/disk-card";
import { ServersClient } from "../web/routes/$locale/_app/-components/servers/servers-client";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const GiB = 1024 ** 3;
const NOW = "2026-12-03T10:00:00.000Z";

function mount(
  name: string,
  totalGiB: number,
  freeGiB: number,
  paths: string[] = [name]
) {
  return {
    mount: name,
    paths,
    totalBytes: totalGiB * GiB,
    freeBytes: freeGiB * GiB,
    checkedAt: NOW,
  };
}
const disk = (
  status: ServerDisk["status"],
  mounts: ReturnType<typeof mount>[],
  error?: string
): ServerDisk => ({ checkedAt: NOW, status, mounts, error });

const OK = disk("ok", [mount("/", 100, 60)]);
const CRITICAL = disk("critical", [mount("/", 100, 60), mount("/var", 100, 1)]);
const WARNING = disk("warning", [
  mount("db:/backups", 100, 8, ["/backups"]),
  mount("/", 100, 60),
]);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let restoreLayout = () => {};

async function render(node: React.ReactNode) {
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

async function render2(node: React.ReactNode) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

const text = () => document.body.textContent ?? "";
const click = (el: Element | undefined) =>
  act(async () => {
    (el as HTMLElement).click();
  });

function server(id: string, name: string, d: ServerDisk | null) {
  return {
    id,
    name,
    host: "192.0.2.10",
    username: "root",
    auth: "key" as const,
    port: 22,
    hasPassword: false,
    hostKeyFingerprint: null,
    hostKeyPinnedAt: null,
    hostKeyMismatch: false,
    offeredFingerprint: null,
    sshKeyId: null,
    keyMarker: null,
    sshFrom: null,
    keyError: null,
    sftpRoot: "/",
    placement: "restricted" as const,
    infraOnly: false,
    preflight: null,
    preflightAt: null,
    disk: d,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe("servers list Disk column", () => {
  it("shows the fullest mount per server and a dash when unknown", async () => {
    await render(
      <ServersClient
        can={{ manage: true, terminal: () => true, files: () => true }}
        servers={
          [
            server("s1", "a-ok", OK),
            server("s2", "b-critical", CRITICAL),
            server("s3", "c-never", null),
            server("s4", "d-unknown", disk("unknown", [], "unreachable")),
          ] as never
        }
      />
    );
    const headers = [...document.querySelectorAll("th")].map(
      (th) => th.textContent
    );
    expect(headers).toContain(messages.disk.column);
    const rows = [...document.querySelectorAll("tbody tr")];
    const cell = (i: number) => rows[i]?.querySelector("[data-disk-status]");
    expect(cell(0)?.getAttribute("data-disk-status")).toBe("ok");
    expect(cell(0)?.textContent).toContain("60 GB free");
    expect(cell(1)?.getAttribute("data-disk-status")).toBe("critical");
    expect(cell(1)?.textContent).toContain("1 GB free");
    expect(cell(2)).toBeNull();
    expect(rows[2]?.textContent).toContain("—");
    expect(cell(3)).toBeNull();
    expect(rows[3]?.textContent).toContain("—");
  });
});

describe("DiskUsage", () => {
  it("reports the used share on the bar", async () => {
    await render(<DiskUsage disk={OK} />);
    const meter = document.querySelector("[role='meter']");
    expect(meter?.getAttribute("aria-valuenow")).toBe("40");
  });
});

describe("DiskUsage accessibility", () => {
  it("puts the status in the meter's accessible name", async () => {
    await render(<DiskUsage disk={CRITICAL} />);
    expect(
      document.querySelector("[role='meter']")?.getAttribute("aria-label")
    ).toBe("99% used, Critical");
  });

  it("gives the dash a text alternative", async () => {
    await render(<DiskUsage disk={null} />);
    expect(text()).toContain(messages.disk.notChecked);
    await act(async () => root.unmount());
    container.remove();
    await render(<DiskUsage disk={disk("unknown", [], "timeout")} />);
    expect(text()).toContain(messages.disk.unknown);
  });
});

describe("DiskBanner Check now", () => {
  const servers = [
    { id: "s2", name: "web-2", disk: WARNING },
    { id: "s3", name: "web-3", disk: CRITICAL },
  ];
  const checkButtons = () =>
    [...document.querySelectorAll("button")].filter((b) =>
      b.textContent?.includes(messages.disk.checkNow)
    );

  it("keeps a critical banner's description muted; only the title is red", async () => {
    await render(
      <DiskBanner servers={[{ id: "s3", name: "web-3", disk: CRITICAL }]} />
    );
    const banner = document.querySelector('[data-disk-banner="critical"]');
    expect(banner?.className).toContain(
      "*:data-[slot=alert-description]:text-muted-foreground"
    );
    expect(banner?.className).not.toContain(
      "*:data-[slot=alert-description]:text-destructive/90"
    );
  });

  it("offers a check per affected server and calls the route", async () => {
    api.checkDisk.mockResolvedValue(OK);
    await render(<DiskBanner servers={servers} />);
    expect(checkButtons()).toHaveLength(2);
    await click(checkButtons()[1]);
    expect(api.checkDisk).toHaveBeenCalledWith("s3");
    expect(toast.success).toHaveBeenCalledWith(messages.disk.checked);
  });

  it("shows the new status after the refetch", async () => {
    api.checkDisk.mockResolvedValue(OK);
    await render(<DiskBanner servers={servers} />);
    await click(checkButtons()[0]);
    await render2(
      <DiskBanner servers={[{ id: "s2", name: "web-2", disk: OK }]} />
    );
    expect(container.textContent).toBe("");
  });

  it("surfaces a refusal such as the strong sign-in message", async () => {
    api.checkDisk.mockRejectedValue(new Error("Sign in with a passkey"));
    await render(<DiskBanner servers={servers} />);
    await click(checkButtons()[0]);
    expect(toast.error).toHaveBeenCalledWith("Sign in with a passkey");
  });
});

describe("DiskBanner", () => {
  it("puts Check now in the action slot for a single server", async () => {
    await render(
      <DiskBanner servers={[{ id: "1", name: "web-1", disk: CRITICAL }]} />
    );
    const slot = document.querySelector("[data-slot=alert-action]");
    expect(slot?.textContent).toContain(messages.disk.checkNow);
    expect(
      document.querySelector("[data-slot=alert-description]")?.textContent
    ).not.toContain(messages.disk.checkNow);
  });

  it("shows nothing when every server is fine, unknown or unmeasured", async () => {
    await render(
      <DiskBanner
        servers={[
          { id: "1", name: "web-1", disk: OK },
          { id: "2", name: "web-2", disk: null },
          { id: "3", name: "web-3", disk: disk("unknown", []) },
        ]}
      />
    );
    expect(container.textContent).toBe("");
  });

  it("names the server, the mount and the free space of a low disk", async () => {
    await render(
      <DiskBanner
        servers={[
          { id: "1", name: "web-1", disk: OK },
          { id: "2", name: "web-2", disk: WARNING },
          { id: "2", name: "web-2", disk: WARNING },
        ]}
      />
    );
    expect(text()).toContain(messages.disk.bannerTitleWarning);
    expect(text()).toContain("web-2");
    expect(text()).toContain("/backups (in db)");
    expect(text()).toContain("8 GB left of 100 GB");
    expect(text()).not.toContain("web-1");
    expect(document.querySelectorAll("li")).toHaveLength(1);
  });

  it("escalates the title when a mount is critical", async () => {
    await render(
      <DiskBanner servers={[{ id: "1", name: "web-1", disk: CRITICAL }]} />
    );
    expect(text()).toContain(messages.disk.bannerTitleCritical);
    expect(text()).toContain("/var has 1 GB left");
  });
});

describe("DiskCard", () => {
  it("lists mounts with their paths and the last check", async () => {
    await render(<DiskCard serverId="s1" disk={WARNING} canCheck={false} />);
    expect(text()).toContain("/backups (in db)");
    expect(text()).toContain("8 GB free / 100 GB");
    expect(text()).toContain("Last check");
  });

  it("shows the coded probe error", async () => {
    await render(
      <DiskCard
        serverId="s1"
        disk={disk("unknown", [], "unreachable")}
        canCheck={false}
      />
    );
    expect(text()).toContain(messages.disk.errors.unreachable);
  });

  it("hides Check now without permission", async () => {
    await render(<DiskCard serverId="s1" disk={OK} canCheck={false} />);
    expect(text()).not.toContain(messages.disk.checkNow);
  });

  it("runs the check for a permitted user", async () => {
    api.checkDisk.mockResolvedValue(OK);
    await render(<DiskCard serverId="s1" disk={null} canCheck />);
    const button = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === messages.disk.checkNow
    );
    await click(button);
    expect(api.checkDisk).toHaveBeenCalledWith("s1");
    expect(toast.success).toHaveBeenCalledWith(messages.disk.checked);
  });

  it("surfaces a refusal such as the strong sign-in message", async () => {
    api.checkDisk.mockRejectedValue(new Error("Sign in with a passkey"));
    await render(<DiskCard serverId="s1" disk={null} canCheck />);
    const button = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === messages.disk.checkNow
    );
    await click(button);
    expect(toast.error).toHaveBeenCalledWith("Sign in with a passkey");
  });
});

describe("Backup toolbar summary", () => {
  const env = (d: ServerDisk | null, backupPath: string | null) =>
    ({
      id: "e1",
      services: [
        {
          role: "db",
          dbBackupPath: backupPath,
          server: { id: "s2", name: "db-1", disk: d },
        },
      ],
    }) as never;
  const backups = [
    { name: "a.sql.gz", size: 2 * GiB, modifiedAt: NOW },
    { name: "b.sql.gz", size: GiB, modifiedAt: NOW },
  ] as never;
  const props = {
    databases: [],
    backups,
    canBackup: false,
    canRestore: false,
    sourceEnvironments: [],
  };

  it("adds the sizes and the free space of the folder's mount", async () => {
    await render(
      <BackupList environment={env(WARNING, "/backups")} {...props} />
    );
    const footer = document.querySelector(
      '[data-slot="table-count"]'
    )?.textContent;
    expect(footer).toContain("2 backups");
    expect(footer).toContain("3 GB");
    expect(footer).toContain("8 GB free");
  });

  it("does not crash for an environment without a database service", async () => {
    await render(
      <BackupList
        environment={{ id: "e1", services: [] } as never}
        {...props}
      />
    );
    expect(
      document.querySelector('[data-slot="table-count"]')?.textContent
    ).toContain("3 GB");
  });

  it("only totals when the folder's mount is unknown", async () => {
    await render(<BackupList environment={env(OK, "/backups")} {...props} />);
    const footer = document.querySelector(
      '[data-slot="table-count"]'
    )?.textContent;
    expect(footer).toContain("3 GB");
    expect(footer).not.toContain("free");
  });
});
