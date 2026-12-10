// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

const api = vi.hoisted(() => ({ updateProfile: vi.fn() }));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/web/api/profile", () => ({ updateProfile: api.updateProfile }));
vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  Link: ({ children }: { children?: React.ReactNode }) => (
    <a href="/">{children}</a>
  ),
}));

import { ProfileForm } from "../web/routes/$locale/_app/-components/account/profile-form";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("profile working hours", () => {
  it("keeps HH:mm", async () => {
    api.updateProfile.mockResolvedValue({ success: true, message: "Saved" });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ProfileForm
            appTimeZone="UTC"
            hasMicrosoft={false}
            user={{
              id: "u1",
              name: "Dana Fictional",
              preferredName: null,
              email: "dana@example.test",
              image: null,
              title: null,
              bio: null,
              timezone: null,
              workingHours: { days: [1, 2], start: "09:00", end: "17:00" },
            }}
          />
        </IntlProvider>
      )
    );
    const hour = container.querySelector<HTMLInputElement>(
      `[role="group"][aria-label="${messages.profile.start}"] input[aria-label="${messages.dateTime.hourLabel}"]`
    );
    expect(hour?.value).toBe("09");
    await act(async () => {
      if (hour) type(hour, "21");
    });
    await act(async () => {
      container
        .querySelector("form")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        );
    });
    expect(api.updateProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        workingHours: { days: [1, 2], start: "21:00", end: "17:00" },
      })
    );
  });
});
