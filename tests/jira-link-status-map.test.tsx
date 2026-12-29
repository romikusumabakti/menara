// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

const api = vi.hoisted(() => ({
  saveJiraLink: vi.fn(async (_data: unknown) => ({
    success: true as const,
    message: "saved",
  })),
  syncJiraProjectNow: vi.fn(),
  unlinkJiraProject: vi.fn(),
  refreshJiraStatusMap: vi.fn(async (_projectId: string) => ({
    success: true as const,
    data: [
      {
        id: "7",
        name: "Review",
        category: "indeterminate",
        status: "in_progress",
        isDefault: true,
      },
    ],
  })),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock("@/web/api/jira", () => api);

const { JiraLinkCard } = await import("../components/jira-link-card");

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const PROJECT = "00000000-0000-7000-8000-000000000001";
const CONNECTION = "00000000-0000-7000-8000-000000000002";

const link = (statusMap: unknown) =>
  ({
    projectId: PROJECT,
    connectionId: CONNECTION,
    jiraProjectKey: "ACME",
    jqlFilter: null,
    enabled: true,
    pushEnabled: true,
    statusMap,
    lastSyncAt: null,
    lastSyncStatus: null,
    lastSyncError: null,
    connection: {
      id: CONNECTION,
      name: "ACME Jira",
      baseUrl: "https://acme.example.com",
    },
  }) as never;

const MAP = [
  { id: "1", name: "To Do", category: "new", status: "open", isDefault: true },
  {
    id: "2",
    name: "Selected",
    category: "new",
    status: "open",
    isDefault: false,
  },
  {
    id: "3",
    name: "Doing",
    category: "indeterminate",
    status: "in_progress",
    isDefault: true,
  },
];

async function render(statusMap: unknown) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages}>
        <JiraLinkCard
          projectId={PROJECT}
          connections={
            [
              {
                id: CONNECTION,
                name: "ACME Jira",
                baseUrl: "https://acme.example.com",
              },
            ] as never
          }
          link={link(statusMap)}
          attachments={{
            total: 0,
            stored: 0,
            missing: [],
            running: false,
            lastSyncStatus: "ok",
          }}
          onReloadAttachments={vi.fn()}
        />
      </IntlProvider>
    );
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const button = (text: string) =>
  [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(text)
  );

describe("JiraLinkCard status mapping", () => {
  it("renders one row per Jira status", async () => {
    await render(MAP);
    expect(container.textContent).toContain(messages.jiraLink.statusMap.title);
    for (const name of ["To Do", "Selected", "Doing"])
      expect(container.textContent).toContain(name);
    expect(
      container.querySelectorAll("[data-slot=status-map-row]")
    ).toHaveLength(3);
  });

  it("shows the empty hint when no map is stored", async () => {
    await render(null);
    expect(container.textContent).toContain(messages.jiraLink.statusMap.empty);
  });

  it("submits the map with the default moved to another row", async () => {
    await render(MAP);
    const radio = container.querySelector<HTMLElement>(
      '[data-slot=status-map-row][data-id="2"] [role=radio]'
    );
    await act(async () => radio?.click());
    await act(async () => {
      container
        .querySelector("form")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        );
    });
    expect(api.saveJiraLink).toHaveBeenCalledOnce();
    const sent = api.saveJiraLink.mock.calls[0]?.[0] as {
      statusMap: { id: string; status: string; isDefault: boolean }[];
    };
    expect(sent.statusMap).toEqual([
      { id: "1", status: "open", isDefault: false },
      { id: "2", status: "open", isDefault: true },
      { id: "3", status: "in_progress", isDefault: true },
    ]);
  });

  it("replaces the rows with the refreshed map", async () => {
    await render(MAP);
    await act(async () => button(messages.jiraLink.statusMap.refresh)?.click());
    expect(api.refreshJiraStatusMap).toHaveBeenCalledWith(PROJECT);
    expect(container.textContent).toContain("Review");
    expect(container.textContent).not.toContain("Selected");
  });

  it("labels each row's controls with the Jira status name", async () => {
    await render(MAP);
    const labels = [...container.querySelectorAll("[aria-label]")].map((el) =>
      el.getAttribute("aria-label")
    );
    const { menaraStatus, default: isDefault } = messages.jiraLink.statusMap;
    for (const name of ["To Do", "Selected", "Doing"]) {
      expect(labels).toContain(`${name}: ${menaraStatus}`);
      expect(labels).toContain(`${name}: ${isDefault}`);
    }
  });
});
