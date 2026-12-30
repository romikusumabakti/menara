// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";

const calls = vi.hoisted(() => ({ handler: vi.fn() }));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("hono/client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  parseResponse: (value: unknown) => value,
}));
// A recursive stand-in for the typed client: `$get` reports the path walked.
vi.mock("@/web/api/client", async (importOriginal) => {
  const original = await importOriginal<object>();
  const walk = (path: string[]): unknown =>
    new Proxy(() => {}, {
      get: (_target, key: string) =>
        key === "$get"
          ? () => calls.handler(path.join("/"))
          : key === "$post"
            ? () => Promise.resolve({})
            : walk([...path, key]),
    });
  return { ...original, api: walk([]) };
});

import { ProjectRoleProvider } from "../components/project-role";
import { ApiError } from "../web/api/client";
import { PageAnnounceContext } from "../web/components/assistant/page-subject";
import { PipelineSheet } from "../web/routes/$locale/_app/-components/env/deploys/pipeline-sheet";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TARGET_ID = "3f0c1f6e-0000-4000-8000-000000000001";
const target = {
  id: TARGET_ID,
  componentKey: "web-app",
  sourceBranch: "main",
  repoFullName: "acme/web-app",
} as never;

const pipeline = {
  number: 12,
  state: "building",
  message: "Update the build",
  commitSha: "0123456789abcdef",
  author: "Rina",
  url: null,
  createdAt: new Date().toISOString(),
  startedAt: new Date().toISOString(),
  finishedAt: null,
  workflows: [
    {
      id: 1,
      name: "build",
      steps: [
        {
          id: 100,
          name: "compile",
          state: "running",
          startedAt: new Date().toISOString(),
          finishedAt: null,
        },
      ],
    },
  ],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  calls.handler.mockReset();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

/** What the page tells the assistant it shows. */
let announced: unknown = null;
const announcer = {
  announceSubject: (value: unknown) => {
    announced = value;
    return () => {
      announced = null;
    };
  },
  announcePlace: () => () => {},
};

async function renderSheet() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await show(`${TARGET_ID}:12`);
}

async function show(ci: string | undefined) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
          {/* biome-ignore lint/a11y/useValidAriaRole: project role, not an ARIA role */}
          <ProjectRoleProvider role="engineer">
            <PageAnnounceContext value={announcer}>
              <PipelineSheet
                ci={ci}
                targets={[target]}
                place={{ projectId: "p1", environmentId: "e1" }}
                onOpenPipeline={() => {}}
                onClose={() => {}}
              />
            </PageAnnounceContext>
          </ProjectRoleProvider>
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

const detailCalls = () =>
  calls.handler.mock.calls.filter(([path]) => !path.endsWith("/log")).length;
const logCalls = () =>
  calls.handler.mock.calls.filter(([path]) => path.endsWith("/log")).length;
const button = (name: string) =>
  [...document.body.querySelectorAll("button")].find(
    (el) => el.textContent?.trim() === name
  );

describe("PipelineSheet refetch errors", () => {
  it("stops polling and shows the error with disabled actions when a refetch fails", async () => {
    calls.handler.mockImplementation((path: string) =>
      path.endsWith("/log")
        ? Promise.resolve({ lines: ["compiling"], truncated: false })
        : Promise.resolve(pipeline)
    );
    await renderSheet();
    expect(button("Cancel")?.hasAttribute("disabled")).toBe(false);
    expect(document.body.textContent).not.toContain("CI server");

    // The next poll fails: the old data stays, polling stops.
    calls.handler.mockImplementation(() =>
      Promise.reject(new ApiError(502, "down", "ciUnavailable"))
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(document.body.textContent).toContain(
      enMessages.actionErrors.ciUnavailable
    );
    expect(button("Cancel")?.hasAttribute("disabled")).toBe(true);

    const detailBefore = detailCalls();
    const logBefore = logCalls();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(detailCalls()).toBe(detailBefore);
    expect(logCalls()).toBe(logBefore);
  });
});

describe("what the assistant is told", () => {
  it("is the pipeline once it is read, until the sheet closes", async () => {
    let answer = (_: unknown) => {};
    calls.handler.mockImplementation((path: string) =>
      path.endsWith("/log")
        ? Promise.resolve({ lines: [], truncated: false })
        : new Promise((resolve) => {
            answer = resolve;
          })
    );
    await renderSheet();
    expect(announced).toBeNull();
    await act(async () => {
      answer(pipeline);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(announced).toEqual({
      subject: { kind: "pipeline", targetId: TARGET_ID, number: 12 },
      label: "web-app #12",
      projectId: "p1",
      environmentId: "e1",
    });
    await show(undefined);
    expect(announced).toBeNull();
  });

  it("is nothing for a pipeline that could not be read", async () => {
    calls.handler.mockImplementation(() =>
      Promise.reject(new ApiError(404, "gone"))
    );
    await renderSheet();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(document.body.textContent).toContain(
      enMessages.actionErrors.pipelineNotFound
    );
    expect(announced).toBeNull();
  });
});
