// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { expect, it, vi } from "vitest";
import messages from "../messages/en.json";

vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { EnvironmentStatusDot } = await import(
  "@/components/nav/environment-status-dot"
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("with href, the status icon is a link to the row's target, out of the tab order", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <EnvironmentStatusDot
          href="/ACME/dev"
          activity={
            { status: "failed", runAt: new Date().toISOString() } as never
          }
        />
      </IntlProvider>
    );
  });
  const link = container.querySelector("a[href='/ACME/dev']");
  expect(link).not.toBeNull();
  expect(link?.getAttribute("tabindex")).toBe("-1");
  expect(link?.getAttribute("aria-label")).toMatch(/fail/i);
  act(() => root.unmount());
  container.remove();
});
