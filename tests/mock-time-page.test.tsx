// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRoleProvider } from "@/components/project-role";
import type { ProjectRole } from "@/lib/permissions";
import type { EnvironmentWithServers } from "@/web/api/environments";
import messages from "../messages/en.json";

// The mock-time page on an environment without a backend service (a supported
// state): it explains that mock time needs one instead of crashing, and links
// to Settings for people who can edit the environment.

const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";

const state = vi.hoisted(() => ({
  role: "engineer" as string,
  services: [] as object[],
}));

// Stand in for the route object so the page component reads its params and
// context without a router.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createFileRoute: () => (options: object) => ({
    options,
    useParams: () => ({ projectKey: "ACME", envSlug: "sandbox" }),
    useRouteContext: () => ({ environmentId: ENV, role: state.role }),
  }),
}));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/hooks/use-project-name", () => ({ useProjectName: () => "ACME" }));
vi.mock("@/web/api/environments", () => ({
  getEnvironmentByIdQuery: (id: string) => ({
    queryKey: ["environment", id],
    queryFn: async () => ({
      id,
      name: "ACME Sandbox",
      projectId: "p1",
      services: state.services,
    }),
  }),
}));
// The clock forms: every mutation succeeds and is recorded; confirmations are
// accepted.
const clockApi = vi.hoisted(() => {
  const clock = {
    now: "2026-12-10T08:00:00.000Z",
    mocked: true,
    frozen: false,
  };
  const ok = async () => ({ success: true, data: clock }) as const;
  const run = async () => ({ success: true, runId: "run-1" }) as const;
  const failure = { legacyRead: null as string | null };
  const getClockState = vi.fn(ok);
  return {
    clock,
    failure,
    getClockState,
    getClockStateQuery: (id: string) => ({
      queryKey: ["mock-time", "getClockState", [id]],
      queryFn: () => getClockState(),
    }),
    travelClock: vi.fn(ok),
    freezeClock: vi.fn(ok),
    advanceClock: vi.fn(ok),
    resetClock: vi.fn(async () => ({ success: true, data: null }) as const),
    mockProjectTimeLegacy: vi.fn(run),
    advanceClockLegacy: vi.fn(run),
    resetClockLegacy: vi.fn(run),
    getClockStateLegacyQuery: (id: string) => ({
      queryKey: ["mock-time", "getClockStateLegacy", [id]],
      queryFn: async () =>
        failure.legacyRead === null
          ? ok()
          : ({ success: false, error: failure.legacyRead } as const),
    }),
  };
});
vi.mock("@/web/api/mock-time", () => clockApi);
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: async () => true }),
}));
vi.mock("@/components/run-toasts", () => ({
  useRunToast: () => () => {},
  useEnvPath: () => "/ACME/sandbox",
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

// The page-level tests stand the clock forms in; they are tested below.
vi.mock(
  "../web/routes/$locale/_app/-components/env/mock-time/mock-time",
  () => ({
    MockTime: () => <p>clock-form</p>,
  })
);

const { Route } = await import(
  "../web/routes/$locale/_app/$projectKey.$envSlug.mock-time"
);
const { MockTimeApi } = await import(
  "../web/routes/$locale/_app/-components/env/mock-time/mock-time-api"
);
const { MockTimeLegacy } = await import(
  "../web/routes/$locale/_app/-components/env/mock-time/mock-time-legacy"
);
const MockTimePage = (Route as unknown as { options: { component: React.FC } })
  .options.component;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function renderPage() {
  const queryClient = new QueryClient();
  await queryClient.prefetchQuery({
    queryKey: ["environment", ENV],
    queryFn: async () => ({
      id: ENV,
      name: "ACME Sandbox",
      projectId: "p1",
      services: state.services,
    }),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <MockTimePage />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  return container;
}

describe("mock-time page", () => {
  it("mock-time page without a backend explains instead of crashing", async () => {
    state.role = "engineer";
    state.services = [];
    const el = await renderPage();
    expect(el.textContent).toContain(messages.mockTime.noBackend);
    expect(el.textContent).not.toContain("clock-form");
    const link = el.querySelector(
      'a[href="/ACME/sandbox/settings?tab=source"]'
    );
    expect(link).not.toBeNull();
    expect(link?.textContent).toMatch(/\S/);
  });

  it("offers no Settings link to someone who cannot edit the environment", async () => {
    state.role = "qa";
    state.services = [];
    const el = await renderPage();
    expect(el.textContent).toContain(messages.mockTime.noBackend);
    expect(el.querySelector("a")).toBeNull();
  });

  it("shows the clock form when the environment has a backend", async () => {
    state.role = "engineer";
    state.services = [{ role: "backend", serviceName: "acme-api" }];
    const el = await renderPage();
    expect(el.textContent).toContain("clock-form");
    expect(el.textContent).not.toContain(messages.mockTime.noBackend);
  });

  it("header and clock share one width", async () => {
    state.role = "engineer";
    state.services = [{ role: "backend", serviceName: "acme-api" }];
    const el = await renderPage();
    const page = el.querySelector("[data-slot=mock-time-page]");
    expect(page?.querySelector("h1")?.textContent).toBe(
      messages.mockTime.title
    );
    expect(page?.textContent).toContain("clock-form");
  });

  it("header and the no-backend notice share one width", async () => {
    state.role = "engineer";
    state.services = [];
    const el = await renderPage();
    const page = el.querySelector("[data-slot=mock-time-page]");
    expect(page?.querySelector("h1")).not.toBeNull();
    expect(page?.textContent).toContain(messages.mockTime.noBackend);
  });

  it("the loading skeleton has the page's one column and one card", async () => {
    const { MockTimePending } = await import(
      "@/web/routes/$locale/_app/-components/env/skeletons"
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<MockTimePending />));
    const page = container.querySelector("[data-slot=mock-time-page]");
    expect(page).not.toBeNull();
    expect(page?.querySelectorAll(":scope > [data-slot=card]")).toHaveLength(1);
  });

  it("words the NTP resync label in every locale", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const own = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
      expect(own.mockTime?.reset?.resync, `${locale}`).toMatch(/\S/);
    }
  });

  it("words the no-backend messages in every locale", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const own = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as Record<string, Record<string, string>>;
      for (const [section, key] of [
        ["mockTime", "noBackend"],
        ["mockTime", "noBackendDescription"],
        ["mockTime", "openSettings"],
        ["actionErrors", "noBackendService"],
        ["runErrors", "noBackendService"],
      ] as const) {
        expect(own[section]?.[key], `${locale} ${section}.${key}`).toMatch(
          /\S/
        );
      }
    }
  });
});

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Mode = "api" | "legacy";

