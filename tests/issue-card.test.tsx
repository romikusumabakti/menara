// @vitest-environment happy-dom
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { expect, it, vi } from "vitest";

vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import {
  IssueCardBody,
  IssueCardContent,
} from "@/components/issues/issue-key-link";
import type { IssueCard } from "@/lib/types";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("shows the issue's key, title, project, status, priority and assignee", async () => {
  const card: IssueCard = {
    key: "ACME-12",
    title: "Iuran report empty",
    status: "in_progress",
    type: "bug",
    priority: "urgent",
    projectName: "Acme Membership",
    assignee: { id: "u2", name: "Sari Example", image: null },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Suspense fallback="loading">
          <IssueCardBody promise={Promise.resolve(card)} />
        </Suspense>
      </IntlProvider>
    );
  });
  const text = container.textContent ?? "";
  for (const part of [
    "ACME-12",
    "Iuran report empty",
    "Acme Membership",
    "In progress",
    "Urgent",
    "Sari Example",
  ])
    expect(text).toContain(part);
  act(() => root.unmount());
  container.remove();
});

it("a card that fails to load (hidden or missing issue) offers the link instead of an empty box", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const failed = Promise.reject(new Error("issue card 404"));
  failed.catch(() => {});
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <IssueCardContent issueKey="BETA-99" promise={failed} />
      </IntlProvider>
    );
  });
  const link = container.querySelector("a[href='/issues/key/BETA-99']");
  expect(link?.textContent).toContain("BETA-99");
  expect(link?.textContent).toContain(messages.issues.openIssue);
  act(() => root.unmount());
  container.remove();
});

it("PriorityIcon is named by its priority, one bar more per level, never a color-only dot", async () => {
  const { PriorityIcon } = await import("@/components/priority-icon");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <PriorityIcon priority="low" />
        <PriorityIcon priority="high" />
        <PriorityIcon priority="urgent" />
        <PriorityIcon priority="medium" decorative />
      </IntlProvider>
    );
  });
  const named = [...container.querySelectorAll('[role="img"]')];
  expect(named.map((n) => n.getAttribute("aria-label"))).toEqual([
    "Low",
    "High",
    "Urgent",
  ]);
  const filled = (el: Element) =>
    el.querySelectorAll('[data-filled="true"]').length;
  expect(filled(named[0] as Element)).toBe(1);
  expect(filled(named[1] as Element)).toBe(3);
  // The decorative one (beside its text) is hidden from assistive tech.
  expect(container.querySelector('[aria-hidden="true"]')).not.toBeNull();
  act(() => root.unmount());
  container.remove();
});

it("a board card's priority has an accessible name", async () => {
  const { IssueBoard } = await import("@/components/issues-board");
  const { columnsOf } = await import("./support/board-columns");
  const { renderToString } = await import("react-dom/server");
  const html = renderToString(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <IssueBoard
        columns={columnsOf([
          {
            id: "i1",
            number: 1,
            title: "Urgent thing",
            status: "open",
            priority: "urgent",
            keyPrefix: "ACME",
          },
        ])}
        onStatusChange={() => {}}
        swimlane="none"
        showProject={false}
      />
    </IntlProvider>
  );
  expect(html).toContain('aria-label="Urgent"');
  expect(html).not.toContain("rounded-full bg-destructive");
});
