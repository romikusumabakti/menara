// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/web/api/client";
import messages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

const FP_OLD = "AA:BB:CC:DD";
const FP_NEW = "11:22:33:44";

const api = vi.hoisted(() => ({
  previewConnection: vi.fn(),
  createConnection: vi.fn(),
  updateConnection: vi.fn(),
  deleteConnection: vi.fn(),
  testConnection: vi.fn(),
  trustCertificate: vi.fn(),
  syncNow: vi.fn(),
}));
const dialog = vi.hoisted(() => ({ confirm: vi.fn(), confirmTyping: vi.fn() }));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/admin/proxmox",
  useSearchParams: () => new URLSearchParams(),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/components/dialog-provider", () => ({ useDialog: () => dialog }));
vi.mock("@/web/api/proxmox", () => ({
  listConnectionsQuery: () => ({
    queryKey: ["proxmox", "listConnections"],
    queryFn: () => [],
  }),
  ...api,
}));

const { ConnectionsClient } = await import(
  "../web/routes/$locale/_app/-components/admin/proxmox/connections-client"
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const row = (over: Record<string, unknown> = {}) => ({
  id: "c1",
  name: "node-a",
  apiUrl: "https://10.0.0.5:8006",
  tokenId: "menara@pve!menara",
  fingerprint: FP_OLD,
  hasToken: true,
  guestCount: 7,
  lastSyncAt: null,
  lastErrorCode: null,
  lastErrorParams: null,
  ...over,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let restoreLayout: () => void;

async function render(rows: ReturnType<typeof row>[]) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages}>
          <ConnectionsClient connections={rows as never} />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

const buttons = () => [
  ...document.querySelectorAll<HTMLButtonElement>("button, [role='menuitem']"),
];
const button = (label: string) =>
  buttons().find((b) => b.textContent?.trim() === label);
const click = (el: Element | undefined | null) =>
  act(async () => (el as HTMLElement | undefined)?.click());
const field = (name: string) =>
  document.querySelector<HTMLInputElement>(`input[name='${name}']`);

async function type(el: HTMLInputElement | null, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  await act(async () => {
    setter?.call(el, value);
    el?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const checkbox = () =>
  document.querySelector<HTMLElement>("[role='checkbox']") ?? undefined;

async function openRowMenu() {
  const trigger = document.querySelector<HTMLElement>(
    `button[aria-label='${messages.common.openMenu}']`
  );
  await act(async () => {
    trigger?.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0 })
    );
    trigger?.click();
  });
}

beforeEach(() => {
  restoreLayout = stubTableLayout({ regionHeight: () => 2000 });
  for (const fn of Object.values(api)) fn.mockReset();
  dialog.confirm.mockReset();
  api.previewConnection.mockResolvedValue({ fingerprint: FP_NEW });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  restoreLayout();
});

describe("add connection", () => {
  async function toDetails() {
    await click(button(messages.proxmoxAdmin.addConnection));
    await type(field("apiUrl"), "https://10.0.0.5:8006");
    await click(button(messages.proxmoxAdmin.fetchFingerprint));
  }

  it("shows the fetched fingerprint and requires the confirmation before saving", async () => {
    await render([]);
    await toDetails();
    expect(document.body.textContent).toContain(FP_NEW);
    expect(document.body.textContent).toContain(
      messages.proxmoxAdmin.fingerprintConfirm
    );
    await type(field("name"), "node-b");
    await type(field("tokenId"), "menara@pve!menara");
    await type(field("tokenSecret"), "s3cret");
    const save = button(messages.proxmoxAdmin.save);
    expect(save?.disabled).toBe(true);
    await click(save);
    expect(api.createConnection).not.toHaveBeenCalled();

    await click(checkbox());
    expect(button(messages.proxmoxAdmin.save)?.disabled).toBe(false);
    api.createConnection.mockResolvedValue({});
    await click(button(messages.proxmoxAdmin.save));
    expect(api.createConnection).toHaveBeenCalledWith({
      name: "node-b",
      apiUrl: "https://10.0.0.5:8006",
      tokenId: "menara@pve!menara",
      tokenSecret: "s3cret",
      fingerprint: FP_NEW,
    });
  });

  it("renders the translated text of a refusal code", async () => {
    await render([]);
    await toDetails();
    await type(field("name"), "node-b");
    await type(field("tokenId"), "menara@pve!menara");
    await type(field("tokenSecret"), "bad");
    await click(checkbox());
    api.createConnection.mockRejectedValue(
      new ApiError(502, "English fallback", "proxmoxUnauthorized")
    );
    await click(button(messages.proxmoxAdmin.save));
    expect(document.body.textContent).toContain(
      messages.proxmox.errors.proxmoxUnauthorized
    );
    expect(document.body.textContent).not.toContain("English fallback");
  });
});

describe("edit connection", () => {
  it("never prefills the secret and sends none when it is left empty", async () => {
    await render([row()]);
    await openRowMenu();
    await click(button(messages.common.edit));
    const secret = field("tokenSecret");
    expect(secret).not.toBeNull();
    expect(secret?.value).toBe("");
    expect(document.body.textContent).toContain(
      messages.proxmoxAdmin.secretKeepHelp
    );
    api.updateConnection.mockResolvedValue({});
    await type(field("name"), "node-a2");
    await click(button(messages.proxmoxAdmin.save));
    expect(api.updateConnection).toHaveBeenCalledWith("c1", {
      name: "node-a2",
      tokenId: "menara@pve!menara",
    });
  });
});

describe("trust new certificate", () => {
  it("is offered only after a certificate change", async () => {
    await render([row()]);
    await openRowMenu();
    expect(button(messages.proxmoxAdmin.trust)).toBeUndefined();
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";

    await render([row({ lastErrorCode: "proxmoxCertificateChanged" })]);
    await openRowMenu();
    expect(button(messages.proxmoxAdmin.trust)).toBeDefined();
  });

  it("shows the old and the new fingerprint and needs the confirmation", async () => {
    await render([row({ lastErrorCode: "proxmoxCertificateChanged" })]);
    await openRowMenu();
    await click(button(messages.proxmoxAdmin.trust));
    expect(api.previewConnection).toHaveBeenCalledWith("https://10.0.0.5:8006");
    expect(document.body.textContent).toContain(FP_OLD);
    expect(document.body.textContent).toContain(FP_NEW);
    const confirm = button(messages.proxmoxAdmin.trustAction);
    expect(confirm?.disabled).toBe(true);
    await click(checkbox());
    api.trustCertificate.mockResolvedValue({});
    await click(button(messages.proxmoxAdmin.trustAction));
    expect(api.trustCertificate).toHaveBeenCalledWith("c1", FP_NEW);
  });
});

describe("delete connection", () => {
  it("says that linked servers stay but lose their Proxmox link", async () => {
    await render([row()]);
    dialog.confirm.mockResolvedValue(false);
    await openRowMenu();
    await click(button(messages.common.delete));
    expect(dialog.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ destructive: true })
    );
    const description = dialog.confirm.mock.calls[0]?.[0].description;
    expect(description).toBe(
      messages.proxmoxAdmin.deleteDescription.replace("{name}", "node-a")
    );
    expect(description).toMatch(/stay in/);
    expect(description).toMatch(/lose their Proxmox link/);
  });
});

describe("list rows", () => {
  it("words the last error from its code", async () => {
    await render([row({ lastErrorCode: "proxmoxUnreachable" })]);
    expect(container.textContent).toContain(
      messages.proxmox.errors.proxmoxUnreachable
    );
    expect(container.textContent).toContain("7");
  });
});