// A project role that may control the clock.
const CLOCK_ROLE: ProjectRole = "engineer";

const environment = {
  id: ENV,
  name: "ACME Sandbox",
  projectId: "p1",
  services: [{ role: "backend", serviceName: "acme-api" }],
} as unknown as EnvironmentWithServers;

async function renderClock(mode: Mode, role: ProjectRole = CLOCK_ROLE) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const Form = mode === "api" ? MockTimeApi : MockTimeLegacy;
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ProjectRoleProvider role={role}>
            <Form environment={environment} />
          </ProjectRoleProvider>
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  // Let the initial clock read settle.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

function buttonNamed(el: HTMLElement, name: string) {
  const found = [...el.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  );
  if (!found) throw new Error(`no button named ${name}`);
  return found;
}

async function click(button: HTMLElement) {
  await act(async () => {
    button.click();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const cards = (el: HTMLElement) =>
  [...el.querySelectorAll<HTMLElement>("[data-slot=card]")].filter(
    (card) => !card.parentElement?.closest("[data-slot=card]")
  );

const ISO_MINUTE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/;

describe("mock-time clock forms", () => {
  beforeEach(() => {
    clockApi.clock.mocked = true;
    clockApi.clock.frozen = false;
    clockApi.failure.legacyRead = null;
    vi.clearAllMocks();
  });

  const buttonNames = (el: HTMLElement) =>
    [...el.querySelectorAll("button")].map((b) => b.textContent?.trim());

  it("legacy reset stays offered, subdued, when the server clock reads real time", async () => {
    // Only Reset turns NTP back on, and a clock within the drift threshold
    // may still have NTP off (a small step, a failed run).
    clockApi.clock.mocked = false;
    const el = await renderClock("legacy");
    const reset = buttonNamed(el, messages.mockTime.reset.resync);
    expect(reset.className.split(/\s+/)).not.toContain("text-destructive");
  });

  it("API clock controls stay disabled until the first read lands", async () => {
    clockApi.clock.mocked = false;
    let release: () => void = () => {};
    clockApi.getClockState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ success: true, data: clockApi.clock });
        })
    );
    const el = await renderClock("api");
    expect(el.querySelector("[role=status]")).not.toBeNull();
    expect(buttonNamed(el, messages.mockTime.travel.submit).disabled).toBe(
      true
    );
    expect(buttonNamed(el, messages.mockTime.freeze.submitAt).disabled).toBe(
      true
    );
    await act(async () => {
      release();
      // The query cache notifies on a later task than the resolve.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(buttonNamed(el, messages.mockTime.freeze.submitNow).disabled).toBe(
      false
    );
  });

  it("API clock is read again on Refresh", async () => {
    const el = await renderClock("api");
    expect(clockApi.getClockState).toHaveBeenCalledTimes(1);
    await click(buttonNamed(el, messages.mockTime.clockState.refresh));
    expect(clockApi.getClockState).toHaveBeenCalledTimes(2);
  });

  it("API clock is read again when the tab regains focus", async () => {
    // Someone else on the shared environment may have moved the clock.
    await renderClock("api");
    expect(clockApi.getClockState).toHaveBeenCalledTimes(1);
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    focusManager.setFocused(undefined);
    expect(clockApi.getClockState).toHaveBeenCalledTimes(2);
  });

  it("API clock that can no longer be read offers no stale controls", async () => {
    const el = await renderClock("api");
    expect(buttonNames(el)).toContain(messages.mockTime.freeze.submitNow);
    // The network drops: the refetch throws (not an API failure result).
    clockApi.getClockState.mockRejectedValueOnce(new Error("offline"));
    await click(buttonNamed(el, messages.mockTime.clockState.refresh));
    expect(cards(el)[0]?.textContent).toContain("offline");
    expect(buttonNames(el)).not.toContain(messages.mockTime.freeze.submitNow);
    expect(buttonNames(el)).not.toContain(messages.mockTime.reset.submit);
  });

  it("API clock controls stay disabled while the first read waits offline", async () => {
    onlineManager.setOnline(false);
    try {
      const el = await renderClock("api");
      expect(buttonNamed(el, messages.mockTime.travel.submit).disabled).toBe(
        true
      );
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("API resume travels to the freshly read instant", async () => {
    clockApi.clock.frozen = true;
    const el = await renderClock("api");
    // Someone else stepped the shared clock since this tab read it.
    clockApi.getClockState.mockResolvedValueOnce({
      success: true,
      data: { now: "2026-12-11T08:00:00.000Z", mocked: true, frozen: true },
    });
    await click(buttonNamed(el, messages.mockTime.resume.submit));
    expect(clockApi.travelClock).toHaveBeenLastCalledWith(
      ENV,
      "2026-12-11T08:00:00.000Z"
    );
  });

  it("legacy reset and step offered when the clock read fails", async () => {
    clockApi.failure.legacyRead = "ssh";
    const el = await renderClock("legacy");
    expect(buttonNames(el)).toContain(messages.mockTime.reset.resync);
    expect(el.querySelector("#legacy-advance-amount")).not.toBeNull();
  });

  it("API read failure offers no Freeze or Step", async () => {
    clockApi.getClockState.mockResolvedValueOnce({
      success: false,
      error: "down",
    } as never);
    const el = await renderClock("api");
    expect(cards(el)[0]?.textContent).toContain("down");
    expect(buttonNames(el)).not.toContain(messages.mockTime.freeze.submitNow);
    expect(el.querySelector("#api-advance-amount")).toBeNull();
    expect(buttonNamed(el, messages.mockTime.clockState.refresh).disabled).toBe(
      false
    );
  });

  it("status line for a frozen mocked clock", async () => {
    clockApi.clock.frozen = true;
    const el = await renderClock("api");
    const [clock] = cards(el);
    const status = clock?.querySelector("[data-slot=clock-status]");
    expect(status?.textContent).toContain(messages.mockTime.clockState.mocked);
    expect(status?.textContent).toContain(messages.mockTime.clockState.frozen);
    expect(clock?.querySelector("[data-slot=badge]")).toBeNull();
  });

  it("status line for a real clock says only real time", async () => {
    clockApi.clock.mocked = false;
    const el = await renderClock("api");
    const status = cards(el)[0]?.querySelector("[data-slot=clock-status]");
    expect(status?.textContent).toBe(messages.mockTime.clockState.real);
  });

  it("the hero clock shows the time large and the date with its zone below", async () => {
    clockApi.clock.frozen = true;
    const el = await renderClock("api");
    const clock = cards(el)[0] as HTMLElement;
    expect(clock.querySelector("[data-slot=clock-time]")?.textContent).toBe(
      "08:00:00"
    );
    const date = clock.querySelector("[data-slot=clock-date]")?.textContent;
    expect(date).toContain("Dec 10, 2026");
    expect(date).toContain("UTC");
    expect(date).toMatch(/^Thu/);
  });

  for (const mode of ["api", "legacy"] as const) {
    it(`mode shown as text (${mode})`, async () => {
      const el = await renderClock(mode);
      expect(cards(el)[0]?.textContent).toContain(
        `via ${mode === "api" ? messages.mockTime.modeApi : messages.mockTime.modeLegacy}`
      );
    });

    it(`one Clock card holds the date field, no card inside a card (${mode})`, async () => {
      const el = await renderClock(mode);
      expect(el.querySelector("[data-slot=card] [data-slot=card]")).toBeNull();
      expect(cards(el)).toHaveLength(1);
      expect(cards(el)[0]?.querySelector("[id$=-date]")).not.toBeNull();
    });

    it(`Travel sits in the Clock card, before the step and freeze controls (${mode})`, async () => {
      // QA travel most: the primary action comes right after the clock's
      // state, the state-driven controls after it.
      for (const frozen of [false, true]) {
        clockApi.clock.frozen = frozen;
        const el = await renderClock(mode);
        const [clock] = cards(el);
        expect(clock?.textContent).toContain(
          messages.mockTime.clockState.title
        );
        const travel = buttonNamed(
          clock as HTMLElement,
          messages.mockTime.travel.submit
        );
        const step = clock?.querySelector(`#${mode}-advance-amount`);
        const later =
          step ??
          buttonNamed(clock as HTMLElement, messages.mockTime.freeze.submitNow);
        expect(
          travel.compareDocumentPosition(later) &
            Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
        // And after the clock's status line.
        const status = clock?.querySelector("[data-slot=clock-status]");
        expect(
          (status?.compareDocumentPosition(travel) ?? 0) &
            Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
        act(() => root?.unmount());
        container?.remove();
      }
    });

    it(`Travel is still offered when the clock read fails (${mode})`, async () => {
      if (mode === "api") {
        clockApi.getClockState.mockResolvedValueOnce({
          success: false,
          error: "down",
        } as never);
      } else {
        clockApi.failure.legacyRead = "ssh";
      }
      const el = await renderClock(mode);
      const [clock] = cards(el);
      expect(cards(el)).toHaveLength(1);
      expect(
        buttonNamed(clock as HTMLElement, messages.mockTime.travel.submit)
          .disabled
      ).toBe(false);
    });

    it(`clock card actions (${mode})`, async () => {
      const el = await renderClock(mode);
      const action = cards(el)[0]?.querySelector<HTMLElement>(
        "[data-slot=card-action]"
      );
      const names = [...(action?.querySelectorAll("button") ?? [])].map((b) =>
        b.textContent?.trim()
      );
      expect(names).toEqual([
        messages.mockTime.clockState.refresh,
        messages.mockTime.reset.submit,
      ]);
    });

    it(`set date & time is a heading inside the Clock card (${mode})`, async () => {
      const el = await renderClock(mode);
      const [clock] = cards(el);
      const titles = [
        ...(clock?.querySelectorAll("[data-slot=card-title]") ?? []),
      ].map((n) => n.textContent);
      expect(titles).not.toContain(messages.mockTime.target.title);
      const heading = [...(clock?.querySelectorAll("h3") ?? [])].find(
        (n) => n.textContent === messages.mockTime.target.title
      );
      expect(heading).toBeTruthy();
      expect(clock?.textContent).toContain(
        mode === "api"
          ? messages.mockTime.target.description
          : messages.mockTime.target.descriptionLegacy
      );
    });

    it(`the date field is not stretched (${mode})`, async () => {
      const el = await renderClock(mode);
      const field = el
        .querySelector("[id$=-date]")
        ?.closest("[data-slot=field]");
      expect(field?.className).not.toContain("flex-1");
      // A size-contained (`@container`) group would size its content to 0
      // and let the buttons cover the date.
      const group = field?.closest("[data-slot=field-group]");
      expect(group?.className).toContain("[container-type:normal]");
    });

    it(`step row disabled without clock control (${mode})`, async () => {
      clockApi.clock.frozen = true;
      const el = await renderClock(mode, "viewer");
      expect(buttonNamed(el, messages.mockTime.advance.forward).disabled).toBe(
        true
      );
    });
  }

  it("step row is one button group in fixed left-to-right order", async () => {
    clockApi.clock.frozen = true;
    const el = await renderClock("api");
    const group = el.querySelector<HTMLElement>("[data-slot=button-group]");
    expect(group?.closest("fieldset")?.getAttribute("dir")).toBe("ltr");
    const order = [
      ...(group?.querySelectorAll<HTMLElement>("button, input") ?? []),
    ].map((n) => n.id || n.textContent?.trim());
    expect(order[0]).toBe(messages.mockTime.advance.backward);
    expect(order).toContain("api-advance-amount");
    expect(order).toContain("api-advance-unit");
    expect(order.at(-1)).toBe(messages.mockTime.advance.forward);
  });

  it("running API clock offers Freeze, not Step", async () => {
    const el = await renderClock("api");
    const clock = cards(el)[0] as HTMLElement;
    expect(buttonNamed(clock, messages.mockTime.freeze.submitNow)).toBeTruthy();
    expect(el.querySelector("#api-advance-amount")).toBeNull();
    expect(buttonNames(el)).not.toContain(messages.mockTime.resume.submit);
  });

  it("frozen API clock offers Step and Resume", async () => {
    clockApi.clock.frozen = true;
    const el = await renderClock("api");
    const clock = cards(el)[0] as HTMLElement;
    expect(
      clock.querySelector<HTMLInputElement>("#api-advance-amount")?.disabled
    ).toBe(false);
    expect(buttonNamed(clock, messages.mockTime.advance.forward).disabled).toBe(
      false
    );
    expect(buttonNamed(clock, messages.mockTime.resume.submit)).toBeTruthy();
    expect(buttonNames(clock)).not.toContain(
      messages.mockTime.freeze.submitNow
    );
  });

  it("resume travels to the frozen instant", async () => {
    clockApi.clock.frozen = true;
    const el = await renderClock("api");
    await click(buttonNamed(el, messages.mockTime.resume.submit));
    expect(clockApi.travelClock).toHaveBeenLastCalledWith(
      ENV,
      "2026-12-10T08:00:00.000Z"
    );
  });

  it("legacy shows Step always and no Freeze", async () => {
    const el = await renderClock("legacy");
    const clock = cards(el)[0] as HTMLElement;
    expect(clock.querySelector("#legacy-advance-amount")).not.toBeNull();
    expect(buttonNames(el)).not.toContain(messages.mockTime.freeze.submitAt);
    expect(buttonNames(el)).not.toContain(messages.mockTime.freeze.submitNow);
  });

  it("legacy notice sits above the Clock card", async () => {
    // Step and Travel both change the server clock and restart the backend.
    const el = await renderClock("legacy");
    const notice = el.querySelector<HTMLElement>("[data-slot=alert]");
    expect(notice?.closest("[data-slot=card]")).toBeNull();
    const first = cards(el)[0] as HTMLElement;
    expect(
      (notice?.compareDocumentPosition(first) ?? 0) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(notice?.textContent).toContain(messages.mockTime.legacyWarning);
    expect(notice?.className).not.toContain("destructive");
    expect(notice?.querySelector("svg[class*=lucide-triangle]")).not.toBeNull();
  });

  it("the API notice is absent", async () => {
    const el = await renderClock("api");
    expect(el.querySelector("[data-slot=alert]")).toBeNull();
  });

  it("API travel and freeze send the same payloads", async () => {
    const el = await renderClock("api");
    await click(buttonNamed(el, messages.mockTime.travel.submit));
    expect(clockApi.travelClock).toHaveBeenCalledWith(
      ENV,
      expect.stringMatching(ISO_MINUTE)
    );
    await click(buttonNamed(el, messages.mockTime.freeze.submitAt));
    expect(clockApi.freezeClock).toHaveBeenCalledWith(
      ENV,
      expect.stringMatching(ISO_MINUTE)
    );
    await click(buttonNamed(el, messages.mockTime.freeze.submitNow));
    expect(clockApi.freezeClock).toHaveBeenLastCalledWith(ENV, null);
  });

  it("API step and reset send the same payloads", async () => {
    clockApi.clock.frozen = true;
    const el = await renderClock("api");
    await click(buttonNamed(el, messages.mockTime.advance.forward));
    expect(clockApi.advanceClock).toHaveBeenLastCalledWith(ENV, "PT1H");
    await click(buttonNamed(el, messages.mockTime.advance.backward));
    expect(clockApi.advanceClock).toHaveBeenLastCalledWith(ENV, "-PT1H");
    await click(buttonNamed(el, messages.mockTime.reset.submit));
    expect(clockApi.resetClock).toHaveBeenCalledWith(ENV);
  });

  it("API reset is offered only for a mocked or frozen clock", async () => {
    clockApi.clock.mocked = false;
    const el = await renderClock("api");
    const names = [...el.querySelectorAll("button")].map((b) =>
      b.textContent?.trim()
    );
    expect(names).not.toContain(messages.mockTime.reset.submit);
  });

  it("legacy travel, advance and reset send the same payloads", async () => {
    const el = await renderClock("legacy");
    await click(buttonNamed(el, messages.mockTime.travel.submit));
    expect(clockApi.mockProjectTimeLegacy).toHaveBeenCalledWith(
      ENV,
      expect.stringMatching(ISO_MINUTE)
    );
    await click(buttonNamed(el, messages.mockTime.advance.forward));
    expect(clockApi.advanceClockLegacy).toHaveBeenLastCalledWith(ENV, "PT1H");
    await click(buttonNamed(el, messages.mockTime.advance.backward));
    expect(clockApi.advanceClockLegacy).toHaveBeenLastCalledWith(ENV, "-PT1H");
    await click(buttonNamed(el, messages.mockTime.reset.submit));
    expect(clockApi.resetClockLegacy).toHaveBeenCalledWith(ENV);
  });
});
